/**
 * Persisted sync state at `$DSH_HOME/connections/sync-state.json`.
 *
 * Every mutation runs inside a cross-process file lock and commits with an
 * atomic rename, so a crash mid-write leaves the previous document intact and a
 * second process (CLI or a second Host) cannot lose an update. The loader is
 * defensive: a malformed document starts empty with one bounded log line
 * instead of taking the Host down.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/sync/state
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { SyncLogEntry, SyncPairState, SyncStateDocument } from './types.ts'
import { defaultModes, SYNC_CATEGORIES } from './types.ts'

/** Bounded log retention. */
export const SYNC_LOG_LIMIT = 50

/** Default state path inside a connections directory. */
export function syncStatePath(connectionsDir: string): string {
  return join(connectionsDir, 'sync-state.json')
}

/** Empty pair state. */
export function emptyPairState(): SyncPairState {
  return { modes: defaultModes(), withKeys: false, withGrants: false, items: {}, conflicts: [], pending: [] }
}

function normalizePair(value: unknown): SyncPairState {
  const base = emptyPairState()
  if (value === null || typeof value !== 'object') return base
  const record = value as Record<string, unknown>
  const modes = { ...base.modes }
  if (record.modes !== null && typeof record.modes === 'object') {
    for (const category of SYNC_CATEGORIES) {
      const mode = (record.modes as Record<string, unknown>)[category]
      if (mode === 'off' || mode === 'send' || mode === 'receive' || mode === 'both') modes[category] = mode
    }
  }
  return {
    modes,
    withKeys: record.withKeys === true,
    withGrants: record.withGrants === true,
    items: record.items !== null && typeof record.items === 'object' && !Array.isArray(record.items)
      ? record.items as SyncPairState['items']
      : {},
    conflicts: Array.isArray(record.conflicts) ? record.conflicts as SyncPairState['conflicts'] : [],
    pending: Array.isArray(record.pending) ? record.pending as SyncPairState['pending'] : [],
    ...record.lastSyncAt === undefined ? {} : { lastSyncAt: Number(record.lastSyncAt) },
  }
}

function normalize(document: unknown, deviceId: string): SyncStateDocument {
  const base: SyncStateDocument = { version: 1, deviceId, counter: 0, pins: {}, pairs: {}, log: [] }
  if (document === null || typeof document !== 'object') return base
  const record = document as Record<string, unknown>
  const pairs: Record<string, SyncPairState> = {}
  if (record.pairs !== null && typeof record.pairs === 'object' && !Array.isArray(record.pairs)) {
    for (const [device, value] of Object.entries(record.pairs as Record<string, unknown>)) {
      pairs[device] = normalizePair(value)
    }
  }
  const pins: Record<string, boolean> = {}
  if (record.pins !== null && typeof record.pins === 'object' && !Array.isArray(record.pins)) {
    for (const [key, value] of Object.entries(record.pins as Record<string, unknown>)) {
      if (value === true) pins[key] = true
    }
  }
  return {
    version: 1,
    deviceId,
    counter: typeof record.counter === 'number' && Number.isSafeInteger(record.counter) ? record.counter : 0,
    pins,
    pairs,
    log: Array.isArray(record.log) ? (record.log as SyncLogEntry[]).slice(-SYNC_LOG_LIMIT) : [],
  }
}

/** Filesystem-backed sync state. */
export class SyncStateStore {
  readonly path: string
  private readonly deviceId: () => string
  private readonly onMalformed: (message: string) => void

  /**
   * @param connectionsDir - connections state directory.
   * @param deviceId - this device's id (resolved lazily so an identity created later works).
   * @param onMalformed - sink for a malformed-document warning.
   */
  constructor(connectionsDir: string, deviceId: () => string, onMalformed: (message: string) => void = () => {}) {
    this.path = syncStatePath(connectionsDir)
    this.deviceId = deviceId
    this.onMalformed = onMalformed
  }

  /** Read the current document, creating the default in memory when absent. */
  load(): SyncStateDocument {
    let raw: string
    try {
      raw = readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const empty = normalize(undefined, this.deviceId())
      return structuredClone(empty)
    }
    try {
      const parsed: unknown = JSON.parse(raw)
      const document = normalize(parsed, this.deviceId())
      return structuredClone(document)
    } catch (error) {
      this.onMalformed(`sync state at ${this.path} is malformed; starting from empty: ${error instanceof Error ? error.message : String(error)}`)
      const empty = normalize(undefined, this.deviceId())
      return structuredClone(empty)
    }
  }

  /**
   * Run one read-modify-write under the cross-process lock, then commit
   * atomically. `fn` may be async.
   * @param fn - receives the current document, returns the next one (or the same).
   */
  async transact<T>(fn: (document: SyncStateDocument) => T | Promise<T>): Promise<T> {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    return await withFileLock(this.path, async () => {
      const document = this.load()
      const result = await fn(document)
      document.counter = Math.max(0, Math.trunc(document.counter))
      document.log = document.log.slice(-SYNC_LOG_LIMIT)
      await writeFileAtomic(this.path, `${JSON.stringify(document, undefined, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      return result
    })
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
