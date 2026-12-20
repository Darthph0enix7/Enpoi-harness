/**
 * Jarvis workspace memory store.
 *
 * A separate SQLite database from the coding memory, owned by this plugin.
 * The hub mutates it through protocol v1 (`memory.add/confirm/rescind`); the
 * trust label for hub-originated facts is `jarvis-hub`. Rescinded facts are
 * never returned by {@link JarvisMemory.search}.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type MemoryState = 'tentative' | 'committed' | 'rescinded'
export const HUB_TRUST = 'jarvis-hub'

/** Maximum characters stored in one Jarvis memory fact (rich entries supported). */
export const JARVIS_MEMORY_FACT_MAX_CHARS = 8_000

export interface MemoryFact {
  readonly id: string
  readonly fact: string
  readonly category: string
  readonly tags: string
  readonly state: MemoryState
  readonly trust: string
  readonly origin: string
  readonly createdAt: number
  readonly committedAt: number | null
}

/** Content identity of a fact (the base of its durable id). */
export function factContentHash(fact: string, category: string): string {
  return createHash('sha256').update(`${fact}::${normalizeCategory(category)}`).digest('hex')
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS facts (
  id TEXT PRIMARY KEY,
  fact TEXT NOT NULL,
  category TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('tentative','committed','rescinded')),
  trust TEXT NOT NULL,
  origin TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  committed_at INTEGER,
  rescinced_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_facts_state ON facts(state);
CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(fact, content='facts', content_rowid='rowid');
CREATE TRIGGER IF NOT EXISTS facts_ai AFTER INSERT ON facts BEGIN
  INSERT INTO facts_fts(rowid, fact) VALUES (new.rowid, new.fact);
END;
CREATE TRIGGER IF NOT EXISTS facts_ad AFTER DELETE ON facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, fact) VALUES ('delete', old.rowid, old.fact);
END;
CREATE TRIGGER IF NOT EXISTS facts_au AFTER UPDATE ON facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, fact) VALUES ('delete', old.rowid, old.fact);
  INSERT INTO facts_fts(rowid, fact) VALUES (new.rowid, new.fact);
END;
`

function normalizeCategory(value: string | undefined): string {
  const category = (value ?? 'PROJECT').trim().toUpperCase()
  return /^[A-Z][A-Z0-9_]{0,31}$/u.test(category) ? category : 'PROJECT'
}

/** One plugin-owned Jarvis memory database. */
export class JarvisMemory {
  private readonly db: DatabaseSync | undefined
  private readonly ownsDb: boolean
  /** Database file path, or empty for an in-memory/test handle. */
  readonly filePath: string

  /**
   * @param file - database file path; a missing directory is created.
   * @param db - optional pre-opened handle (tests).
   */
  constructor(file: string, db?: DatabaseSync) {
    this.filePath = db === undefined ? file : ''
    if (db === undefined) {
      mkdirSync(dirname(file), { recursive: true })
      this.db = new DatabaseSync(file)
      this.ownsDb = true
      this.db.exec('PRAGMA journal_mode=WAL;')
      this.db.exec('PRAGMA busy_timeout=5000;')
    } else {
      this.db = db
      this.ownsDb = false
    }
    this.db.exec(SCHEMA)
  }

  /** Default path beside the active harness home, separate from coding memory. */
  static defaultPath(home: string): string {
    return process.env.DSH_JARVIS_MEMORY_DB ?? join(home, 'jarvis', 'memory.db')
  }

  private get handle(): DatabaseSync {
    if (this.db === undefined) throw new Error('memory database is closed')
    return this.db
  }

  private row(id: string): MemoryFact | undefined {
    const row = this.handle.prepare('SELECT * FROM facts WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row === undefined ? undefined : toFact(row)
  }

  /**
   * Read one stored fact by exact id (any state), for `jarvis_memory_get`.
   * @param factId - fact identity returned by search/save/confirm.
   * @returns the stored fact, or undefined when unknown.
   */
  get(factId: string): MemoryFact | undefined {
    return this.row(factId)
  }

  /**
   * Store one hub fact. Identical committed facts are deduplicated.
   * @param input - fact text, category, tags and reason.
   * @returns the durable fact.
   */
  add(input: { fact: string; category?: string; tags?: string; reason?: string; subject?: string; source?: string; trust?: string; origin?: string }): { factId: string; duplicate: boolean } {
    const fact = input.fact.trim()
    if (fact.length === 0 || fact.length > JARVIS_MEMORY_FACT_MAX_CHARS) throw new Error(`fact must be 1–${JARVIS_MEMORY_FACT_MAX_CHARS} characters`)
    const tags = [input.tags ?? '', ...input.subject === undefined ? [] : [`subject=${input.subject}`], ...input.source === undefined ? [] : [`source=${input.source}`]].filter(tag => tag.length > 0).join(',').slice(0, 256)
    const category = normalizeCategory(input.category)
    const trust = input.trust ?? HUB_TRUST
    const origin = input.origin ?? 'jarvis-hub'
    const existing = this.handle.prepare(
      `SELECT id FROM facts WHERE fact = ? AND category = ? AND state != 'rescinded' LIMIT 1`,
    ).get(fact, category) as { id: string } | undefined
    if (existing !== undefined) return { factId: existing.id, duplicate: true }
    const base = `fact-${factContentHash(fact, category).slice(0, 12)}`
    const id = this.row(base) === undefined ? base : `${base}-${randomUUID().slice(0, 8)}`
    const now = Date.now()
    this.handle.prepare(
      `INSERT INTO facts (id, fact, category, tags, state, trust, origin, created_at, committed_at)
       VALUES (?, ?, ?, ?, 'committed', ?, ?, ?, ?)`,
    ).run(id, fact, category, tags, trust, origin, now, now)
    return { factId: id, duplicate: false }
  }

  /**
   * Commit a tentative fact; a committed fact is unchanged and an unknown or
   * rescinded id is refused.
   * @param factId - fact identity.
   * @param reason - optional audit reason.
   * @returns whether the fact is now committed.
   */
  confirm(factId: string, reason?: string): boolean {
    const current = this.row(factId)
    if (current === undefined || current.state === 'rescinded') return false
    if (current.state === 'tentative') {
      this.handle.prepare(`UPDATE facts SET state = 'committed', committed_at = ? WHERE id = ?`).run(Date.now(), factId)
    }
    void reason
    return true
  }

  /**
   * Tombstone one fact. Repeated rescinds are idempotent; an unknown id is refused.
   * @param factId - fact identity.
   * @param reason - optional audit reason.
   * @returns whether the fact exists.
   */
  rescind(factId: string, reason?: string): boolean {
    const current = this.row(factId) ?? this.rowByContentHash(factId)
    if (current === undefined) return false
    // Absorb every row carrying the same content, so a rescind of an older id
    // also tombstones a fact the hub re-added after the first removal (the
    // re-add gets a fresh suffixed id but the same content hash).
    this.handle.prepare(
      `UPDATE facts SET state = 'rescinded', rescinced_reason = ? WHERE fact = ? AND category = ?`,
    ).run(reason ?? '', current.fact, current.category)
    return true
  }

  /** Resolve a bare content hash or a content-hash id prefix to one fact row. */
  private rowByContentHash(factId: string): MemoryFact | undefined {
    const hash = factId.startsWith('fact-') ? factId.slice(5) : factId
    if (!/^[0-9a-f]{8,64}$/iu.test(hash)) return undefined
    const row = this.handle.prepare(
      `SELECT * FROM facts WHERE id LIKE ? ORDER BY created_at DESC LIMIT 1`,
    ).get(`fact-${hash}%`) as Record<string, unknown> | undefined
    return row === undefined ? undefined : toFact(row)
  }

  /**
   * Ranked search; rescinded facts never appear.
   * @param query - full-text query.
   * @param limit - maximum facts returned.
   * @returns committed/tentative facts only.
   */
  search(query: string, limit = 20): MemoryFact[] {
    const term = query.trim()
    if (term.length === 0) return []
    const rows = this.handle.prepare(
      `SELECT f.* FROM facts_fts JOIN facts f ON f.rowid = facts_fts.rowid
       WHERE facts_fts MATCH ? AND f.state != 'rescinded'
       ORDER BY rank LIMIT ?`,
    ).all(term, Math.max(1, Math.min(50, limit))) as Record<string, unknown>[]
    return rows.map(toFact)
  }

  /** All non-rescinded facts, newest first (status/debug use). */
  list(limit = 100): MemoryFact[] {
    const rows = this.handle.prepare(
      `SELECT * FROM facts WHERE state != 'rescinded' ORDER BY created_at DESC LIMIT ?`,
    ).all(Math.max(1, Math.min(1000, limit))) as Record<string, unknown>[]
    return rows.map(toFact)
  }

  /** Store path and on-disk size in bytes (read-only status surface). */
  stats(): { path: string; sizeBytes: number; facts: number } {
    let sizeBytes = 0
    if (this.filePath !== '') {
      for (const file of [this.filePath, `${this.filePath}-wal`, `${this.filePath}-shm`]) {
        try { if (existsSync(file)) sizeBytes += statSync(file).size } catch { /* best effort */ }
      }
    }
    let facts = 0
    try { facts = this.countActive() } catch { /* closed */ }
    return { path: this.filePath, sizeBytes, facts }
  }

  /** Count non-rescinded facts. */
  countActive(): number {
    const row = this.handle.prepare(`SELECT COUNT(*) AS n FROM facts WHERE state != 'rescinded'`).get() as { n: number } | undefined
    return Number(row?.n ?? 0)
  }

  /** Close the database; a test-supplied handle stays owned by its caller. */
  close(): void {
    if (this.ownsDb) this.db?.close()
  }
}

/** One fact read from another (coding) memory store, read-only. */
export interface OtherStoreFact {
  readonly id: string
  readonly fact: string
  readonly category: string
  readonly state: string
  readonly trust: string
  readonly origin: string
  readonly createdAt: number
}

/**
 * Search the separate coding memory store read-only, for `memory.searchOtherStores`.
 * A missing file or schema answers no rows; this never creates or mutates it.
 * @param file - coding memory database path.
 * @param query - query text.
 * @param limit - maximum rows.
 * @returns matching non-rescinded facts.
 */
export function searchOtherMemoryStore(file: string, query: string, limit = 20): OtherStoreFact[] {
  const term = query.trim()
  if (file === '' || term.length === 0 || !existsSync(file)) return []
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(file, { readOnly: true })
    const rows = db.prepare(
      `SELECT c.id, c.fact, c.category, c.state, c.source_trust, c.origin, c.created_at
       FROM claims_fts JOIN claims c ON c.rowid = claims_fts.rowid
       WHERE claims_fts MATCH ? AND c.state NOT IN ('rescinded','orphaned_cancelled')
       ORDER BY rank LIMIT ?`,
    ).all(term, Math.max(1, Math.min(50, limit))) as Record<string, unknown>[]
    return rows.map(row => ({
      id: String(row.id), fact: String(row.fact), category: String(row.category), state: String(row.state),
      trust: String(row.source_trust), origin: String(row.origin), createdAt: Number(row.created_at),
    }))
  } catch {
    return []
  } finally {
    try { db?.close() } catch { /* best effort */ }
  }
}

function toFact(row: Record<string, unknown>): MemoryFact {
  return {
    id: String(row.id), fact: String(row.fact), category: String(row.category), tags: String(row.tags),
    state: row.state as MemoryState, trust: String(row.trust), origin: String(row.origin),
    createdAt: Number(row.created_at), committedAt: row.committed_at === null ? null : Number(row.committed_at),
  }
}

/** Fresh opaque id for non-fact identities (asks, jobs). */
export function newId(prefix: string): string {
  return `${prefix}-${randomUUID()}`
}
