import type { ConnectionsEvent } from '@deepseek-ai/dsh-connections-contract'
import type { CompatState, SyncCompatDescriptor } from './formats.ts'

/**
 * Selective sync wire and persisted-state types.
 *
 * Sync state lives at `$DSH_HOME/connections/sync-state.json` (atomic, 0600).
 * It records, per paired device and category, the last content hash and version
 * vector for every item, the common baseline used to distinguish a first
 * contact from a real concurrent edit, pins, conflicts, pending deletions, and
 * a bounded log. The file is the restart-safe source of truth; settings
 * revisions are process-local and are never persisted here.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/sync/types
 */

/** Categories in this phase. */
export const SYNC_CATEGORIES = [
  'providers',
  'provider-keys',
  'search',
  'groups',
  'catalog',
  'default-model',
  // Phase 4 operator content.
  'skills',
  'plugins',
  'mcp',
  'roles',
  'councils',
  'presets',
  'tool-groups',
  'permissions',
  'settings',
] as const

/** One syncable category id. */
export type SyncCategoryId = typeof SYNC_CATEGORIES[number]

/** JSON value accepted on the wire for an item's content. */
export type SyncJson =
  | string
  | number
  | boolean
  | null
  | readonly SyncJson[]
  | { readonly [key: string]: SyncJson }

/** Per-pair, per-category direction. */
export type SyncMode = 'off' | 'send' | 'receive' | 'both'

/** All four modes, in toggle order. */
export const SYNC_MODES: readonly SyncMode[] = ['off', 'send', 'receive', 'both']

/**
 * The peer's side of a direction: `send` becomes `receive`, `receive` becomes
 * `send`, and the symmetric modes stay as they are. Setting a category on one
 * device mirrors this value to the paired device so the operator never has to
 * configure both sides.
 * @param mode - this device's chosen direction.
 * @returns the direction the peer should use.
 */
export function mirrorMode(mode: SyncMode): SyncMode {
  if (mode === 'send') return 'receive'
  if (mode === 'receive') return 'send'
  return mode
}

/**
 * One policy change mirrored to the paired device over the sealed
 * `/api/connections/pair/sync-policy` control route. `mode` is already the
 * peer's side (see {@link mirrorMode}); `withKeys` / `withGrants` travel only
 * when the change touches the sensitive categories.
 */
export interface SyncPolicyUpdate {
  readonly category: SyncCategoryId
  readonly mode: SyncMode
  readonly withKeys?: boolean
  readonly withGrants?: boolean
}

/** Which side becomes the baseline when sync is first turned on. */
export type SetupStrategy = 'adopt-theirs' | 'send-mine' | 'merge'

/** Valid setup strategies. */
export const SETUP_STRATEGIES: readonly SetupStrategy[] = ['adopt-theirs', 'send-mine', 'merge']

/**
 * One side's first-sync decision. `source` names the device whose settings
 * win (`null` for a symmetric merge); `decidedBy` is the device that made the
 * choice and `decidedAt` its clock. Two decisions converge with the same rule
 * as conflict resolutions: the later `decidedAt` wins, the greater device id
 * breaks a tie. Both sides compute the same winner from the same pair.
 */
export interface SetupDecision {
  readonly strategy: SetupStrategy
  /** Device whose settings win; `null` when the strategy is a symmetric merge. */
  readonly source: string | null
  /** Device that made the decision. */
  readonly decidedBy: string
  readonly decidedAt: number
  readonly categories: readonly SyncCategoryId[]
}

/** State of one pair's one-time setup run (reported in status). */
export interface SetupRun {
  readonly strategy: SetupStrategy
  readonly categories: readonly SyncCategoryId[]
  readonly phase: 'running' | 'done' | 'error'
  readonly peerPending: boolean
  readonly startedAt: number
  readonly finishedAt?: number
  readonly applied?: number
  readonly pushed?: number
  readonly lastError?: string
}

/** Version vector `{deviceId: counter}`; absent devices are 0. */
export type VersionVector = Readonly<Record<string, number>>

/** Why a conflict was opened. */
export type SyncConflictReason =
  | 'both-edited'
  | 'first-contact'
  | 'delete-vs-edit'
  | 'route-missing-on-receiver'

/** Why an item could not be applied. */
export type SyncBlockReason =
  | 'peer-off'
  | 'keys-off'
  | 'grants-off'
  | 'missing-route'
  | 'missing-tool'
  | 'missing-plugin'
  | 'missing-role'
  | 'not-owned'
  | 'local-created'
  | 'deadline'
  | 'error'

/** Effective flow shown per category. */
export type SyncFlow =
  | 'send'
  | 'receive'
  | 'both'
  | 'off'
  | 'blocked:peer-off'
  | 'blocked:keys-off'
  | 'blocked:grants-off'
  | 'paused-incompatible'

/** Persisted metadata for one item (never the value itself). */
export interface SyncItemMeta {
  /** SHA-256 of the normalized value at the last applied observation. */
  hash: string
  /** Version vector at the last applied observation. */
  vector: VersionVector
  /** Common-ancestor hash for this pair, when known. */
  baseHash?: string
  /** Common-ancestor vector for this pair, when known. */
  baseVector?: VersionVector
  /** True when the baseline was synthesized from a pre-2.6 state file. */
  legacyBaseline?: boolean
  /** Tombstone marker. */
  deleted?: boolean
  /** Epoch milliseconds of the last change of any kind. */
  updatedAt: number
  /**
   * Epoch milliseconds of the last *local user* change to this item. Used to
   * protect an edit that is still in flight from being reverted by a stale
   * incoming value. Absent means "never edited locally on this device".
   */
  editedAt?: number
  /** The local value this device replaced when it last applied an incoming change. */
  previousValue?: SyncJson
  /** Epoch milliseconds of that applied incoming change. */
  previousAt?: number
  /** Normalized hash of {@link previousValue}, for the activity Undo row. */
  previousHash?: string
  /**
   * The common-ancestor *value* for a leaf-merged category (`settings`). A hash
   * alone cannot order two sides per leaf; keeping the last agreed value lets
   * the engine apply every side's real edits without reverting a leaf the other
   * side never touched. Only persisted for categories that opt into leaf merge
   * to bound the state file.
   */
  baseValue?: SyncJson
  /**
   * The last value this pair's peer published for the item, before the current
   * observation. Used to tell a key the peer deleted from one it never knew
   * (unknown leaves introduced after the peer's release are preserved).
   */
  peerValue?: SyncJson
  /**
   * Hash of the last content the peer published. A re-publish of unchanged
   * content never wins causality, however far the peer's counter advanced.
   */
  peerHash?: string
  /** Epoch milliseconds of the peer's last published real edit, when it sent one. */
  peerEditedAt?: number
}

/** One manifest row (hashes and vectors only, never values). */
export interface SyncManifestItem {
  readonly id: string
  readonly hash: string
  readonly vector: VersionVector
  readonly deleted?: boolean
}

/** One category's manifest row. */
export interface SyncManifestCategory {
  readonly category: SyncCategoryId
  /** The sender's mode for this pair/category. */
  readonly mode: SyncMode
  readonly items: readonly SyncManifestItem[]
}

/** `syncManifest` response. */
export interface SyncManifest {
  readonly deviceId: string
  readonly categories: readonly SyncManifestCategory[]
  /** The sender's compatibility descriptor; absent on legacy peers. */
  readonly compat?: SyncCompatDescriptor
  /**
   * The sender still has to run a first-sync baseline direction. While true a
   * non-winner must not pull ordinary values from it (they may predate the
   * baseline), so an opposite/simultaneous setup cannot adopt a stale value.
   */
  readonly setupPending?: boolean
}

/** One item crossing the wire (values omitted for keys; see `sealed`). */
export interface SyncWireItem {
  readonly id: string
  readonly hash: string
  readonly vector: VersionVector
  readonly deleted?: boolean
  /** Epoch milliseconds of the device's last *user* edit to this item. */
  readonly editedAt?: number
  /** Plain JSON value; omitted for key material. */
  readonly value?: SyncJson
  /** Nested AEAD of the value under the pair key (key material only). */
  readonly sealed?: SealedValue
}

/** One nested sealed value. */
export interface SealedValue {
  readonly v: 1
  readonly nonce: string
  readonly ts: number
  readonly ciphertext: string
}

/** `syncPull` request. */
export interface SyncPullRequest {
  readonly category: SyncCategoryId
  readonly ids: readonly string[]
  /** The caller's compatibility descriptor; absent on legacy peers. */
  readonly compat?: SyncCompatDescriptor
}

/** `syncPull` response. */
export interface SyncPullValue {
  readonly category: SyncCategoryId
  readonly items: readonly SyncWireItem[]
}

/** `syncPush` request. */
export interface SyncPushRequest {
  readonly category: SyncCategoryId
  readonly items: readonly SyncWireItem[]
  /** The caller's compatibility descriptor; absent on legacy peers. */
  readonly compat?: SyncCompatDescriptor
  /**
   * One-time baseline adoption: the receiver applies every item without
   * opening a conflict and records it as the common ancestor. Only sent for an
   * operator-approved `send-mine` setup after the sealed control message.
   */
  readonly baseline?: boolean
}

/** One push outcome row. */
export interface SyncPushResult {
  readonly id: string
  readonly outcome: 'applied' | 'ignored' | 'pinned' | 'conflict' | 'pending' | 'blocked' | 'error'
  /** The receiver's vector after the call (for convergence bookkeeping). */
  readonly vector?: VersionVector
  readonly hash?: string
  /** The receiver's value when the outcome is a conflict (for the sender's conflict row). */
  readonly theirs?: SyncJson
  /** Why a blocked outcome was refused. */
  readonly reason?: SyncBlockReason
}

/** `syncPush` response. */
export interface SyncPushValue {
  readonly category: SyncCategoryId
  readonly results: readonly SyncPushResult[]
}

/** One field difference for the conflict UI. */
export interface SyncFieldDiff {
  readonly path: string
  readonly mine: SyncJson
  readonly theirs: SyncJson
}

/** One recorded conflict; nothing is overwritten while it is open. */
export interface SyncConflict {
  readonly id: string
  readonly category: SyncCategoryId
  readonly itemId: string
  readonly deviceId: string
  readonly mine: SyncJson
  readonly theirs: SyncJson
  readonly mineVector: VersionVector
  readonly theirsVector: VersionVector
  /** Why the conflict exists. */
  readonly reason?: SyncConflictReason
  /** Common-ancestor hash, when known. */
  readonly baseHash?: string
  /** Bounded field-level differences of the normalized values. */
  readonly diff?: readonly SyncFieldDiff[]
  /** One-line human summary, e.g. `default model: kilo/a (here) vs opencode/b (device)`. */
  readonly summary?: string
  readonly at: number
}

/**
 * One conflict resolution decision shared by both paired devices.
 *
 * `conflictId` is deterministic on both sides (sorted device ids + category +
 * item id + sorted value hashes), so a decision made before the peer ever saw
 * the conflict can still clear the mirror row. `vector` already dominates both
 * conflicting vectors and is bumped once, so a later ordinary edit on either
 * device syncs as a plain change.
 */
export interface SyncResolution {
  readonly conflictId: string
  readonly category: SyncCategoryId
  readonly itemId: string
  readonly hash: string
  readonly vector: VersionVector
  readonly decidedAt: number
  readonly decidedBy: string
  /** The other device of the shared decision. */
  readonly peerId: string
  /** The chosen value; omitted for sealed key material. */
  readonly value?: SyncJson
  /** Nested AEAD of the chosen value when the category carries key material. */
  readonly sealed?: SealedValue
}

/** One applied resolution retained to stop a matching conflict reopening. */
export interface SyncResolutionRecord {
  readonly conflictId: string
  readonly category: SyncCategoryId
  readonly itemId: string
  readonly hash: string
  readonly vector: VersionVector
  readonly decidedAt: number
  readonly decidedBy: string
  readonly at: number
}

/** `syncResolve` response. */
export interface SyncResolveValue {
  readonly ok: boolean
}

/** One pending deletion awaiting Apply/Keep. */
export interface SyncPendingDeletion {
  readonly id: string
  readonly category: SyncCategoryId
  readonly itemId: string
  readonly deviceId: string
  readonly vector: VersionVector
  /** Why a Keep is recommended / why Apply may be limited. */
  readonly reason?: SyncBlockReason
  readonly at: number
}

/** What a log row records. */
export type SyncLogAction = 'applied' | 'pushed' | 'conflict' | 'pending' | 'blocked' | 'resolved' | 'kept' | 'scan'

/** One sync log row. */
export interface SyncLogEntry {
  readonly at: number
  readonly level: 'info' | 'warn' | 'error'
  readonly message: string
  readonly pairId?: string
  readonly category?: SyncCategoryId
  readonly itemId?: string
  readonly action?: SyncLogAction
  /** Reason for a conflict / blocked / pending row. */
  readonly reason?: string
  /** Transport label the call used, e.g. `LAN (http://…)`. */
  readonly transport?: string
  /** Normalized hash before the change. */
  readonly hashBefore?: string
  /** Normalized hash after the change. */
  readonly hashAfter?: string
}

/** Run phases reported to the UI. */
export type SyncRunPhase =
  | 'idle' | 'manifest' | 'pull' | 'categories' | 'apply' | 'push' | 'deletions' | 'done' | 'error' | 'cancelled'

/** Shared, live progress for one pair's run. */
export interface SyncRunState {
  readonly runId: string
  readonly deviceId: string
  readonly phase: SyncRunPhase
  readonly category?: SyncCategoryId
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
  /** Per-category failure text; a failed category never leaves the run running. */
  readonly categoryErrors?: Readonly<Record<string, string>>
  /** A cancel was requested; the run stops between items. */
  readonly cancelling?: boolean
}

/** One incoming item a peer sent in a shape this build cannot apply. */
export interface SyncQuarantineEntry {
  readonly category: SyncCategoryId
  readonly itemId: string
  readonly deviceId: string
  /** Why it was held instead of applied. */
  readonly reason: string
  /** The peer's version vector for the item. */
  readonly vector: VersionVector
  /** Non-secret values are kept for inspection; key material is never stored here. */
  readonly value?: SyncJson
  readonly at: number
}

/** Persisted per-pair state. */
export interface SyncPairState {
  /** Every category is present; `off` is the default. */
  modes: Record<SyncCategoryId, SyncMode>
  /** Whether provider/search keys travel for this pair. Default false. */
  withKeys: boolean
  /** Whether standing permission grants travel for this pair. Default false. */
  withGrants?: boolean
  /** Apply peer deletions without an explicit Apply; default false. */
  autoApplyDeletions?: boolean
  /**
   * Block on a genuinely simultaneous edit (both devices changed the same item
   * to different values within the concurrency window). Default false: the last
   * edit wins and the change is recorded as an undoable activity row.
   */
  askOnSimultaneousEdits?: boolean
  /** Peer mode per category from the last manifest this device saw. */
  peerModes?: Record<SyncCategoryId, SyncMode>
  /** Epoch milliseconds of the last peer manifest. */
  peerModesAt?: number
  /** True once a one-time baseline setup completed for this pair. */
  setupComplete?: boolean
  /** Opaque generation of the pair this sync state belongs to. */
  pairGeneration?: string
  /** The winning first-sync decision shared by both sides. */
  setupDecision?: SetupDecision
  /** A sealed peer setup control message still has to be delivered. */
  setupPending?: SetupDecision & { readonly at: number }
  /**
   * Policy changes saved locally while the peer was offline, delivered on the
   * next run/reconnect. Bounded: one entry per category, latest wins.
   */
  pendingPolicy?: SyncPolicyUpdate[]
  /**
   * The peer could not accept a mirrored policy change: an older build
   * (`unsupported`, 404) or a pairing without full access (`forbidden`, 403).
   * The local change is kept; the UI explains why the peer did not follow.
   */
  peerPolicyIssue?: 'unsupported' | 'forbidden'
  /** The peer's last compatibility descriptor. */
  peerCompat?: SyncCompatDescriptor
  /** Incoming items held back instead of applied; bounded. */
  quarantine?: SyncQuarantineEntry[]
  /** Item key (`<category>:<itemId>`) to metadata. */
  items: Record<string, SyncItemMeta>
  conflicts: SyncConflict[]
  pending: SyncPendingDeletion[]
  /** Applied shared decisions keyed by the deterministic conflict id. */
  resolved?: Record<string, SyncResolutionRecord>
  /** Decisions still to deliver; retried on the next run when the peer was offline. */
  pendingResolutions?: SyncResolution[]
  lastSyncAt?: number
}

/** Persisted document. */
export interface SyncStateDocument {
  readonly version: 2
  /** This device's id, captured when the file was first written. */
  deviceId: string
  /** Monotonic local counter used to bump vectors. */
  counter: number
  /** Compare-and-swap revision; bumped on every committed write. */
  revision: number
  /** Device-local pins keyed `<category>:<itemId>`; never sent. */
  pins: Record<string, boolean>
  pairs: Record<string, SyncPairState>
  log: SyncLogEntry[]
}

/** Default mode row. */
export function defaultModes(): Record<SyncCategoryId, SyncMode> {
  return {
    providers: 'off',
    'provider-keys': 'off',
    search: 'off',
    groups: 'off',
    catalog: 'off',
    'default-model': 'off',
    skills: 'off',
    plugins: 'off',
    mcp: 'off',
    roles: 'off',
    councils: 'off',
    presets: 'off',
    'tool-groups': 'off',
    permissions: 'off',
    settings: 'off',
  }
}

/**
 * Effective flow for one category, from both sides' modes.
 *
 * A category flows when the sender set `send`/`both` and the receiver set
 * `receive`/`both`. The result is what the row shows: `send`, `receive`,
 * `both`, `off`, or a `blocked:` reason when the operator asked for flow but
 * the other side (or a toggle) prevents it.
 * @param local - this device's mode.
 * @param peer - the peer's last-seen mode.
 * @param category - the category.
 * @param withKeys - whether key material may travel.
 * @param withGrants - whether standing grants may travel.
 * @returns the effective flow label.
 */
export function effectiveFlow(
  local: SyncMode,
  peer: SyncMode,
  category: SyncCategoryId,
  withKeys = false,
  withGrants = false,
): SyncFlow {
  const outbound = (local === 'send' || local === 'both') && (peer === 'receive' || peer === 'both')
  const inbound = (local === 'receive' || local === 'both') && (peer === 'send' || peer === 'both')
  const wants = local !== 'off' || peer !== 'off'
  if (wants && category === 'provider-keys' && !withKeys) return 'blocked:keys-off'
  // `permissions` without `withGrants` still syncs the non-grant rules
  // (defaults, tools, bashPatterns, agents); the UI shows a `(rules only)`
  // note instead of blocking the whole category. `blocked:grants-off` stays in
  // the union for legacy peers/contracts but is never produced here.
  void withGrants
  if (outbound && inbound) return 'both'
  if (outbound) return 'send'
  if (inbound) return 'receive'
  if (wants && (peer === 'off' || local === 'off')) return 'blocked:peer-off'
  return 'off'
}

/** One public status row per pair. */
export interface SyncPairStatus {
  readonly deviceId: string
  readonly name: string
  readonly modes: Record<SyncCategoryId, SyncMode>
  /** The peer's last-seen modes (all `off` until a manifest arrives). */
  readonly peerModes: Record<SyncCategoryId, SyncMode>
  /** Precomputed effective flow per category. */
  readonly effective: Record<SyncCategoryId, SyncFlow>
  readonly withKeys: boolean
  readonly withGrants: boolean
  readonly autoApplyDeletions: boolean
  /** Ask the operator to review a genuinely simultaneous edit; default false. */
  readonly askOnSimultaneousEdits: boolean
  readonly pins: readonly string[]
  readonly conflicts: number
  readonly pending: number
  readonly runState?: SyncRunState
  readonly lastSyncAt?: number
  /** Every category is off and no item baseline exists yet. */
  readonly setupNeeded?: boolean
  /** Last (or running) one-time setup. */
  readonly setup?: SetupRun
  /** The peer's release string (display only), when it sent one. */
  readonly peerRelease?: string
  /** Whole-pair compatibility verdict from the last descriptor. */
  readonly compat?: CompatState
  /** Human reason for each category that is paused by incompatibility. */
  readonly categoryPause?: Partial<Record<SyncCategoryId, string>>
  /** How many incoming items are held in quarantine. */
  readonly quarantine?: number
  /** A mirrored policy change is queued for an offline peer. */
  readonly peerPending?: boolean
  /** Categories whose policy change is still queued for the peer. */
  readonly policyPending?: readonly SyncCategoryId[]
  /** Why the peer did not accept a mirrored policy change, when it refused. */
  readonly peerPolicyIssue?: 'unsupported' | 'forbidden'
}

/** Public status payload. */
export interface SyncStatusValue {
  readonly deviceId: string
  readonly pairs: readonly SyncPairStatus[]
  readonly pins: readonly SyncPinRow[]
  readonly log: readonly SyncLogEntry[]
}

/** One pinned item row for expandable UI lists. */
export interface SyncPinRow {
  readonly category: SyncCategoryId
  readonly itemId: string
  readonly key: string
}

/** Per-run report returned by `sync.report`. */
export interface SyncRunReport {
  readonly deviceId: string
  readonly runId: string
  readonly startedAt: number
  readonly finishedAt: number
  readonly phase: SyncRunPhase
  readonly applied: number
  readonly pushed: number
  readonly conflicted: number
  readonly pending: number
  readonly blocked: number
  readonly transport?: string
  readonly lastError?: string
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * One pair's sync run advanced. Forwarded to Web/TUI by
     * `@deepseek-ai/dsh-api-remotes`; the declaration also lives in that
     * assembly so both compiler faces see it.
     * @param event - the pair device id and the live run state.
     * @mode emit
     */
    'connections/sync-progress'(event: ConnectionsEvent): void
  }
}
