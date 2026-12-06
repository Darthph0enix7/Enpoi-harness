/**
 * Connections wire types. Kept in their own subpath so Typert can export
 * every Remote boundary type from a public non-root type entry.
 * @module @deepseek-ai/dsh-connections-contract/types
 */

/** Where one listener address came from. */
export type ConnectionsAddressKind = 'loopback' | 'lan' | 'tailnet-dns' | 'tailnet-ip' | 'custom'

/** One TCP listener the Web server actually bound. */
export interface ConnectionsListener {
  /** Concrete bind literal (never a wildcard). */
  readonly host: string
  readonly port: number
  /** `http` unless the listener serves TLS. */
  readonly protocol: 'http' | 'https'
  readonly kind: 'loopback' | 'lan' | 'custom'
  /** Root URL without credentials. */
  readonly url: string
}

/** One advertised address a phone/browser or peer can use. */
export interface ConnectionsAddress {
  readonly kind: ConnectionsAddressKind
  /** Human label, e.g. `This device`, `LAN`, `Tailscale MagicDNS`, `Tailscale IP`. */
  readonly label: string
  readonly host: string
  readonly port: number
  /** Root URL without credentials. */
  readonly url: string
  /**
   * Token sign-in URL for this exact authority when the Host can mint one.
   * It carries a credential: never log, persist, or sync it.
   */
  readonly loginUrl?: string
  /** Whether the listener answers on this authority (deep link probe). */
  readonly reachable: boolean
  /** Rank in the advertised list (0 = best). */
  readonly rank: number
}

/** One read of the Tailscale CLI, as the shared probe projects it. */
export interface ConnectionsTailscale {
  readonly installed: boolean
  readonly running: boolean
  readonly loggedIn: boolean
  readonly dnsName?: string
  readonly ips: readonly string[]
  /** Whether a `tailscale serve` mapping targets this Web port. */
  readonly served: boolean
  /** Tailnet HTTPS URL when served. */
  readonly url?: string
  /** Forward target of the mapping, e.g. `http://127.0.0.1:3080`. */
  readonly target?: string
  readonly httpsPort?: number
  /** Whether the served URL answered a HEAD probe. */
  readonly reachable?: boolean
}

/** The remote switch's desired and applied state. */
export interface ConnectionsRemoteState {
  /** The persisted setting (`connections.remote.enabled`). */
  readonly enabled: boolean
  /** Whether a LAN listener is actually bound right now. */
  readonly applied: boolean
  /** True while the desired value and the bound listeners disagree. */
  readonly restartRequired: boolean
  /** True after `setRemote` until the listener matches (UI shows "restarting…"). */
  readonly restarting: boolean
}

/** The complete status record Web, TUI, CLI, and summaries read. */
export interface ConnectionsStatus {
  readonly remote: ConnectionsRemoteState
  /** Every bound listener, loopback first. */
  readonly listeners: readonly ConnectionsListener[]
  /** Concrete LAN addresses of the default-route interface(s). */
  readonly lan: { readonly addresses: readonly string[] }
  readonly tailscale: ConnectionsTailscale
  /** Reachable addresses ranked: tailnet first when served, then LAN, then loopback. */
  readonly addresses: readonly ConnectionsAddress[]
  /** Non-fatal condition the UI shows as a hint. */
  readonly warning?: 'lan-plain-http'
  /** Epoch milliseconds of the underlying probe. */
  readonly updatedAt: number
}

/**
 * The `connections` Remote namespace. Phase 2 adds `pairs.*` methods beside
 * these; existing methods never change shape.
 */
export interface ConnectionsRemote {
  /** Read the live status; the Host probes Tailscale every 30 s and on demand. */
  status(): Promise<ConnectionsStatus>
  /** Persist `connections.remote.enabled` and request a managed Host restart. */
  setRemote(enabled: boolean): Promise<ConnectionsStatus>
}

/**
 * Phase 2 placeholder shape. It is intentionally optional so Phase 1 clients
 * feature-detect `connections.pairs` and render a "coming" state when absent.
 */
export interface ConnectionsPairsContract {
  readonly devices: readonly {
    readonly id: string
    readonly name: string
    readonly endpoints: readonly string[]
    readonly lastSeen?: number
  }[]
}

// ── Symmetric pairing (Phase 2) ────────────────────────────────────────────

/** One advertised device address used for failover. */
export interface ConnectionEndpoint {
  /** Absolute HTTP(S) base URL. */
  readonly url: string
  /** Failover class: tailnet, LAN, loopback, or last-known. */
  readonly kind: 'tailnet' | 'lan' | 'loopback' | 'last-known'
}

/** The transport an outbound device-to-device call last succeeded on. */
export interface ConnectionTransport {
  /** Endpoint base URL that answered. */
  readonly url: string
  /** Failover class recorded at success time. */
  readonly kind: ConnectionEndpoint['kind']
  /** Epoch milliseconds of the successful call. */
  readonly at: number
}

/** One paired device as projected to clients; never carries secrets. */
export interface ConnectionsPairView {
  readonly deviceId: string
  readonly name: string
  readonly alias: string
  readonly fingerprint: string
  readonly endpoints: readonly ConnectionEndpoint[]
  /**
   * Epoch milliseconds of the last *verified* contact: a sealed/authenticated
   * response from this exact peer. Local activity, own heartbeats, and an
   * unauthenticated same-host ping never advance it.
   */
  readonly lastSeen?: number
  /**
   * True only when the last verified contact is under 90 s old and the last
   * probe succeeded. Online is never inferred from an advertised address.
   */
  readonly online?: boolean
  /** Why the last verified probe failed, for the device row. */
  readonly lastError?: string
  readonly reachability?: Readonly<Record<string, boolean>>
  /** Transport the last outbound call actually used; absent before any call. */
  readonly activeTransport?: ConnectionTransport
  readonly createdAt: number
  readonly rekeyedAt?: number
  /** The peer's release string (display only), when it advertised one. */
  readonly peerRelease?: string
  /** Compatibility verdict from the peer's last descriptor (assumed ok for legacy). */
  readonly compat?: ConnectionsCompatState
}

/** Pair compatibility verdict. */
export type ConnectionsCompatState = 'ok' | 'degraded' | 'incompatible'

/** One event pushed to Connections observers. */
export interface ConnectionsEvent {
  readonly type: string
  readonly deviceId?: string
  readonly requestId?: string
  /** Live sync progress payload for a `sync-progress` event. */
  readonly run?: ConnectionsSyncRunState
}

/** One join request awaiting local confirmation. */
export interface PendingJoin {
  readonly requestId: string
  readonly inviteNonce: string
  readonly deviceId: string
  readonly deviceName: string
  readonly fingerprint: string
  readonly publicKeys: { readonly x25519: string; readonly ed25519: string }
  readonly endpoints: readonly ConnectionEndpoint[]
  readonly pollToken: string
  readonly createdAt: number
  readonly expiresAt: number
  status: 'pending' | 'accepted' | 'denied' | 'expired'
  accepted?: {
    readonly deviceId: string
    readonly deviceName: string
    readonly endpoints: readonly ConnectionEndpoint[]
    readonly nonce: string
  }
}

/** Pair list and pending joins as the `connections.pairs/*` methods return them. */
export interface ConnectionsPairsView {
  readonly deviceId: string
  readonly deviceName: string
  readonly fingerprint: string
  readonly endpoints: readonly ConnectionEndpoint[]
  readonly pairs: readonly ConnectionsPairView[]
  readonly pending: readonly PendingJoin[]
}

/**
 * Phase 1's `connections` Remote namespace. Phase 2's pair methods live in
 * the separate `connections.pairs` namespace so each namespace has one Host
 * provider.
 */
export interface ConnectionsRemoteNamespace {
  status(): Promise<ConnectionsStatus>
  setRemote(enabled: boolean): Promise<ConnectionsStatus>
}

// ── Selective sync (Phase 3) ───────────────────────────────────────────────

/** Syncable category ids in this phase. */
export type ConnectionsSyncCategory =
  | 'providers'
  | 'provider-keys'
  | 'search'
  | 'groups'
  | 'catalog'
  | 'default-model'
  | 'skills'
  | 'plugins'
  | 'mcp'
  | 'roles'
  | 'councils'
  | 'presets'
  | 'tool-groups'
  | 'permissions'
  | 'settings'

/** Per-pair, per-category direction. */
export type ConnectionsSyncMode = 'off' | 'send' | 'receive' | 'both'

/** Version vector `{deviceId: counter}`. */
export type ConnectionsVersionVector = Readonly<Record<string, number>>

/** One JSON value carried in a conflict payload; constrained so it can cross a Remote boundary. */
export type ConnectionsSyncJson =
  | string
  | number
  | boolean
  | null
  | readonly ConnectionsSyncJson[]
  | { readonly [key: string]: ConnectionsSyncJson }

/** One pin row for the expandable per-category list. */
export interface ConnectionsSyncPin {
  readonly category: ConnectionsSyncCategory
  readonly itemId: string
  readonly key: string
}

/** What a sync log row records. */
export type ConnectionsSyncLogAction =
  | 'applied' | 'pushed' | 'conflict' | 'pending' | 'blocked' | 'resolved' | 'kept' | 'scan'

/** One sync log row. */
export interface ConnectionsSyncLog {
  readonly at: number
  readonly level: 'info' | 'warn' | 'error'
  readonly message: string
  readonly pairId?: string
  readonly category?: ConnectionsSyncCategory
  readonly itemId?: string
  readonly action?: ConnectionsSyncLogAction
  readonly reason?: string
  readonly transport?: string
  readonly hashBefore?: string
  readonly hashAfter?: string
}

/** Effective flow shown per category. */
export type ConnectionsSyncFlow =
  | 'send' | 'receive' | 'both' | 'off'
  | 'blocked:peer-off' | 'blocked:keys-off' | 'blocked:grants-off'
  | 'paused-incompatible'

/** Why an item could not be applied. */
export type ConnectionsSyncBlockReason =
  | 'peer-off' | 'keys-off' | 'grants-off'
  | 'missing-route' | 'missing-tool' | 'missing-plugin' | 'missing-role'
  | 'not-owned' | 'local-created' | 'deadline' | 'error'

/** Run phases reported to the UI. */
export type ConnectionsSyncRunPhase =
  | 'idle' | 'manifest' | 'pull' | 'categories' | 'apply' | 'push' | 'deletions' | 'done' | 'error' | 'cancelled'

/** Shared, live progress for one pair's run. */
export interface ConnectionsSyncRunState {
  readonly runId: string
  readonly deviceId: string
  readonly phase: ConnectionsSyncRunPhase
  readonly category?: ConnectionsSyncCategory
  readonly index: number
  readonly total: number
  readonly item?: string
  readonly applied: number
  readonly pushed: number
  readonly conflicted: number
  readonly pending: number
  readonly blocked: number
  readonly startedAt: number
  readonly updatedAt: number
  readonly deadline: number
  readonly lastError?: string
  readonly cancelling?: boolean
}

/** Per-run report returned by `sync.report`. */
export interface ConnectionsSyncRunReport {
  readonly deviceId: string
  readonly runId: string
  readonly startedAt: number
  readonly finishedAt: number
  readonly phase: ConnectionsSyncRunPhase
  readonly applied: number
  readonly pushed: number
  readonly conflicted: number
  readonly pending: number
  readonly blocked: number
  readonly transport?: string
  readonly lastError?: string
}

/** One field difference for the conflict UI. */
export interface ConnectionsSyncFieldDiff {
  readonly path: string
  readonly mine: ConnectionsSyncJson
  readonly theirs: ConnectionsSyncJson
}

/** One pair's sync matrix and counters. */
export interface ConnectionsSyncPair {
  readonly deviceId: string
  readonly name: string
  readonly modes: Record<ConnectionsSyncCategory, ConnectionsSyncMode>
  /** The peer's last-seen modes (all `off` until a manifest arrives). */
  readonly peerModes: Record<ConnectionsSyncCategory, ConnectionsSyncMode>
  /** Precomputed effective flow per category. */
  readonly effective: Record<ConnectionsSyncCategory, ConnectionsSyncFlow>
  readonly withKeys: boolean
  readonly withGrants: boolean
  readonly autoApplyDeletions: boolean
  readonly pins: readonly string[]
  readonly conflicts: number
  readonly pending: number
  readonly runState?: ConnectionsSyncRunState
  readonly lastSyncAt?: number
  /** True when every category is off and no item baseline was ever recorded. */
  readonly setupNeeded?: boolean
  /** The last (or running) one-time baseline setup for this pair. */
  readonly setup?: ConnectionsSyncSetupRun
  /** The peer's release string (display only). */
  readonly peerRelease?: string
  /** Whole-pair compatibility verdict from the last descriptor. */
  readonly compat?: ConnectionsCompatState
  /** Human reason for each category paused by incompatibility. */
  readonly categoryPause?: Partial<Record<ConnectionsSyncCategory, string>>
  /** Incoming items held instead of applied. */
  readonly quarantine?: number
}

// ── One-time baseline setup ────────────────────────────────────────────────

/** Which side becomes the baseline when sync is first turned on. */
export type ConnectionsSyncSetupStrategy = 'adopt-theirs' | 'send-mine' | 'merge'

/** State of one pair's one-time setup run. */
export interface ConnectionsSyncSetupRun {
  readonly strategy: ConnectionsSyncSetupStrategy
  readonly categories: readonly ConnectionsSyncCategory[]
  /** `running` until the synchronous baseline pass finishes. */
  readonly phase: 'running' | 'done' | 'error'
  /** The peer still has to receive the mode/baseline control message. */
  readonly peerPending: boolean
  /** Epoch milliseconds when the run started. */
  readonly startedAt: number
  readonly finishedAt?: number
  readonly applied?: number
  readonly pushed?: number
  readonly lastError?: string
}

/** `connections/sync.status` payload. */
export interface ConnectionsSyncStatus {
  readonly deviceId: string
  readonly pairs: readonly ConnectionsSyncPair[]
  readonly pins: readonly ConnectionsSyncPin[]
  readonly log: readonly ConnectionsSyncLog[]
}

/** `connections/sync.setup` response: the new matrix plus whether the peer still needs the control message. */
export interface ConnectionsSyncSetupResult {
  readonly status: ConnectionsSyncStatus
  /** The peer did not accept the mode/baseline control message yet (offline). */
  readonly peerPending: boolean
  readonly setup: ConnectionsSyncSetupRun
}

/** One open conflict. */
export interface ConnectionsSyncConflict {
  readonly id: string
  readonly category: ConnectionsSyncCategory
  readonly itemId: string
  readonly deviceId: string
  readonly mine: ConnectionsSyncJson
  readonly theirs: ConnectionsSyncJson
  readonly mineVector: ConnectionsVersionVector
  readonly theirsVector: ConnectionsVersionVector
  /** Why the conflict exists. */
  readonly reason?: 'both-edited' | 'first-contact' | 'delete-vs-edit' | 'route-missing-on-receiver'
  /** Common-ancestor hash, when known. */
  readonly baseHash?: string
  /** Bounded field-level differences of the normalized values. */
  readonly diff?: readonly ConnectionsSyncFieldDiff[]
  /** One-line human summary, e.g. `default model: kilo/a (here) vs opencode/b (device)`. */
  readonly summary?: string
  readonly at: number
}

/** One pending deletion. */
export interface ConnectionsSyncPending {
  readonly id: string
  readonly category: ConnectionsSyncCategory
  readonly itemId: string
  readonly deviceId: string
  readonly vector: ConnectionsVersionVector
  /** Why a Keep is recommended / why Apply may be limited. */
  readonly reason?: ConnectionsSyncBlockReason
  readonly at: number
}

/** The `connections.sync.*` Remote surface. */
export interface ConnectionsSyncRemote {
  status(): Promise<ConnectionsSyncStatus>
  /** One-time baseline setup for a pair; defaults to every category but provider keys. */
  setup(request: {
    pairId: string
    strategy: ConnectionsSyncSetupStrategy
    categories?: readonly ConnectionsSyncCategory[]
  }): Promise<ConnectionsSyncSetupResult>
  setMode(request: { deviceId: string; category: ConnectionsSyncCategory; mode: ConnectionsSyncMode }): Promise<ConnectionsSyncStatus>
  /** Set every category at once; keys/grants toggles are not categories and stay unchanged. */
  setModes(request: { deviceId: string; mode: ConnectionsSyncMode }): Promise<ConnectionsSyncStatus>
  setKeys(request: { deviceId: string; enabled: boolean }): Promise<ConnectionsSyncStatus>
  setGrants(request: { deviceId: string; enabled: boolean }): Promise<ConnectionsSyncStatus>
  pin(request: { category: ConnectionsSyncCategory; itemId: string }): Promise<readonly ConnectionsSyncPin[]>
  unpin(request: { category: ConnectionsSyncCategory; itemId: string }): Promise<readonly ConnectionsSyncPin[]>
  pins(): Promise<readonly ConnectionsSyncPin[]>
  conflicts(request?: { deviceId?: string }): Promise<readonly ConnectionsSyncConflict[]>
  resolve(request: { deviceId: string; id: string; choice: 'mine' | 'theirs' | 'both' }): Promise<ConnectionsSyncStatus>
  /** Undo the last incoming change applied to one item, per the activity log. */
  undo(request: { deviceId: string; category: ConnectionsSyncCategory; itemId: string }): Promise<ConnectionsSyncStatus>
  pending(request?: { deviceId?: string }): Promise<readonly ConnectionsSyncPending[]>
  applyDeletion(request: { deviceId: string; id: string }): Promise<ConnectionsSyncStatus>
  keepDeletion(request: { deviceId: string; id: string }): Promise<ConnectionsSyncStatus>
  setAutoApplyDeletions(request: { deviceId: string; enabled: boolean }): Promise<ConnectionsSyncStatus>
  cancel(request?: { deviceId?: string }): Promise<ConnectionsSyncStatus>
  pendingFor(request: { category: ConnectionsSyncCategory; itemId: string }): Promise<readonly ConnectionsSyncPending[]>
  report(request?: { deviceId?: string }): Promise<ConnectionsSyncRunReport | null>
  now(request?: { deviceId?: string }): Promise<ConnectionsSyncStatus>
  log(): Promise<readonly ConnectionsSyncLog[]>
}
