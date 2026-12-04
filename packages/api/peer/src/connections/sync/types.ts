/**
 * Selective sync wire and persisted-state types.
 *
 * Sync state lives at `$DSH_HOME/connections/sync-state.json` (atomic, 0600).
 * It records, per paired device and category, the last content hash and version
 * vector for every item, plus pins, conflicts, pending deletions, and a bounded
 * log. The file is the restart-safe source of truth; settings revisions are
 * process-local and are never persisted here.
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

/** Version vector `{deviceId: counter}`; absent devices are 0. */
export type VersionVector = Readonly<Record<string, number>>

/** Persisted metadata for one item (never the value itself). */
export interface SyncItemMeta {
  /** SHA-256 of the canonical JSON value at the last applied observation. */
  hash: string
  /** Version vector at the last applied observation. */
  vector: VersionVector
  /** Tombstone marker. */
  deleted?: boolean
  /** Epoch milliseconds of the last change. */
  updatedAt: number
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
}

/** One item crossing the wire (values omitted for keys; see `sealed`). */
export interface SyncWireItem {
  readonly id: string
  readonly hash: string
  readonly vector: VersionVector
  readonly deleted?: boolean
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
}

/** One push outcome row. */
export interface SyncPushResult {
  readonly id: string
  readonly outcome: 'applied' | 'ignored' | 'pinned' | 'conflict' | 'pending' | 'error'
  /** The receiver's vector after the call (for convergence bookkeeping). */
  readonly vector?: VersionVector
  readonly hash?: string
  /** The receiver's value when the outcome is a conflict (for the sender's conflict row). */
  readonly theirs?: SyncJson
}

/** `syncPush` response. */
export interface SyncPushValue {
  readonly category: SyncCategoryId
  readonly results: readonly SyncPushResult[]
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
  readonly at: number
}

/** One pending deletion awaiting Apply/Keep. */
export interface SyncPendingDeletion {
  readonly id: string
  readonly category: SyncCategoryId
  readonly itemId: string
  readonly deviceId: string
  readonly vector: VersionVector
  readonly at: number
}

/** One sync log row. */
export interface SyncLogEntry {
  readonly at: number
  readonly level: 'info' | 'warn' | 'error'
  readonly message: string
}

/** Persisted per-pair state. */
export interface SyncPairState {
  /** Every category is present; `off` is the default. */
  modes: Record<SyncCategoryId, SyncMode>
  /** Whether provider/search keys travel for this pair. Default false. */
  withKeys: boolean
  /** Whether standing permission grants travel for this pair. Default false. */
  withGrants?: boolean
  /** Item key (`<category>:<itemId>`) to metadata. */
  items: Record<string, SyncItemMeta>
  conflicts: SyncConflict[]
  pending: SyncPendingDeletion[]
  lastSyncAt?: number
}

/** Persisted document. */
export interface SyncStateDocument {
  readonly version: 1
  /** This device's id, captured when the file was first written. */
  deviceId: string
  /** Monotonic local counter used to bump vectors. */
  counter: number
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

/** One public status row per pair. */
export interface SyncPairStatus {
  readonly deviceId: string
  readonly name: string
  readonly modes: Record<SyncCategoryId, SyncMode>
  readonly withKeys: boolean
  readonly withGrants: boolean
  readonly pins: readonly string[]
  readonly conflicts: number
  readonly pending: number
  readonly lastSyncAt?: number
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
