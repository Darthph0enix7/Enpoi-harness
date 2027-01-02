/**
 * Pure tool-optimization plan parsing, validation and session-item state
 * transitions.
 *
 * The model returns strict JSON; every refusal is decided here BEFORE any
 * mutation so a failed plan is fail-open (surface unchanged). Built-in tools,
 * static groups, global/user skills and anything not session-created are never
 * legal plan targets.
 *
 * @module dsh-enpoi-tool-optimization/plan
 */

import { isSkillName } from '@deepseek-ai/dsh-skill'
import { planGroupAction, type ResolvedToolGroups } from '../../enpoi-tool-groups/src/catalog.js'

/** Effective tool-optimization settings (all bounds are settings with code defaults). */
export interface ToolOptimizationSettings {
  readonly enabled: boolean
  readonly trigger: 'after-fold' | 'next-turn'
  /** Explicit `provider/model` override; empty uses the free model group. */
  readonly route: string
  /** Minimum wall-clock gap between automatic optimizer model calls (0 disables). */
  readonly cooldownMs: number
  /** Minimum projected schema characters before an automatic run is worthwhile (0 disables). */
  readonly minSchemaChars: number
  /** A group detached within this window needs evidence before re-attach (0 disables). */
  readonly recentDetachMs: number
  /** Skip window after the free group is unavailable without a provider reset hint. */
  readonly freeUnavailableCooldownMs: number
  /** Earlier optimizer decisions shown to the planner. */
  readonly historyLimit: number
  readonly maxItems: number
  readonly maxDescriptionChars: number
  readonly maxSkillBodyChars: number
  readonly maxScriptBodyChars: number
  readonly staleFolds: number
  readonly recentTurns: number
  readonly recentMessages: number
  readonly maxSummaryChars: number
  readonly maxMessageChars: number
  readonly maxOutputTokens: number
  /** Total wall-clock ceiling for one planner call across the group walk and full answer. */
  readonly timeoutMs: number
  /** Longest time the waking request waits for the plan; afterwards it continues with unchanged tools. */
  readonly wakeTimeoutMs: number
  /** Per-attempt first-chunk deadline; 0 disables the separate deadline. */
  readonly firstByteTimeoutMs: number
  /** Per-attempt idle deadline after the first chunk; 0 disables it. */
  readonly idleTimeoutMs: number
  /** Full passes across the resolved model-group links before declaring failure. */
  readonly failoverRounds: number
  readonly languages: readonly string[]
  /** Maintenance analyzer (`analyze_tools`) output token budget. */
  readonly analysisMaxTokens: number
  /** Maintenance analyzer wall-clock ceiling per run. */
  readonly analysisTimeoutMs: number
  /** Explicit analyzer route (`provider/model` or chain id); empty = auto (`free` chain else session route). */
  readonly analysisRoute: string
  /** Total evidence summary character budget fed to the analyzer. */
  readonly analysisMaxEvidenceChars: number
  /** Maximum caller-supplied evidence entries fed to the analyzer. */
  readonly analysisMaxEvidenceItems: number
  /** Lifetime of one proposal payload (expiry timestamp). */
  readonly analysisProposalTtlMs: number
}

/** Default session-script languages for the active platform. */
export function defaultScriptLanguages(platform: NodeJS.Platform = process.platform): readonly string[] {
  return Object.freeze(platform === 'win32' ? ['pwsh', 'node', 'python'] : ['bash', 'node', 'python'])
}

/** Shipped defaults; operator settings override each valid field. */
export const DEFAULT_TOOL_OPTIMIZATION_SETTINGS: ToolOptimizationSettings = Object.freeze({
  enabled: true,
  trigger: 'next-turn',
  route: '',
  cooldownMs: 300_000,
  minSchemaChars: 16_000,
  recentDetachMs: 86_400_000,
  freeUnavailableCooldownMs: 900_000,
  historyLimit: 8,
  maxItems: 5,
  maxDescriptionChars: 200,
  maxSkillBodyChars: 4000,
  maxScriptBodyChars: 4000,
  staleFolds: 8,
  recentTurns: 6,
  recentMessages: 6,
  maxSummaryChars: 3000,
  maxMessageChars: 500,
  maxOutputTokens: 4096,
  timeoutMs: 240_000,
  wakeTimeoutMs: 30_000,
  firstByteTimeoutMs: 20_000,
  idleTimeoutMs: 45_000,
  failoverRounds: 2,
  languages: defaultScriptLanguages(),
  analysisMaxTokens: 8000,
  analysisTimeoutMs: 60_000,
  analysisRoute: '',
  analysisMaxEvidenceChars: 32_000,
  analysisMaxEvidenceItems: 32,
  analysisProposalTtlMs: 86_400_000,
})

type SettingsRecord = Record<string, unknown>

function intField(record: SettingsRecord, key: string, fallback: number, min: number, max: number): number {
  const value = record[key]
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : fallback
}

function boolField(record: SettingsRecord, key: string, fallback: boolean): boolean {
  const value = record[key]
  return typeof value === 'boolean' ? value : fallback
}

/**
 * Read the settings block from the shared orchestration document, falling back
 * to shipped defaults per malformed field (fail open, never throw).
 * @param document - `enpoi-orchestration` document, or undefined.
 * @returns effective settings.
 */
export function readToolOptimizationSettings(document: SettingsRecord | undefined): ToolOptimizationSettings {
  const raw = document?.['toolOptimization']
  const record = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as SettingsRecord
    : {}
  const d = DEFAULT_TOOL_OPTIMIZATION_SETTINGS
  const trigger = record['trigger'] === 'next-turn' ? 'next-turn' : record['trigger'] === 'after-fold' ? 'after-fold' : d.trigger
  const route = typeof record['route'] === 'string' ? record['route'].trim() : d.route
  const analysisRoute = typeof record['analysisRoute'] === 'string' ? record['analysisRoute'].trim() : d.analysisRoute
  const languagesRaw = record['languages']
  const languages = Array.isArray(languagesRaw)
    ? [...new Set(languagesRaw.filter((value): value is string => typeof value === 'string' && value.trim() !== '').map(value => value.trim().toLowerCase()))]
    : []
  return {
    enabled: boolField(record, 'enabled', d.enabled),
    trigger,
    route,
    cooldownMs: intField(record, 'cooldownMs', d.cooldownMs, 0, 86_400_000),
    minSchemaChars: intField(record, 'minSchemaChars', d.minSchemaChars, 0, 1_000_000),
    recentDetachMs: intField(record, 'recentDetachMs', d.recentDetachMs, 0, 30 * 86_400_000),
    freeUnavailableCooldownMs: intField(record, 'freeUnavailableCooldownMs', d.freeUnavailableCooldownMs, 0, 7 * 86_400_000),
    historyLimit: intField(record, 'historyLimit', d.historyLimit, 0, 100),
    maxItems: intField(record, 'maxItems', d.maxItems, 1, 50),
    maxDescriptionChars: intField(record, 'maxDescriptionChars', d.maxDescriptionChars, 20, 2000),
    maxSkillBodyChars: intField(record, 'maxSkillBodyChars', d.maxSkillBodyChars, 100, 100_000),
    maxScriptBodyChars: intField(record, 'maxScriptBodyChars', d.maxScriptBodyChars, 100, 100_000),
    staleFolds: intField(record, 'staleFolds', d.staleFolds, 0, 1000),
    recentTurns: intField(record, 'recentTurns', d.recentTurns, 1, 100),
    recentMessages: intField(record, 'recentMessages', d.recentMessages, 1, 100),
    maxSummaryChars: intField(record, 'maxSummaryChars', d.maxSummaryChars, 100, 100_000),
    maxMessageChars: intField(record, 'maxMessageChars', d.maxMessageChars, 40, 10_000),
    maxOutputTokens: intField(record, 'maxOutputTokens', d.maxOutputTokens, 100, 8000),
    timeoutMs: intField(record, 'timeoutMs', d.timeoutMs, 1000, 600_000),
    wakeTimeoutMs: intField(record, 'wakeTimeoutMs', d.wakeTimeoutMs, 10, 300_000),
    firstByteTimeoutMs: intField(record, 'firstByteTimeoutMs', d.firstByteTimeoutMs, 0, 120_000),
    idleTimeoutMs: intField(record, 'idleTimeoutMs', d.idleTimeoutMs, 0, 120_000),
    failoverRounds: intField(record, 'failoverRounds', d.failoverRounds, 1, 8),
    languages: languages.length > 0 ? Object.freeze(languages) : d.languages,
    analysisMaxTokens: intField(record, 'analysisMaxTokens', d.analysisMaxTokens, 100, 32_000),
    analysisTimeoutMs: intField(record, 'analysisTimeoutMs', d.analysisTimeoutMs, 100, 300_000),
    analysisRoute,
    analysisMaxEvidenceChars: intField(record, 'analysisMaxEvidenceChars', d.analysisMaxEvidenceChars, 200, 200_000),
    analysisMaxEvidenceItems: intField(record, 'analysisMaxEvidenceItems', d.analysisMaxEvidenceItems, 1, 100),
    analysisProposalTtlMs: intField(record, 'analysisProposalTtlMs', d.analysisProposalTtlMs, 60_000, 7 * 86_400_000),
  }
}

/** One session-created skill stored in a root session's log state. */
export interface SessionSkillItem {
  readonly name: string
  readonly description: string
  readonly body: string
  /** Fold index when created. */
  readonly createdFold: number
  /** Fold index when last loaded/used. */
  readonly lastUsedFold: number
}

/** One session-created script stored in a root session's log state. */
export interface SessionScriptItem {
  readonly name: string
  readonly description: string
  readonly language: string
  readonly body: string
  readonly createdFold: number
  readonly lastUsedFold: number
}

/** Complete session-created item state (root-session scoped). */
export interface SessionToolItems {
  readonly skills: readonly SessionSkillItem[]
  readonly scripts: readonly SessionScriptItem[]
}

/** Empty item state. */
export const EMPTY_SESSION_TOOL_ITEMS: SessionToolItems = Object.freeze({ skills: Object.freeze([]), scripts: Object.freeze([]) })

/** Printed plan schema keys (strict JSON; unknown keys are a refusal). */
export const PLAN_KEYS: readonly string[] = Object.freeze([
  'attach', 'detach', 'mcpMount', 'mcpUnmount', 'createSkill', 'createScript', 'remove', 'note',
])

/** One createSkill entry. */
export interface PlanCreateSkill {
  readonly name: string
  readonly description: string
  readonly body: string
}

/** One createScript entry. */
export interface PlanCreateScript {
  readonly name: string
  readonly description: string
  readonly language: string
  readonly body: string
}

/** Normalized plan. */
export interface ToolPlan {
  readonly attach: readonly string[]
  readonly detach: readonly string[]
  readonly mcpMount: readonly string[]
  readonly mcpUnmount: readonly string[]
  readonly createSkill: readonly PlanCreateSkill[]
  readonly createScript: readonly PlanCreateScript[]
  readonly remove: readonly string[]
  readonly note: string
}

/** Empty plan. */
export const EMPTY_PLAN: ToolPlan = Object.freeze({
  attach: Object.freeze([]),
  detach: Object.freeze([]),
  mcpMount: Object.freeze([]),
  mcpUnmount: Object.freeze([]),
  createSkill: Object.freeze([]),
  createScript: Object.freeze([]),
  remove: Object.freeze([]),
  note: '',
})

/** Refusal from plan parsing or validation. */
export class PlanRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PlanRefusal'
  }
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlanRefusal(`${what} must be a JSON object`)
  }
  return value as Record<string, unknown>
}

function stringArray(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new PlanRefusal(`${field} must be an array of strings`)
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new PlanRefusal(`${field} must contain only non-empty strings`)
    }
    const trimmed = entry.trim()
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

/**
 * Parse one raw JSON plan (or an already-object model tool argument) into the
 * normalized shape. Strict: unknown keys and wrong types are refused.
 * @param raw - JSON text or parsed object.
 * @returns normalized plan.
 * @throws PlanRefusal on malformed JSON or schema violation.
 */
export function parsePlan(raw: unknown): ToolPlan {
  let value = raw
  if (typeof raw === 'string') {
    const text = raw.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '').trim()
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start < 0 || end < start) throw new PlanRefusal('plan is not a JSON object')
    try {
      value = JSON.parse(text.slice(start, end + 1))
    } catch (error: unknown) {
      throw new PlanRefusal(`plan JSON did not parse: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const record = asRecord(value, 'plan')
  for (const key of Object.keys(record)) {
    if (!PLAN_KEYS.includes(key)) throw new PlanRefusal(`plan contains unknown field "${key}"`)
  }
  const attach = stringArray(record['attach'], 'attach')
  const detach = stringArray(record['detach'], 'detach')
  const mcpMount = stringArray(record['mcpMount'], 'mcpMount')
  const mcpUnmount = stringArray(record['mcpUnmount'], 'mcpUnmount')
  const remove = stringArray(record['remove'], 'remove')
  const noteRaw = record['note']
  if (noteRaw !== undefined && typeof noteRaw !== 'string') throw new PlanRefusal('note must be a string')
  const note = typeof noteRaw === 'string' ? noteRaw.trim().slice(0, 500) : ''

  const createSkillRaw = record['createSkill']
  if (createSkillRaw !== undefined && createSkillRaw !== null && !Array.isArray(createSkillRaw)) {
    throw new PlanRefusal('createSkill must be an array')
  }
  const createSkill: PlanCreateSkill[] = []
  for (const [index, entry] of (createSkillRaw as unknown[] | undefined ?? []).entries()) {
    const item = asRecord(entry, `createSkill[${String(index)}]`)
    for (const key of Object.keys(item)) {
      if (key !== 'name' && key !== 'description' && key !== 'body') {
        throw new PlanRefusal(`createSkill[${String(index)}] contains unknown field "${key}"`)
      }
    }
    if (typeof item['name'] !== 'string' || typeof item['description'] !== 'string' || typeof item['body'] !== 'string') {
      throw new PlanRefusal(`createSkill[${String(index)}] requires string name, description and body`)
    }
    createSkill.push({ name: item['name'].trim(), description: item['description'].trim(), body: item['body'] })
  }

  const createScriptRaw = record['createScript']
  if (createScriptRaw !== undefined && createScriptRaw !== null && !Array.isArray(createScriptRaw)) {
    throw new PlanRefusal('createScript must be an array')
  }
  const createScript: PlanCreateScript[] = []
  for (const [index, entry] of (createScriptRaw as unknown[] | undefined ?? []).entries()) {
    const item = asRecord(entry, `createScript[${String(index)}]`)
    for (const key of Object.keys(item)) {
      if (key !== 'name' && key !== 'description' && key !== 'language' && key !== 'body') {
        throw new PlanRefusal(`createScript[${String(index)}] contains unknown field "${key}"`)
      }
    }
    if (typeof item['name'] !== 'string' || typeof item['description'] !== 'string'
      || typeof item['language'] !== 'string' || typeof item['body'] !== 'string') {
      throw new PlanRefusal(`createScript[${String(index)}] requires string name, description, language and body`)
    }
    createScript.push({
      name: item['name'].trim(),
      description: item['description'].trim(),
      language: item['language'].trim().toLowerCase(),
      body: item['body'],
    })
  }

  return { attach, detach, mcpMount, mcpUnmount, createSkill, createScript, remove, note }
}

/** One MCP server row as validation reads it (optional surface metadata for projection). */
export interface PlanMcpRow {
  readonly id: string
  readonly state: string
  readonly serverName?: string
  readonly toolCount?: number
}

/** Everything validation reads; no service calls. */
export interface PlanValidationContext {
  readonly settings: ToolOptimizationSettings
  readonly catalog: ResolvedToolGroups
  readonly seat: string
  readonly attached: readonly string[]
  /** Configured session MCP rows; `undefined` when the mount service is absent. */
  readonly mcpRows: readonly PlanMcpRow[] | undefined
  readonly existing: SessionToolItems
  /** Global/user/bundled skill names (never session-created). */
  readonly globalSkillNames: ReadonlySet<string>
  /** Built-in/registered tool names (never plan-removable). */
  readonly builtinToolNames: ReadonlySet<string>
  readonly restrictive: boolean
  readonly permissionMode: string
  readonly currentFold: number
  /** Recently detached groups that need evidence before re-attach (group id -> refusal reason). */
  readonly reattachBlocked?: ReadonlyMap<string, string>
}

/** Validated plan ready to apply. */
export interface ValidatedPlan {
  readonly plan: ToolPlan
  readonly attachedBefore: readonly string[]
  readonly attachedAfter: readonly string[]
  readonly mcpMount: readonly string[]
  readonly mcpUnmount: readonly string[]
  /** Requested attaches dropped because a recently detached group lacks evidence. */
  readonly droppedAttach: readonly string[]
  readonly nextItems: SessionToolItems
  /** Whether anything in the surface or session items actually changes. */
  readonly changed: boolean
  /** Compact human summary for the logged notice ("attached git; created session skill X"). */
  readonly summary: string
}

function builtinNameRefusal(name: string, builtinToolNames: ReadonlySet<string>, catalog: ResolvedToolGroups): string {
  if (builtinToolNames.has(name)) return `"${name}" is a built-in tool and cannot be changed by tool optimization`
  if (catalog.byId.has(name)) return `"${name}" is a built-in tool group and cannot be changed by tool optimization`
  return `"${name}" is not a session-created skill or script and cannot be removed`
}

function assertSessionItemName(name: string, field: string): void {
  if (!isSkillName(name)) {
    throw new PlanRefusal(`${field} name "${name}" must be kebab-case ([a-z0-9]+(-[a-z0-9]+)*)`)
  }
}

/**
 * Validate one parsed plan atomically against the live session context.
 * @param plan - parsed plan.
 * @param context - current catalog, items, permission mode and caps.
 * @returns validated plan and next session-item state.
 * @throws PlanRefusal with the human-readable refusal reason.
 */
export function validatePlan(plan: ToolPlan, context: PlanValidationContext): ValidatedPlan {
  const settings = context.settings
  const catalog = context.catalog
  const conflict = plan.attach.filter(id => plan.detach.includes(id))
  if (conflict.length > 0) throw new PlanRefusal(`group "${conflict[0]}" is in both attach and detach`)
  const mcpConflict = plan.mcpMount.filter(id => plan.mcpUnmount.includes(id))
  if (mcpConflict.length > 0) throw new PlanRefusal(`MCP server "${mcpConflict[0]}" is in both mcpMount and mcpUnmount`)

  // Tool groups: planGroupAction refuses unknown/static/disabled/seat-restricted
  // ids, so built-ins and core/static groups are never detachable.
  let attached = [...context.attached]
  const droppedAttach: string[] = []
  for (const groupId of plan.attach) {
    const blocked = context.reattachBlocked?.get(groupId)
    if (blocked !== undefined) {
      droppedAttach.push(groupId)
      continue
    }
    const decision = planGroupAction(catalog, new Set(attached), 'attach', groupId, context.seat)
    if (!decision.ok) throw new PlanRefusal(decision.reason)
    attached = [...decision.attached]
  }
  for (const groupId of plan.detach) {
    const decision = planGroupAction(catalog, new Set(attached), 'detach', groupId, context.seat)
    if (!decision.ok) throw new PlanRefusal(decision.reason)
    attached = [...decision.attached]
  }
  const attachedBefore = [...context.attached]
  const newlyAttached = attached.filter(id => !attachedBefore.includes(id))
  const newlyDetached = attachedBefore.filter(id => !attached.includes(id))

  // MCP mounts/unmounts only through the existing capability mount seam.
  if (plan.mcpMount.length > 0 || plan.mcpUnmount.length > 0) {
    if (context.mcpRows === undefined) throw new PlanRefusal('MCP mount service is unavailable in this composition')
    const rows = new Map(context.mcpRows.map(row => [row.id, row]))
    for (const id of plan.mcpMount) {
      const row = rows.get(id)
      if (row === undefined) throw new PlanRefusal(`unknown MCP server "${id}"`)
      if (row.state !== 'available' && row.state !== 'mounted') {
        throw new PlanRefusal(`MCP server "${id}" cannot be mounted (state: ${row.state})`)
      }
    }
    for (const id of plan.mcpUnmount) {
      const row = rows.get(id)
      if (row === undefined) throw new PlanRefusal(`unknown MCP server "${id}"`)
      if (row.state !== 'mounted') throw new PlanRefusal(`MCP server "${id}" is not mounted`)
    }
  }
  const existingMcpMounted = new Set((context.mcpRows ?? []).filter(row => row.state === 'mounted').map(row => row.id))
  const effectiveMcpMount = plan.mcpMount.filter(id => !existingMcpMounted.has(id))
  const effectiveMcpUnmount = plan.mcpUnmount.filter(id => existingMcpMounted.has(id))

  // Remove: only session-created items; a global skill or built-in tool name
  // is refused with a specific reason.
  const existingSkills = new Map(context.existing.skills.map(item => [item.name, item]))
  const existingScripts = new Map(context.existing.scripts.map(item => [item.name, item]))
  const removeSkills = new Set<string>()
  const removeScripts = new Set<string>()
  const removedNames: string[] = []
  for (const name of plan.remove) {
    if (context.globalSkillNames.has(name)) {
      throw new PlanRefusal(`"${name}" is a global/user skill; tool optimization cannot remove global skills`)
    }
    if (existingSkills.has(name)) {
      if (removeSkills.has(name)) throw new PlanRefusal(`remove lists "${name}" twice`)
      removeSkills.add(name)
      removedNames.push(name)
      continue
    }
    if (existingScripts.has(name)) {
      if (removeScripts.has(name)) throw new PlanRefusal(`remove lists "${name}" twice`)
      removeScripts.add(name)
      removedNames.push(name)
      continue
    }
    throw new PlanRefusal(builtinNameRefusal(name, context.builtinToolNames, catalog))
  }

  const restrictive = context.restrictive
  if (restrictive && (plan.createSkill.length > 0 || plan.createScript.length > 0 || plan.remove.length > 0)) {
    throw new PlanRefusal(`permission preset "${context.permissionMode || 'restrictive'}" is read-only/plan mode; only attach/detach is allowed`)
  }

  const seen = new Set<string>()
  const createdSkills: SessionSkillItem[] = []
  for (const entry of plan.createSkill) {
    assertSessionItemName(entry.name, 'createSkill')
    if (seen.has(entry.name)) throw new PlanRefusal(`"${entry.name}" is created more than once`)
    seen.add(entry.name)
    if (context.globalSkillNames.has(entry.name)) {
      throw new PlanRefusal(`"${entry.name}" is an existing global/user skill; tool optimization cannot create or modify global skills`)
    }
    if ((existingSkills.has(entry.name) && !removeSkills.has(entry.name))
      || (existingScripts.has(entry.name) && !removeScripts.has(entry.name))) {
      throw new PlanRefusal(`session item "${entry.name}" already exists`)
    }
    if (entry.description.length === 0) throw new PlanRefusal(`createSkill "${entry.name}" requires a description`)
    if (entry.description.length > settings.maxDescriptionChars) {
      throw new PlanRefusal(`createSkill "${entry.name}" description exceeds ${String(settings.maxDescriptionChars)} characters`)
    }
    if (entry.body.trim().length === 0) throw new PlanRefusal(`createSkill "${entry.name}" requires a body`)
    if (entry.body.length > settings.maxSkillBodyChars) {
      throw new PlanRefusal(`createSkill "${entry.name}" body exceeds ${String(settings.maxSkillBodyChars)} characters`)
    }
    createdSkills.push({
      name: entry.name,
      description: entry.description,
      body: entry.body,
      createdFold: context.currentFold,
      lastUsedFold: context.currentFold,
    })
  }
  const createdScripts: SessionScriptItem[] = []
  for (const entry of plan.createScript) {
    assertSessionItemName(entry.name, 'createScript')
    if (seen.has(entry.name)) throw new PlanRefusal(`"${entry.name}" is created more than once`)
    seen.add(entry.name)
    if (context.globalSkillNames.has(entry.name)) {
      throw new PlanRefusal(`"${entry.name}" is an existing global/user skill; tool optimization cannot create or modify global skills`)
    }
    if ((existingSkills.has(entry.name) && !removeSkills.has(entry.name))
      || (existingScripts.has(entry.name) && !removeScripts.has(entry.name))) {
      throw new PlanRefusal(`session item "${entry.name}" already exists`)
    }
    if (entry.description.length === 0) throw new PlanRefusal(`createScript "${entry.name}" requires a description`)
    if (entry.description.length > settings.maxDescriptionChars) {
      throw new PlanRefusal(`createScript "${entry.name}" description exceeds ${String(settings.maxDescriptionChars)} characters`)
    }
    if (!settings.languages.includes(entry.language)) {
      throw new PlanRefusal(`createScript "${entry.name}" language "${entry.language}" is not allowed (${settings.languages.join(', ')})`)
    }
    if (entry.body.trim().length === 0) throw new PlanRefusal(`createScript "${entry.name}" requires a body`)
    if (entry.body.length > settings.maxScriptBodyChars) {
      throw new PlanRefusal(`createScript "${entry.name}" body exceeds ${String(settings.maxScriptBodyChars)} characters`)
    }
    createdScripts.push({
      name: entry.name,
      description: entry.description,
      language: entry.language,
      body: entry.body,
      createdFold: context.currentFold,
      lastUsedFold: context.currentFold,
    })
  }

  const nextSkills = [
    ...context.existing.skills.filter(item => !removeSkills.has(item.name)),
    ...createdSkills,
  ]
  const nextScripts = [
    ...context.existing.scripts.filter(item => !removeScripts.has(item.name)),
    ...createdScripts,
  ]
  const itemCount = nextSkills.length + nextScripts.length
  if (itemCount > settings.maxItems) {
    throw new PlanRefusal(`session-created item cap exceeded: ${String(itemCount)} > max ${String(settings.maxItems)} items per session`)
  }

  const parts: string[] = []
  if (newlyAttached.length > 0) parts.push(`attached ${newlyAttached.join(', ')}`)
  if (newlyDetached.length > 0) parts.push(`detached ${newlyDetached.join(', ')}`)
  if (effectiveMcpMount.length > 0) parts.push(`mounted MCP ${effectiveMcpMount.join(', ')}`)
  if (effectiveMcpUnmount.length > 0) parts.push(`unmounted MCP ${effectiveMcpUnmount.join(', ')}`)
  if (createdSkills.length > 0) parts.push(`created session skill ${createdSkills.map(item => item.name).join(', ')}`)
  if (createdScripts.length > 0) parts.push(`created session script ${createdScripts.map(item => item.name).join(', ')}`)
  if (removedNames.length > 0) parts.push(`removed session item ${removedNames.join(', ')}`)
  return {
    plan,
    attachedBefore,
    attachedAfter: attached,
    mcpMount: effectiveMcpMount,
    mcpUnmount: effectiveMcpUnmount,
    droppedAttach,
    nextItems: { skills: nextSkills, scripts: nextScripts },
    changed: parts.length > 0,
    summary: parts.join('; '),
  }
}

/**
 * Build the compact notice appended to the session for one applied plan.
 * @param summary - compact changed summary.
 * @param note - optional model note.
 * @returns the single model-visible notice line.
 */
export function renderNotice(summary: string, note: string): string {
  const head = `Tools optimized: ${summary}`
  return note.length > 0 ? `${head}. Note: ${note}` : `${head}.`
}
