/**
 * Orchestration parameters and agent-preset roster (Web settings parity).
 *
 * Parameters live under `enpoi-orchestration.parameters.*`; every read merges
 * the Host value over the same defaults the Web store ships, and every write
 * is one revision-fenced leaf so a concurrent Web edit is merged rather than
 * clobbered. Agent presets use the Host's own registry Remote; the TUI never
 * ships preset definitions of its own.
 *
 * @module enpoi/orchestration
 */

import {
  describeNamespace,
  hostRpc,
  mutateFenced,
  orchestrationValue,
  recordField,
  ORCH_NAMESPACE,
} from './enpoi-admin.js'
import { EnpoiClient, EnpoiTransportError, resolveAttach } from '../agent/enpoi-client.js'

/** One numeric/boolean/enum parameter row. */
export interface OrchestrationParamRow {
  readonly group: string
  readonly key: string
  readonly label: string
  readonly hint: string
  readonly kind: 'number' | 'boolean' | 'select'
  readonly min?: number
  readonly max?: number
  readonly step?: number
  readonly format?: (value: number) => string
  /** `select` choices; the stored value is the option value. */
  readonly options?: readonly { readonly value: string; readonly label: string }[]
}

/** The shipped defaults, mirroring the Web `PARAM_DEFAULTS`. */
export const ORCHESTRATION_DEFAULTS: Readonly<Record<string, Readonly<Record<string, number | boolean | string>>>> = {
  council: {
    maxDebateTokens: 180_000,
    defaultMaxRounds: 5,
    defaultHideLimit: true,
    quorumFraction: 2 / 3,
    debaterTimeoutMs: 90_000,
    debaterRetryCount: 1,
    consensusThreshold: 0.8,
    plateauDeltaThreshold: 0.05,
  },
  keeper: {
    leaseMs: 45_000,
    maxInputEvents: 80,
    maxOutputTokens: 2048,
    structuralDistanceK: 24,
    minRefreshMs: 60_000,
    negativeCacheMs: 120_000,
    claimsBatchSize: 8,
    claimsBatchMinutes: 5,
  },
  compaction: {
    thresholdRatio: 0.6,
    retainRatio: 0.16,
    headroomTokens: 65_536,
    retainTokens: 0,
    pruneThresholdChars: 8192,
    pruneHeadChars: 4096,
    pruneTailChars: 1024,
  },
  memory: { retrieverTopK: 20, retrieverCharBudget: 20_000, retrieverItemChars: 4_000, getMaxIds: 100 },
  oracle: { timeoutMs: 120_000 },
  // Context System v2 engine switch (the rest of `parameters.context` keeps
  // its engine defaults; the Web Settings → Context section edits it fully).
  context: { engine: 'legacy' },
}

const seconds = (value: number): string => `${Math.round(value / 1000)}s`
const percent = (value: number): string => `${Math.round(value * 100)}%`

/** The grouped rows the Orchestration settings page renders. */
export const ORCHESTRATION_GROUPS: Readonly<Record<string, readonly OrchestrationParamRow[]>> = {
  council: [
    { group: 'council', key: 'maxDebateTokens', label: 'Max debate tokens', hint: 'Token budget for one council debate', kind: 'number', min: 20_000, max: 500_000, step: 10_000, format: v => `${(v / 1000).toLocaleString()}k` },
    { group: 'council', key: 'defaultMaxRounds', label: 'Max rounds', hint: 'Debate rounds before a verdict', kind: 'number', min: 1, max: 12 },
    { group: 'council', key: 'defaultHideLimit', label: 'Hide round limits', hint: 'Do not show the round budget to debaters', kind: 'boolean' },
    { group: 'council', key: 'quorumFraction', label: 'Quorum', hint: 'Share of seats needed for a quorum', kind: 'number', min: 0.5, max: 1, step: 0.05, format: percent },
    { group: 'council', key: 'debaterTimeoutMs', label: 'Debater timeout', hint: 'Per-debater call deadline', kind: 'number', min: 10_000, max: 180_000, step: 5_000, format: seconds },
    { group: 'council', key: 'debaterRetryCount', label: 'Retries', hint: 'Retries after a debater failure', kind: 'number', min: 0, max: 3 },
    { group: 'council', key: 'consensusThreshold', label: 'Consensus', hint: 'Agreement score for consensus', kind: 'number', min: 0.5, max: 1, step: 0.05, format: v => v.toFixed(2) },
    { group: 'council', key: 'plateauDeltaThreshold', label: 'Plateau delta', hint: 'Improvement below this counts as a plateau', kind: 'number', min: 0.01, max: 0.2, step: 0.01, format: v => v.toFixed(2) },
  ],
  keeper: [
    { group: 'keeper', key: 'leaseMs', label: 'Lease', hint: 'Context-keeper lease window', kind: 'number', min: 15_000, max: 120_000, step: 5_000, format: seconds },
    { group: 'keeper', key: 'maxInputEvents', label: 'Input events', hint: 'Events considered per refresh', kind: 'number', min: 20, max: 200 },
    { group: 'keeper', key: 'maxOutputTokens', label: 'Output tokens', hint: 'Keeper output cap', kind: 'number', min: 512, max: 4096, step: 128 },
    { group: 'keeper', key: 'structuralDistanceK', label: 'Freshness K', hint: 'Structural distance before a refresh', kind: 'number', min: 4, max: 200 },
    { group: 'keeper', key: 'minRefreshMs', label: 'Min refresh', hint: 'Minimum interval between refreshes', kind: 'number', min: 5_000, max: 300_000, step: 5_000, format: seconds },
    { group: 'keeper', key: 'negativeCacheMs', label: 'Failure cache', hint: 'How long a failed claim stays cached', kind: 'number', min: 5_000, max: 600_000, step: 5_000, format: seconds },
    { group: 'keeper', key: 'claimsBatchSize', label: 'Claims batch', hint: 'Claims per batch', kind: 'number', min: 1, max: 50 },
    { group: 'keeper', key: 'claimsBatchMinutes', label: 'Claims timer', hint: 'Minutes between claim batches', kind: 'number', min: 1, max: 60 },
  ],
  compaction: [
    { group: 'compaction', key: 'thresholdRatio', label: 'Fire at', hint: 'Context fill that triggers compaction', kind: 'number', min: 0.05, max: 1, step: 0.01, format: percent },
    { group: 'compaction', key: 'retainRatio', label: 'Keep tail', hint: 'Share of the context kept after compaction', kind: 'number', min: 0.01, max: 0.99, step: 0.01, format: percent },
    { group: 'compaction', key: 'headroomTokens', label: 'Headroom', hint: 'Tokens reserved before the cap', kind: 'number', min: 1024, max: 500_000, step: 1024, format: v => `${v.toLocaleString()} tok` },
    { group: 'compaction', key: 'retainTokens', label: 'Tail floor', hint: 'Minimum retained tail tokens', kind: 'number', min: 0, max: 500_000, step: 512, format: v => v === 0 ? 'off' : `${v.toLocaleString()} tok` },
    { group: 'compaction', key: 'pruneThresholdChars', label: 'Prune above', hint: 'Prune tool output above this size', kind: 'number', min: 100, max: 200_000, step: 256, format: v => `${v.toLocaleString()} ch` },
    { group: 'compaction', key: 'pruneHeadChars', label: 'Prune head', hint: 'Characters kept from the start', kind: 'number', min: 0, max: 100_000, step: 128, format: v => `${v.toLocaleString()} ch` },
    { group: 'compaction', key: 'pruneTailChars', label: 'Prune tail', hint: 'Characters kept from the end', kind: 'number', min: 0, max: 100_000, step: 128, format: v => `${v.toLocaleString()} ch` },
  ],
  memory: [
    { group: 'memory', key: 'retrieverTopK', label: 'Retriever top K', hint: 'Memory hits per recall', kind: 'number', min: 1, max: 50 },
    { group: 'memory', key: 'retrieverCharBudget', label: 'Char budget', hint: 'Characters of memory per recall', kind: 'number', min: 200, max: 200000, step: 100 },
    { group: 'memory', key: 'retrieverItemChars', label: 'Excerpt chars', hint: 'Per-fact excerpt before truncation', kind: 'number', min: 200, max: 50000, step: 100 },
    { group: 'memory', key: 'getMaxIds', label: 'Batch ids', hint: 'Max ids in one memory_get', kind: 'number', min: 1, max: 500 },
  ],
  oracle: [
    { group: 'oracle', key: 'timeoutMs', label: 'Consultation timeout', hint: 'Oracle review deadline', kind: 'number', min: 30_000, max: 300_000, step: 10_000, format: seconds },
  ],
  context: [
    { group: 'context', key: 'engine', label: 'Context engine', hint: 'Legacy keeps today’s compaction; v2 enables the new context system', kind: 'select', options: [{ value: 'legacy', label: 'Legacy' }, { value: 'v2', label: 'New (v2)' }] },
  ],
}

/** Effective parameters: Host values over the shipped defaults. */
export type OrchestrationValues = Readonly<Record<string, Readonly<Record<string, number | boolean | string>>>>

/** Read the effective orchestration parameters. */
export async function readOrchestrationValues(): Promise<OrchestrationValues> {
  const view = await describeNamespace(ORCH_NAMESPACE)
  const stored = recordField(orchestrationValue(view), 'parameters')
  const out: Record<string, Record<string, number | boolean | string>> = {}
  for (const [group, defaults] of Object.entries(ORCHESTRATION_DEFAULTS)) {
    const values = recordField(stored, group)
    out[group] = { ...defaults }
    for (const [key, value] of Object.entries(values)) {
      if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') out[group]![key] = value
    }
  }
  return out
}

/** Write one parameter leaf (hot-swapped by the Host resolvers). */
export async function setOrchestrationValue(group: string, key: string, value: number | boolean | string): Promise<void> {
  await mutateFenced(ORCH_NAMESPACE, () => [{ op: 'set', path: ['parameters', group, key], value }])
}

/** Reset one group to the Web's shipped defaults. */
export async function resetOrchestrationGroup(group: string): Promise<void> {
  const defaults = ORCHESTRATION_DEFAULTS[group]
  if (defaults === undefined) throw new Error(`unknown orchestration group ${group}`)
  // `parameters.context` also carries keeper/budget/board values the TUI does
  // not edit; resetting the whole group would wipe them. Reset just the engine.
  if (group === 'context') {
    await mutateFenced(ORCH_NAMESPACE, () => [{ op: 'set', path: ['parameters', 'context', 'engine'], value: 'legacy' }])
    return
  }
  await mutateFenced(ORCH_NAMESPACE, () => [{ op: 'set', path: ['parameters', group], value: { ...defaults } }])
}

/** One agent-preset roster row. */
export interface HostAgentPreset {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly broken?: string
  readonly isDefault: boolean
}

/** The Host's preset roster (the same rows the Web agent selector reads). */
export async function listAgentPresets(): Promise<readonly HostAgentPreset[]> {
  const value = await hostRpc<{ presets?: readonly HostAgentPreset[] }>('agentPresets/list', {})
  return [...(value.presets ?? [])]
}

/** Read one preset's declared composition as YAML (view only). */
export async function readAgentPreset(id: string): Promise<{ content?: string; name?: string; description?: string }> {
  return await hostRpc('agentPresets/read', { agentPreset: id })
}

/** Select a preset for a live Session (the Host locks it after the first turn). */
export async function selectAgentPreset(sessionId: string, id: string): Promise<string> {
  return await hostRpc('agentPresets/select', { agentId: sessionId, agentPreset: id })
}


/** One preset-authoring row the Web Agent presets section reads. */
export interface AuthoringPresetRow {
  readonly id: string
  readonly rowId: string
  readonly name: string
  readonly description: string
  readonly order?: number
  readonly builtIn: boolean
  readonly disabled: boolean
  readonly hasPersona: boolean
  readonly suffixChars: number
}

/** One preset with its editable persona suffix. */
export interface AuthoringPresetDetail extends AuthoringPresetRow {
  readonly suffix: string
}

async function authoringCall<T>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
  // Owner Remote first (merged Hosts); the older loopback-only route stays as
  // the fallback so a Host that predates agentPresetAuthoring still works.
  const operation = method.replace(/^presets\./u, '')
  const args = operation === 'list' ? {} : { request: payload }
  try {
    return await hostRpc<T>(`agentPresetAuthoring/${operation}`, args)
  } catch {
    // fall through to the fenced Web route
  }
  const attach = await resolveAttach()
  if (attach === undefined) {
    throw new EnpoiTransportError('Enpoi Host server not reachable — start it with `dsh service start` (or set ENPOI_HOST_URL)')
  }
  const client = await EnpoiClient.connect(attach)
  try {
    return await client.postJson(`sidebar/presets/${method}`, payload) as T
  } finally {
    client.dispose()
  }
}

/** The Web Agent presets section's authoring roster (built-in and user rows). */
export async function listAuthoringPresets(): Promise<readonly AuthoringPresetRow[]> {
  const value = await authoringCall<{ presets?: readonly AuthoringPresetRow[] }>('presets.list')
  return [...(value.presets ?? [])]
}

/** Read one preset's editable fields. */
export async function getAuthoringPreset(id: string): Promise<AuthoringPresetDetail> {
  return await authoringCall<AuthoringPresetDetail>('presets.get', { id })
}

/** Clone one preset into a user preset (same writer the Web page uses). */
export async function createAuthoringPreset(input: {
  readonly base: string
  readonly id: string
  readonly name: string
  readonly description: string
  readonly suffix: string
}): Promise<void> {
  await authoringCall('presets.create', { ...input })
}

/** Edit a user preset's name, description and persona suffix. */
export async function updateAuthoringPreset(input: {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly suffix: string
}): Promise<void> {
  await authoringCall('presets.update', { ...input })
}

/** Delete a user preset row. */
export async function deleteAuthoringPreset(id: string): Promise<void> {
  await authoringCall('presets.delete', { id })
}
