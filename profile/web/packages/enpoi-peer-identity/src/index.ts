/**
 * `dsh-enpoi-peer-identity` — the read-only `peerProfileIdentity` seam a full
 * worker uses for `peer.ready` / `peer.create` attestation.
 *
 * It is deliberately separate from `enpoi-job-guard`: readiness identity is an
 * observation over the effective session scope (preset id, actual tool
 * schemas, harness release), not a job-enforcement decision. Mounting this
 * plugin grants no tool veto, route veto, budget, or job binding.
 *
 * Identity is fail-closed: a missing session, tool registry, preset, or tool
 * schema answers `undefined` (which the peer host reports as
 * `profile-identity-unavailable`) rather than attesting a guessed composition.
 *
 * `describe()` is the legacy wire summary and reads **only** the live session,
 * preset and tool registry plus the mount-time config. It never consults
 * settings or MCP state, so an accepted idempotent `peer.create` replay keeps
 * the same hash while ordinary settings editing continues.
 *
 * The producer also exports a typed internal {@link PeerIdentityDetail} for
 * central W10 wiring. It keeps the legacy hash byte-for-byte, adds a distinct
 * diagnostic effective-surface digest, the composition id/release, bounded
 * tool names, the observed/configured MCP surface (status converted from the
 * manager's exported types, never raw diagnostics), and the live-editable
 * settings revision with an explicit process/restart scope. Raw normalized
 * schemas are never exposed: central publishes {@link PeerIdentityWireResult}
 * (hashes plus bounded names) and local code keeps exact schemas internal only.
 *
 * @module dsh-enpoi-peer-identity
 */

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import type { ProfileContext } from '@deepseek-ai/dsh-app-boot'
import type { PeerProfileIdentity, PeerProfileIdentityService } from '@deepseek-ai/dsh-api-peer/types'
import type { McpManagedServerStatus, McpManagedServerView } from '@deepseek-ai/dsh-mcp-manager'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SettingsDescriptor, SettingsForms } from '@deepseek-ai/dsh-settings'
import Schema from '@deepseek-ai/schemastery'

/** Stable Cordis plugin name. */
export const name = 'enpoi-peer-identity'

/** Optional identity inputs; none of them widens authority. */
export interface Config {
  /** Preset id used only when the session header omits `agentPreset`. */
  presetId?: string
  /** Harness release override; defaults to the installed release. */
  harnessVersion?: string
  /** Composition id override; defaults to the launcher profile name. */
  compositionId?: string
  /** Explicit legacy settings revision override; never forces a settings read. */
  settingsRevision?: string
  /** Restrict the *detail* settings revision to one namespace; otherwise every live namespace is folded. */
  settingsNamespace?: string
}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  presetId: Schema.string(),
  harnessVersion: Schema.string(),
  compositionId: Schema.string(),
  settingsRevision: Schema.string(),
  settingsNamespace: Schema.string(),
})

/** Intentionally non-exported exact tool schema facts; hashed, never published. */
interface PeerIdentityToolSchema {
  readonly name: string
  readonly description?: unknown
  readonly parameters?: unknown
  readonly deferLoading?: true
}

/** Composition facts. `unavailable` means the launcher did not expose an id. */
export type PeerIdentityComposition =
  | {
    readonly status: 'available'
    readonly id: string
    readonly release: string
    readonly bundles?: readonly string[]
  }
  | {
    readonly status: 'unavailable'
    readonly reason: 'composition-id-absent' | 'profile-context-absent'
    readonly release: string
    readonly bundles?: readonly string[]
  }

/**
 * Composition identity available before any session exists. The hash is
 * deterministic over the composition (preset, release, bundle list, mount
 * config), so a hub can pin it once and readiness does not change after the
 * first create. It is not the per-session effective-surface attestation.
 */
export interface PeerIdentityCompositionProfile {
  readonly hash: string
  readonly presetId: string
}

/** Composition-only result for unbound/cold readiness: never a verified session. */
export interface PeerIdentityCompositionOnly {
  /** Deliberately not `verified`: no session, tools, hash, or readiness is claimed. */
  readonly status: 'composition-only'
  readonly composition: PeerIdentityComposition
  /** Stable composition identity; absent only when no preset can be resolved. */
  readonly profile?: PeerIdentityCompositionProfile
}

/** Bounded MCP runtime state derived from the manager's exported status union. */
export type PeerIdentityMcpState =
  | 'connected'
  | 'connecting'
  | 'reconnecting'
  | 'closed'
  | 'waiting-credentials'
  | 'waiting-authorization'
  | 'disabled'
  | 'failed-load'
  | 'failed-cleanup'
  | 'failed-connection'
  | 'unknown'

/** One managed MCP server as management lists it, reduced to non-secret facts. */
export interface PeerIdentityConfiguredMcpServer {
  readonly name: string
  /** Whether a configured or registered entry still exists. */
  readonly configured: boolean
  /** Live connection usability; never part of the legacy identity hash. */
  readonly usable: boolean
  /** Coarse, bounded status state; raw diagnostics are dropped. */
  readonly state: PeerIdentityMcpState
}

/**
 * Observed MCP namespaces (from the effective tool set) plus the manager's
 * configured/usable view when one is mounted. Health is reported here, not in
 * the legacy identity hash.
 */
export type PeerIdentityMcpSurface = {
  /** Server namespaces advertising tools in the effective session tool set. */
  readonly observed: readonly string[]
} & (
  | { readonly status: 'available'; readonly configured: readonly PeerIdentityConfiguredMcpServer[] }
  | { readonly status: 'unavailable'; readonly reason: 'mcp-manager-absent' | 'mcp-manager-read-failed' }
)

/** One namespace revision folded into the detail settings revision. */
export interface PeerIdentitySettingsNamespace {
  readonly ns: string
  readonly revision: number
}

/**
 * Explicit scope of the detail settings revision. The native settings seam
 * exposes counters only for namespaces with live-editable fields; those
 * counters are monotonic within one host process and reset on restart.
 */
export type PeerIdentitySettingsScope =
  | { readonly kind: 'configured-override' }
  | {
    readonly kind: 'live-editable-namespaces'
    readonly namespaceCount: number
    readonly revisionScope: 'process'
    readonly resetsOnRestart: true
  }

/** Effective settings revision, never carrying values or secret slots. */
export type PeerIdentitySettingsRevision =
  | {
    readonly status: 'available'
    /** Opaque revision digest (or the configured override verbatim). */
    readonly revision: string
    readonly source: 'configured' | 'settings.describe'
    readonly namespaces: readonly PeerIdentitySettingsNamespace[]
    readonly scope: PeerIdentitySettingsScope
  }
  | {
    readonly status: 'unavailable'
    readonly reason: 'settings-absent' | 'settings-read-failed' | 'settings-namespace-absent'
  }

/** Why no verified effective session identity can be produced. */
export type PeerIdentityUnavailableReason =
  | 'no-live-session'
  | 'tools-unavailable'
  | 'tool-scope-unavailable'
  | 'tool-schema-invalid'
  | 'preset-unavailable'

/** Verified effective session detail for internal W10 consumers. */
export interface PeerIdentityVerifiedDetail {
  readonly status: 'verified'
  /** Legacy wire hash; byte-for-byte the pre-detail implementation. */
  readonly hash: string
  readonly presetId: string
  /** Legacy config digest; mount-time config only. */
  readonly configDigest: string
  /** Distinct diagnostic digest of this effective surface (may move with settings). */
  readonly effectiveSurfaceDigest: string
  /** Exact local tool names; bound before publishing. */
  readonly toolNames: readonly string[]
  readonly composition: PeerIdentityComposition
  readonly mcp: PeerIdentityMcpSurface
  readonly settings: PeerIdentitySettingsRevision
}

/** Explicit refusal rather than a guessed identity. */
export interface PeerIdentityUnavailableDetail {
  readonly status: 'unavailable'
  readonly reason: PeerIdentityUnavailableReason
}

/** Producer result: verified detail or an explicit unavailable reason. */
export type PeerIdentityDetail = PeerIdentityVerifiedDetail | PeerIdentityUnavailableDetail

/**
 * Extended service seam. The peer host reads only `describe`; central W10
 * wiring and sibling profile domains read `describeDetail` and
 * `describeComposition`.
 */
export interface PeerProfileIdentityDetailService extends PeerProfileIdentityService {
  /** Describe the typed detail for a session without fabricating collaborators. */
  describeDetail(sessionId: SessionId): PeerIdentityDetail
  /** Describe composition facts only; never mounts tools or claims a session. */
  describeComposition(): PeerIdentityCompositionOnly
}

/**
 * Narrow an optional `peerProfileIdentity` service to the detail-aware seam.
 * @param service - service read through `ctx.get('peerProfileIdentity')`.
 * @returns whether the detail and composition-only methods are available.
 */
export function providesIdentityDetail(
  service: PeerProfileIdentityService | undefined,
): service is PeerProfileIdentityDetailService {
  return service !== undefined
    && typeof (service as { describeDetail?: unknown }).describeDetail === 'function'
    && typeof (service as { describeComposition?: unknown }).describeComposition === 'function'
}

/** Wire limits for the later W10 wire. Lengths are UTF-16 code units. */
export interface PeerIdentityLimits {
  readonly maxToolNames: number
  readonly maxToolNameLength: number
  readonly maxMcpServers: number
  readonly maxServerNameLength: number
  readonly maxSettingsNamespaces: number
  readonly maxNamespaceLength: number
  readonly maxCompositionBundles: number
  readonly maxBundleNameLength: number
  readonly maxCompositionIdLength: number
  readonly maxReleaseLength: number
  readonly maxRevisionLength: number
}

/** Exact default limits for the later wire. */
export const PEER_IDENTITY_LIMITS: PeerIdentityLimits = Object.freeze({
  maxToolNames: 128,
  maxToolNameLength: 128,
  maxMcpServers: 64,
  maxServerNameLength: 64,
  maxSettingsNamespaces: 64,
  maxNamespaceLength: 96,
  maxCompositionBundles: 32,
  maxBundleNameLength: 128,
  maxCompositionIdLength: 128,
  maxReleaseLength: 64,
  maxRevisionLength: 128,
})

/** Wire composition view: bounded names only, no diagnostics. */
export type PeerIdentityWireComposition =
  | {
    readonly status: 'available'
    readonly id: string
    readonly idTruncated: boolean
    readonly release: string
    readonly bundles: readonly string[]
    readonly bundlesTruncated: boolean
  }
  | {
    readonly status: 'unavailable'
    readonly reason: 'composition-id-absent' | 'profile-context-absent'
    readonly release: string
    readonly bundles: readonly string[]
    readonly bundlesTruncated: boolean
  }

/** Wire MCP server row: bounded name plus converted state only. */
export interface PeerIdentityWireMcpServer {
  readonly name: string
  readonly configured: boolean
  readonly usable: boolean
  readonly state: PeerIdentityMcpState
}

/** Wire MCP surface: bounded observed/configured names, no raw diagnostics. */
export type PeerIdentityWireMcpSurface = {
  readonly observed: readonly string[]
  readonly observedTruncated: boolean
} & (
  | {
    readonly status: 'available'
    readonly configured: readonly PeerIdentityWireMcpServer[]
    readonly configuredTruncated: boolean
  }
  | { readonly status: 'unavailable'; readonly reason: 'mcp-manager-absent' | 'mcp-manager-read-failed' }
)

/** Wire settings metadata: revision facts and explicit scope only. */
export type PeerIdentityWireSettings =
  | {
    readonly status: 'available'
    readonly revision: string
    readonly source: 'configured' | 'settings.describe'
    readonly namespaces: readonly PeerIdentitySettingsNamespace[]
    readonly namespacesTruncated: boolean
    readonly scope: PeerIdentitySettingsScope
  }
  | {
    readonly status: 'unavailable'
    readonly reason: 'settings-absent' | 'settings-read-failed' | 'settings-namespace-absent'
  }

/** Safe view central may publish later: hashes plus bounded names only. */
export interface PeerIdentityWireView {
  readonly hash: string
  readonly presetId: string
  readonly configDigest: string
  readonly effectiveSurfaceDigest: string
  readonly composition: PeerIdentityWireComposition
  readonly toolNames: readonly string[]
  readonly toolNamesTruncated: boolean
  readonly mcp: PeerIdentityWireMcpSurface
  readonly settings: PeerIdentityWireSettings
}

/** Complete wire-prep result; unavailable details keep their explicit reason. */
export type PeerIdentityWireResult =
  | (PeerIdentityWireView & { readonly status: 'verified' })
  | { readonly status: 'unavailable'; readonly reason: PeerIdentityUnavailableReason }

/** The minimal tool schema facts identity needs. */
interface ToolSchemaLike {
  readonly name?: unknown
  readonly description?: unknown
  readonly parameters?: unknown
  readonly deferLoading?: unknown
}

/** Structural session seams read through `ctx.get` so mount order stays flexible. */
interface AgentsLike {
  get?(id: SessionId): { readonly session?: SessionLike } | undefined
}
interface SessionsLike {
  get?(id: SessionId): SessionLike | undefined
}
interface SessionLike {
  readonly header?: { readonly agentPreset?: unknown }
}
interface ToolsLike {
  schemas?(scope?: unknown): readonly ToolSchemaLike[]
}
interface McpManagerSeam {
  list(): readonly McpManagedServerView[]
}

const HARNESS_VERSION = getDshRuntimeVersion()
const MCP_TOOL_PREFIX = 'mcp__'

/** The core facts every verified identity shares. */
interface IdentityCore {
  readonly presetId: string
  readonly tools: readonly PeerIdentityToolSchema[]
}

/** Deterministic JSON with sorted object keys, so equal facts hash equally. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function normalizedTools(schemas: readonly ToolSchemaLike[]): readonly PeerIdentityToolSchema[] | undefined {
  const rows: PeerIdentityToolSchema[] = []
  for (const schema of schemas) {
    if (typeof schema.name !== 'string' || schema.name === '') return undefined
    rows.push({
      name: schema.name,
      description: schema.description,
      parameters: schema.parameters,
      ...(schema.deferLoading === true ? { deferLoading: true } : {}),
    })
  }
  rows.sort((a, b) => (a.name < b.name ? -1 : 1))
  return rows
}

/** Read the effective session facts, or the reason none can be attested. */
function readCore(ctx: Context, sessionId: SessionId, config: Config): IdentityCore | PeerIdentityUnavailableDetail {
  const agents = ctx.get('agents') as AgentsLike | undefined
  const sessions = ctx.get('sessions') as SessionsLike | undefined
  const tools = ctx.get('tools') as ToolsLike | undefined

  const agent = agents?.get?.(sessionId)
  // A persisted Session with no live Agent has no effective scoped tool
  // surface; attesting the global catalog would be an ambiguous identity.
  const session = agent?.session
  if (agent === undefined || session === undefined) {
    // Read the session registry only to keep the structural seam exercised;
    // its presence never substitutes for a live agent scope.
    void sessions?.get?.(sessionId)
    return { status: 'unavailable', reason: 'no-live-session' }
  }
  if (tools?.schemas === undefined) return { status: 'unavailable', reason: 'tools-unavailable' }

  let schemas: readonly ToolSchemaLike[]
  try {
    schemas = tools.schemas(agent)
  } catch {
    return { status: 'unavailable', reason: 'tool-scope-unavailable' }
  }
  if (!Array.isArray(schemas)) return { status: 'unavailable', reason: 'tool-scope-unavailable' }
  const normalized = normalizedTools(schemas)
  if (normalized === undefined) return { status: 'unavailable', reason: 'tool-schema-invalid' }
  if (normalized.length === 0) return { status: 'unavailable', reason: 'tool-scope-unavailable' }

  const headerPreset = session.header?.agentPreset
  const presetId = typeof headerPreset === 'string' && headerPreset !== '' ? headerPreset : config.presetId
  if (presetId === undefined || presetId === '') return { status: 'unavailable', reason: 'preset-unavailable' }

  return { presetId, tools: normalized }
}

/** Legacy summary hash: mount-time config plus the effective core facts only. */
function legacySummary(
  core: IdentityCore,
  harnessVersion: string,
  configDigest: string,
): { hash: string; toolNames: readonly string[] } {
  const hash = sha256Hex(canonicalJson({
    presetId: core.presetId,
    harnessVersion,
    tools: core.tools,
    configDigest,
  }))
  return { hash, toolNames: core.tools.map(row => row.name) }
}

/** Read the detail settings revision without values, keys, or secret slots. */
function resolveSettings(ctx: Context, config: Config): PeerIdentitySettingsRevision {
  if (config.settingsRevision !== undefined && config.settingsRevision !== '') {
    return {
      status: 'available',
      revision: config.settingsRevision,
      source: 'configured',
      namespaces: [],
      scope: { kind: 'configured-override' },
    }
  }

  const settings = ctx.get('settings') as SettingsForms | undefined
  if (settings === undefined) return { status: 'unavailable', reason: 'settings-absent' }

  try {
    const wanted = config.settingsNamespace
    let rows: readonly SettingsDescriptor[]
    if (wanted !== undefined && wanted !== '') {
      const describeNamespace = settings.describeNamespace
      const one = typeof describeNamespace === 'function'
        ? describeNamespace.call(settings, wanted, { redactSecrets: true })
        : settings.describe({ redactSecrets: true }).find(row => row.ns === wanted)
      if (one === undefined) return { status: 'unavailable', reason: 'settings-namespace-absent' }
      rows = [one]
    } else {
      rows = settings.describe({ redactSecrets: true })
    }
    if (!Array.isArray(rows)) return { status: 'unavailable', reason: 'settings-read-failed' }

    const namespaces: PeerIdentitySettingsNamespace[] = []
    for (const row of rows) {
      const ns: unknown = row.ns
      if (typeof ns !== 'string' || ns === '') return { status: 'unavailable', reason: 'settings-read-failed' }
      if (!Number.isSafeInteger(row.revision) || row.revision < 0) {
        return { status: 'unavailable', reason: 'settings-read-failed' }
      }
      namespaces.push({ ns, revision: row.revision })
    }
    namespaces.sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0))
    return {
      status: 'available',
      revision: sha256Hex(canonicalJson(namespaces)),
      source: 'settings.describe',
      namespaces,
      scope: {
        kind: 'live-editable-namespaces',
        namespaceCount: namespaces.length,
        revisionScope: 'process',
        resetsOnRestart: true,
      },
    }
  } catch {
    return { status: 'unavailable', reason: 'settings-read-failed' }
  }
}

/** Infer MCP server namespaces from documented `mcp__<serverName>__<tool>` tool names. */
function observedMcpNamespaces(toolNames: readonly string[]): readonly string[] {
  const seen = new Set<string>()
  for (const name of toolNames) {
    if (!name.startsWith(MCP_TOOL_PREFIX)) continue
    const rest = name.slice(MCP_TOOL_PREFIX.length)
    const separator = rest.indexOf('__')
    if (separator <= 0) continue
    seen.add(rest.slice(0, separator))
  }
  return [...seen].sort()
}

/** Convert the manager's exported status union; raw messages are dropped. */
function mcpStateOf(status: McpManagedServerStatus): PeerIdentityMcpState {
  switch (status.state) {
    case 'connected':
    case 'connecting':
    case 'reconnecting':
    case 'closed':
    case 'waiting-credentials':
    case 'waiting-authorization':
    case 'disabled':
      return status.state
    case 'failed':
      if (status.reason === 'load') return 'failed-load'
      if (status.reason === 'cleanup') return 'failed-cleanup'
      return 'failed-connection'
    default:
      return 'unknown'
  }
}

/** Read the MCP surface without mounting, probing, or restarting anything. */
function resolveMcp(ctx: Context, toolNames: readonly string[]): PeerIdentityMcpSurface {
  const observed = observedMcpNamespaces(toolNames)
  const manager = ctx.get('mcpManager') as McpManagerSeam | undefined
  if (manager === undefined || typeof manager.list !== 'function') {
    return { status: 'unavailable', reason: 'mcp-manager-absent', observed }
  }

  let views: readonly McpManagedServerView[]
  try {
    views = manager.list()
  } catch {
    return { status: 'unavailable', reason: 'mcp-manager-read-failed', observed }
  }
  if (!Array.isArray(views)) return { status: 'unavailable', reason: 'mcp-manager-read-failed', observed }

  const configured: PeerIdentityConfiguredMcpServer[] = views.map(view => ({
    name: view.name,
    configured: view.configured,
    usable: view.status.state === 'connected',
    state: mcpStateOf(view.status),
  }))
  configured.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return { status: 'available', configured, observed }
}

/** Read composition facts; missing launcher context stays explicit, not guessed. */
/** The preset a cold worker session would select, without reading a session. */
function resolveCompositionPresetId(ctx: Context, config: Config): string | undefined {
  if (config.presetId !== undefined && config.presetId !== '') return config.presetId
  const registry = ctx.get('agentPresets') as { readonly defaultId?: unknown } | undefined
  const defaultId = registry?.defaultId
  return typeof defaultId === 'string' && defaultId !== '' ? defaultId : undefined
}

/** Deterministic composition identity: preset + release/bundles + mount config. */
function computeCompositionProfile(input: {
  readonly presetId: string
  readonly harnessVersion: string
  readonly composition: PeerIdentityComposition
  readonly configDigest: string
}): PeerIdentityCompositionProfile {
  const composition = {
    id: input.composition.status === 'available' ? input.composition.id : null,
    release: input.composition.release,
    bundles: input.composition.bundles ?? [],
  }
  return {
    hash: sha256Hex(canonicalJson({
      presetId: input.presetId,
      harnessVersion: input.harnessVersion,
      composition,
      configDigest: input.configDigest,
    })),
    presetId: input.presetId,
  }
}

function resolveComposition(ctx: Context, config: Config): PeerIdentityComposition {
  const release = config.harnessVersion ?? HARNESS_VERSION
  const profile = ctx.get('profileContext') as ProfileContext | undefined
  const bundles = profile === undefined || !Array.isArray(profile.startedBundles)
    ? undefined
    : profile.startedBundles.filter(bundle => bundle !== '').slice().sort()
  const configured = config.compositionId
  const profileName = profile !== undefined && profile.name !== '' ? profile.name : undefined
  const id = configured !== undefined && configured !== '' ? configured : profileName
  const present = bundles === undefined || bundles.length === 0 ? {} : { bundles }
  if (id === undefined) {
    return {
      status: 'unavailable',
      reason: profile === undefined ? 'profile-context-absent' : 'composition-id-absent',
      release,
      ...present,
    }
  }
  return { status: 'available', id, release, ...present }
}

/** Diagnostic digest over the effective surface; distinct from the legacy hash. */
function computeEffectiveSurfaceDigest(input: {
  readonly hash: string
  readonly configDigest: string
  readonly presetId: string
  readonly harnessVersion: string
  readonly toolDigest: string
  readonly composition: PeerIdentityComposition
  readonly mcp: PeerIdentityMcpSurface
  readonly settings: PeerIdentitySettingsRevision
}): string {
  const composition = {
    id: input.composition.status === 'available' ? input.composition.id : null,
    release: input.composition.release,
    bundles: input.composition.bundles ?? [],
  }
  const mcp = {
    configured: input.mcp.status === 'available'
      ? input.mcp.configured.filter(row => row.configured).map(row => row.name).sort()
      : null,
    observed: input.mcp.observed,
  }
  const settings = input.settings.status === 'available'
    ? { revision: input.settings.revision, source: input.settings.source, scope: input.settings.scope }
    : { revision: null, reason: input.settings.reason }
  return sha256Hex(canonicalJson({
    hash: input.hash,
    configDigest: input.configDigest,
    presetId: input.presetId,
    harnessVersion: input.harnessVersion,
    toolDigest: input.toolDigest,
    composition,
    mcp,
    settings,
  }))
}

/** Clamp a caller-supplied limit to a non-negative safe integer. */
function boundLimit(value: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

/** Bound a name list by count and length, reporting whether anything moved. */
function boundNames(
  values: readonly string[],
  maxCount: number,
  maxLength: number,
): { readonly values: readonly string[]; readonly truncated: boolean } {
  const count = boundLimit(maxCount)
  const length = boundLimit(maxLength)
  const bounded: string[] = []
  let truncated = values.length > count
  for (const value of values.slice(0, count)) {
    if (value.length > length) {
      bounded.push(value.slice(0, length))
      truncated = true
    } else {
      bounded.push(value)
    }
  }
  return { values: bounded, truncated }
}

function truncateName(value: string, maxLength: number): string {
  const length = boundLimit(maxLength)
  return value.length > length ? value.slice(0, length) : value
}

function wireComposition(
  composition: PeerIdentityComposition,
  limits: PeerIdentityLimits,
): PeerIdentityWireComposition {
  const bundles = boundNames(composition.bundles ?? [], limits.maxCompositionBundles, limits.maxBundleNameLength)
  const release = truncateName(composition.release, limits.maxReleaseLength)
  if (composition.status === 'available') {
    const id = boundNames([composition.id], 1, limits.maxCompositionIdLength)
    return {
      status: 'available',
      id: id.values[0] ?? '',
      idTruncated: id.truncated,
      release,
      bundles: bundles.values,
      bundlesTruncated: bundles.truncated,
    }
  }
  return {
    status: 'unavailable',
    reason: composition.reason,
    release,
    bundles: bundles.values,
    bundlesTruncated: bundles.truncated,
  }
}

function wireMcp(mcp: PeerIdentityMcpSurface, limits: PeerIdentityLimits): PeerIdentityWireMcpSurface {
  const observed = boundNames(mcp.observed, limits.maxMcpServers, limits.maxServerNameLength)
  if (mcp.status === 'available') {
    const count = boundLimit(limits.maxMcpServers)
    const configured: PeerIdentityWireMcpServer[] = mcp.configured.slice(0, count).map(row => ({
      name: truncateName(row.name, limits.maxServerNameLength),
      configured: row.configured,
      usable: row.usable,
      state: row.state,
    }))
    const truncated = mcp.configured.length > count
      || mcp.configured.some(row => row.name.length > limits.maxServerNameLength)
    return {
      status: 'available',
      observed: observed.values,
      observedTruncated: observed.truncated,
      configured,
      configuredTruncated: truncated,
    }
  }
  return {
    status: 'unavailable',
    reason: mcp.reason,
    observed: observed.values,
    observedTruncated: observed.truncated,
  }
}

function wireSettings(
  settings: PeerIdentitySettingsRevision,
  limits: PeerIdentityLimits,
): PeerIdentityWireSettings {
  if (settings.status !== 'available') {
    return { status: 'unavailable', reason: settings.reason }
  }
  const count = boundLimit(limits.maxSettingsNamespaces)
  const namespaces = settings.namespaces.slice(0, count).map(row => ({
    ns: truncateName(row.ns, limits.maxNamespaceLength),
    revision: row.revision,
  }))
  const truncated = settings.namespaces.length > count
    || settings.namespaces.some(row => row.ns.length > limits.maxNamespaceLength)
  return {
    status: 'available',
    revision: truncateName(settings.revision, limits.maxRevisionLength),
    source: settings.source,
    namespaces,
    namespacesTruncated: truncated,
    scope: settings.scope,
  }
}

/**
 * Project a detail into the safe, bounded view central may publish later.
 * Raw normalized schemas, endpoints, credentials and manager diagnostics never
 * enter this view.
 * @param detail - verified or unavailable identity detail.
 * @param limits - wire bounds; defaults to {@link PEER_IDENTITY_LIMITS}.
 * @returns wire-prep result.
 */
export function toPeerIdentityWireView(
  detail: PeerIdentityDetail,
  limits: PeerIdentityLimits = PEER_IDENTITY_LIMITS,
): PeerIdentityWireResult {
  if (detail.status !== 'verified') return { status: 'unavailable', reason: detail.reason }
  const toolNames = boundNames(detail.toolNames, limits.maxToolNames, limits.maxToolNameLength)
  return {
    status: 'verified',
    hash: detail.hash,
    presetId: detail.presetId,
    configDigest: detail.configDigest,
    effectiveSurfaceDigest: detail.effectiveSurfaceDigest,
    composition: wireComposition(detail.composition, limits),
    toolNames: toolNames.values,
    toolNamesTruncated: toolNames.truncated,
    mcp: wireMcp(detail.mcp, limits),
    settings: wireSettings(detail.settings, limits),
  }
}

/**
 * Mount the read-only identity service.
 * @param ctx - profile plugin context.
 * @param config - optional preset/release/composition/revision inputs.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const harnessVersion = config.harnessVersion ?? HARNESS_VERSION
  // Legacy config digest: computed once from mounted inputs, never from live state.
  const configDigest = sha256Hex(canonicalJson({
    presetId: config.presetId ?? null,
    harnessVersion,
    settingsRevision: config.settingsRevision ?? null,
  }))

  const describe = (sessionId: SessionId): PeerProfileIdentity | undefined => {
    const core = readCore(ctx, sessionId, config)
    if (!('presetId' in core)) return undefined
    const summary = legacySummary(core, harnessVersion, configDigest)
    return {
      hash: summary.hash,
      presetId: core.presetId,
      toolNames: summary.toolNames,
      configDigest,
    }
  }

  const describeDetail = (sessionId: SessionId): PeerIdentityDetail => {
    const core = readCore(ctx, sessionId, config)
    if (!('presetId' in core)) return core
    const summary = legacySummary(core, harnessVersion, configDigest)
    const composition = resolveComposition(ctx, config)
    const mcp = resolveMcp(ctx, summary.toolNames)
    const settings = resolveSettings(ctx, config)
    const effectiveSurfaceDigest = computeEffectiveSurfaceDigest({
      hash: summary.hash,
      configDigest,
      presetId: core.presetId,
      harnessVersion,
      toolDigest: sha256Hex(canonicalJson(core.tools)),
      composition,
      mcp,
      settings,
    })
    return {
      status: 'verified',
      hash: summary.hash,
      presetId: core.presetId,
      configDigest,
      effectiveSurfaceDigest,
      toolNames: summary.toolNames,
      composition,
      mcp,
      settings,
    }
  }

  // Cold/unbound readiness: composition facts plus the stable composition
  // identity. Never reads a session, tool registry, settings, or MCP manager,
  // so it cannot claim verification.
  const describeComposition = (): PeerIdentityCompositionOnly => {
    const composition = resolveComposition(ctx, config)
    const presetId = resolveCompositionPresetId(ctx, config)
    return {
      status: 'composition-only',
      composition,
      ...(presetId === undefined
        ? {}
        : { profile: computeCompositionProfile({ presetId, harnessVersion, composition, configDigest }) }),
    }
  }

  const service: PeerProfileIdentityDetailService = { describe, describeDetail, describeComposition }
  ctx.provide('peerProfileIdentity', service)
}
