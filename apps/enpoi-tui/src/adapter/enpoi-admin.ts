/**
 * Host administration surface for the Enpoi TUI side panels and settings
 * screens.
 *
 * Every method here is the same owner-scoped Remote call the Web UI makes:
 * `settings/*` for the `enpoi-orchestration` document, `enpoiCapabilities/*`
 * for the live capability matrix, `enpoiRoles/list`, `skills/list`,
 * `workspaceFiles/*`, `pluginManager/*` and `updateCheck/*`. Nothing is
 * synthesised locally: a missing Host endpoint fails closed with
 * {@link HostUnavailableError} so a panel can say "not available from this
 * Host" instead of silently changing local state.
 *
 * Kept in a separate module from `host.ts` so the merge surface stays small:
 * this file owns only the admin calls, and `host.ts` keeps the session path.
 * @module enpoi/admin
 */

import { EnpoiClient, EnpoiTransportError, isRetryableEnpoiError, resolveAttach, resolveAttachSync, type EnpoiAttach } from '../agent/enpoi-client.js'
import {
  CATALOG_VISIBILITY_ARTIFACT,
  documentCatalogVisibility,
  isCatalogHidden,
  parseCatalogVisibility,
  type CatalogVisibilityDecision,
} from '../backends/shared/modelVisibility.js'

/** The shared orchestration settings namespace every Enpoi surface reads. */
export const ORCH_NAMESPACE = 'enpoi-orchestration'
/** Web theme preference namespace (`preference: light|dark|system`). */
export const THEME_NAMESPACE = 'ui-theme'
/** Dynamic model-chain artifact published by enpoi-model-chains. */
export const MODEL_CHAINS_ARTIFACT = 'modelChains.resolved'

/** A Host API this build does not have, or the Host refused. */
export class HostUnavailableError extends Error {
  readonly code = 'host-unavailable'
  constructor(message = 'not available from this Host') {
    super(message)
    this.name = 'HostUnavailableError'
  }
}

/** Whether an attach record exists (the Host URL is resolvable). */
export function attachAvailable(): boolean {
  return resolveAttachSync() !== undefined
}

/** The attach record, or undefined when no Host is configured. */
export function currentAttach(): EnpoiAttach | undefined {
  return resolveAttachSync()
}

/**
 * Call one owner-scoped Host Remote method directly. Used by the newer
 * admin modules (model fleet, providers, permission modes) that share this
 * fail-closed transport without adding a wrapper per endpoint.
 */
export async function hostRpc<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
  return await withClient(async client => await client.rpc(method, args) as T)
}

async function withClient<T>(run: (client: EnpoiClient) => Promise<T>): Promise<T> {
  const attach = await resolveAttach()
  if (attach === undefined) {
    throw new EnpoiTransportError('Enpoi Host server not reachable — start it with `dsh service start` (or set ENPOI_HOST_URL)')
  }
  let client: EnpoiClient
  try {
    client = await EnpoiClient.connect(attach)
  } catch (error) {
    if (isRetryableEnpoiError(error)) throw error
    throw new HostUnavailableError('Enpoi Host server not reachable')
  }
  try {
    return await run(client)
  } finally {
    client.dispose()
  }
}

// ── remoteConnection/* ───────────────────────────────────────────────────

/** Advertised address and browser sign-in prerequisites from the Host. */
export interface HostRemoteConnectionStatus {
  readonly url: string
  readonly availability: 'available' | 'unreachable-host' | 'untrusted-host'
  readonly loginUrlAllowed: boolean
  readonly ticket: string
  readonly pollIntervalMs: number
  /** Pending pairing requests, when the Host exposes the pairing surface. */
  readonly pairingRequests?: number
}

/**
 * Read the same owner-scoped `remoteConnection/status` the Web settings page
 * polls. QR invitations and pairing approvals stay browser-only; this is the
 * terminal front door's read-only view of the advertised deployment.
 * @returns the Host's advertised URL, availability and token-login state.
 */
export async function readRemoteConnection(): Promise<HostRemoteConnectionStatus> {
  return await hostRpc<HostRemoteConnectionStatus>('remoteConnection/status', { id: null })
}

// ── connections/* ────────────────────────────────────────────────────────

/** One listener the Web server bound (`connections/status`). */
export interface HostConnectionsListener {
  readonly host: string
  readonly port: number
  readonly protocol: 'http' | 'https'
  readonly kind: 'loopback' | 'lan' | 'custom'
  readonly url: string
}

/** One advertised address a phone/browser can use. */
export interface HostConnectionsAddress {
  readonly kind: 'loopback' | 'lan' | 'tailnet-dns' | 'tailnet-ip' | 'custom'
  readonly label: string
  readonly host: string
  readonly port: number
  readonly url: string
  readonly loginUrl?: string
  readonly reachable: boolean
  readonly rank: number
}

/** The same `connections/status` record the Web Connections page reads. */
export interface HostConnectionsStatus {
  readonly remote: {
    readonly enabled: boolean
    readonly applied: boolean
    readonly restartRequired: boolean
    readonly restarting: boolean
  }
  readonly listeners: readonly HostConnectionsListener[]
  readonly lan: { readonly addresses: readonly string[] }
  readonly tailscale: {
    readonly installed: boolean
    readonly running: boolean
    readonly loggedIn: boolean
    readonly dnsName?: string
    readonly ips: readonly string[]
    readonly served: boolean
    readonly url?: string
    readonly target?: string
    readonly httpsPort?: number
    readonly reachable?: boolean
  }
  readonly addresses: readonly HostConnectionsAddress[]
  readonly warning?: 'lan-plain-http'
  readonly updatedAt: number
}

/** Read the live Connections record. */
export async function readConnectionsStatus(): Promise<HostConnectionsStatus> {
  return await hostRpc<HostConnectionsStatus>('connections/status', {})
}

/** Flip the persisted remote switch; the Host requests a managed restart. */
export async function setConnectionsRemote(enabled: boolean): Promise<HostConnectionsStatus> {
  return await hostRpc<HostConnectionsStatus>('connections/setRemote', { enabled })
}

// ── connections.pairs/* ──────────────────────────────────────────────────

/** One advertised address of this or a paired device. */
export interface HostConnectionEndpoint {
  readonly url: string
  readonly kind: 'tailnet' | 'lan' | 'loopback' | 'last-known'
}

/** One paired device as the Host reports it (never carries a token). */
export interface HostPairedDevice {
  readonly deviceId: string
  readonly name: string
  readonly alias: string
  readonly fingerprint: string
  readonly endpoints: readonly HostConnectionEndpoint[]
  readonly lastSeen?: number
  readonly reachability?: Readonly<Record<string, boolean>>
  /** Transport the Host's last outbound call actually used. */
  readonly activeTransport?: { readonly url: string; readonly kind: HostConnectionEndpoint['kind']; readonly at: number }
  readonly createdAt: number
  /** Control scope this pair exposes to the peer's agents. */
  readonly exposure?: 'debug' | 'answer-only'
  /** Transparency debug access for this pair; default off. */
  readonly debug?: boolean
}

/** One join request awaiting local confirmation. */
export interface HostPendingPair {
  readonly requestId: string
  readonly deviceId: string
  readonly deviceName: string
  readonly fingerprint: string
  readonly endpoints: readonly HostConnectionEndpoint[]
  readonly expiresAt: number
}

/** This device plus its paired devices and pending requests. */
export interface HostConnectionsSnapshot {
  readonly deviceId: string
  readonly deviceName: string
  readonly fingerprint: string
  readonly endpoints: readonly HostConnectionEndpoint[]
  readonly pairs: readonly HostPairedDevice[]
  readonly pending: readonly HostPendingPair[]
}

/** Read identity, pairs, and pending requests from the Connections service. */
export async function readConnections(): Promise<HostConnectionsSnapshot> {
  const base = await hostRpc<Omit<HostConnectionsSnapshot, 'pending'>>('connections.pairs/list', {})
  const pending = await hostRpc<readonly HostPendingPair[]>('connections.pairs/pending', {})
  return { ...base, pending }
}

/** Create a single-use pairing code. */
export async function createPairInvite(): Promise<{ token: string; expiresAt: number }> {
  return await hostRpc<{ token: string; expiresAt: number }>('connections.pairs/invite', {})
}

/** Post a join to the invite's host. */
export async function joinWithPairCode(token: string): Promise<{ requestId: string; pollToken: string; expiresAt: number; hostName: string; hostFingerprint: string }> {
  return await hostRpc('connections.pairs/join', { token })
}

/** Ask the Host to accept one pending join. */
export async function acceptPairRequest(requestId: string): Promise<void> {
  await hostRpc('connections.pairs/accept', { requestId })
}

/** Ask the Host to deny one pending join. */
export async function denyPairRequest(requestId: string): Promise<void> {
  await hostRpc('connections.pairs/deny', { requestId })
}

/** Remove one paired device locally. */
export async function removePairedDevice(deviceId: string): Promise<void> {
  await hostRpc('connections.pairs/remove', { deviceId })
}

/** Rename one paired device's local alias. */
export async function renamePairedDevice(deviceId: string, name: string): Promise<void> {
  await hostRpc('connections.pairs/rename', { deviceId, name })
}

/** Rotate one pair's shared key. */
export async function rekeyPairedDevice(deviceId: string): Promise<void> {
  await hostRpc('connections.pairs/rekey', { deviceId })
}

/** Set one pair's agent access (`full` exposes debug, `answer-only` narrows). */
export async function setPairedDeviceAccess(deviceId: string, access: 'full' | 'answer-only'): Promise<void> {
  await hostRpc('connections.pairs/access', { deviceId, access })
}

/** Enable or disable one pair's transparency debug access. */
export async function setPairedDeviceDebug(deviceId: string, enabled: boolean): Promise<void> {
  await hostRpc('connections.pairs/debugAccess', { deviceId, enabled })
}

// ── connections/sync.* ───────────────────────────────────────────────────

/** One syncable category id. */
export type HostSyncCategory = 'providers' | 'provider-keys' | 'search' | 'groups' | 'catalog' | 'default-model'
  | 'skills' | 'plugins' | 'mcp' | 'roles' | 'councils' | 'presets' | 'tool-groups' | 'permissions' | 'settings'
/** Per-pair, per-category direction. */
export type HostSyncMode = 'off' | 'send' | 'receive' | 'both'

/** Live progress for one pair's run. */
export interface HostSyncRunState {
  readonly runId: string
  readonly deviceId: string
  readonly phase: string
  readonly category?: HostSyncCategory
  readonly index: number
  readonly total: number
  readonly applied: number
  readonly pushed: number
  readonly conflicted: number
  readonly pending: number
  readonly blocked: number
  readonly cancelling?: boolean
}

/** One pair's sync matrix and counters. */
export interface HostSyncPair {
  readonly deviceId: string
  readonly name: string
  readonly modes: Record<HostSyncCategory, HostSyncMode>
  readonly peerModes?: Record<HostSyncCategory, HostSyncMode>
  readonly effective?: Record<HostSyncCategory, string>
  readonly autoApplyDeletions?: boolean
  readonly withKeys: boolean
  readonly withGrants: boolean
  readonly pins: readonly string[]
  readonly conflicts: number
  readonly pending: number
  readonly runState?: HostSyncRunState
  readonly lastSyncAt?: number
}

/** One pinned item. */
export interface HostSyncPin {
  readonly category: HostSyncCategory
  readonly itemId: string
  readonly key: string
}

/** One sync log row. */
export interface HostSyncLog {
  readonly at: number
  readonly level: 'info' | 'warn' | 'error'
  readonly message: string
}

/** One open conflict. */
export interface HostSyncConflict {
  readonly id: string
  readonly category: HostSyncCategory
  readonly itemId: string
  readonly deviceId: string
  readonly mine: unknown
  readonly theirs: unknown
  readonly at: number
}

/** One pending deletion. */
export interface HostSyncPending {
  readonly id: string
  readonly category: HostSyncCategory
  readonly itemId: string
  readonly deviceId: string
  readonly at: number
}

/** The sync status payload plus open conflict and pending rows. */
export interface HostSyncSnapshot {
  readonly status: {
    readonly deviceId: string
    readonly pairs: readonly HostSyncPair[]
    readonly pins: readonly HostSyncPin[]
    readonly log: readonly HostSyncLog[]
  }
  readonly conflicts: readonly HostSyncConflict[]
  readonly pending: readonly HostSyncPending[]
}

/** Read the Connections sync matrix, conflicts, and pending deletions. */
export async function readConnectionsSync(): Promise<HostSyncSnapshot> {
  const [status, conflicts, pending] = await Promise.all([
    hostRpc<HostSyncSnapshot['status']>('connections/sync.status', {}),
    hostRpc<readonly HostSyncConflict[]>('connections/sync.conflicts', {}),
    hostRpc<readonly HostSyncPending[]>('connections/sync.pending', {}),
  ])
  return { status, conflicts, pending }
}

/** Cycle one pair/category direction. */
export async function setSyncMode(deviceId: string, category: HostSyncCategory, mode: HostSyncMode): Promise<void> {
  await hostRpc('connections/sync.setMode', { deviceId, category, mode })
}

/** Enable/disable key transfer for one pair. */
export async function setSyncKeys(deviceId: string, enabled: boolean): Promise<void> {
  await hostRpc('connections/sync.setKeys', { deviceId, enabled })
}

/** Enable/disable standing permission grants for one pair. */
export async function setSyncGrants(deviceId: string, enabled: boolean): Promise<void> {
  await hostRpc('connections/sync.setGrants', { deviceId, enabled })
}

/** Apply or require an explicit Apply for peer deletions. */
export async function setSyncAutoApply(deviceId: string, enabled: boolean): Promise<void> {
  await hostRpc('connections/sync.setAutoApplyDeletions', { deviceId, enabled })
}

/** Cancel a running pair sync. */
export async function cancelSyncRun(deviceId?: string): Promise<void> {
  await hostRpc('connections/sync.cancel', deviceId === undefined ? {} : { deviceId })
}

/** Pull then push now. */
export async function syncConnectionsNow(deviceId?: string): Promise<void> {
  await hostRpc('connections/sync.now', deviceId === undefined ? {} : { deviceId })
}

/** Pin one item locally. */
export async function pinSyncItem(category: HostSyncCategory, itemId: string): Promise<void> {
  await hostRpc('connections/sync.pin', { category, itemId })
}

/** Unpin one item locally. */
export async function unpinSyncItem(category: HostSyncCategory, itemId: string): Promise<void> {
  await hostRpc('connections/sync.unpin', { category, itemId })
}

/** Resolve one conflict. */
export async function resolveSyncConflict(deviceId: string, id: string, choice: 'mine' | 'theirs' | 'both'): Promise<void> {
  await hostRpc('connections/sync.resolve', { deviceId, id, choice })
}

/** Apply one pending deletion. */
export async function applySyncDeletion(deviceId: string, id: string): Promise<void> {
  await hostRpc('connections/sync.applyDeletion', { deviceId, id })
}

/** Keep one pending deletion (pins the item). */
export async function keepSyncDeletion(deviceId: string, id: string): Promise<void> {
  await hostRpc('connections/sync.keepDeletion', { deviceId, id })
}

// ── settings/* ───────────────────────────────────────────────────────────

/** One path-addressed settings edit, exactly the wire `SettingsPathOpView`. */
export type SettingsPathOp =
  | { readonly op: 'set'; readonly path: readonly (string | number)[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly (string | number)[] }

/** Structural subset of the settings namespace view. */
export interface SettingsNamespaceView {
  readonly ns?: string
  readonly revision?: number
  readonly value?: unknown
  readonly user?: unknown
  readonly base?: unknown
  readonly schema?: unknown
}

export interface SettingsDescribeValue {
  readonly writable?: boolean
  readonly hasDocument?: boolean
  readonly namespaces?: readonly SettingsNamespaceView[]
}

/** The same `settings.describe` the Web settings pages use. */
export async function describeSettings(): Promise<SettingsDescribeValue> {
  return await withClient(async client => await client.rpc('settings/describe', {}) as SettingsDescribeValue)
}

/** One namespace view, or undefined when the namespace is not registered. */
export async function describeNamespace(ns: string): Promise<SettingsNamespaceView | undefined> {
  return await withClient(async client => await client.rpc('settings/describeNamespace', { ns }) as SettingsNamespaceView | undefined)
}

/** One published derived artifact (for example `modelChains.resolved`). */
export async function describeArtifact(
  key: string,
  knownRevision?: number,
): Promise<{ revision: number; changed?: boolean; value?: unknown } | undefined> {
  return await withClient(async client => await client.rpc('settings/describeArtifact', {
    key,
    ...(knownRevision === undefined ? {} : { knownRevision }),
  }) as { revision: number; changed?: boolean; value?: unknown } | undefined)
}

/** One revision-fenced mutate, answering the namespace view after the write. */
export async function mutateSettings(
  ns: string,
  ops: readonly SettingsPathOp[],
  expectedRevision?: number,
): Promise<SettingsNamespaceView> {
  return await withClient(async client => await client.rpc('settings/mutate', {
    ns,
    ops,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  }) as SettingsNamespaceView)
}

/**
 * Revision-fenced read-modify-write against one namespace.
 *
 * Mirrors the Web writers: every attempt re-reads the live namespace, derives
 * the ops from that fresh value, and carries the read revision as
 * `expectedRevision`; a `settings/conflict` answer re-reads and retries. This
 * keeps a concurrent Web/operator write from being clobbered.
 */
export async function mutateFenced(
  ns: string,
  build: (view: SettingsNamespaceView) => readonly SettingsPathOp[],
  attempts = 4,
): Promise<SettingsNamespaceView> {
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const view = await describeNamespace(ns)
    if (view === undefined) throw new HostUnavailableError(`settings namespace "${ns}" is not available from this Host`)
    const ops = build(view)
    if (ops.length === 0) return view
    try {
      return await mutateSettings(ns, ops, view.revision)
    } catch (error) {
      lastError = error
      const message = error instanceof Error ? error.message : String(error)
      if (!/conflict/i.test(message)) throw error
    }
  }
  throw lastError instanceof Error ? lastError : new HostUnavailableError(`settings namespace "${ns}" kept changing`)
}

/** Read the `enpoi-orchestration` value object (unknown-key preserving). */
export function orchestrationValue(view: SettingsNamespaceView | undefined): Record<string, unknown> {
  const value = view?.value
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

/** One record field from a settings value; `{}` for missing/malformed. */
export function recordField(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = record[key]
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

// ── enpoiCapabilities/* ──────────────────────────────────────────────────

/** The live capability surface one session sees. */
export interface HostCapabilitiesSnapshot {
  readonly registeredTools: readonly string[]
  readonly mcpTools: readonly string[]
  readonly overrides: {
    readonly skills: Record<string, boolean>
    readonly tools: Record<string, boolean>
    readonly mcp: Record<string, boolean>
  }
  readonly mounts: readonly { readonly id: string; readonly serverName: string; readonly toolCount: number }[]
}

/** Read the live tool registry, MCP subset, session overrides and mounts. */
export async function readCapabilities(sessionId: string): Promise<HostCapabilitiesSnapshot> {
  return await withClient(async client => {
    const [registered, mcp, overrides, mounts] = await Promise.all([
      client.rpc('enpoiCapabilities/registeredTools', {}) as Promise<{ tools?: readonly string[] }>,
      client.rpc('enpoiCapabilities/mcpTools', {}) as Promise<{ tools?: readonly string[] }>,
      client.rpc('enpoiCapabilities/capabilityOverrides', { sessionId }) as Promise<{ overrides?: HostCapabilitiesSnapshot['overrides'] }>,
      client.rpc('enpoiCapabilities/mcpMounts', { sessionId }) as Promise<{ mounts?: HostCapabilitiesSnapshot['mounts'] }>,
    ])
    return {
      registeredTools: [...(registered.tools ?? [])],
      mcpTools: [...(mcp.tools ?? [])],
      overrides: overrides.overrides ?? { skills: {}, tools: {}, mcp: {} },
      mounts: [...(mounts.mounts ?? [])],
    }
  })
}

/** One session capability override (`null` resets to the profile default). */
export async function setCapabilityOverride(
  sessionId: string,
  kind: 'skills' | 'tools' | 'mcp',
  id: string,
  value: boolean | null,
): Promise<{ ok: boolean; reason: string }> {
  return await withClient(async client => await client.rpc('enpoiCapabilities/setCapabilityOverride', {
    sessionId, kind, id, value,
  }) as { ok: boolean; reason: string })
}

/** Pull one configured MCP server into one session. */
export async function mountMcp(sessionId: string, server: string): Promise<{ ok: boolean; reason: string }> {
  return await withClient(async client => await client.rpc('enpoiCapabilities/mcpMount', { sessionId, server }) as { ok: boolean; reason: string })
}

/** Release one configured MCP server from one session. */
export async function unmountMcp(sessionId: string, server: string): Promise<{ ok: boolean; reason: string }> {
  return await withClient(async client => await client.rpc('enpoiCapabilities/mcpUnmount', { sessionId, server }) as { ok: boolean; reason: string })
}

/** Remove one catalog MCP server and every policy row it owned. */
export async function removeMcpServer(id: string): Promise<{ removed: boolean; rows: number }> {
  return await withClient(async client => await client.rpc('enpoiCapabilities/removeMcpServer', { id }) as { removed: boolean; rows: number })
}

// ── enpoiRoles/list, skills/list ─────────────────────────────────────────

export interface EffectiveRoleRow {
  readonly id: string
  readonly label?: string
  readonly persona?: string
  readonly group?: string
  readonly seat: boolean
  readonly builtin: boolean
  readonly spawnable: boolean
  readonly available?: readonly string[]
}

/** The effective role registry (code defaults merged with settings). */
export async function listRoles(): Promise<readonly EffectiveRoleRow[]> {
  return await withClient(async client => {
    const value = await client.rpc('enpoiRoles/list', {}) as { roles?: readonly EffectiveRoleRow[] }
    return [...(value.roles ?? [])]
  })
}

/** One council seat declared by a council registry row (`enpoiCouncil.list`). */
export interface EffectiveCouncilSeat {
  readonly id: string
  readonly label?: string
  readonly family?: string
}

/** One registered council as the capabilities drawer and fleet page read it. */
export interface EffectiveCouncilRow {
  readonly id: string
  readonly label?: string
  readonly seats?: readonly EffectiveCouncilSeat[]
  readonly arbiters?: readonly string[]
  readonly enabled?: boolean
  readonly error?: string
}

/** The live council registry (read-only; council definitions live in settings). */
export async function listCouncils(): Promise<readonly EffectiveCouncilRow[]> {
  return await withClient(async client => {
    const value = await client.rpc('enpoiCouncil/list', {}) as { councils?: readonly EffectiveCouncilRow[] }
    return [...(value.councils ?? [])]
  })
}

export interface HostSkillRow {
  readonly name: string
  readonly description: string
  readonly path?: string
  readonly whenToUse?: string
  readonly modelInvocable?: boolean
}

/** The human-invocable skill catalog for one session. */
export async function listSkills(sessionId: string): Promise<readonly HostSkillRow[]> {
  return await withClient(async client => {
    const value = await client.rpc('skills/list', { request: { sessionId } }) as { skills?: readonly HostSkillRow[] }
    return [...(value.skills ?? [])]
  })
}

// ── workspace/list ───────────────────────────────────────────────────────

export interface HostWorkspaceRow {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
  readonly createdAt?: string
  readonly updatedAt?: string
}

export interface HostWorkspaceBaseline {
  readonly items: readonly HostWorkspaceRow[]
  readonly archivedSessionIds: readonly string[]
  readonly pinnedSessionIds: readonly string[]
}

/**
 * One-call Workspace sidebar baseline (`workspace/list`). This is the unary
 * replacement for the old `workspace/follow` one-frame read: same identity,
 * title, order and membership, with no stream to time out.
 */
export async function listWorkspaces(): Promise<HostWorkspaceBaseline> {
  return await withClient(async client => {
    const value = await client.rpc('workspace/list', {}) as {
      items?: readonly HostWorkspaceRow[]
      archivedSessionIds?: readonly string[]
      pinnedSessionIds?: readonly string[]
    }
    return {
      items: [...(value.items ?? [])],
      archivedSessionIds: [...(value.archivedSessionIds ?? [])],
      pinnedSessionIds: [...(value.pinnedSessionIds ?? [])],
    }
  })
}

// ── sidebarFiles/* ───────────────────────────────────────────────────────

export interface HostFileEntry {
  readonly name: string
  readonly type: 'file' | 'directory' | 'other'
}

export interface HostFileListing {
  readonly path: string
  readonly entries: readonly HostFileEntry[]
  readonly truncated?: boolean
}

export interface HostFileText {
  readonly content: string
  readonly sha256: string
  readonly mtimeMs: number
  readonly size: number
  readonly truncated: boolean
}

export interface HostFileStat {
  readonly ok: true
  readonly path: string
  readonly mtimeMs: number
  readonly size: number
  readonly isDir: boolean
}

/** Direct children of one session-workspace directory (`sidebarFiles/tree`). */
export async function listSidebarFiles(sessionId: string, path?: string, cwd?: string): Promise<HostFileListing> {
  return await withClient(async client => {
    const value = await client.rpc('sidebarFiles/tree', { request: {
      sessionId,
      ...(path === undefined ? {} : { path }),
      ...(cwd === undefined ? {} : { cwd }),
    } }) as { path?: string; entries?: readonly HostFileEntry[]; truncated?: boolean }
    return {
      path: value.path ?? path ?? '.',
      entries: [...(value.entries ?? [])],
      ...(value.truncated === undefined ? {} : { truncated: value.truncated }),
    }
  })
}

/** One UTF-8 text file in the workspace (`sidebarFiles/read`). */
export async function readSidebarFile(sessionId: string, path: string, cwd?: string): Promise<HostFileText> {
  return await withClient(async client => await client.rpc('sidebarFiles/read', { request: {
    sessionId,
    path,
    ...(cwd === undefined ? {} : { cwd }),
  } }) as HostFileText)
}

/** One path's metadata for the change-watch (`sidebarFiles/stat`). */
export async function statSidebarFile(sessionId: string, path: string, cwd?: string): Promise<HostFileStat> {
  return await withClient(async client => await client.rpc('sidebarFiles/stat', { request: {
    sessionId,
    path,
    ...(cwd === undefined ? {} : { cwd }),
  } }) as HostFileStat)
}

// ── pluginManager/*, updateCheck/* ───────────────────────────────────────

export interface HostPluginBundle {
  readonly name: string
  readonly title?: string
  readonly version?: string
  readonly description?: string
  readonly enabled?: boolean
  readonly active?: boolean
}

/** The running Host's plugin bundles (not the TUI's own plugin surface). */
export async function listHostBundles(): Promise<readonly HostPluginBundle[]> {
  return await withClient(async client => {
    const value = await client.rpc('pluginManager/listBundles', {}) as readonly HostPluginBundle[]
    return [...(Array.isArray(value) ? value : [])]
  })
}

/** Enable/disable one running Host bundle. */
export async function setHostBundleEnabled(name: string, enabled: boolean): Promise<unknown> {
  return await withClient(async client => await client.rpc('pluginManager/setBundleEnabled', { name, enabled }))
}

export interface HostUpdateStatus {
  readonly state?: string
  readonly current?: { readonly version?: string; readonly commit?: string; readonly channel?: string }
  readonly latest?: { readonly version?: string; readonly notes?: readonly string[] }
  readonly checkedAt?: string
  readonly error?: string
}

/** The Host's own update-check status (read-only on the fork-local page). */
export async function readUpdateStatus(): Promise<HostUpdateStatus> {
  return await withClient(async client => await client.rpc('updateCheck/status', {}) as HostUpdateStatus)
}

/** Ask the Host to check now; the screen remains read-only about apply. */
export async function checkHostUpdate(): Promise<HostUpdateStatus> {
  return await withClient(async client => await client.rpc('updateCheck/checkNow', {}) as HostUpdateStatus)
}

// ── session model chain helpers ──────────────────────────────────────────

export interface ModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly contextWindow?: number
  readonly maxTokens?: number
  /** Hidden by the Host catalogue rules / manual pins (`catalogRules.resolved`). */
  readonly hidden?: boolean
  /** The picker-facing reason the Host hid the route, when disclosed. */
  readonly hiddenReason?: string
  readonly reasoning?: {
    readonly efforts: readonly { readonly id: string; readonly name: string; readonly description?: string }[]
    readonly defaultEffort?: string
  }
}

export interface ModelCatalogGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModel[]
}

export interface ModelCatalogView {
  readonly groups: readonly ModelCatalogGroup[]
  readonly failures?: readonly { readonly id: string; readonly name: string; readonly message: string }[]
}

/** Read the Host's resolved catalogue visibility on this client. */
async function readVisibilityOnClient(client: EnpoiClient): Promise<Map<string, CatalogVisibilityDecision> | undefined> {
  try {
    const artifact = await client.rpc('settings/describeArtifact', { key: CATALOG_VISIBILITY_ARTIFACT }) as { value?: unknown } | undefined
    if (artifact?.value !== undefined) return parseCatalogVisibility(artifact.value)
  } catch { /* no artifact channel: fall through to the document */ }
  try {
    const namespace = await client.rpc('settings/describeNamespace', { ns: ORCH_NAMESPACE }) as { value?: unknown; user?: unknown } | undefined
    const legacy = documentCatalogVisibility(namespace?.value) ?? documentCatalogVisibility(namespace?.user)
    return legacy === undefined ? undefined : parseCatalogVisibility(legacy)
  } catch {
    return undefined
  }
}

/**
 * The live model catalog (providers → models), annotated with the Host's
 * resolved catalogue visibility. `hidden`/`hiddenReason` come from the same
 * `catalogRules.resolved` map the Web picker filters by; callers that list
 * selectable routes skip them, while the Models settings page may still show
 * them (with the reason) so an operator can pin one visible.
 */
export async function readModelCatalog(): Promise<ModelCatalogView> {
  return await withClient(async client => {
    const [value, visibility] = await Promise.all([
      client.rpc('session/modelCatalog', {}) as Promise<{ groups?: readonly ModelCatalogGroup[]; failures?: ModelCatalogView['failures'] }>,
      readVisibilityOnClient(client),
    ])
    return {
      groups: [...(value.groups ?? [])].map(group => ({
        ...group,
        models: [...(group.models ?? [])].map(model => {
          const hidden = isCatalogHidden(visibility, group.id, model.id)
          const reason = hidden ? visibility?.get(`${group.id}/${model.id}`)?.reason ?? undefined : undefined
          return {
            ...model,
            ...(hidden ? { hidden: true } : {}),
            ...(reason === undefined ? {} : { hiddenReason: reason }),
            ...(model.reasoning === undefined ? {} : { reasoning: {
              efforts: [...(model.reasoning.efforts ?? [])],
              ...(model.reasoning.defaultEffort === undefined ? {} : { defaultEffort: model.reasoning.defaultEffort }),
            } }),
          }
        }),
      })),
      ...(value.failures === undefined ? {} : { failures: value.failures }),
    }
  })
}

/** The read-only `toolGroups` session projection, when the Host has one. */
export async function readSessionProjections(sessionId: string): Promise<Record<string, unknown>> {
  return await withClient(async client => {
    const value = await client.rpc('session/projections', { request: { sessionId } }) as { values?: Record<string, unknown> } | null
    return value?.values ?? {}
  })
}

// ── toolGroups/list|set ──────────────────────────────────────────────────

export interface HostToolGroupRow {
  readonly id: string
  readonly label: string
  readonly purpose: string
  readonly mode: string
  readonly enabled: boolean
  readonly attached: boolean
  readonly members: readonly string[]
}

export interface HostToolGroupList {
  readonly attached: readonly string[]
  readonly groups: readonly HostToolGroupRow[]
}

/** Seat-filtered on-demand groups plus the durable attached set (`toolGroups/list`). */
export async function listToolGroups(sessionId: string): Promise<HostToolGroupList> {
  return await withClient(async client => {
    const value = await client.rpc('toolGroups/list', { request: { sessionId } }) as {
      attached?: readonly string[]
      groups?: readonly HostToolGroupRow[]
    }
    return {
      attached: [...(value.attached ?? [])],
      groups: [...(value.groups ?? [])],
    }
  })
}

/** Attach/detach groups on a live Session (`toolGroups/set`). */
export async function setToolGroups(
  sessionId: string,
  attach: readonly string[] = [],
  detach: readonly string[] = [],
): Promise<{ attached: readonly string[] }> {
  const value = await withClient(async client => await client.rpc('toolGroups/set', { request: {
    sessionId,
    ...(attach.length === 0 ? {} : { attach }),
    ...(detach.length === 0 ? {} : { detach }),
  } }) as { attached?: readonly string[] })
  return { attached: [...(value.attached ?? [])] }
}

// ── enpoiCapabilities/capabilityToggles|setCapabilityToggle ──────────────

export interface HostCapabilityToggles {
  readonly tools: Record<string, boolean>
  readonly skills: Record<string, boolean>
  readonly mcp: Record<string, boolean>
  readonly revision?: number
}

/** Global capability maps plus the settings revision (`capabilityToggles`). */
export async function readCapabilityToggles(): Promise<HostCapabilityToggles> {
  return await withClient(async client => {
    const value = await client.rpc('enpoiCapabilities/capabilityToggles', {}) as {
      capabilities?: { tools?: Record<string, boolean>; skills?: Record<string, boolean>; mcp?: Record<string, boolean> }
      revision?: number
    }
    return {
      tools: { ...(value.capabilities?.tools ?? {}) },
      skills: { ...(value.capabilities?.skills ?? {}) },
      mcp: { ...(value.capabilities?.mcp ?? {}) },
      ...(value.revision === undefined ? {} : { revision: value.revision }),
    }
  })
}

/** Revision-fenced global toggle write (`setCapabilityToggle`). */
export async function setCapabilityToggle(
  kind: 'tools' | 'skills' | 'mcp',
  id: string,
  enabled: boolean,
  expectedRevision?: number,
): Promise<{ ok: boolean; revision?: number; reason?: string }> {
  return await withClient(async client => await client.rpc('enpoiCapabilities/setCapabilityToggle', {
    kind,
    id,
    enabled,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  }) as { ok: boolean; revision?: number; reason?: string })
}

// ── enpoiWhiteboard/read ─────────────────────────────────────────────────

export interface HostWhiteboardEntry {
  readonly id: string
  readonly kind: string
  readonly text: string
  readonly pinned: boolean
  readonly version: number
  readonly scope: string
  readonly stale?: boolean
}

export interface HostWhiteboard {
  readonly ok: true
  readonly version: number
  readonly scope: string
  readonly tokens: number
  readonly budget: number
  readonly entries: readonly HostWhiteboardEntry[]
  readonly stale: readonly string[]
  readonly staleTotal: number
  readonly unknown: readonly string[]
  readonly unknownTotal: number
  readonly rendered: string
  readonly versionLine: string
}

/** The resolved read-only whiteboard for one Session (`enpoiWhiteboard/read`). */
export async function readWhiteboard(sessionId: string): Promise<HostWhiteboard> {
  return await withClient(async client => await client.rpc('enpoiWhiteboard/read', { request: { sessionId } }) as HostWhiteboard)
}

// ── session/usage ────────────────────────────────────────────────────────

export interface HostSessionUsage {
  readonly sessionId: string
  readonly usage?: {
    readonly uncachedInputTokens: number
    readonly outputTokens: number
    readonly cacheReadTokens: number
    readonly cacheWriteTokens: number
  }
  readonly cost: {
    readonly available: false
    readonly reason: string
    readonly detail: string
  }
}

/** Cumulative provider token usage; cost is explicitly unavailable (`session/usage`). */
export async function readSessionUsage(sessionId: string): Promise<HostSessionUsage> {
  return await withClient(async client => await client.rpc('session/usage', { request: { sessionId } }) as HostSessionUsage)
}

// ── sidebarFiles/write ───────────────────────────────────────────────────

export interface HostFileWriteAck {
  readonly sha256: string
  readonly mtimeMs: number
  readonly size: number
  readonly backup: string | null
}

/**
 * Owner-scoped optimistic save through the Web editor's exact `fs.write`
 * route (`sidebarFiles/write`). `expectedSha` fences the write against a file
 * that changed on disk; `null` makes it create-only; `force` overwrites with a
 * content-addressed backup. The Host owns containment.
 */
export async function writeSidebarFile(
  sessionId: string,
  path: string,
  content: string,
  expectedSha: string | null | undefined,
  force: boolean | undefined,
  cwd?: string,
): Promise<HostFileWriteAck> {
  return await withClient(async client => await client.rpc('sidebarFiles/write', { request: {
    sessionId,
    path,
    content,
    ...(expectedSha === undefined ? {} : { expectedSha }),
    ...(force === undefined ? {} : { force }),
    ...(cwd === undefined ? {} : { cwd }),
  } }) as HostFileWriteAck)
}

// ── live debug (session/digest, requestSnapshot, diagnostics/*) ───────────

export interface HostDebugTurnTerminal {
  readonly turn: number
  readonly reason: string
  readonly at: number
  readonly error?: { readonly code: string; readonly message: string }
}

export interface HostDebugPendingAsk {
  readonly kind: 'approval' | 'question'
  readonly askId: string
  readonly toolName?: string
  readonly reason?: string
  readonly since: number
  readonly questions?: readonly {
    readonly id: string
    readonly question: string
    readonly options?: readonly { readonly label: string; readonly description?: string }[]
  }[]
}

export interface HostDebugFailure {
  readonly seq: number
  readonly provider: string
  readonly model: string
  readonly code: string
  readonly message: string
  readonly link?: number
  readonly identity?: string
  readonly next?: { readonly provider: string; readonly model: string }
}

export interface HostDebugDigest {
  readonly sessionId: string
  readonly state: {
    readonly latch: string
    readonly since: number
    readonly source: string
    readonly activeDescendants: number
    readonly descendantsExact: boolean
    readonly lastTurnEnd?: HostDebugTurnTerminal
    readonly lastParticipantAction?: { readonly action: string; readonly actor: unknown; readonly at: number }
  }
  readonly model?: { readonly provider: string; readonly model: string; readonly chain?: string }
  readonly recentFailures?: readonly HostDebugFailure[]
  readonly recentToolCalls: readonly {
    readonly tool: string
    readonly status: string
    readonly argumentPreview?: string
    readonly resultPreview?: string
    readonly error?: { readonly name: string; readonly code: string; readonly reason?: string }
  }[]
  readonly injectionIndex: readonly { readonly kind: string; readonly label?: string; readonly chars: number; readonly seq: number }[]
  readonly subagentTree: readonly {
    readonly childSessionId: string
    readonly mode: string
    readonly quiet: boolean
    readonly status: string
    readonly queryPreview?: string
  }[]
  readonly pendingInteractions: readonly HostDebugPendingAsk[]
}

export interface HostDebugSnapshot {
  readonly capturedAt: number
  readonly sessionId: string
  readonly provider: string
  readonly model: string
  readonly system: { readonly chars: number; readonly sha256: string } | null
  readonly tools: readonly string[]
  readonly messages: readonly { readonly role: string; readonly chars: number }[]
  readonly bodiesIncluded: boolean
}

export interface HostDebugIncident {
  readonly at: number
  readonly severity: string
  readonly source: string
  readonly kind: string
  readonly code: string
  readonly message: string
  readonly sessionId?: string
}

export interface HostDebugIncidentList {
  readonly generatedAt: number
  readonly items: readonly HostDebugIncident[]
}

export interface HostDebugHealth {
  readonly status: 'ok' | 'degraded'
  readonly generatedAt: number
  readonly degraded: readonly { readonly subsystem: string; readonly reason?: string; readonly lastAt?: number }[]
  readonly topPatterns: readonly { readonly code: string; readonly kind?: string; readonly count?: number; readonly lastAt?: number }[]
  readonly counts: { readonly incidents: number; readonly patterns: number; readonly muted: number }
  readonly storePath: string
}

/** One attached Session's bounded debug digest (`session/digest`). */
export async function readSessionDigest(sessionId: string, recentTools = 12): Promise<HostDebugDigest> {
  return await withClient(async client => await client.rpc('session/digest', {
    request: { sessionId, recentTools },
  }) as HostDebugDigest)
}

/** One Session's request summary without captured bodies (`session/requestSnapshot`). */
export async function readRequestSnapshot(sessionId: string): Promise<HostDebugSnapshot> {
  return await withClient(async client => await client.rpc('session/requestSnapshot', {
    request: { sessionId },
  }) as HostDebugSnapshot)
}

/** Recent diagnostics incidents (`diagnostics/list`). */
export async function readDiagnosticsIncidents(limit = 12): Promise<HostDebugIncidentList> {
  return await withClient(async client => await client.rpc('diagnostics/list', {
    request: { limit },
  }) as HostDebugIncidentList)
}

/** Compact health fold (`diagnostics/systemHealth`). */
export async function readDiagnosticsHealth(): Promise<HostDebugHealth> {
  return await withClient(async client => await client.rpc('diagnostics/systemHealth', {}) as HostDebugHealth)
}
