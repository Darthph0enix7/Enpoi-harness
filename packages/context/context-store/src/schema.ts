/**
 * Versioned SQLite schema and opener for `context.db`. The file is derived
 * data: an integrity failure renames it aside and opens a fresh database so
 * the caller can signal a rebuild from session logs (D3 §8).
 * @module @deepseek-ai/dsh-context-store/schema
 */

import { mkdir, open as openFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { WorkerOptions } from 'node:worker_threads'
import type { DatabaseSync } from 'node:sqlite'

/** Current derived-schema version. */
export const CONTEXT_STORE_SCHEMA_VERSION = 5

/** SQLite application id guarding unrelated databases from derived resets. */
export const CONTEXT_STORE_APPLICATION_ID = 0x44534354

/**
 * Databases at or below this size run `PRAGMA integrity_check` inline. A new
 * or small project database checks in a few milliseconds, so spawning a Worker
 * would only add start-up latency; larger databases move the check off the
 * event loop.
 */
const INTEGRITY_WORKER_THRESHOLD_BYTES = 1024 * 1024


/** Why an opened database was replaced by a fresh one. */
export interface RebuildSignal {
  readonly projectId: string
  readonly databasePath: string
  readonly backupPath: string
  readonly reason: string
}

/**
 * Signal that the on-disk database was written by a newer harness than this
 * build. The file is left untouched; the build continues on an empty
 * in-memory schema so a downgrade can never crash the host or corrupt newer
 * data (D3 §8, D4 migration rule).
 */
export interface IncompatibleSignal {
  readonly projectId: string
  readonly databasePath: string
  /** Schema version written by the newer harness. */
  readonly foundVersion: number
  /** Schema version this build understands. */
  readonly buildVersion: number
}

/** Opened database plus corruption outcome. */
export interface OpenContextDatabaseResult {
  readonly db: DatabaseSync
  /** Set when the previous file was renamed aside and a fresh database created. */
  readonly rebuild?: RebuildSignal
  /** Set when the file is newer than this build; the returned db is in-memory. */
  readonly incompatible?: IncompatibleSignal
}

/** One applied migration. */
interface Migration {
  readonly version: number
  readonly sql: string
}

const BASE_TABLES = `
  CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ledger_entries (
    id            TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL,
    session_id    TEXT NOT NULL,
    kind          TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    seqs          TEXT NOT NULL,
    source        TEXT NOT NULL,
    actor         TEXT NOT NULL,
    status        TEXT NOT NULL,
    supersedes    TEXT NOT NULL,
    superseded_by TEXT,
    subject       TEXT,
    data          TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS ledger_project_kind ON ledger_entries (project_id, kind, created_at);
  CREATE INDEX IF NOT EXISTS ledger_session ON ledger_entries (session_id);
  CREATE TABLE IF NOT EXISTS compartments (
    id            TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL,
    session_id    TEXT NOT NULL,
    seq_from      INTEGER NOT NULL,
    seq_to        INTEGER NOT NULL,
    created_at    TEXT NOT NULL,
    epoch         INTEGER NOT NULL,
    tier          TEXT NOT NULL,
    deterministic INTEGER NOT NULL,
    title         TEXT NOT NULL,
    body          TEXT NOT NULL,
    source_route  TEXT,
    superseded_by TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS compartments_project ON compartments (project_id, created_at);
  CREATE INDEX IF NOT EXISTS compartments_session ON compartments (session_id);
  CREATE TABLE IF NOT EXISTS keeper_block_versions (
    id            TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL,
    session_id    TEXT NOT NULL,
    version       INTEGER NOT NULL,
    created_at    TEXT NOT NULL,
    body          TEXT NOT NULL,
    source        TEXT NOT NULL,
    superseded_by TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS keeper_project ON keeper_block_versions (project_id, version);
  CREATE INDEX IF NOT EXISTS keeper_session ON keeper_block_versions (session_id);
  CREATE TABLE IF NOT EXISTS board_versions (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    version    INTEGER NOT NULL,
    text       TEXT NOT NULL,
    author     TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS board_project ON board_versions (project_id, version);
  CREATE INDEX IF NOT EXISTS board_session ON board_versions (session_id);
  CREATE TABLE IF NOT EXISTS digest_map (
    project_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    seq        INTEGER NOT NULL,
    digest_id  TEXT NOT NULL,
    PRIMARY KEY (session_id, seq)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS digest_project ON digest_map (project_id);
  CREATE TABLE IF NOT EXISTS fold_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    kind       TEXT NOT NULL,
    created_at TEXT NOT NULL,
    data       TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS fold_project ON fold_log (project_id, created_at);
  CREATE INDEX IF NOT EXISTS fold_session ON fold_log (session_id);
`

const SEARCH_AND_INDEX = `
  CREATE VIRTUAL TABLE IF NOT EXISTS fts_unicode USING fts5(
    text,
    source UNINDEXED,
    source_id UNINDEXED,
    project_id UNINDEXED,
    session_id UNINDEXED,
    tokenize = 'unicode61 remove_diacritics 2'
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS fts_trigram USING fts5(
    text,
    source UNINDEXED,
    source_id UNINDEXED,
    project_id UNINDEXED,
    session_id UNINDEXED,
    tokenize = 'trigram'
  );
  CREATE TABLE IF NOT EXISTS index_manifest (
    id             TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL,
    kind           TEXT NOT NULL,
    model_id       TEXT,
    model_revision TEXT,
    dimensions     INTEGER,
    quantization   TEXT,
    status         TEXT NOT NULL,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    data           TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS index_manifest_project ON index_manifest (project_id, kind);
  CREATE TABLE IF NOT EXISTS embedding_vectors (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    source     TEXT NOT NULL,
    source_id  TEXT NOT NULL,
    model_key  TEXT NOT NULL,
    dimensions INTEGER NOT NULL,
    vector     BLOB NOT NULL,
    created_at TEXT NOT NULL,
    text_hash  TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS embedding_vectors_source ON embedding_vectors (project_id, source, source_id);
`

const RECALL_CHUNKS = `
  CREATE TABLE IF NOT EXISTS recall_chunks (
    id          TEXT PRIMARY KEY,
    project_id  TEXT NOT NULL,
    session_id  TEXT NOT NULL,
    source      TEXT NOT NULL,
    source_id   TEXT NOT NULL,
    chunk_index INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL,
    actor       TEXT,
    status      TEXT NOT NULL DEFAULT 'active',
    turn        INTEGER,
    seq_from    INTEGER,
    seq_to      INTEGER,
    pointer     TEXT,
    data        TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS recall_chunks_source ON recall_chunks (project_id, source, source_id);
  CREATE INDEX IF NOT EXISTS recall_chunks_session ON recall_chunks (session_id);
  CREATE INDEX IF NOT EXISTS recall_chunks_created ON recall_chunks (project_id, created_at);
`

const EMBED_QUEUE = `
  CREATE TABLE IF NOT EXISTS embed_queue (
    chunk_id    TEXT PRIMARY KEY,
    project_id  TEXT NOT NULL,
    session_id  TEXT NOT NULL,
    source      TEXT NOT NULL,
    source_id   TEXT NOT NULL,
    chunk_index INTEGER NOT NULL DEFAULT 0,
    text        TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    enqueued_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS embed_queue_project ON embed_queue (project_id, enqueued_at);
`

const SEARCH_MAP = `
  CREATE TABLE IF NOT EXISTS fts_doc_map (
    source        TEXT NOT NULL,
    source_id     TEXT NOT NULL,
    unicode_rowid INTEGER,
    trigram_rowid INTEGER,
    session_id    TEXT NOT NULL,
    project_id    TEXT NOT NULL,
    text_hash     TEXT,
    PRIMARY KEY (source, source_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS fts_doc_map_session ON fts_doc_map (session_id);
  CREATE INDEX IF NOT EXISTS fts_doc_map_project ON fts_doc_map (project_id);
  CREATE TABLE IF NOT EXISTS fts_pending_delete (
    source    TEXT NOT NULL,
    source_id TEXT NOT NULL,
    PRIMARY KEY (source, source_id)
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS embedding_vectors_text_hash_invalidate
  AFTER UPDATE OF vector ON embedding_vectors
  WHEN NEW.text_hash IS OLD.text_hash AND NEW.vector IS NOT OLD.vector
  BEGIN
    UPDATE embedding_vectors SET text_hash = NULL WHERE id = NEW.id;
  END;
`

/**
 * Schema steps that are safe to run after the integrity check. Building the
 * index on an existing large `recall_chunks` table or adding a column to a
 * large `embedding_vectors` table can take tens to thousands of milliseconds,
 * so the Worker runs them off the event loop for large databases; small
 * databases run them inline in {@link ensureSearchMapSchema}. The Worker
 * ignores errors because the main thread re-checks each step.
 */
const POST_CHECK_INDEX_SQL = 'CREATE INDEX IF NOT EXISTS recall_chunks_source_id ON recall_chunks (source, source_id)'
const POST_CHECK_SQL = [
  SEARCH_MAP,
  POST_CHECK_INDEX_SQL,
  'ALTER TABLE embedding_vectors ADD COLUMN text_hash TEXT',
  'ALTER TABLE fts_doc_map ADD COLUMN text_hash TEXT',
] as const

const BACKFILL_STATE = `
  CREATE TABLE IF NOT EXISTS backfill_state (
    project_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    cursor     INTEGER NOT NULL DEFAULT 0,
    total      INTEGER NOT NULL DEFAULT 0,
    done       INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_id, session_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS backfill_state_project ON backfill_state (project_id, done);
`

/** Ordered migrations; each runs once per database and sets `user_version`. */
export const CONTEXT_STORE_MIGRATIONS: readonly Migration[] = [
  { version: 1, sql: BASE_TABLES },
  { version: 2, sql: SEARCH_AND_INDEX },
  { version: 3, sql: RECALL_CHUNKS },
  { version: 4, sql: EMBED_QUEUE },
  { version: 5, sql: BACKFILL_STATE },
]

/** Raised when the file is not a usable context-store database. */
export class ContextStoreCorruptionError extends Error {
  /** @param message - diagnostic detail. */
  constructor(message: string) {
    super(message)
    this.name = 'ContextStoreCorruptionError'
  }
}

/**
 * Absolute database path for one project.
 * @param dshHome - harness home directory.
 * @param projectId - already validated project id.
 * @returns `$DSH_HOME/context/projects/<projectId>/context.db`.
 */
export function contextDatabasePath(dshHome: string, projectId: string): string {
  return resolve(dshHome, 'context', 'projects', projectId, 'context.db')
}

/** Create a missing database file owner-only, leaving existing modes alone. */
async function ensureFile(path: string): Promise<void> {
  try {
    const handle = await openFile(path, 'wx', 0o600)
    await handle.close()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

/** Read `PRAGMA user_version` without writing to the connection. */
function readSchemaVersion(db: DatabaseSync): number {
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  return version
}

/** Create the derived search map and additive columns without bumping the schema version. */
function ensureSearchMapSchema(db: DatabaseSync): void {
  db.exec(SEARCH_MAP)
  db.exec(POST_CHECK_INDEX_SQL)
  const columns = db.prepare('PRAGMA table_info(embedding_vectors)').all() as Array<{ name: string }>
  if (!columns.some(column => column.name === 'text_hash')) {
    try {
      db.exec('ALTER TABLE embedding_vectors ADD COLUMN text_hash TEXT')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/duplicate column name/iu.test(message)) throw error
    }
  }
  const mapColumns = db.prepare('PRAGMA table_info(fts_doc_map)').all() as Array<{ name: string }>
  if (!mapColumns.some(column => column.name === 'text_hash')) {
    try {
      db.exec('ALTER TABLE fts_doc_map ADD COLUMN text_hash TEXT')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/duplicate column name/iu.test(message)) throw error
    }
  }
}

/** Configure connection-local pragmas and ensure exactly-once migrations. */
function configure(db: DatabaseSync): void {
  // Setting journal_mode or application_id writes the database header and
  // commits, which can fsync for hundreds of milliseconds on a busy disk.
  // Only write them when the file does not already carry the desired value.
  const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
  if (journal.journal_mode.toLowerCase() !== 'wal') db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA temp_store = MEMORY')
  db.exec('PRAGMA busy_timeout = 5000')
  // Auto-checkpoint runs synchronously on the committing connection and can
  // stall the event loop for hundreds of milliseconds during bulk indexing.
  // The store instead runs a bounded PASSIVE checkpoint after a write when the
  // WAL crosses a size threshold; idle maintenance, prune and close truncate.
  db.exec('PRAGMA wal_autocheckpoint = 0')
  // Shrink the WAL file when SQLite reuses it; its size decides when to checkpoint.
  db.exec('PRAGMA journal_size_limit = 1048576')
  const application = db.prepare('PRAGMA application_id').get() as { application_id: number }
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' LIMIT 1",
  ).all() as Array<{ name: string }>
  if (application.application_id !== 0 && application.application_id !== CONTEXT_STORE_APPLICATION_ID) {
    throw new ContextStoreCorruptionError(
      `database belongs to another application (application_id ${application.application_id})`,
    )
  }
  if (application.application_id === 0 && tables.length > 0) {
    throw new ContextStoreCorruptionError('database is not an empty or recognized context store')
  }
  if (application.application_id !== CONTEXT_STORE_APPLICATION_ID) {
    db.exec(`PRAGMA application_id = ${CONTEXT_STORE_APPLICATION_ID}`)
  }
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  if (version > CONTEXT_STORE_SCHEMA_VERSION) {
    throw new ContextStoreCorruptionError(
      `database schema v${version} is newer than this build (v${CONTEXT_STORE_SCHEMA_VERSION})`,
    )
  }
  for (const migration of CONTEXT_STORE_MIGRATIONS) {
    if (migration.version <= version) continue
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(migration.sql)
      db.exec(`PRAGMA user_version = ${migration.version}`)
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // The original migration failure is the useful error.
      }
      throw error
    }
  }
  ensureSearchMapSchema(db)
}

/** Run an integrity check and throw when SQLite reports any problem. */
function assertIntegrity(db: DatabaseSync): void {
  const rows = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>
  const bad = rows.filter(row => row.integrity_check !== 'ok')
  if (bad.length > 0) {
    throw new ContextStoreCorruptionError(`integrity_check failed: ${bad.map(row => row.integrity_check).join('; ')}`)
  }
}

/** Rename the database and its sidecars aside, returning the primary backup path. */
async function renameAside(path: string): Promise<string> {
  const stamp = new Date().toISOString().replaceAll(/[:.]/gu, '-')
  const backupPath = `${path}.corrupt-${stamp}`
  await renameWithRetry(path, backupPath)
  await rm(`${path}-wal`, { force: true, maxRetries: 5, retryDelay: 50 })
  await rm(`${path}-shm`, { force: true, maxRetries: 5, retryDelay: 50 })
  return backupPath
}

interface IntegrityWorkerResponse {
  readonly ok: boolean
  readonly message?: string
  readonly code?: number
}

/** Raised when the Worker could not run the check at all (not a corruption verdict). */
class IntegrityWorkerUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IntegrityWorkerUnavailableError'
  }
}

/** Serialize opens per database path so two stores cannot race a rename-aside. */
const OPEN_LOCKS = new Map<string, Promise<void>>()

async function withOpenLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  const previous = OPEN_LOCKS.get(path) ?? Promise.resolve()
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate
  })
  const tail = previous.then(() => gate, () => gate)
  OPEN_LOCKS.set(path, tail)
  await previous.catch(() => undefined)
  try {
    return await task()
  } finally {
    release()
    if (OPEN_LOCKS.get(path) === tail) OPEN_LOCKS.delete(path)
  }
}

/** Total on-disk bytes of the database and its WAL, used to pick inline vs Worker. */
async function integritySize(path: string): Promise<number> {
  let total = 0
  for (const candidate of [path, `${path}-wal`]) {
    try {
      total += (await stat(candidate)).size
    } catch {
      // A missing sidecar contributes nothing.
    }
  }
  return total
}

function integrityWorkerSpawn(
  workerData: Readonly<Record<string, unknown>>,
): { readonly entry: string | URL; readonly options: WorkerOptions } {
  if (!import.meta.url.endsWith('.ts')) {
    return {
      entry: fileURLToPath(new URL('./worker.cjs', import.meta.url)),
      options: { workerData, execArgv: [] },
    }
  }
  const workerEntry = new URL('./integrity-worker.ts', import.meta.url)
  const bootstrap = [
    `import { register } from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))}`,
    'register()',
    `await import(${JSON.stringify(workerEntry.href)})`,
  ].join('\n')
  return {
    entry: new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`),
    options: { workerData, execArgv: [] },
  }
}

/** Run one database task in a Worker Thread with its own connection. */
function runIntegrityWorker(workerData: Readonly<Record<string, unknown>>): Promise<IntegrityWorkerResponse> {
  let worker: Worker
  try {
    const { entry, options } = integrityWorkerSpawn(workerData)
    worker = new Worker(entry, options)
  } catch (error) {
    return Promise.reject(new IntegrityWorkerUnavailableError(
      `integrity worker could not start: ${error instanceof Error ? error.message : String(error)}`,
    ))
  }
  return new Promise<IntegrityWorkerResponse>((resolve, reject) => {
    let response: IntegrityWorkerResponse | undefined
    let failure: Error | undefined
    worker.once('message', (value: unknown) => {
      if (typeof value === 'object' && value !== null && typeof (value as { ok?: unknown }).ok === 'boolean') {
        response = value as IntegrityWorkerResponse
      } else {
        failure = new IntegrityWorkerUnavailableError('integrity worker returned an invalid response')
      }
    })
    worker.once('error', (error) => {
      failure = new IntegrityWorkerUnavailableError(`integrity worker failed: ${error.message}`)
    })
    worker.once('exit', (code) => {
      if (response !== undefined) {
        resolve(response)
        return
      }
      reject(failure ?? new IntegrityWorkerUnavailableError(`integrity worker exited without a result (code ${code})`))
    })
  })
}

/**
 * Copy the WAL into the database from a Worker, so its disk writes never block the event loop.
 * @param path - absolute `context.db` path.
 * @returns whether the worker could run the checkpoint.
 */
export async function checkpointInWorker(path: string): Promise<boolean> {
  try {
    return (await runIntegrityWorker({ path, checkpoint: true })).ok
  } catch {
    return false
  }
}

/** Check integrity off the main thread for large files, inline for small/new ones. */
async function checkIntegrity(db: DatabaseSync, path: string): Promise<void> {
  if (await integritySize(path) <= INTEGRITY_WORKER_THRESHOLD_BYTES) {
    assertIntegrity(db)
    return
  }
  let response: IntegrityWorkerResponse
  try {
    response = await runIntegrityWorker({ path, postCheckSql: POST_CHECK_SQL })
  } catch (error) {
    if (!(error instanceof IntegrityWorkerUnavailableError)) throw error
    // A Worker that cannot start must not disable corruption detection.
    assertIntegrity(db)
    return
  }
  if (response.ok) return
  if (response.message?.startsWith('integrity_check failed') === true) {
    throw new ContextStoreCorruptionError(response.message)
  }
  const failure = new Error(response.message ?? 'integrity check failed') as Error & { code?: number }
  if (response.code !== undefined) failure.code = response.code
  if (isCorruption(failure)) throw failure
  // The Worker could not complete the check for a non-corruption reason; fall
  // back to the in-process check so the open still has a verdict.
  assertIntegrity(db)
}

/** Rename with a short retry for Windows handles that release asynchronously. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= 4 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error
      await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)))
    }
  }
}

/**
 * Open (or create) one project database, run migrations and repair corruption.
 * @param path - absolute `context.db` path.
 * @param projectId - project id used in the rebuild signal.
 * @returns opened handle plus an optional corruption/rebuild signal.
 */
export async function openContextDatabase(path: string, projectId: string): Promise<OpenContextDatabaseResult> {
  const actual = resolve(path)
  return withOpenLock(actual, async () => {
    await mkdir(dirname(actual), { recursive: true, mode: 0o700 })
    await ensureFile(actual)
    const { DatabaseSync } = await import('node:sqlite')
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(actual, { timeout: 5000 })
      // A file written by a newer harness must never crash this build. Detect it
      // before any write-bearing pragma and continue on a throwaway in-memory
      // schema, leaving the newer file untouched for the newer harness.
      const found = readSchemaVersion(db)
      if (found > CONTEXT_STORE_SCHEMA_VERSION) {
        try {
          db.close()
        } catch {
          // The read-only inspection handle is already unusable.
        }
        const memory = new DatabaseSync(':memory:')
        try {
          assertIntegrity(memory)
          configure(memory)
        } catch (inner) {
          memory.close()
          throw inner
        }
        return {
          db: memory,
          incompatible: {
            projectId,
            databasePath: actual,
            foundVersion: found,
            buildVersion: CONTEXT_STORE_SCHEMA_VERSION,
          },
        }
      }
      await checkIntegrity(db, actual)
      configure(db)
      return { db }
    } catch (error) {
      try {
        db?.close()
      } catch {
        // A corrupt handle can fail to close; the file is renamed next.
      }
      if (!isCorruption(error)) throw error
      const backupPath = await renameAside(actual)
      await ensureFile(actual)
      const fresh = new DatabaseSync(actual, { timeout: 5000 })
      try {
        assertIntegrity(fresh)
        configure(fresh)
      } catch (inner) {
        fresh.close()
        throw inner
      }
      return {
        db: fresh,
        rebuild: {
          projectId,
          databasePath: actual,
          backupPath,
          reason: error instanceof Error ? error.message : String(error),
        },
      }
    }
  })
}

/** Whether a failure means the on-disk bytes are not a usable SQLite database. */
function isCorruption(error: unknown): boolean {
  if (error instanceof ContextStoreCorruptionError) return true
  const message = error instanceof Error ? error.message : String(error)
  if (/not a database|database disk image is malformed|malformed database|file is encrypted or is not a database/iu.test(message)) {
    return true
  }
  const code = (error as { code?: unknown } | null)?.code
  // node:sqlite reports extended result codes whose low byte is 11 (CORRUPT) or 26 (NOTADB).
  if (typeof code === 'number') return (code & 0xff) === 11 || (code & 0xff) === 26
  return typeof error === 'object' && error !== null && 'errno' in error && (error as { errno?: number }).errno === 11
}

/** Current total on-disk size of the database and sidecars. */
export async function contextDatabaseSize(path: string): Promise<number> {
  let total = 0
  for (const candidate of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      total += (await stat(candidate)).size
    } catch {
      // Missing sidecars contribute nothing.
    }
  }
  return total
}
