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

import { BlockAssembler, createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import {
  groupAllowedForSeat,
  groupVisibleTo,
  preAttachFor,
  resolveToolGroups,
  seatOfDescriptorLabel,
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
import { eventData, latestEvent, type AgentLike, type SessionLike, type StoreContext } from './state.js'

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
  'Return STRICT JSON only, no markdown fence, with exactly these keys:',
  '{"attach":string[],"detach":string[],"mcpMount":string[],"mcpUnmount":string[],"createSkill":[{"name":string,"description":string,"body":string}],"createScript":[{"name":string,"description":string,"language":string,"body":string,"readOnly":boolean}],"remove":string[],"note":string}',
  'Rules:',
  '- Attach/detach only enable/disable the listed on-demand tool groups. Never name built-in tools or static groups.',
  '- Mount/unmount only configured MCP servers listed in mcpServers; do not invent ids.',
  '- Session-created skills/scripts are the ONLY things you may create or remove; names must be unique kebab-case.',
  '- Only remove entries listed in sessionSkills or sessionScripts; never touch global/user skills or built-in tools.',
  '- Respect caps: total session-created items after the plan must be <= caps.maxItems; respect description/body caps and caps.languages; keep bodies compact and practical (they are loaded only on demand).',
  '- When permission.restrictive is true, plan ONLY attach/detach (and MCP attach/detach): no create/remove.',
  '- Prefer no change when the surface already fits the task. Keep the note one short sentence.',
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
      return seatOfDescriptorLabel(typeof label === 'string' ? label : undefined)
        ?? (typeof agent.session.header.agentPreset === 'string' ? agent.session.header.agentPreset : 'orchestrator')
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

/** Build the bounded planner snapshot for one root agent session. */
export async function buildPlannerInput(
  ctx: StoreContext,
  agent: AgentLike,
  settings: ToolOptimizationSettings,
  tools: SessionToolItems,
  fold: number,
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

/** Resolve `provider/model` from a configured route string. */
export function parseRouteString(route: string): PlannerRoute | undefined {
  const trimmed = route.trim()
  const slash = trimmed.indexOf('/')
  if (slash <= 0 || slash === trimmed.length - 1) return undefined
  const provider = trimmed.slice(0, slash).trim()
  const model = trimmed.slice(slash + 1).trim()
  if (provider === '' || model === '') return undefined
  return { provider, model }
}

/**
 * Resolve the planner route: configured `toolOptimization.route` override else
 * the session's own main model (never the Keeper/free chain).
 */
export function resolvePlannerRoute(
  ctx: StoreContext,
  agent: AgentLike,
  settings: ToolOptimizationSettings,
): PlannerRoute | undefined {
  if (settings.route !== '') return parseRouteString(settings.route)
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

/** One concrete planner link: the selected route or a model-group member. */
interface PlannerLink {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** Per-attempt deadline expiry for a planner link (fails over to the next member). */
class PlannerAttemptTimeout extends Error {
  readonly category: 'timeout' | 'idle'

  constructor(category: 'timeout' | 'idle', message: string) {
    super(message)
    this.name = 'PlannerAttemptTimeout'
    this.category = category
  }
}

/** Never let an abandoned stream promise become an unhandled rejection. */
function swallowAbandoned(promise: Promise<unknown> | undefined): void {
  try { void promise?.catch(() => undefined) } catch { /* teardown is best effort */ }
}

/**
 * Resolve every link one planner call walks: the selected route first, then
 * every remaining member of its model group in declared order (deduped). A
 * session route inside a group therefore fails over across ALL members instead
 * of collapsing to the first link.
 */
function resolvePlannerLinks(ctx: StoreContext, route: PlannerRoute): PlannerLink[] {
  const primary: PlannerLink = {
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
  }
  if (route.chain === undefined) return [primary]
  const service = ctx.get('modelChains') as
    | {
      resolve?: (id: string) => { links?: readonly { provider?: unknown; model?: unknown; effort?: unknown }[] } | undefined
    }
    | undefined
  let groupLinks: readonly { provider?: unknown; model?: unknown; effort?: unknown }[] = []
  try {
    groupLinks = service?.resolve?.(route.chain)?.links ?? []
  } catch {
    groupLinks = []
  }
  const links: PlannerLink[] = [primary]
  const seen = new Set([`${route.provider}/${route.model}`])
  for (const link of groupLinks) {
    if (typeof link?.provider !== 'string' || link.provider.length === 0
      || typeof link.model !== 'string' || link.model.length === 0) continue
    const key = `${link.provider}/${link.model}`
    if (seen.has(key)) continue
    seen.add(key)
    const effort = typeof link.effort === 'string' && link.effort.length > 0
      ? link.effort
      : route.reasoningEffort
    links.push({
      provider: link.provider,
      model: link.model,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    })
  }
  return links
}

/** One bounded planner call against one concrete link. */
async function runPlannerLink(
  ctx: StoreContext,
  input: PlannerInput,
  link: PlannerLink,
  settings: ToolOptimizationSettings,
): Promise<string> {
  const llm = ctx.get('llm') as { stream?: (options: GenerateOptions) => AsyncIterable<unknown> } | undefined
  if (typeof llm?.stream !== 'function') throw new Error('llm service is unavailable')
  const controller = new AbortController()
  const options: GenerateOptions = {
    provider: link.provider,
    model: link.model,
    ...link.reasoningEffort === undefined ? {} : { reasoningEffort: link.reasoningEffort as never },
    system: PLANNER_SYSTEM_PROMPT,
    maxTokens: settings.maxOutputTokens,
    temperature: 0,
    signal: controller.signal,
    messages: [createUserMessage({
      content: [{ type: 'text', text: JSON.stringify(input) }],
      source: { kind: 'user' },
    })],
  }
  const iterator = llm.stream(options)[Symbol.asyncIterator]()
  const assembler = new BlockAssembler()
  let first = true
  const startedAt = performance.now()
  try {
    for (;;) {
      const elapsed = performance.now() - startedAt
      const totalRemaining = settings.timeoutMs - elapsed
      if (totalRemaining <= 0) {
        throw new PlannerAttemptTimeout('timeout', `planner attempt timeout after ${String(settings.timeoutMs)}ms`)
      }
      let limit = first ? settings.firstByteTimeoutMs : settings.idleTimeoutMs
      let label = first ? 'first byte' : 'idle'
      let category: 'timeout' | 'idle' = first ? 'timeout' : 'idle'
      if (limit <= 0 || limit > totalRemaining) {
        limit = totalRemaining
        label = 'attempt'
        category = 'timeout'
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      let expired = false
      const next = iterator.next()
      const guard = next.catch((error: unknown) => {
        if (expired) return { done: true as const, value: undefined as never }
        throw error
      })
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true
          reject(new PlannerAttemptTimeout(
            category,
            `planner ${label} timeout after ${String(Math.max(1, Math.round(limit)))}ms`,
          ))
        }, Math.max(1, limit))
      })
      let result: IteratorResult<unknown>
      try {
        result = await Promise.race([guard, deadline])
      } catch (error: unknown) {
        if (error instanceof PlannerAttemptTimeout) {
          controller.abort(error)
          swallowAbandoned(next)
          try {
            swallowAbandoned(iterator.return?.(undefined))
          } catch {
            // Teardown is best effort; the deadline already settled this attempt.
          }
        }
        throw error
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
      if (result.done) break
      first = false
      assembler.push(result.value as never)
    }
  } finally {
    controller.abort('planner attempt finished')
  }
  const finish = assembler.finish as { kind?: string; failure?: { message?: string } } | undefined
  if (finish?.kind === 'error' || finish?.kind === 'aborted') {
    throw new Error(finish.failure?.message ?? `planner stream ended ${finish.kind}`)
  }
  if (finish?.kind === 'max-tokens') throw new Error('planner output reached maxTokens')
  if (finish?.kind === 'tool-calls') throw new Error('planner unexpectedly requested a tool')
  const blocks = assembler.blocks() as readonly { readonly type?: unknown; readonly text?: unknown }[]
  const text = blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
    .trim()
  if (text === '') throw new Error('planner returned an empty response')
  return text
}

/**
 * The production planner: one isolated, bounded, tool-less model call that
 * walks every link of the route's model group with per-attempt first-byte,
 * idle, and total deadlines, failing over across members for up to
 * `failoverRounds` passes before giving up (fail-open at the caller).
 */
export function createLlmPlanner(ctx: StoreContext, settings: ToolOptimizationSettings): PlannerCall {
  return async (input, route) => {
    const llm = ctx.get('llm') as { stream?: (options: GenerateOptions) => AsyncIterable<unknown> } | undefined
    if (typeof llm?.stream !== 'function') throw new Error('llm service is unavailable')
    const links = resolvePlannerLinks(ctx, route)
    const reasons: string[] = []
    const rounds = Math.max(1, Math.floor(settings.failoverRounds ?? 2))
    for (let round = 0; round < rounds; round += 1) {
      for (const link of links) {
        try {
          return await runPlannerLink(ctx, input, link, settings)
        } catch (error: unknown) {
          const detail = (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, ' ').trim()
          reasons.push(`${link.provider}/${link.model}${rounds > 1 ? ` round ${String(round + 1)}` : ''}: ${detail}`)
        }
      }
    }
    throw new Error(`tool-optimization planner failed on every link: ${reasons.join('; ')}`)
  }
}

/** Settings read with defaults (re-exported convenience for callers). */
export function readSettings(ctx: StoreContext): ToolOptimizationSettings {
  return readToolOptimizationSettings(readOrchestrationDocument(ctx.get('settings') as SettingsDocumentReader | undefined))
}
