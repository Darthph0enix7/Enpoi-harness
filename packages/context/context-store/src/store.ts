/**
 * Per-project context store: one SQLite database with an application-level
 * async mutex per project path, WAL durability, corruption recovery, deletion
 * hooks and rebuild-from-events (D3 §8).
 * @module @deepseek-ai/dsh-context-store/store
 */

import { statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from './events.ts'
import {
  advanceSearchMapStep,
  boardSearchText,
  compartmentSearchText,
  deletePrunableSessionSync,
  deleteProjectSearchDocumentsSync,
  deleteSearchDocumentSync,
  deleteSessionSearchDocumentsSync,
  isSearchMapReady,
  keeperSearchText,
  hasPrunableRows,
  ledgerSearchText,
  mergeSearchIndexStep,
  oldestPrunableSession,
  prepareSearchMap,
  resetSearchMapForRebuild,
  SEARCH_INDEX_TABLES,
  searchDocuments,
  sessionSearchDocuments,
  upsertSearchDocumentSync,
  type SearchOptions,
} from './fts.ts'
import { assertValidProjectId } from './project.ts'
import {
  contextDatabasePath,
  contextDatabaseSize,
  checkpointInWorker,
  openContextDatabase,
  type IncompatibleSignal,
  type RebuildSignal,
} from './schema.ts'
import type {
  BoardVersion,
  CompartmentRecord,
  DeletionEvent,
  DigestMapRow,
  FoldLogRow,
  IndexManifestRow,
  JsonObject,
  KeeperBlockVersion,
  LedgerEntry,
  LedgerKind,
  LedgerSource,
  LedgerStatus,
  PruneResult,
  SearchDocument,
  SearchHit,
} from './types.ts'

/** Default per-project storage cap (D3 §8). */
export const CONTEXT_STORE_DEFAULT_MAX_PROJECT_BYTES = 512 * 1024 * 1024

/** WAL size above which a committed write starts a PASSIVE checkpoint in a Worker. */
const WAL_CHECKPOINT_BYTES = 4 * 1024 * 1024

/** WAL size above which writes wait for the running checkpoint. */
const WAL_HARD_LIMIT_BYTES = 16 * 1024 * 1024
/** Search documents removed per pruning step before the event loop runs again. */
const PRUNE_BATCH = 5
const MAP_RETRY_MIN_MS = 50
const MAP_RETRY_MAX_MS = 5_000

/** One listener notified after a session or project deletion commits. */
export type DeletionListener = (event: DeletionEvent) => void

/** Options for {@link openContextStore}. */
export interface OpenContextStoreOptions {
  /** Harness home directory that owns the `context/projects` tree. */
  readonly dshHome: string
  /** Workspace registry id or `session-<id>` pseudo-project. */
  readonly projectId: string
  /** Storage cap in bytes; defaults to 512 MiB. */
  readonly maxProjectBytes?: number
  /** Called when corruption forced a fresh database; a rebuild should follow. */
  readonly onRebuild?: (signal: RebuildSignal) => void
  /** Called when the on-disk file is newer than this build (downgrade). */
  readonly onIncompatible?: (signal: IncompatibleSignal) => void
  /** Clock used for rows that do not carry their own instant; defaults to `new Date()`. */
  readonly now?: () => Date
}

/** Result of rebuilding a database from `context/*` events. */
export interface RebuildStats {
  /** Ledger entries materialized. */
  readonly ledgerEntries: number
  /** Compartment rows materialized. */
  readonly compartments: number
  /** Keeper-block versions materialized. */
  readonly keeperBlocks: number
  /** Board versions materialized. */
  readonly boards: number
  /** Events skipped because they are not `context/*`. */
  readonly ignoredEvents: number
}

/** Application-level async mutex, one per database path. */
class AsyncMutex {
  private tail: Promise<void> = Promise.resolve()

  async run<T>(task: () => Promise<T> | T): Promise<T> {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    const previous = this.tail
    this.tail = previous.then(() => gate, () => gate)
    await previous
    try {
      return await task()
    } finally {
      release()
    }
  }
}

const MUTEXES = new Map<string, AsyncMutex>()

function mutexFor(path: string): AsyncMutex {
  let mutex = MUTEXES.get(path)
  if (mutex === undefined) {
    mutex = new AsyncMutex()
    MUTEXES.set(path, mutex)
  }
  return mutex
}

function parseJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T
  } catch {
    return fallback
  }
}

interface LedgerRow {
  id: string
  project_id: string
  session_id: string
  kind: string
  created_at: string
  seqs: string
  source: string
  actor: string
  status: string
  supersedes: string
  superseded_by: string | null
  subject: string | null
  data: string
}

interface CompartmentRow {
  id: string
  project_id: string
  session_id: string
  seq_from: number
  seq_to: number
  created_at: string
  epoch: number
  tier: string
  deterministic: number
  title: string
  body: string
  source_route: string | null
  superseded_by: string | null
}

interface KeeperRow {
  id: string
  project_id: string
  session_id: string
  version: number
  created_at: string
  body: string
  source: string
  superseded_by: string | null
}

interface BoardRow {
  id: string
  project_id: string
  session_id: string
  version: number
  text: string
  author: string
  created_at: string
}

function toLedger(row: LedgerRow): LedgerEntry {
  return {
    id: row.id,
    kind: row.kind as LedgerKind,
    projectId: row.project_id,
    sessionId: row.session_id,
    createdAt: row.created_at,
    seqs: parseJson<number[]>(row.seqs, []),
    source: row.source as LedgerSource,
    actor: row.actor,
    status: row.status as LedgerStatus,
    supersedes: parseJson<string[]>(row.supersedes, []),
    ...row.superseded_by === null ? {} : { supersededBy: row.superseded_by },
    ...row.subject === null ? {} : { subject: row.subject },
    data: parseJson<JsonObject>(row.data, {}),
  }
}

function toCompartment(row: CompartmentRow): CompartmentRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    sessionId: row.session_id,
    seqFrom: row.seq_from,
    seqTo: row.seq_to,
    createdAt: row.created_at,
    epoch: row.epoch,
    tier: row.tier,
    deterministic: row.deterministic === 1,
    title: row.title,
    body: parseJson(row.body, null),
    ...row.source_route === null ? {} : { sourceRoute: row.source_route },
    ...row.superseded_by === null ? {} : { supersededBy: row.superseded_by },
  }
}

function toKeeper(row: KeeperRow): KeeperBlockVersion {
  return {
    id: row.id,
    projectId: row.project_id,
    sessionId: row.session_id,
    version: row.version,
    createdAt: row.created_at,
    body: row.body,
    source: row.source,
    ...row.superseded_by === null ? {} : { supersededBy: row.superseded_by },
  }
}

function toBoard(row: BoardRow): BoardVersion {
  return {
    id: row.id,
    projectId: row.project_id,
    sessionId: row.session_id,
    version: row.version,
    text: row.text,
    author: row.author,
    createdAt: row.created_at,
  }
}

/**
 * One open per-project context database. All writes serialize through a
 * process-wide mutex keyed by database path; SQLite WAL handles other
 * processes.
 */
export class ContextStore {
  private readonly listeners = new Set<DeletionListener>()
  private readonly maxProjectBytes: number
  private readonly now: () => Date
  private closed = false
  private closing: Promise<void> = Promise.resolve()
  private mapMaintenanceScheduled = false
  private mapMaintenanceRunning = false
  private mapRetryTimer: ReturnType<typeof setTimeout> | undefined
  private mapRetryDelay = MAP_RETRY_MIN_MS
  private walCheckpoint: Promise<void> | undefined
  private readonly mapWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = []

  private constructor(
    /** Open database handle. */
    readonly db: DatabaseSync,
    /** Harness home directory. */
    readonly dshHome: string,
    /** Project store id. */
    readonly projectId: string,
    /** Absolute database path. */
    readonly databasePath: string,
    options: OpenContextStoreOptions,
    /** Set when corruption replaced the previous database. */
    readonly rebuild: RebuildSignal | undefined,
    /** Set when the file is newer than this build; the handle is in-memory. */
    readonly incompatible: IncompatibleSignal | undefined,
  ) {
    this.maxProjectBytes = options.maxProjectBytes ?? CONTEXT_STORE_DEFAULT_MAX_PROJECT_BYTES
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Open or create one project database.
   * @param options - home, project id, cap, rebuild callback and clock.
   * @returns the opened store.
   */
  static async open(options: OpenContextStoreOptions): Promise<ContextStore> {
    assertValidProjectId(options.projectId)
    const path = contextDatabasePath(options.dshHome, options.projectId)
    const { db, rebuild, incompatible } = await openContextDatabase(path, options.projectId)
    if (rebuild !== undefined) options.onRebuild?.(rebuild)
    if (incompatible !== undefined) options.onIncompatible?.(incompatible)
    const store = new ContextStore(db, options.dshHome, options.projectId, path, options, rebuild, incompatible)
    await store.initializeSearchMap()
    return store
  }

  private async initializeSearchMap(): Promise<void> {
    const ready = await this.write(() => {
      prepareSearchMap(this.db)
      return advanceSearchMapStep(this.db, 4)
    })
    if (ready) {
      this.resolveMapWaiters()
      return
    }
    this.scheduleSearchMapMaintenance()
  }

  private async advanceSearchMap(budgetMs: number): Promise<boolean> {
    return this.write(() => advanceSearchMapStep(this.db, budgetMs))
  }

  private scheduleSearchMapMaintenance(delayMs = 0): void {
    if (this.closed || this.mapMaintenanceScheduled || this.mapMaintenanceRunning) return
    this.mapMaintenanceScheduled = true
    const run = (): void => {
      this.mapRetryTimer = undefined
      this.mapMaintenanceScheduled = false
      void this.runSearchMapMaintenance()
    }
    if (delayMs > 0) {
      this.mapRetryTimer = setTimeout(run, delayMs)
      this.mapRetryTimer.unref()
    } else {
      setImmediate(run)
    }
  }

  private async runSearchMapMaintenance(): Promise<void> {
    if (this.closed) return
    this.mapMaintenanceRunning = true
    try {
      const ready = await this.advanceSearchMap(6)
      if (ready) {
        this.mapRetryDelay = MAP_RETRY_MIN_MS
        this.resolveMapWaiters()
        return
      }
    } catch {
      if (this.isClosed) return
      // A transient failure (for example SQLITE_BUSY) must not reject waiters
      // or stop the build; retry with a bounded backoff.
      const delay = this.mapRetryDelay
      this.mapRetryDelay = Math.min(MAP_RETRY_MAX_MS, this.mapRetryDelay * 2)
      this.mapMaintenanceRunning = false
      this.scheduleSearchMapMaintenance(delay)
      return
    } finally {
      this.mapMaintenanceRunning = false
    }
    this.scheduleSearchMapMaintenance()
  }

  private resolveMapWaiters(): void {
    for (const waiter of this.mapWaiters.splice(0)) waiter.resolve()
  }

  private rejectMapWaiters(error: Error): void {
    for (const waiter of this.mapWaiters.splice(0)) waiter.reject(error)
  }

  /** Resolve once the derived search map is built and verified. */
  whenSearchMapReady(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('context store is closed'))
    if (isSearchMapReady(this.db)) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      this.mapWaiters.push({ resolve, reject })
      if (!this.mapMaintenanceRunning) this.scheduleSearchMapMaintenance()
    })
  }

  /** Directory that owns this project's database and media. */
  get projectDirectory(): string {
    return dirname(this.databasePath)
  }

  /** Whether {@link close} has run. */
  get isClosed(): boolean {
    return this.closed
  }

  /** Current on-disk bytes of the database and sidecars. */
  async sizeBytes(): Promise<number> {
    return contextDatabaseSize(this.databasePath)
  }

  /** Clock value used by callers that need a store-consistent instant. */
  nowIso(): string {
    return this.now().toISOString()
  }

  /** Close the handle and release the project mutex. */
  close(): Promise<void> {
    if (this.closed) return this.closing
    this.closed = true
    if (this.mapRetryTimer !== undefined) {
      clearTimeout(this.mapRetryTimer)
      this.mapRetryTimer = undefined
    }
    this.mapMaintenanceScheduled = false
    this.rejectMapWaiters(new Error('context store is closed'))
    if (this.incompatible !== undefined) {
      // The downgrade handle is in-memory; a WAL checkpoint is meaningless and
      // the newer on-disk file is never touched.
      this.db.close()
      MUTEXES.delete(resolve(this.databasePath))
      return Promise.resolve()
    }
    const finish = (): void => {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } catch {
        // A closed or corrupt handle still needs the close below.
      }
      this.db.close()
      MUTEXES.delete(resolve(this.databasePath))
    }
    // The worker holds its own handle; wait for it so the folder can be removed.
    this.closing = this.walCheckpoint === undefined
      ? Promise.resolve(finish())
      : this.walCheckpoint.then(finish)
    return this.closing
  }

  /**
   * Checkpoint and truncate the WAL when no other connection holds a read
   * transaction. Serialized with writes; a busy or failed checkpoint is
   * swallowed so maintenance never breaks a request.
   * @returns whether the checkpoint completed without error.
   */
  async checkpoint(): Promise<boolean> {
    if (this.closed || this.incompatible !== undefined) return false
    return mutexFor(resolve(this.databasePath)).run(() => {
      if (this.closed) return false
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        return true
      } catch {
        return false
      }
    })
  }

  /**
   * Register a post-commit deletion listener.
   * @param listener - called after a session or project deletion commits.
   * @returns an unsubscribe function.
   */
  onDelete(listener: DeletionListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(event: DeletionEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // A listener failure never rolls back a durable deletion.
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('context store is closed')
  }

  private async write<T>(task: () => Promise<T> | T): Promise<T> {
    this.assertOpen()
    return mutexFor(resolve(this.databasePath)).run(async () => {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const value = await task()
        this.db.exec('COMMIT')
        await this.maybeCheckpointWal()
        return value
      } catch (error) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          // Preserve the original failure.
        }
        throw error
      }
    })
  }

  /**
   * Keep the WAL bounded without blocking the event loop. SQLite can only reuse
   * the WAL once every frame is copied, which continuous writes prevent, so
   * above the hard limit the next writes wait for one undisturbed checkpoint.
   */
  private async maybeCheckpointWal(): Promise<void> {
    if (this.incompatible !== undefined) return
    let size: number
    try {
      size = statSync(`${this.databasePath}-wal`).size
    } catch {
      return
    }
    if (size < WAL_CHECKPOINT_BYTES) return
    if (size < WAL_HARD_LIMIT_BYTES) {
      void this.startWalCheckpoint()
      return
    }
    await this.walCheckpoint
    await this.startWalCheckpoint()
  }

  private startWalCheckpoint(): Promise<void> {
    if (this.closed) return Promise.resolve()
    this.walCheckpoint ??= checkpointInWorker(this.databasePath).then((done) => {
      // Without a worker the WAL must still stay bounded.
      if (!done && !this.closed) this.db.exec('PRAGMA wal_checkpoint(PASSIVE)')
    }).catch(() => { /* A busy checkpoint is retried by a later write. */ }).finally(() => {
      this.walCheckpoint = undefined
    })
    return this.walCheckpoint
  }

  /** Insert or update one ledger entry and its search row. */
  async insertLedgerEntry(entry: LedgerEntry): Promise<void> {
    await this.write(() => { this.writeLedgerEntry(entry) })
  }

  /** Insert or update one compartment and its search row. */
  async insertCompartment(compartment: CompartmentRecord): Promise<void> {
    await this.write(() => { this.writeCompartment(compartment) })
  }

  /** Insert or update one keeper-block version and its search row. */
  async insertKeeperBlockVersion(version: KeeperBlockVersion): Promise<void> {
    await this.write(() => { this.writeKeeper(version) })
  }

  /** Insert one board version and its search row. */
  async insertBoardVersion(version: BoardVersion): Promise<void> {
    await this.write(() => { this.writeBoard(version) })
  }

  /** Map one covered session seq to its digest. */
  async insertDigest(row: DigestMapRow): Promise<void> {
    await this.write(() => { this.writeDigest(row) })
  }

  /** Append one fold-log telemetry row. */
  async appendFoldLog(row: FoldLogRow): Promise<void> {
    await this.write(() => { this.writeFoldLog(row) })
  }

  /** Insert or update one reserved index-manifest row. */
  async upsertIndexManifest(row: IndexManifestRow): Promise<void> {
    await this.write(() => { this.writeIndexManifest(row) })
  }

  /** Insert or replace one generic full-text document. */
  async upsertSearchDocument(document: SearchDocument): Promise<void> {
    await this.write(() => { upsertSearchDocumentSync(this.db, document) })
  }

  /** Insert or replace several generic full-text documents in one transaction. */
  async upsertSearchDocuments(documents: readonly SearchDocument[]): Promise<void> {
    if (documents.length === 0) return
    await this.write(() => {
      for (const document of documents) upsertSearchDocumentSync(this.db, document)
    })
  }

  /** Remove one generic full-text document. */
  async deleteSearchDocument(source: string, sourceId: string): Promise<void> {
    await this.write(() => { deleteSearchDocumentSync(this.db, source, sourceId) })
  }

  /** Query the project FTS index. */
  search(query: string, options?: SearchOptions): SearchHit[] {
    this.assertOpen()
    return searchDocuments(this.db, this.projectId, query, options)
  }

  /**
   * Materialize one `context/*` event. Other event types are ignored, which
   * makes replay over a full session log safe.
   * @param event - durable session event.
   * @returns whether the event was materialized.
   */
  async applyContextEvent(event: SessionEvent): Promise<boolean> {
    return this.write(() => this.applyContextEventSync(event))
  }

  private applyContextEventSync(event: SessionEvent): boolean {
    switch (event.type) {
      case 'context/ledger':
        this.writeLedgerEntry(event.data.entry)
        return true
      case 'context/compartment':
        this.writeCompartment(event.data.compartment)
        return true
      case 'context/keeper-block':
        this.writeKeeper(event.data.version)
        return true
      case 'context/board':
        this.writeBoard(event.data.version)
        return true
      default:
        return false
    }
  }

  /**
   * Rebuild every derived row from an event stream. The store is wiped first;
   * a fresh database therefore ends in exactly the same state as one that
   * applied the same events live.
   * @param events - session events, typically every related session log.
   * @returns counts of materialized rows.
   */
  async rebuildFromEvents(events: AsyncIterable<SessionEvent> | Iterable<SessionEvent>): Promise<RebuildStats> {
    let ledgerEntries = 0
    let compartments = 0
    let keeperBlocks = 0
    let boards = 0
    let ignoredEvents = 0
    await this.write(async () => {
      for (const table of ['ledger_entries', 'compartments', 'keeper_block_versions', 'board_versions', 'digest_map', 'fold_log', 'fts_unicode', 'fts_trigram', 'fts_doc_map', 'fts_pending_delete']) {
        this.db.exec(`DELETE FROM ${table}`)
      }
      resetSearchMapForRebuild(this.db)
      for await (const event of events) {
        switch (event.type) {
          case 'context/ledger':
            this.writeLedgerEntry(event.data.entry)
            ledgerEntries += 1
            break
          case 'context/compartment':
            this.writeCompartment(event.data.compartment)
            compartments += 1
            break
          case 'context/keeper-block':
            this.writeKeeper(event.data.version)
            keeperBlocks += 1
            break
          case 'context/board':
            this.writeBoard(event.data.version)
            boards += 1
            break
          default:
            ignoredEvents += 1
        }
      }
    })
    return { ledgerEntries, compartments, keeperBlocks, boards, ignoredEvents }
  }

  /**
   * Delete one session's rows and search documents, then notify listeners.
   * Ledger entries of the session are removed; the project folder stays.
   * @param sessionId - session to delete.
   */
  async deleteSession(sessionId: string): Promise<void> {
    // Deletion uses the indexed map; wait for it instead of scanning FTS.
    await this.whenSearchMapReady()
    await this.write(() => {
      for (const table of ['ledger_entries', 'compartments', 'keeper_block_versions', 'board_versions', 'digest_map', 'fold_log']) {
        this.db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId)
      }
      deleteSessionSearchDocumentsSync(this.db, sessionId)
    })
    this.emit({ kind: 'session', projectId: this.projectId, sessionId })
  }

  /**
   * Delete the whole project: close, remove the folder, notify listeners.
   * The instance is closed afterwards.
   */
  async deleteProject(): Promise<void> {
    const directory = this.projectDirectory
    await this.whenSearchMapReady()
    await this.write(() => {
      deleteProjectSearchDocumentsSync(this.db, this.projectId)
    })
    await this.close()
    await rm(directory, { recursive: true, force: true })
    this.emit({ kind: 'project', projectId: this.projectId })
  }

  /**
   * Prune raw-text search rows of the oldest sessions until the store is under
   * its cap. Ledger, compartment, keeper and board rows are never pruned.
   * @param maxBytes - cap override; defaults to the configured project cap.
   * @returns before/after sizes and what was removed.
   */
  async pruneToCap(maxBytes: number = this.maxProjectBytes): Promise<PruneResult> {
    // Pruning uses the indexed map; wait for it instead of scanning FTS.
    await this.whenSearchMapReady()
    const bytesBefore = this.usedBytes()
    let deletedSearchRows = 0
    const prunedSessions: string[] = []
    // Merging drops leftovers of already deleted rows, which can be enough
    // without removing any session.
    if (bytesBefore > maxBytes) await this.mergeSearchIndexes()
    while (!this.closed && this.usedBytes() > maxBytes) {
      // Deleted rows only free space once merged, so remove about as many as
      // the excess needs and measure again after the merge.
      const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM fts_doc_map').get() as { n: number }
      const target = Math.ceil((this.usedBytes() - maxBytes) / (this.usedBytes() / Math.max(1, n)))
      let removed = 0
      while (!this.isClosed && removed < target) {
        const sessionId = oldestPrunableSession(this.db)
        if (sessionId === undefined) break
        while (!this.isClosed && hasPrunableRows(this.db, sessionId)) {
          const deleted = await this.write(() => deletePrunableSessionSync(this.db, sessionId, PRUNE_BATCH))
          deletedSearchRows += deleted
          removed += PRUNE_BATCH
          await new Promise(resolveTurn => setImmediate(resolveTurn))
        }
        prunedSessions.push(sessionId)
      }
      if (removed === 0) break
      await this.mergeSearchIndexes()
    }
    return {
      bytesBefore,
      bytesAfter: this.isClosed ? bytesBefore : this.usedBytes(),
      deletedSearchRows,
      prunedSessions,
    }
  }

  /** Merge both full-text indexes in small steps that let the event loop run. */
  private async mergeSearchIndexes(): Promise<void> {
    for (const table of SEARCH_INDEX_TABLES) {
      for (let first = true; !this.closed; first = false) {
        const more = await this.write(() => mergeSearchIndexStep(this.db, table, first))
        await new Promise(resolveTurn => setImmediate(resolveTurn))
        if (!more) break
      }
    }
  }

  /**
   * Bytes holding data. Deleted rows leave reusable pages behind and never
   * shrink the file, so the file size cannot tell when pruning is done.
   */
  private usedBytes(): number {
    const read = (name: string): number =>
      Number(Object.values(this.db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[0])
    return (read('page_count') - read('freelist_count')) * read('page_size')
  }

  /** Row count of one store table (test and maintenance helper). */
  count(table: 'ledger_entries' | 'compartments' | 'keeper_block_versions' | 'board_versions' | 'digest_map' | 'fold_log'): number {
    this.assertOpen()
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }
    return row.count
  }

  /**
   * Copy every row of one session into another project store.
   * @param target - destination store (typically the workspace project).
   * @param sessionId - session to copy.
   * @returns number of copied ledger entries.
   */
  async copySessionTo(target: ContextStore, sessionId: string): Promise<number> {
    this.assertOpen()
    const rows = this.readSessionRows(sessionId)
    let moved = 0
    for (const entry of rows.ledger) {
      await target.insertLedgerEntry({ ...entry, projectId: target.projectId })
      moved += 1
    }
    for (const compartment of rows.compartments) {
      await target.insertCompartment({ ...compartment, projectId: target.projectId })
    }
    for (const keeper of rows.keeper) {
      await target.insertKeeperBlockVersion({ ...keeper, projectId: target.projectId })
    }
    for (const board of rows.boards) {
      await target.insertBoardVersion({ ...board, projectId: target.projectId })
    }
    for (const digest of rows.digests) {
      await target.insertDigest({ ...digest, projectId: target.projectId })
    }
    for (const fold of rows.folds) {
      await target.appendFoldLog({ ...fold, projectId: target.projectId })
    }
    for (const document of rows.documents) {
      await target.upsertSearchDocument({ ...document, projectId: target.projectId })
    }
    return moved
  }

  private readSessionRows(sessionId: string): {
    ledger: LedgerEntry[]
    compartments: CompartmentRecord[]
    keeper: KeeperBlockVersion[]
    boards: BoardVersion[]
    digests: DigestMapRow[]
    folds: FoldLogRow[]
    documents: SearchDocument[]
  } {
    const ledger = (this.db.prepare('SELECT * FROM ledger_entries WHERE session_id = ?').all(sessionId) as unknown as LedgerRow[]).map(toLedger)
    const compartments = (this.db.prepare('SELECT * FROM compartments WHERE session_id = ?').all(sessionId) as unknown as CompartmentRow[]).map(toCompartment)
    const keeper = (this.db.prepare('SELECT * FROM keeper_block_versions WHERE session_id = ?').all(sessionId) as unknown as KeeperRow[]).map(toKeeper)
    const boards = (this.db.prepare('SELECT * FROM board_versions WHERE session_id = ?').all(sessionId) as unknown as BoardRow[]).map(toBoard)
    const digests = (this.db.prepare('SELECT project_id, session_id, seq, digest_id FROM digest_map WHERE session_id = ?').all(sessionId) as Array<{
      project_id: string
      session_id: string
      seq: number
      digest_id: string
    }>).map(row => ({ projectId: row.project_id, sessionId: row.session_id, seq: row.seq, digestId: row.digest_id }))
    const folds = (this.db.prepare('SELECT project_id, session_id, kind, created_at, data FROM fold_log WHERE session_id = ?').all(sessionId) as Array<{
      project_id: string
      session_id: string
      kind: string
      created_at: string
      data: string
    }>).map(row => ({
      projectId: row.project_id,
      sessionId: row.session_id,
      kind: row.kind,
      createdAt: row.created_at,
      data: parseJson<JsonObject>(row.data, {}),
    }))
    const documents = sessionSearchDocuments(this.db, sessionId)
    return { ledger, compartments, keeper, boards, digests, folds, documents }
  }

  private writeLedgerEntry(entry: LedgerEntry): void {
    this.db.prepare(`
      INSERT INTO ledger_entries
        (id, project_id, session_id, kind, created_at, seqs, source, actor, status, supersedes, superseded_by, subject, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        session_id = excluded.session_id,
        kind = excluded.kind,
        created_at = excluded.created_at,
        seqs = excluded.seqs,
        source = excluded.source,
        actor = excluded.actor,
        status = excluded.status,
        supersedes = excluded.supersedes,
        superseded_by = excluded.superseded_by,
        subject = excluded.subject,
        data = excluded.data
    `).run(
      entry.id,
      entry.projectId,
      entry.sessionId,
      entry.kind,
      entry.createdAt,
      JSON.stringify(entry.seqs),
      entry.source,
      entry.actor,
      entry.status,
      JSON.stringify(entry.supersedes),
      entry.supersededBy ?? null,
      entry.subject ?? null,
      JSON.stringify(entry.data),
    )
    for (const oldId of entry.supersedes) {
      this.db.prepare(
        "UPDATE ledger_entries SET status = 'superseded', superseded_by = ? WHERE id = ? AND project_id = ?",
      ).run(entry.id, oldId, entry.projectId)
    }
    upsertSearchDocumentSync(this.db, {
      source: 'ledger',
      sourceId: entry.id,
      projectId: entry.projectId,
      sessionId: entry.sessionId,
      text: ledgerSearchText(entry),
    })
  }

  private writeCompartment(compartment: CompartmentRecord): void {
    this.db.prepare(`
      INSERT INTO compartments
        (id, project_id, session_id, seq_from, seq_to, created_at, epoch, tier, deterministic, title, body, source_route, superseded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        session_id = excluded.session_id,
        seq_from = excluded.seq_from,
        seq_to = excluded.seq_to,
        created_at = excluded.created_at,
        epoch = excluded.epoch,
        tier = excluded.tier,
        deterministic = excluded.deterministic,
        title = excluded.title,
        body = excluded.body,
        source_route = excluded.source_route,
        superseded_by = excluded.superseded_by
    `).run(
      compartment.id,
      compartment.projectId,
      compartment.sessionId,
      compartment.seqFrom,
      compartment.seqTo,
      compartment.createdAt,
      compartment.epoch,
      compartment.tier,
      compartment.deterministic ? 1 : 0,
      compartment.title,
      JSON.stringify(compartment.body),
      compartment.sourceRoute ?? null,
      compartment.supersededBy ?? null,
    )
    upsertSearchDocumentSync(this.db, {
      source: 'compartment',
      sourceId: compartment.id,
      projectId: compartment.projectId,
      sessionId: compartment.sessionId,
      text: compartmentSearchText(compartment),
    })
  }

  private writeKeeper(version: KeeperBlockVersion): void {
    this.db.prepare(`
      INSERT INTO keeper_block_versions
        (id, project_id, session_id, version, created_at, body, source, superseded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        session_id = excluded.session_id,
        version = excluded.version,
        created_at = excluded.created_at,
        body = excluded.body,
        source = excluded.source,
        superseded_by = excluded.superseded_by
    `).run(
      version.id,
      version.projectId,
      version.sessionId,
      version.version,
      version.createdAt,
      version.body,
      version.source,
      version.supersededBy ?? null,
    )
    upsertSearchDocumentSync(this.db, {
      source: 'keeper',
      sourceId: version.id,
      projectId: version.projectId,
      sessionId: version.sessionId,
      text: keeperSearchText(version),
    })
  }

  private writeBoard(version: BoardVersion): void {
    this.db.prepare(`
      INSERT INTO board_versions
        (id, project_id, session_id, version, text, author, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        session_id = excluded.session_id,
        version = excluded.version,
        text = excluded.text,
        author = excluded.author,
        created_at = excluded.created_at
    `).run(
      version.id,
      version.projectId,
      version.sessionId,
      version.version,
      version.text,
      version.author,
      version.createdAt,
    )
    upsertSearchDocumentSync(this.db, {
      source: 'board',
      sourceId: version.id,
      projectId: version.projectId,
      sessionId: version.sessionId,
      text: boardSearchText(version),
    })
  }

  private writeDigest(row: DigestMapRow): void {
    this.db.prepare(`
      INSERT INTO digest_map (project_id, session_id, seq, digest_id) VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id, seq) DO UPDATE SET project_id = excluded.project_id, digest_id = excluded.digest_id
    `).run(row.projectId, row.sessionId, row.seq, row.digestId)
  }

  private writeFoldLog(row: FoldLogRow): void {
    this.db.prepare(
      'INSERT INTO fold_log (project_id, session_id, kind, created_at, data) VALUES (?, ?, ?, ?, ?)',
    ).run(row.projectId, row.sessionId, row.kind, row.createdAt, JSON.stringify(row.data))
  }

  private writeIndexManifest(row: IndexManifestRow): void {
    this.db.prepare(`
      INSERT INTO index_manifest
        (id, project_id, kind, model_id, model_revision, dimensions, quantization, status, created_at, updated_at, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        kind = excluded.kind,
        model_id = excluded.model_id,
        model_revision = excluded.model_revision,
        dimensions = excluded.dimensions,
        quantization = excluded.quantization,
        status = excluded.status,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        data = excluded.data
    `).run(
      row.id,
      row.projectId,
      row.kind,
      row.modelId ?? null,
      row.modelRevision ?? null,
      row.dimensions ?? null,
      row.quantization ?? null,
      row.status,
      row.createdAt,
      row.updatedAt,
      row.data === undefined ? null : JSON.stringify(row.data),
    )
  }
}

/**
 * Open one project context store.
 * @param options - home, project id and policy.
 * @returns the open store.
 */
export function openContextStore(options: OpenContextStoreOptions): Promise<ContextStore> {
  return ContextStore.open(options)
}

/** SQL parameters helper retained for typed statement inputs. */
export type ContextStoreSqlValue = SQLInputValue
