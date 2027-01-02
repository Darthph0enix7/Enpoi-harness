/**
 * Compact planner input, session route resolution and the single isolated
 * model call that produces a tool-optimization plan.
 *
 * The planner sees one bounded snapshot — latest fold/Keeper summary, last
 * user messages, the live tool surface with recent call counts, mounted and
 * configured MCP servers, global skills, session-created items and the
 * permission preset — never the transcript and never tool access.
 *
 * @module dsh-enpoi-tool-optimization/prompt
 */

import { BlockAssembler, createUserMessage, deterministicResetHintOf, MODEL_CHAIN_EXHAUSTED_CODE, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import {
  groupAllowedForSeat,
  groupVisibleTo,
  preAttachFor,
  resolveDescriptorSeat,
  resolveToolGroups,
  toolMemberMatches,
  type ResolvedToolGroups,
} from '../../enpoi-tool-groups/src/catalog.js'
import { readOrchestrationDocument, type SettingsDocumentReader } from 'dsh-enpoi-contracts'
import {
  readToolOptimizationSettings,
  type SessionScriptItem,
  type SessionSkillItem,
  type SessionToolItems,
  type ToolOptimizationSettings,
} from './plan.js'
import { eventData, latestEvent, recordBackgroundUsage, type AgentLike, type SessionLike, type StoreContext } from './state.js'

/** One recent user message shown to the planner. */
export interface PlannerUserMessage {
  readonly seq: number
  readonly text: string
}

/** One group row in the surface snapshot. */
export interface PlannerGroupRow {
  readonly id: string
  readonly label: string
  readonly purpose: string
  readonly mode: string
  readonly enabled: boolean
  readonly attached: boolean
  readonly callCount: number
  readonly memberCount: number
}

/** One MCP server row in the surface snapshot. */
export interface PlannerMcpRow {
  readonly id: string
  readonly state: string
  readonly mode: string
  readonly enabled: boolean
  readonly toolCount: number
}

/** One skill row in the surface snapshot. */
export interface PlannerSkillRow {
  readonly name: string
  readonly description: string
  readonly source: string
}

/** One session-created item summary (body omitted from the compact prompt). */
export interface PlannerItemRow {
  readonly name: string
  readonly description: string
  readonly unusedFolds: number
  readonly stale: boolean
  readonly bodyChars: number
}

/** One earlier optimizer decision shown back to the planner. */
export interface PlannerDecisionRow {
  readonly at: number
  readonly trigger: string
  readonly changed: boolean
  readonly route: string
  readonly attach: readonly string[]
  readonly detach: readonly string[]
  readonly mcpMount: readonly string[]
  readonly mcpUnmount: readonly string[]
  readonly createSkill: readonly string[]
  readonly createScript: readonly string[]
  readonly remove: readonly string[]
  readonly note: string
}

/** One recently detached on-demand group and whether a call showed real need. */
export interface PlannerDetachedRow {
  readonly id: string
  readonly detachedAt: number
  readonly minutesAgo: number
  readonly hasEvidence: boolean
}

/** Resolved permission mode context. */
export interface PlannerPermissionMode {
  readonly preset: string
  readonly sandbox: string
  readonly approval: string
  readonly planActive: boolean
  readonly restrictive: boolean
}

/** Compact planner input. */
export interface PlannerInput {
  readonly foldSummary: string
  readonly lastUserMessages: readonly PlannerUserMessage[]
  readonly currentSurface: {
    readonly toolCount: number
    readonly schemaChars: number
    readonly recentToolCalls: Readonly<Record<string, number>>
  }
  readonly toolGroups: readonly PlannerGroupRow[]
  readonly attachedGroups: readonly string[]
  readonly mcpServers: readonly PlannerMcpRow[]
  readonly mcpAvailable: boolean
  readonly globalSkills: readonly PlannerSkillRow[]
  readonly sessionSkills: readonly PlannerItemRow[]
  readonly sessionScripts: readonly PlannerItemRow[]
  readonly recentDecisions: readonly PlannerDecisionRow[]
  readonly recentlyDetached: readonly PlannerDetachedRow[]
  readonly staleFolds: number
  readonly permission: PlannerPermissionMode
  readonly caps: {
    readonly maxItems: number
    readonly maxDescriptionChars: number
    readonly maxSkillBodyChars: number
    readonly maxScriptBodyChars: number
    readonly languages: readonly string[]
    readonly allowCreate: boolean
  }
}

/** Route resolved for one planner call. */
export interface PlannerRoute {
  readonly provider: string
  readonly model: string
  readonly chain?: string
  readonly reasoningEffort?: string
}

/** Planner transport seam (tests substitute a scripted model). */
export type PlannerCall = (input: PlannerInput, route: PlannerRoute) => Promise<unknown>

export const PLANNER_SYSTEM_PROMPT = [
  'You optimize the model-facing tool surface of one root coding-agent session at a fold boundary.',
  'Return STRICT JSON only, no markdown fence. Omit every key you do not need; {} means no change. Allowed keys:',
  '{"attach":string[],"detach":string[],"mcpMount":string[],"mcpUnmount":string[],"createSkill":[{"name":string,"description":string,"body":string}],"createScript":[{"name":string,"description":string,"language":string,"body":string}],"remove":string[],"note":string}',
  'Rules:',
  '- Attach/detach only enable/disable the listed on-demand tool groups. Never name built-in tools or static groups.',
  '- Mount/unmount only configured MCP servers listed in mcpServers; do not invent ids.',
  '- Session-created skills/scripts are the ONLY things you may create or remove; names must be unique kebab-case.',
  '- Only remove entries listed in sessionSkills or sessionScripts; never touch global/user skills or built-in tools.',
  '- recentDecisions lists your own earlier plans for this session; do not repeat a no-op plan.',
  '- recentlyDetached lists groups recently detached; re-attach one only when hasEvidence is true (a denied or attempted call showed real need) and say why in note.',
  '- Respect caps: total session-created items after the plan must be <= caps.maxItems; respect description/body caps and caps.languages; keep bodies compact and practical (they are loaded only on demand).',
  '- When permission.restrictive is true, plan ONLY attach/detach (and MCP attach/detach): no create/remove.',
  '- Prefer no change when the surface already fits the task. Answer immediately and briefly; keep the note one short sentence.',
].join('\n')

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Bound one string for planner display. */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 3))}...`
}

/** Read model-facing text blocks from a message content array. */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const record = asRecord(block)
    if (record?.['type'] === 'text' && typeof record['text'] === 'string') parts.push(record['text'])
  }
  return parts.join('\n').trim()
}

/** Extract the newest Keeper/fold summary text from the root session log. */
export function readFoldSummary(session: SessionLike): string {
  for (let index = session.seq - 1; index >= 0; index -= 1) {
    const event = session.eventAt(index)
    if (event === undefined) continue
    if (event.type === 'compaction/summary') {
      const data = eventData(event)
      const summary = data?.['summary']
      const text = Array.isArray(summary) ? contentText(summary) : typeof data?.['text'] === 'string' ? data['text'] : ''
      if (text !== '') return text
    } else if (event.type === 'state/checkpoint') {
      const data = eventData(event)
      if (typeof data?.['text'] === 'string' && data['text'].trim() !== '') return data['text']
    } else if (event.type === 'context/keeper-block') {
      const data = eventData(event)
      const version = asRecord(data?.['version'])
      const body = typeof version?.['body'] === 'string' ? version['body'] : typeof data?.['body'] === 'string' ? data['body'] : ''
      if (body.trim() !== '') return body
    }
  }
  return ''
}

/** Collect the newest N direct user messages from the root session. */
export function readLastUserMessages(session: SessionLike, limit: number, maxChars: number): PlannerUserMessage[] {
  const out: PlannerUserMessage[] = []
  for (let index = session.seq - 1; index >= 0 && out.length < limit; index -= 1) {
    const event = session.eventAt(index)
    if (event?.type !== 'user/message') continue
    const data = eventData(event)
    const source = asRecord(data?.['source'])
    if (source?.['kind'] !== 'user') continue
    const text = contentText(data?.['content'])
    if (text === '') continue
    out.push({ seq: event.seq ?? index, text: clip(text, maxChars) })
  }
  return out.reverse()
}

/** Count recent tool calls (bounded to the last N turns of the root log). */
export function readRecentToolCalls(session: SessionLike, recentTurns: number): Record<string, number> {
  const counts: Record<string, number> = {}
  let turnsSeen = 0
  for (let index = session.seq - 1; index >= 0; index -= 1) {
    const event = session.eventAt(index)
    if (event === undefined) continue
    if (event.type === 'turn/end') {
      turnsSeen += 1
      if (turnsSeen > recentTurns) break
      continue
    }
    if (event.type !== 'tool/call') continue
    const data = eventData(event)
    const name = data?.['name']
    if (typeof name === 'string' && name !== '') counts[name] = (counts[name] ?? 0) + 1
  }
  return counts
}

/** The seat id governing one agent (descriptor label else preset). */
export function seatOfAgent(agent: AgentLike): string {
  try {
    const events = agent.session.ownEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'subagent/descriptor') continue
      const label = asRecord(event.data)?.['label']
      const mountSeat = typeof agent.session.header.agentPreset === 'string' ? agent.session.header.agentPreset : 'orchestrator'
      return resolveDescriptorSeat(typeof label === 'string' ? label : undefined, mountSeat, resolveToolGroups(readOrchestrationDocument(ctx.get('settings') as SettingsDocumentReader | undefined)))
    }
  } catch {
    // An unreadable log falls back to the preset identity.
  }
  return typeof agent.session.header.agentPreset === 'string' ? agent.session.header.agentPreset : 'orchestrator'
}

/** Read permission preset / sandbox / approval / plan state for one session. */
export function readPermissionMode(ctx: StoreContext, session: SessionLike): PlannerPermissionMode {
  const service = ctx.get('permissionPresets') as { current?: (session: unknown) => string } | undefined
  let servicePreset = ''
  try {
    const value = service?.current?.(session)
    if (typeof value === 'string') servicePreset = value
  } catch {
    servicePreset = ''
  }
  const presetEvent = eventData(latestEvent(session, 'permission/preset'))?.['preset']
  const sandboxEvent = eventData(latestEvent(session, 'sandbox/mode'))?.['mode']
  const approvalEvent = eventData(latestEvent(session, 'approval/policy'))?.['policy']
  const planEvent = eventData(latestEvent(session, 'plan/mode'))?.['active']
  const shell = ctx.get('shell') as { sandboxMode?: string } | undefined
  const approval = ctx.get('approval') as { config?: { policy?: string } } | undefined
  const preset = servicePreset || (typeof presetEvent === 'string' ? presetEvent : '')
  const sandbox = typeof sandboxEvent === 'string' ? sandboxEvent : (typeof shell?.sandboxMode === 'string' ? shell.sandboxMode : '')
  const approvalPolicy = typeof approvalEvent === 'string' ? approvalEvent : (typeof approval?.config?.policy === 'string' ? approval.config.policy : '')
  const planActive = planEvent === true
  const restrictive = planActive
    || sandbox === 'read-only'
    || /(^|[-_\s])(read-?only|sandbox|plan)([-_\s]|$)/iu.test(preset)
  return {
    preset,
    sandbox,
    approval: approvalPolicy,
    planActive,
    restrictive,
  }
}

/** Read the durable attached tool-group set for one session. */
export function attachedGroupsOf(ctx: StoreContext, agent: AgentLike, catalog: ResolvedToolGroups): string[] {
  const seat = seatOfAgent(agent)
  try {
    const projections = ctx.get('sessionProjections') as
      | { stateOf?: (session: unknown, key: string) => { attached?: readonly string[] | null } | undefined }
      | undefined
    const state = projections?.stateOf?.(agent.session, 'toolGroups')
    if (state?.attached != null) return [...state.attached]
  } catch {
    // Fall through to the seat default.
  }
  return preAttachFor(catalog, seat)
}

function stringArrayOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

/** Read the planner's own earlier decisions from session telemetry. */
export function readRecentDecisions(session: SessionLike, limit: number): PlannerDecisionRow[] {
  if (limit <= 0) return []
  const rows: PlannerDecisionRow[] = []
  for (let index = session.seq - 1; index >= 0 && rows.length < limit; index -= 1) {
    const event = session.eventAt(index)
    if (event?.type !== 'tool-optimization/telemetry') continue
    const data = eventData(event)
    if (data === undefined) continue
    if (typeof data['skipped'] === 'string') continue
    const actions = asRecord(data['actions']) ?? {}
    rows.push({
      at: typeof data['at'] === 'number' ? data['at'] : 0,
      trigger: typeof data['trigger'] === 'string' ? data['trigger'] : '',
      changed: data['changed'] === true,
      route: typeof data['route'] === 'string' ? data['route'] : '',
      attach: stringArrayOf(actions['attach']),
      detach: stringArrayOf(actions['detach']),
      mcpMount: stringArrayOf(actions['mcpMount']),
      mcpUnmount: stringArrayOf(actions['mcpUnmount']),
      createSkill: stringArrayOf(actions['createSkill']),
      createScript: stringArrayOf(actions['createScript']),
      remove: stringArrayOf(actions['remove']),
      note: typeof data['summary'] === 'string' ? clip(data['summary'], 160) : '',
    })
  }
  return rows.reverse()
}

/** Groups detached recently (and still detached) plus whether a call showed real need. */
export function recentlyDetachedGroupsOf(
  session: SessionLike,
  catalog: ResolvedToolGroups,
  seat: string,
  recentDetachMs: number,
  now: number,
): PlannerDetachedRow[] {
  if (recentDetachMs <= 0) return []
  let previous = new Set(preAttachFor(catalog, seat))
  const detached = new Map<string, { at: number; seq: number }>()
  for (let index = 0; index < session.seq; index += 1) {
    const event = session.eventAt(index)
    if (event?.type !== 'tool-groups/change') continue
    const data = eventData(event)
    const attachedRaw = data?.['attached']
    if (!Array.isArray(attachedRaw)) continue
    const next = new Set(attachedRaw.filter((entry): entry is string => typeof entry === 'string'))
    const rawTime = (event as { time?: unknown }).time
    const at = typeof rawTime === 'number' && rawTime > 0 ? rawTime : now
    for (const id of previous) {
      if (!next.has(id)) detached.set(id, { at, seq: index })
    }
    for (const id of next) {
      if (!previous.has(id)) detached.delete(id)
    }
    previous = next
  }
  const rows: PlannerDetachedRow[] = []
  for (const [id, record] of detached) {
    const group = catalog.byId.get(id)
    if (group === undefined) continue
    if (record.at <= 0) continue
    const age = now - record.at
    if (age < 0 || age > recentDetachMs) continue
    let hasEvidence = false
    for (let index = record.seq + 1; index < session.seq && !hasEvidence; index += 1) {
      const event = session.eventAt(index)
      if (event?.type !== 'tool/call') continue
      const name = eventData(event)?.['name']
      if (typeof name === 'string' && group.members.some(member => toolMemberMatches(member, name))) {
        hasEvidence = true
      }
    }
    rows.push({ id, detachedAt: record.at, minutesAgo: Math.max(0, Math.round(age / 60_000)), hasEvidence })
  }
  return rows
}

/** Build the bounded planner snapshot for one root agent session. */
export async function buildPlannerInput(
  ctx: StoreContext,
  agent: AgentLike,
  settings: ToolOptimizationSettings,
  tools: SessionToolItems,
  fold: number,
  now: number = Date.now(),
): Promise<PlannerInput> {
  const session = agent.session
  const document = readOrchestrationDocument(ctx.get('settings') as SettingsDocumentReader | undefined)
  const catalog = resolveToolGroups(document)
  const seat = seatOfAgent(agent)
  const attached = attachedGroupsOf(ctx, agent, catalog)
  const attachedSet = new Set(attached)
  const recentToolCalls = readRecentToolCalls(session, settings.recentTurns)
  const toolGroups: PlannerGroupRow[] = catalog.groups
    .filter(group => groupVisibleTo(group, seat) || groupAllowedForSeat(catalog, group, seat))
    .map(group => {
      let callCount = 0
      for (const [toolName, count] of Object.entries(recentToolCalls)) {
        if (group.members.some(member => toolMemberMatches(member, toolName))) callCount += count
      }
      const isAttached = group.mode === 'static'
        ? group.enabled && groupAllowedForSeat(catalog, group, seat)
        : attachedSet.has(group.id)
      return {
        id: group.id,
        label: group.label,
        purpose: group.purpose,
        mode: group.mode,
        enabled: group.enabled,
        attached: isAttached,
        callCount,
        memberCount: group.members.length,
      }
    })

  const mcpService = ctx.get('mcpMounts') as
    | { list?: (session: unknown) => readonly { id?: unknown; state?: unknown; mode?: unknown; enabled?: unknown; toolCount?: unknown }[] }
    | undefined
  let mcpServers: PlannerMcpRow[] | undefined
  if (typeof mcpService?.list === 'function') {
    try {
      const rows = mcpService.list(session)
      if (Array.isArray(rows)) {
        mcpServers = rows.map(row => ({
          id: typeof row.id === 'string' ? row.id : '',
          state: typeof row.state === 'string' ? row.state : 'unknown',
          mode: typeof row.mode === 'string' ? row.mode : 'always-on',
          enabled: row.enabled === true,
          toolCount: typeof row.toolCount === 'number' ? row.toolCount : 0,
        })).filter(row => row.id !== '')
      }
    } catch {
      mcpServers = undefined
    }
  }

  let globalSkills: PlannerSkillRow[] = []
  try {
    const skills = ctx.get('skills') as
      | { list?: (options: Record<string, unknown>) => Promise<readonly { name?: unknown; description?: unknown; source?: unknown }[]> }
      | undefined
    if (typeof skills?.list === 'function') {
      const rows = await skills.list({ scope: agent })
      const sessionNames = new Set(tools.skills.map(item => item.name))
      globalSkills = rows
        .filter(row => typeof row.name === 'string' && typeof row.description === 'string' && !sessionNames.has(row.name))
        .map(row => ({
          name: row.name as string,
          description: clip(row.description as string, Math.min(160, settings.maxDescriptionChars)),
          source: typeof row.source === 'string' ? row.source : 'global',
        }))
    }
  } catch {
    globalSkills = []
  }

  const itemRows = (items: readonly (SessionSkillItem | SessionScriptItem)[]): PlannerItemRow[] =>
    items.map(item => {
      const unusedFolds = Math.max(0, fold - item.lastUsedFold)
      return {
        name: item.name,
        description: clip(item.description, Math.min(160, settings.maxDescriptionChars)),
        unusedFolds,
        stale: settings.staleFolds > 0 && unusedFolds >= settings.staleFolds,
        bodyChars: item.body.length,
      }
    })

  let toolCount = 0
  let schemaChars = 0
  try {
    const toolsService = ctx.get('tools') as { schemas?: (scope?: unknown) => readonly unknown[] } | undefined
    const schemas = toolsService?.schemas?.(agent) ?? []
    toolCount = schemas.length
    schemaChars = JSON.stringify(schemas).length
  } catch {
    // Metrics are best-effort; the planner still runs with an empty tool surface note.
  }

  const permission = readPermissionMode(ctx, session)
  const foldSummary = clip(readFoldSummary(session), settings.maxSummaryChars)
  const lastUserMessages = readLastUserMessages(session, settings.recentMessages, settings.maxMessageChars)

  return {
    foldSummary,
    lastUserMessages,
    currentSurface: { toolCount, schemaChars, recentToolCalls },
    toolGroups,
    attachedGroups: attached,
    mcpServers: mcpServers ?? [],
    mcpAvailable: mcpServers !== undefined,
    globalSkills,
    sessionSkills: itemRows(tools.skills),
    sessionScripts: itemRows(tools.scripts),
    recentDecisions: readRecentDecisions(session, settings.historyLimit),
    recentlyDetached: recentlyDetachedGroupsOf(session, catalog, seat, settings.recentDetachMs, now),
    staleFolds: settings.staleFolds,
    permission,
    caps: {
      maxItems: settings.maxItems,
      maxDescriptionChars: settings.maxDescriptionChars,
      maxSkillBodyChars: settings.maxSkillBodyChars,
      maxScriptBodyChars: settings.maxScriptBodyChars,
      languages: settings.languages,
      allowCreate: !permission.restrictive,
    },
  }
}

/** Resolve `provider/model` or `chain:<group>` from a configured route string. */
export function parseRouteString(route: string): PlannerRoute | undefined {
  const trimmed = route.trim()
  if (trimmed.startsWith('chain:')) {
    const chain = trimmed.slice('chain:'.length).trim()
    return chain === '' ? undefined : { provider: '', model: '', chain }
  }
  const slash = trimmed.indexOf('/')
  if (slash <= 0 || slash === trimmed.length - 1) return undefined
  const provider = trimmed.slice(0, slash).trim()
  const model = trimmed.slice(slash + 1).trim()
  if (provider === '' || model === '') return undefined
  return { provider, model }
}

/**
 * Whether one route delegates model choice to a named group (the free group
 * default uses empty provider/model with `chain: 'free'`).
 */
export function isFreeGroupRoute(route: PlannerRoute): boolean {
  return route.provider === '' && route.model === '' && route.chain === 'free'
}

/** Stable display label for a resolved route. */
export function routeLabelOf(route: PlannerRoute): string {
  if (route.provider !== '' && route.model !== '') return `${route.provider}/${route.model}`
  return route.chain !== undefined && route.chain !== '' ? `chain:${route.chain}` : ''
}

/** Resolve the session's own main model route. */
export function resolveSessionRoute(ctx: StoreContext, agent: AgentLike): PlannerRoute | undefined {
  try {
    const current = agent.model?.current?.()
    if (current !== undefined && typeof current.provider === 'string' && current.provider !== ''
      && typeof current.model === 'string' && current.model !== '') {
      return {
        provider: current.provider,
        model: current.model,
        ...typeof current.chain === 'string' && current.chain !== '' ? { chain: current.chain } : {},
      }
    }
  } catch {
    // Fall through to the projection/options.
  }
  try {
    const projections = ctx.get('sessionProjections') as
      | { stateOf?: (session: unknown, key: string) => { next?: Record<string, unknown> | null; lastUsed?: Record<string, unknown> | null } | undefined }
      | undefined
    const state = projections?.stateOf?.(agent.session, 'modelSelection')
    const chosen = state?.next ?? state?.lastUsed ?? undefined
    if (chosen !== undefined && typeof chosen['provider'] === 'string' && chosen['provider'] !== ''
      && typeof chosen['model'] === 'string' && chosen['model'] !== '') {
      return {
        provider: chosen['provider'],
        model: chosen['model'],
        ...typeof chosen['chain'] === 'string' && chosen['chain'] !== '' ? { chain: chosen['chain'] } : {},
      }
    }
  } catch {
    // Fall through to the agent's own options.
  }
  const options = agent.options
  const provider = options?.['provider']
  const model = options?.['model']
  if (typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== '') {
    const chain = options?.['chain']
    return {
      provider,
      model,
      ...typeof chain === 'string' && chain !== '' ? { chain } : {},
    }
  }
  return undefined
}

/**
 * Resolve the planner route: explicit `toolOptimization.route` override, else
 * the model selected in the main session. A session without any selection uses
 * the free model group.
 */
export function resolvePlannerRoute(
  ctx: StoreContext,
  agent: AgentLike,
  settings: ToolOptimizationSettings,
): PlannerRoute | undefined {
  if (settings.route !== '') return parseRouteString(settings.route)
  return resolveSessionRoute(ctx, agent) ?? { provider: '', model: '', chain: 'free' }
}

/** Failure from one planner call; `retryable` marks a route-side failure and `code` carries the structured failure code. */
class PlannerCallError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly code?: string) {
    super(message)
    this.name = 'PlannerCallError'
  }
}

/** Read the structured failure code from an error or its failure/cause chain. */
export function plannerFailureCodeOf(value: unknown): string | undefined {
  const seen = new Set<unknown>()
  let current: unknown = value
  for (let depth = 0; depth < 6 && current !== null && typeof current === 'object' && !seen.has(current); depth += 1) {
    seen.add(current)
    const record = current as { readonly code?: unknown; readonly failure?: unknown; readonly cause?: unknown }
    if (typeof record.code === 'string' && record.code !== '') return record.code
    current = record.failure ?? record.cause
  }
  return undefined
}

function wrapPlannerError(message: string, cause: unknown, code: string | undefined): Error {
  const error = new Error(message, { cause }) as Error & { code?: string }
  if (code !== undefined) error.code = code
  return error
}

/** Never let an abandoned stream promise become an unhandled rejection. */
function swallowAbandoned(promise: Promise<unknown> | undefined): void {
  try { void promise?.catch(() => undefined) } catch { /* teardown is best effort */ }
}

type EffortModel = { readonly reasoning?: { readonly efforts: readonly { readonly id: string }[] } }

/** The lowest reasoning effort a model supports: a plan is one short answer. */
const lowestEffort = (model: EffortModel): string | undefined => model.reasoning?.efforts[0]?.id

/** Read the lowest effort of an exact route; unknown models keep their own default. */
async function routeEffort(ctx: StoreContext, route: PlannerRoute, signal: AbortSignal): Promise<string | undefined> {
  if (route.reasoningEffort !== undefined || route.provider === '' || route.model === '') return route.reasoningEffort
  const llm = ctx.get('llm') as
    | { prepareCall?: (config: { provider: string; model: string }, signal?: AbortSignal, configure?: (controls: object, model: EffortModel) => object) => Promise<unknown> }
    | undefined
  let effort: string | undefined
  try {
    await llm?.prepareCall?.({ provider: route.provider, model: route.model }, signal, (controls, model) => {
      effort = lowestEffort(model)
      return controls
    })
  } catch {
    // The call itself reports an unusable route.
  }
  return effort
}

/**
 * One bounded planner call through the shared LLM chain runtime. The runtime
 * owns per-attempt first-byte/idle deadlines, member rotation, rounds, and the
 * shared route-health ledger; only the planner's total wall-clock ceiling and
 * response validation live here.
 */
async function runPlannerCall(
  ctx: StoreContext,
  input: PlannerInput,
  route: PlannerRoute,
  settings: ToolOptimizationSettings,
  session?: SessionLike,
  timeoutMs: number = settings.timeoutMs,
): Promise<string> {
  const llm = ctx.get('llm') as { stream?: (options: GenerateOptions) => AsyncIterable<unknown> } | undefined
  if (typeof llm?.stream !== 'function') throw new Error('llm service is unavailable')
  const controller = new AbortController()
  let rejectTimeout: ((reason: unknown) => void) | undefined
  const timeoutSignal = new Promise<never>((_, reject) => { rejectTimeout = reject })
  swallowAbandoned(timeoutSignal)
  const timer = setTimeout(() => {
    const error = new PlannerCallError(`planner attempt timeout after ${String(timeoutMs)}ms`, false, 'TIMEOUT')
    controller.abort(error)
    rejectTimeout?.(error)
  }, Math.max(1, timeoutMs))
  const effort = await Promise.race([routeEffort(ctx, route, controller.signal), timeoutSignal])
  const options: GenerateOptions = {
    provider: route.provider,
    model: route.model,
    ...route.chain === undefined ? {} : { chain: route.chain },
    chainDeadlines: {
      firstByteTimeoutMs: settings.firstByteTimeoutMs,
      idleTimeoutMs: settings.idleTimeoutMs,
      rounds: settings.failoverRounds,
    },
    ...effort === undefined ? {} : { reasoningEffort: effort as never },
    ...route.chain === undefined ? {} : { operatorReasoningEffort: null, selectMemberEffort: lowestEffort as never },
    ...session === undefined ? {} : { sessionId: session.id as never },
    system: PLANNER_SYSTEM_PROMPT,
    maxTokens: settings.maxOutputTokens,
    signal: controller.signal,
    messages: [createUserMessage({
      content: [{ type: 'text', text: JSON.stringify(input) }],
      source: { kind: 'user' },
    })],
  }
  const assembler = new BlockAssembler()
  const iterator = llm.stream(options)[Symbol.asyncIterator]()
  const recordUsage = (): void => {
    recordBackgroundUsage(session, {
      source: 'tool-optimization',
      ...(route.provider === undefined || route.provider === '' ? {} : { provider: route.provider }),
      ...(route.model === undefined || route.model === '' ? {} : { model: route.model }),
      ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
      ...(route.chain === undefined ? {} : { ref: route.chain }),
    })
  }
  try {
    for (;;) {
      const next = iterator.next()
      let result: IteratorResult<unknown>
      try {
        result = await Promise.race([next, timeoutSignal])
      } catch (error: unknown) {
        swallowAbandoned(next)
        try { swallowAbandoned(iterator.return?.(undefined)) } catch { /* teardown is best effort */ }
        throw error
      }
      if (result.done) break
      assembler.push(result.value as never)
    }
  } catch (error: unknown) {
    recordUsage()
    throw error
  } finally {
    clearTimeout(timer)
    controller.abort('planner attempt finished')
  }
  recordUsage()
  const finish = assembler.finish as {
    kind?: string
    failure?: { message?: string; code?: string; providerRetryAfterMs?: number; providerRetryAfterSource?: string }
  } | undefined
  if (finish?.kind === 'error' || finish?.kind === 'aborted') {
    const message = finish.failure?.message ?? `planner stream ended ${finish.kind}`
    const code = finish.failure?.code
    const error = new PlannerCallError(
      code === undefined ? message : `${message} [${code}]`,
      code !== 'POLICY_REFUSAL' && code !== 'INVALID_REQUEST' && code !== MODEL_CHAIN_EXHAUSTED_CODE,
      code,
    ) as PlannerCallError & { providerRetryAfterMs?: number; providerRetryAfterSource?: string }
    if (finish.failure?.providerRetryAfterMs !== undefined) {
      error.providerRetryAfterMs = finish.failure.providerRetryAfterMs
      if (finish.failure.providerRetryAfterSource !== undefined) {
        error.providerRetryAfterSource = finish.failure.providerRetryAfterSource
      }
    }
    throw error
  }
  if (finish?.kind === 'max-tokens') throw new PlannerCallError('planner output reached maxTokens', false, 'MAX_TOKENS')
  if (finish?.kind === 'tool-calls') throw new PlannerCallError('planner unexpectedly requested a tool', false, 'TOOL_CALLS')
  const blocks = assembler.blocks() as readonly { readonly type?: unknown; readonly text?: unknown }[]
  const text = blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
    .trim()
  if (text === '') throw new PlannerCallError('planner returned an empty response', true, 'EMPTY_RESPONSE')
  return text
}

/**
 * The production planner: one isolated, bounded, tool-less model call through
 * the shared chain runtime (per-attempt first-byte/idle deadlines, member
 * rotation, rounds, shared route-health ledger). A committed stall that the
 * runtime cannot retract is retried here; the ledger demotes the stalled
 * member so the retry starts on the next ready one.
 */
export function createLlmPlanner(
  ctx: StoreContext,
  settings: ToolOptimizationSettings,
  session?: SessionLike,
): PlannerCall {
  return async (input, route) => {
    const llm = ctx.get('llm') as { stream?: (options: GenerateOptions) => AsyncIterable<unknown> } | undefined
    if (typeof llm?.stream !== 'function') throw new Error('llm service is unavailable')
    const rounds = Math.max(1, Math.floor(settings.failoverRounds ?? 2))
    const reasons: string[] = []
    let lastError: unknown
    const label = routeLabelOf(route) || `${route.provider}/${route.model}`
    // One total deadline spans every outer retry round; a retry gets only the
    // remaining budget, never a fresh timeoutMs.
    const deadline = Date.now() + Math.max(1, settings.timeoutMs)
    for (let round = 0; round < rounds; round += 1) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw wrapPlannerError(
          `tool-optimization planner call exceeded its ${String(settings.timeoutMs)}ms total budget`,
          lastError,
          'TIMEOUT',
        )
      }
      try {
        return await runPlannerCall(ctx, input, route, settings, session, remaining)
      } catch (error: unknown) {
        lastError = error
        const detail = (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, ' ').trim()
        reasons.push(`${label}${rounds > 1 ? ` round ${String(round + 1)}` : ''}: ${detail}`)
        const code = plannerFailureCodeOf(error)
        if (deterministicResetHintOf(error) !== undefined) {
          throw wrapPlannerError(`tool-optimization planner route reset: ${detail}`, error, code)
        }
        if (error instanceof PlannerCallError && !error.retryable) throw error
        if (code === MODEL_CHAIN_EXHAUSTED_CODE) {
          throw wrapPlannerError(`tool-optimization planner chain exhausted: ${detail}`, error, code)
        }
      }
    }
    throw wrapPlannerError(
      `tool-optimization planner failed on every link: ${reasons.join('; ')}`,
      lastError,
      plannerFailureCodeOf(lastError),
    )
  }
}

/** Settings read with defaults (re-exported convenience for callers). */
export function readSettings(ctx: StoreContext): ToolOptimizationSettings {
  return readToolOptimizationSettings(readOrchestrationDocument(ctx.get('settings') as SettingsDocumentReader | undefined))
}

/** Character size of the exact planner request (system prompt + serialized input). */
export function plannerRequestChars(input: PlannerInput): number {
  return PLANNER_SYSTEM_PROMPT.length + JSON.stringify(input).length
}
