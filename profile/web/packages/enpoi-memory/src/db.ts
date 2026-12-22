/**
 * enpoi-memory — durable cross-session memory (CBDC) database layer.
 * SQLite via node:sqlite (built-in). WAL + busy_timeout for crash-safety and
 * cross-process serialization (plugin, keeper, dispatcher, CLI each open their
 * own connection to the same file; SQLite's locking handles multi-writer).
 *
 * A3.1: FTS5 sync via ENGINE TRIGGERS (claims_ai/au/ad) — never TS-managed.
 */
import { DatabaseSync } from 'node:sqlite'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export type State = 'tentative' | 'committed' | 'orphaned_cancelled' | 'rescinded'
export type Trust = 'operator' | 'verified_execution' | 'untrusted_external'
export type Origin = 'keeper' | 'compaction' | 'worker' | 'orchestrator' | 'legacy' | string

export const CATEGORIES = ['RULES', 'ARCHITECTURE', 'CONSTRAINTS', 'CONFIG_VALUES', 'NAMING', 'PROJECT'] as const
export type Category = (typeof CATEGORIES)[number]

/** Keeper-produced claims may only take these categories (A3.4). */
export const KEEPER_ALLOWED: ReadonlySet<string> = new Set(['ARCHITECTURE', 'CONFIG_VALUES', 'PROJECT'])

/**
 * Origins written without a human in the loop: they get the keeper category
 * limit (A3.4) so an automated pipeline can never mint RULES/CONSTRAINTS/
 * NAMING claims.
 */
export const AUTOMATED_ORIGINS: ReadonlySet<string> = new Set(['keeper', 'compaction'])

export function memoryDbPath(): string {
  return process.env.DSH_MEMORY_DB ?? path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'memory.db')
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS claims (
  id TEXT PRIMARY KEY,
  fact TEXT NOT NULL,
  category TEXT NOT NULL,
  tags TEXT DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('tentative','committed','orphaned_cancelled','rescinded')),
  source_trust TEXT NOT NULL CHECK (source_trust IN ('operator','verified_execution','untrusted_external')),
  origin TEXT NOT NULL,
  provenance TEXT DEFAULT '',
  created_at INTEGER NOT NULL,
  committed_at INTEGER,
  supersedes TEXT,
  tombstone_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_claims_state ON claims(state);
CREATE INDEX IF NOT EXISTS idx_claims_category ON claims(category);

CREATE VIRTUAL TABLE IF NOT EXISTS claims_fts USING fts5(
  fact, content='claims', content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS claims_ai AFTER INSERT ON claims BEGIN
  INSERT INTO claims_fts(rowid, fact) VALUES (new.rowid, new.fact);
END;
CREATE TRIGGER IF NOT EXISTS claims_ad AFTER DELETE ON claims BEGIN
  INSERT INTO claims_fts(claims_fts, rowid, fact) VALUES ('delete', old.rowid, old.fact);
END;
CREATE TRIGGER IF NOT EXISTS claims_au AFTER UPDATE ON claims BEGIN
  INSERT INTO claims_fts(claims_fts, rowid, fact) VALUES ('delete', old.rowid, old.fact);
  INSERT INTO claims_fts(rowid, fact) VALUES (new.rowid, new.fact);
END;
`

export interface ClaimRow {
  id: string
  fact: string
  category: string
  tags: string
  state: State
  source_trust: Trust
  origin: string
  provenance: string
  created_at: number
  committed_at: number | null
  supersedes: string | null
  tombstone_reason: string | null
}

/** Whether a SQLite error means WAL journaling is unsupported/unreliable on this filesystem. */
export function isWalFallbackError(error: unknown): boolean {
  const record = error as { code?: unknown; errcode?: unknown; errstr?: unknown; message?: unknown } | null
  const text = [record?.errstr, record?.message]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase()
  if (/sqlite_ioerr|sqlite_protocol|disk i\/o error|locking protocol|unable to open database file/u.test(text)) return true
  if (typeof record?.code === 'string' && /sqlite_(?:ioerr|protocol)/iu.test(record.code)) return true
  if (typeof record?.errcode === 'number') {
    const primary = record.errcode & 0xff
    if (primary === 10 || primary === 15) return true
  }
  return false
}

/**
 * Enable WAL journaling, falling back to DELETE on network/removable
 * filesystems whose SQLite I/O or locking protocol rejects WAL. Non-I/O
 * failures propagate unchanged.
 * @returns the journal mode that was applied.
 */
export function configureJournalMode(db: Pick<DatabaseSync, 'exec'>, preferred: 'WAL' | 'DELETE' = 'WAL'): 'WAL' | 'DELETE' {
  try {
    db.exec(`PRAGMA journal_mode=${preferred};`)
    return preferred
  } catch (error) {
    if (!isWalFallbackError(error)) throw error
    try {
      db.exec('PRAGMA journal_mode=DELETE;')
    } catch {
      // Best effort: leave the connection to surface any later schema failure.
    }
    return 'DELETE'
  }
}

/** Open (or create) the memory database. Idempotent — safe to call per bundle. */
export function openMemoryDb(): DatabaseSync {
  const file = memoryDbPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  configureJournalMode(db)
  db.exec('PRAGMA busy_timeout=5000;')
  db.exec(SCHEMA)
  return db
}
