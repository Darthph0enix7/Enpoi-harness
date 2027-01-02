/**
 * Persisted sync state at `$DSH_HOME/connections/sync-state.json`.
 *
 * Mutations are **optimistic**: the read-modify-write function runs *outside*
 * the cross-process lock (a merge legitimately calls `settings.mutate`, which
 * used to hold this lock for seconds and stall every other caller), then a
 * short locked commit compares a `revision` and retries the whole function if
 * another writer got there first. A crash mid-commit still leaves the previous
 * document intact via atomic rename.
 *
 * The loader upgrades a pre-2.6 (`version: 1`) document in place: legacy items
 * get a synthesized baseline and every legacy conflict is re-evaluated against
 * the normalized values, so conflicts that were only device-local noise
 * (`pool`, model order, equivalent routes) disappear on first load instead of
 * asking the operator to resolve them again.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/sync/state
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { FileLockError, withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type {
  SyncCategoryId,
  SyncConflict,
  SyncItemMeta,
  SyncLogEntry,
  SyncMode,
  SyncPairState,
  SyncPolicyUpdate,
  SyncResolution,
  SyncResolutionRecord,
  SyncStateDocument,
  SetupDecision,
} from './types.ts'
import { defaultModes, SYNC_CATEGORIES } from './types.ts'
import { normalizeCompatDescriptor } from './formats.ts'
import { hashValue } from './vector.ts'
import { fieldDiff } from './normalize.ts'

/** Bounded log retention. */
export const SYNC_LOG_LIMIT = 50

/** How many CAS retries a single logical mutation attempts before giving up. */
const COMMIT_RETRIES = 12

/**
 * A sync commit is a short read-compare-rename; state writes from several
 * callers still queue behind one another, so a contender waits well past the
 * package default instead of failing a run on transient contention.
 */
const STATE_LOCK_WAIT_MS = 10_000

/** Normalizer injected by the engine so migration can compare portable shapes. */
export type StateNormalizer = (category: SyncCategoryId, value: unknown) => unknown

/** Default state path inside a connections directory. */
export function syncStatePath(connectionsDir: string): string {
  return join(connectionsDir, 'sync-state.json')
}

/** Empty pair state. */
export function emptyPairState(): SyncPairState {
  return {
    modes: defaultModes(), withKeys: false, withGrants: false, autoApplyDeletions: false,
    askOnSimultaneousEdits: false,
    items: {}, conflicts: [], pending: [],
  }
}

function normalizeModes(value: unknown): Record<SyncCategoryId, SyncPairState['modes'][SyncCategoryId]> {
  const modes = defaultModes()
  if (value !== null && typeof value === 'object') {
    for (const category of SYNC_CATEGORIES) {
      const mode = (value as Record<string, unknown>)[category]
      if (mode === 'off' || mode === 'send' || mode === 'receive' || mode === 'both') modes[category] = mode
    }
  }
  return modes
}

function normalizeItem(meta: unknown, legacy: boolean, settings = false): SyncItemMeta | undefined {
  if (meta === null || typeof meta !== 'object') return undefined
  const record = meta as Record<string, unknown>
  if (typeof record.hash !== 'string' || record.vector === null || typeof record.vector !== 'object') return undefined
  const item: SyncItemMeta = {
    hash: record.hash,
    vector: record.vector as SyncItemMeta['vector'],
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
  }
  if (record.deleted === true) item.deleted = true
  if (typeof record.editedAt === 'number') item.editedAt = record.editedAt
  if (record.previousValue !== undefined) item.previousValue = record.previousValue as NonNullable<SyncItemMeta['previousValue']>
  if (typeof record.previousAt === 'number') item.previousAt = record.previousAt
  if (typeof record.previousHash === 'string') item.previousHash = record.previousHash
  if (typeof record.baseHash === 'string') item.baseHash = record.baseHash
  if (record.baseVector !== null && typeof record.baseVector === 'object') item.baseVector = record.baseVector as SyncItemMeta['vector']
  if (record.legacyBaseline === true) item.legacyBaseline = true
  if (record.baseValue !== undefined) item.baseValue = record.baseValue as NonNullable<SyncItemMeta['baseValue']>
  if (record.peerValue !== undefined) item.peerValue = record.peerValue as NonNullable<SyncItemMeta['peerValue']>
  if (typeof record.peerHash === 'string') item.peerHash = record.peerHash
  if (typeof record.peerEditedAt === 'number') item.peerEditedAt = record.peerEditedAt
  if (legacy && item.baseHash === undefined) {
    // Synthesize a common ancestor from the last observation. A first contact
    // that differs then surfaces as `first-contact`, never `both-edited`.
    item.baseHash = item.hash
    item.baseVector = item.vector
    item.legacyBaseline = true
  }
  if (settings && item.peerHash === undefined) {
    // W70's unchanged-republish guard needs the last content the peer
    // published. A legacy settings item never recorded it; the synthesized
    // base (or the last agreed hash) is the best truthful answer available.
    const inherited = item.baseHash ?? item.hash
    if (typeof inherited === 'string') item.peerHash = inherited
  }
  return item
}

function normalizeConflict(value: unknown): SyncConflict | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || typeof record.category !== 'string' || typeof record.itemId !== 'string'
    || typeof record.deviceId !== 'string') return undefined
  return {
    id: record.id,
    category: record.category as SyncCategoryId,
    itemId: record.itemId,
    deviceId: record.deviceId,
    mine: record.mine as SyncConflict['mine'],
    theirs: record.theirs as SyncConflict['theirs'],
    mineVector: (record.mineVector ?? {}) as SyncConflict['mineVector'],
    theirsVector: (record.theirsVector ?? {}) as SyncConflict['theirsVector'],
    ...typeof record.reason === 'string' ? { reason: record.reason as NonNullable<SyncConflict['reason']> } : {},
    ...typeof record.baseHash === 'string' ? { baseHash: record.baseHash } : {},
    ...Array.isArray(record.diff) ? { diff: record.diff as NonNullable<SyncConflict['diff']> } : {},
    ...typeof record.summary === 'string' ? { summary: record.summary } : {},
    at: typeof record.at === 'number' ? record.at : 0,
  }
}

function isVector(value: unknown): value is Record<string, number> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  return Object.values(value as Record<string, unknown>).every(entry => typeof entry === 'number' && Number.isFinite(entry))
}

function normalizeResolutionRecord(value: unknown): SyncResolutionRecord | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (typeof record.conflictId !== 'string' || typeof record.category !== 'string' || typeof record.itemId !== 'string'
    || typeof record.hash !== 'string' || typeof record.decidedBy !== 'string' || !isVector(record.vector)) return undefined
  return {
    conflictId: record.conflictId,
    category: record.category as SyncCategoryId,
    itemId: record.itemId,
    hash: record.hash,
    vector: record.vector,
    decidedAt: typeof record.decidedAt === 'number' ? record.decidedAt : 0,
    decidedBy: record.decidedBy,
    at: typeof record.at === 'number' ? record.at : 0,
  }
}

function normalizeResolution(value: unknown): SyncResolution | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (typeof record.conflictId !== 'string' || typeof record.category !== 'string' || typeof record.itemId !== 'string'
    || typeof record.hash !== 'string' || typeof record.decidedBy !== 'string'
    || typeof record.peerId !== 'string' || !isVector(record.vector)) return undefined
  return {
    conflictId: record.conflictId,
    category: record.category as SyncCategoryId,
    itemId: record.itemId,
    hash: record.hash,
    vector: record.vector,
    decidedAt: typeof record.decidedAt === 'number' ? record.decidedAt : 0,
    decidedBy: record.decidedBy,
    peerId: record.peerId,
    ...record.value === undefined ? {} : { value: record.value as NonNullable<SyncResolution['value']> },
    ...record.sealed !== null && typeof record.sealed === 'object'
      ? { sealed: record.sealed as NonNullable<SyncResolution['sealed']> }
      : {},
  }
}

function normalizePair(value: unknown, legacy: boolean, normalize: StateNormalizer | undefined): SyncPairState {
  const base = emptyPairState()
  if (value === null || typeof value !== 'object') return base
  const record = value as Record<string, unknown>
  const items: Record<string, SyncItemMeta> = {}
  if (record.items !== null && typeof record.items === 'object' && !Array.isArray(record.items)) {
    for (const [key, entry] of Object.entries(record.items as Record<string, unknown>)) {
      const normalized = normalizeItem(entry, legacy, key.startsWith('settings:'))
      if (normalized !== undefined) items[key] = normalized
    }
  }
  const conflicts: SyncConflict[] = []
  if (Array.isArray(record.conflicts)) {
    for (const entry of record.conflicts) {
      const conflict = normalizeConflict(entry)
      if (conflict === undefined) continue
      if (legacy) {
        // Re-evaluate the legacy pair using the portable projection. A pair
        // that normalizes equal was never a real difference (`kilo` with a
        // different `pool`/model order); a genuine pair is retagged so the UI
        // offers adopt/keep rather than "both edited".
        const mineHash = hashValue(normalize === undefined ? conflict.mine : normalize(conflict.category, conflict.mine))
        const theirsHash = hashValue(normalize === undefined ? conflict.theirs : normalize(conflict.category, conflict.theirs))
        if (mineHash === theirsHash) continue
        conflicts.push({
          ...conflict,
          reason: 'first-contact',
          ...normalize === undefined ? {} : {
            diff: fieldDiff(
              normalize(conflict.category, conflict.mine),
              normalize(conflict.category, conflict.theirs),
            ),
          },
        })
        continue
      }
      conflicts.push(conflict)
    }
  }
  const pending = Array.isArray(record.pending) ? (record.pending as SyncPairState['pending']) : []
  const setupPending = normalizeSetupPending(record.setupPending)
  const setupDecision = normalizeSetupDecision(record.setupDecision)
  const peerCompat = normalizeCompatDescriptor(record.peerCompat)
  const quarantine = Array.isArray(record.quarantine)
    ? (record.quarantine as SyncPairState['quarantine'])
    : undefined
  const resolved: Record<string, SyncResolutionRecord> = {}
  if (record.resolved !== null && typeof record.resolved === 'object' && !Array.isArray(record.resolved)) {
    for (const [id, entry] of Object.entries(record.resolved as Record<string, unknown>)) {
      const normalized = normalizeResolutionRecord(entry)
      if (normalized !== undefined) resolved[id] = normalized
    }
  }
  const pendingResolutions = Array.isArray(record.pendingResolutions)
    ? record.pendingResolutions.map(normalizeResolution).filter((entry): entry is SyncResolution => entry !== undefined).slice(-200)
    : []
  const pendingPolicy = normalizePendingPolicy(record.pendingPolicy)
  const peerPolicyIssue = record.peerPolicyIssue === 'unsupported' || record.peerPolicyIssue === 'forbidden'
    ? record.peerPolicyIssue
    : undefined
  return {
    modes: normalizeModes(record.modes),
    withKeys: record.withKeys === true,
    withGrants: record.withGrants === true,
    autoApplyDeletions: record.autoApplyDeletions === true,
    ...record.askOnSimultaneousEdits === true ? { askOnSimultaneousEdits: true } : {},
    ...record.peerModes !== null && typeof record.peerModes === 'object'
      ? { peerModes: normalizeModes(record.peerModes) }
      : {},
    ...typeof record.peerModesAt === 'number' ? { peerModesAt: record.peerModesAt } : {},
    ...record.setupComplete === true ? { setupComplete: true } : {},
    ...typeof record.pairGeneration === 'string' ? { pairGeneration: record.pairGeneration } : {},
    ...peerCompat === undefined ? {} : { peerCompat },
    ...quarantine === undefined ? {} : { quarantine: quarantine.slice(-100) },
    ...setupPending === undefined ? {} : { setupPending },
    ...setupDecision === undefined ? {} : { setupDecision },
    ...pendingPolicy.length === 0 ? {} : { pendingPolicy },
    ...peerPolicyIssue === undefined ? {} : { peerPolicyIssue },
    items,
    conflicts,
    pending,
    ...Object.keys(resolved).length === 0 ? {} : { resolved },
    ...pendingResolutions.length === 0 ? {} : { pendingResolutions },
    ...record.lastSyncAt === undefined ? {} : { lastSyncAt: Number(record.lastSyncAt) },
  }
}

/** Normalize the queued policy changes; one entry per category, latest wins. */
function normalizePendingPolicy(value: unknown): SyncPolicyUpdate[] {
  if (!Array.isArray(value)) return []
  const byCategory = new Map<SyncCategoryId, SyncPolicyUpdate>()
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const category = record.category
    const mode = record.mode
    if (typeof category !== 'string' || !SYNC_CATEGORIES.includes(category as SyncCategoryId)) continue
    if (mode !== 'off' && mode !== 'send' && mode !== 'receive' && mode !== 'both') continue
    byCategory.set(category as SyncCategoryId, {
      category: category as SyncCategoryId,
      mode: mode as SyncMode,
      ...typeof record.withKeys === 'boolean' ? { withKeys: record.withKeys } : {},
      ...typeof record.withGrants === 'boolean' ? { withGrants: record.withGrants } : {},
    })
  }
  return [...byCategory.values()]
}

function isSetupPending(value: unknown): value is NonNullable<SyncPairState['setupPending']> {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (record.strategy === 'adopt-theirs' || record.strategy === 'send-mine' || record.strategy === 'merge')
    && Array.isArray(record.categories)
}

function normalizeSetupDecision(value: unknown): SetupDecision | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (record.strategy !== 'adopt-theirs' && record.strategy !== 'send-mine' && record.strategy !== 'merge') return undefined
  return {
    strategy: record.strategy,
    source: typeof record.source === 'string' ? record.source : null,
    decidedBy: typeof record.decidedBy === 'string' ? record.decidedBy : '',
    decidedAt: typeof record.decidedAt === 'number' ? record.decidedAt : 0,
    categories: Array.isArray(record.categories)
      ? record.categories.filter((entry): entry is SyncCategoryId => typeof entry === 'string')
      : [],
  }
}

/** Normalize a persisted queued setup, upgrading the pre-2.8 shape without a decision. */
function normalizeSetupPending(value: unknown): (SetupDecision & { at: number }) | undefined {
  if (!isSetupPending(value)) return undefined
  const record = value as unknown as Record<string, unknown>
  const decision = normalizeSetupDecision(value) ?? {
    strategy: record.strategy as SetupDecision['strategy'],
    source: null,
    decidedBy: '',
    decidedAt: typeof record.at === 'number' ? record.at : 0,
    categories: [],
  }
  return { ...decision, at: typeof record.at === 'number' ? record.at : decision.decidedAt }
}

function normalize(document: unknown, deviceId: string, normalizeValue: StateNormalizer | undefined): SyncStateDocument {
  const base: SyncStateDocument = { version: 2, deviceId, counter: 0, revision: 0, pins: {}, pairs: {}, log: [] }
  if (document === null || typeof document !== 'object') return base
  const record = document as Record<string, unknown>
  const legacy = record.version !== 2
  const pairs: Record<string, SyncPairState> = {}
  if (record.pairs !== null && typeof record.pairs === 'object' && !Array.isArray(record.pairs)) {
    for (const [device, value] of Object.entries(record.pairs as Record<string, unknown>)) {
      pairs[device] = normalizePair(value, legacy, normalizeValue)
    }
  }
  const pins: Record<string, boolean> = {}
  if (record.pins !== null && typeof record.pins === 'object' && !Array.isArray(record.pins)) {
    for (const [key, value] of Object.entries(record.pins as Record<string, unknown>)) {
      if (value === true) pins[key] = true
    }
  }
  let counter = typeof record.counter === 'number' && Number.isSafeInteger(record.counter) ? record.counter : 0
  for (const [peerId, pair] of Object.entries(pairs)) {
    counter = healPairConflicts(pair, deviceId, peerId, normalizeValue, counter)
  }
  return {
    version: 2,
    deviceId,
    counter,
    revision: typeof record.revision === 'number' && Number.isSafeInteger(record.revision) ? record.revision : 0,
    pins,
    pairs,
    log: Array.isArray(record.log) ? (record.log as SyncLogEntry[]).slice(-SYNC_LOG_LIMIT) : [],
  }
}

/**
 * Deterministic shared conflict id, identical to the engine's helper.
 * @param self - this device's id.
 * @param peer - the paired device's id.
 * @param category - sync category.
 * @param itemId - item id.
 * @param left - one normalized value hash.
 * @param right - the other normalized value hash.
 * @returns the shared id.
 */
function sharedConflictKey(
  self: string,
  peer: string,
  category: SyncCategoryId,
  itemId: string,
  left: string,
  right: string,
): string {
  const devices = [self, peer].sort()
  const hashes = [left, right].sort()
  return `${devices[0]}|${devices[1]}|${category}|${itemId}|${hashes[0]}|${hashes[1]}`
}

/** One normalized conflict row before deduplication. */
interface HealRow {
  readonly conflict: SyncConflict
  readonly mineHash: string
  readonly theirsHash: string
}

/**
 * Repair the conflict list on load.
 *
 * Two jobs:
 * 1. **One row per item.** Persisted state can accumulate a legacy id
 *    (`<device>:<category>:<item>`) beside the newer shared id for the same
 *    item, and a stale row from an older value beside the current one. Keep
 *    the row that matches the current local hash (newest as tie-break), rewrite
 *    a legacy id to the shared id, and drop the rest.
 * 2. **Settle what the three-way read can settle.** A conflict is genuine only
 *    when both sides moved away from the common base and differ. A first
 *    contact whose two values now normalize equal is no longer a difference;
 *    a row where either side equals the base is the latest ordinary edit. Both
 *    devices read the same base, so both drop their mirror row without a
 *    round-trip.
 * @param pair - the pair state being normalized.
 * @param self - this device's id (used for the shared id and a dominance bump).
 * @param peer - the paired device's id.
 * @param normalize - portable projection for value comparison.
 * @param counter - this document's global vector counter.
 * @returns the counter after any dominance bump.
 */
function healPairConflicts(
  pair: SyncPairState,
  self: string,
  peer: string,
  normalize: StateNormalizer | undefined,
  counter: number,
): number {
  if (pair.conflicts.length === 0) return counter
  const project = (category: SyncCategoryId, value: unknown): unknown =>
    normalize === undefined ? value : normalize(category, value)
  const rows: HealRow[] = pair.conflicts.map(conflict => ({
    conflict,
    mineHash: hashValue(project(conflict.category, conflict.mine)),
    theirsHash: hashValue(project(conflict.category, conflict.theirs)),
  }))
  const groups = new Map<string, HealRow[]>()
  for (const row of rows) {
    const key = `${row.conflict.category}\u0000${row.conflict.itemId}`
    const bucket = groups.get(key)
    if (bucket === undefined) groups.set(key, [row])
    else bucket.push(row)
  }
  const remaining: SyncConflict[] = []
  for (const bucket of groups.values()) {
    const first = bucket[0] as HealRow
    const item = pair.items[`${first.conflict.category}:${first.conflict.itemId}`]
    // Prefer a row whose local value is the item's current value; otherwise
    // fall back to the newest observation. Then keep exactly one.
    const matching = item === undefined ? [] : bucket.filter(row => row.mineHash === item.hash)
    const candidates = matching.length > 0 ? matching : bucket
    const chosen = candidates.reduce((newest, row) => row.conflict.at > newest.conflict.at ? row : newest)
    const conflict = chosen.conflict
    // Values that normalize equal were never a real difference.
    if (chosen.mineHash === chosen.theirsHash) continue
    const id = sharedConflictKey(self, peer, conflict.category, conflict.itemId, chosen.mineHash, chosen.theirsHash)
    const migrated: SyncConflict = conflict.id === id ? conflict : { ...conflict, id }
    // First contact stays a setup decision, but a stale duplicate is gone and a
    // value that converged is not asked about again. A legacy baseline is
    // synthetic, so it cannot be settled from the base.
    if (conflict.reason === 'first-contact' || item?.legacyBaseline === true) {
      remaining.push(migrated)
      continue
    }
    const base = conflict.baseHash ?? item?.baseHash
    if (base === undefined) { remaining.push(migrated); continue }
    const localAtBase = chosen.mineHash === base || (item !== undefined && item.hash === base)
    if (localAtBase) {
      // This side is still at the common base: the peer's value wins. The next
      // pull applies it (the item no longer has a conflict blocking it).
      continue
    }
    if (chosen.theirsHash === base) {
      // The peer is still at the common base: this side's edit wins. Make the
      // observation dominate so the next push carries it instead of waiting.
      if (item !== undefined) {
        counter += 1
        item.vector = { ...item.vector, [self]: counter }
      }
      continue
    }
    remaining.push(migrated)
  }
  pair.conflicts = remaining
  return counter
}

/** Filesystem-backed sync state. */
export class SyncStateStore {
  readonly path: string
  private readonly deviceId: () => string
  private readonly onMalformed: (message: string) => void
  private readonly normalizeValue: StateNormalizer | undefined

  /**
   * @param connectionsDir - connections state directory.
   * @param deviceId - this device's id (resolved lazily so an identity created later works).
   * @param onMalformed - sink for a malformed-document warning.
   * @param normalizeValue - portable projection used to migrate legacy conflicts.
   */
  constructor(
    connectionsDir: string,
    deviceId: () => string,
    onMalformed: (message: string) => void = () => {},
    normalizeValue?: StateNormalizer,
  ) {
    this.path = syncStatePath(connectionsDir)
    this.deviceId = deviceId
    this.onMalformed = onMalformed
    this.normalizeValue = normalizeValue
  }

  /**
   * Upgrade a legacy document on disk to the current W70 settings shape
   * (document version 2 plus a peerHash on every settings item), backing up the
   * original bytes first. Idempotent: a document already in the current shape
   * is left untouched. A malformed document is left for {@link load}'s normal
   * warning path instead of being overwritten with an empty one.
   * @returns whether a migration write happened.
   */
  migrateLegacy(): boolean {
    if (!existsSync(this.path)) return false
    let raw: string
    try {
      raw = readFileSync(this.path, 'utf8')
    } catch {
      return false
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return false
    }
    const record = parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined
    let needs = record === undefined || record.version !== 2
    if (!needs && record !== undefined) {
      const pairs = record.pairs
      if (pairs !== null && typeof pairs === 'object' && !Array.isArray(pairs)) {
        for (const pair of Object.values(pairs as Record<string, unknown>)) {
          const items = (pair as { items?: unknown } | null)?.items
          if (items === null || typeof items !== 'object' || Array.isArray(items)) continue
          for (const [key, meta] of Object.entries(items as Record<string, unknown>)) {
            if (!key.startsWith('settings:')) continue
            if ((meta as { peerHash?: unknown } | null)?.peerHash === undefined) { needs = true; break }
          }
          if (needs) break
        }
      }
    }
    if (!needs) return false
    const document = normalize(parsed, this.deviceId(), this.normalizeValue)
    const dir = dirname(this.path)
    mkdirSync(join(dir, 'backups'), { recursive: true, mode: 0o700 })
    const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')
    copyFileSync(this.path, join(dir, 'backups', `sync-state.pre-w70-${stamp}.json`))
    const temp = `${this.path}.migrate.tmp`
    writeFileSync(temp, `${JSON.stringify(document)}\n`, { mode: 0o600 })
    renameSync(temp, this.path)
    return true
  }

  /** Read the current document, creating the default in memory when absent. */
  load(): SyncStateDocument {
    let raw: string
    try {
      raw = readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const empty = normalize(undefined, this.deviceId(), this.normalizeValue)
      return structuredClone(empty)
    }
    try {
      const parsed: unknown = JSON.parse(raw)
      const document = normalize(parsed, this.deviceId(), this.normalizeValue)
      return structuredClone(document)
    } catch (error) {
      this.onMalformed(`sync state at ${this.path} is malformed; starting from empty: ${error instanceof Error ? error.message : String(error)}`)
      const empty = normalize(undefined, this.deviceId(), this.normalizeValue)
      return structuredClone(empty)
    }
  }

  /** Alias for {@link load}, used by the CAS flow. */
  read(): SyncStateDocument {
    return this.load()
  }

  /**
   * Run one logical mutation. The callback runs **outside** the file lock so a
   * slow `settings.mutate` never holds it; the commit is a short locked
   * compare-and-swap on `revision`. On a revision race the callback is retried
   * (side effects are idempotent applies), bounded by {@link COMMIT_RETRIES}.
   * @param fn - receives the current document, returns the next one (or the same).
   */
  async transact<T>(fn: (document: SyncStateDocument) => T | Promise<T>): Promise<T> {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    let result!: T
    for (let attempt = 0; attempt < COMMIT_RETRIES; attempt += 1) {
      const document = this.load()
      const before = JSON.stringify(document)
      result = await fn(document)
      // A read-only pass (a scan that found nothing) must not rewrite the file
      // and bump the revision: that turned idle periodic runs into state churn.
      if (JSON.stringify(document) === before) return result
      if (await this.commit(document)) return result
    }
    // A permanently colliding writer should not wedge the Host. Do one last
    // forced commit of the freshly-loaded document (last writer wins for the
    // retried mutation only).
    const document = this.load()
    result = await fn(document)
    await this.forceCommit(document)
    return result
  }

  private prepare(document: SyncStateDocument): string {
    document.counter = Math.max(0, Math.trunc(document.counter))
    document.log = document.log.slice(-SYNC_LOG_LIMIT)
    return `${JSON.stringify(document, undefined, 2)}\n`
  }

  /** Locked compare-and-swap; returns false when another writer bumped `revision`. */
  private async commit(document: SyncStateDocument): Promise<boolean> {
    try {
      return await withFileLock(this.path, async () => {
        const fresh = this.load()
        if (fresh.revision !== document.revision) return false
        document.revision = fresh.revision + 1
        await writeFileAtomic(this.path, this.prepare(document), { mode: 0o600, dirMode: 0o700 })
        return true
      }, { waitMs: STATE_LOCK_WAIT_MS })
    } catch (error) {
      // Lock contention is a lost CAS race, not a fatal run failure: the
      // caller re-reads and retries the whole mutation.
      if (error instanceof FileLockError) return false
      throw error
    }
  }

  /** Locked unconditional write used only after every CAS retry lost. */
  private async forceCommit(document: SyncStateDocument): Promise<void> {
    await withFileLock(this.path, async () => {
      const fresh = this.load()
      document.revision = fresh.revision + 1
      await writeFileAtomic(this.path, this.prepare(document), { mode: 0o600, dirMode: 0o700 })
    }, { waitMs: STATE_LOCK_WAIT_MS })
  }

  /** Append one log row without failing a caller when persistence fails. */
  appendLog(document: SyncStateDocument, level: SyncLogEntry['level'], message: string, at: number): void {
    document.log.push({ at, level, message })
    if (document.log.length > SYNC_LOG_LIMIT) document.log.splice(0, document.log.length - SYNC_LOG_LIMIT)
  }

  /** Whether the state file exists. */
  exists(): boolean {
    return existsSync(this.path)
  }
}
