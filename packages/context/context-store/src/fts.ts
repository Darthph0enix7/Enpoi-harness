/**
 * Full-text documents and queries for `context.db`. Two FTS5 tables share
 * the same rows: `unicode61 remove_diacritics 2` for natural-language recall
 * (German and Turkish diacritics fold) and `trigram` for path and identifier
 * substring matching. Vectors are a later lane.
 *
 * `fts_doc_map` is an ordinary table keyed by `(source, source_id)` that maps
 * each document to its rowid in both FTS tables. FTS5 `UNINDEXED` columns
 * cannot be searched without a full scan, so every replace, delete and reader
 * lookup goes through this map. The map is derived data: it is created without
 * bumping `CONTEXT_STORE_SCHEMA_VERSION` so an older build can still open the
 * database, and it is reconciled in bounded steps on open.
 * @module @deepseek-ai/dsh-context-store/fts
 */

import type { DatabaseSync } from 'node:sqlite'
import type {
  BoardVersion,
  CompartmentRecord,
  KeeperBlockVersion,
  LedgerEntry,
  SearchDocument,
  SearchHit,
  SearchSource,
} from './types.ts'

/** Search mode: natural language or trigram substring. */
export type SearchMode = 'unicode' | 'trigram'

/** Search options. */
export interface SearchOptions {
  /** Tokenizer family; defaults to `unicode`. */
  readonly mode?: SearchMode
  /** Restrict to one source family. */
  readonly source?: SearchSource
  /** Maximum hits; defaults to 20. */
  readonly limit?: number
}

const UNICODE_TABLE = 'fts_unicode'
const TRIGRAM_TABLE = 'fts_trigram'
const MAP_TABLE = 'fts_doc_map'
const MAP_STATE_KEY = 'fts_map_state'
const MAP_UNICODE_CURSOR_KEY = 'fts_map_unicode_cursor'
const MAP_TRIGRAM_CURSOR_KEY = 'fts_map_trigram_cursor'
const MAP_STALE_CURSOR_KEY = 'fts_map_stale_cursor'
const MAP_UNICODE_DONE_KEY = 'fts_map_unicode_done'
const MAP_TRIGRAM_DONE_KEY = 'fts_map_trigram_done'
const MAP_STALE_DONE_KEY = 'fts_map_stale_done'
const MAP_BATCH = 1000
const MAP_RECENT_WINDOW = 4
const PRUNABLE_SOURCES = "('user-message', 'report', 'trace')"

type MapState = 'building' | 'verifying' | 'ready'

interface MapRow {
  source: string
  source_id: string
  unicode_rowid: number | null
  trigram_rowid: number | null
  session_id: string
  project_id: string
}

interface SearchRowids {
  readonly unicodeRowid: number | null
  readonly trigramRowid: number | null
  readonly sessionId: string
  readonly projectId: string
}

interface FtsRow {
  rowid: number
  source: string
  source_id: string
  session_id: string
  project_id: string
}

/** Flatten JSON values into newline-separated search text. */
function flatten(value: unknown, out: string[]): void {
  if (value === null || value === undefined) return
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value)
    return
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    out.push(String(value))
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) flatten(item, out)
    return
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) flatten(item, out)
  }
}

/** Search text for one ledger entry. */
export function ledgerSearchText(entry: LedgerEntry): string {
  const parts: string[] = [entry.kind, entry.subject ?? '', entry.actor]
  flatten(entry.data, parts)
  return parts.filter(part => part.length > 0).join('\n')
}

/** Search text for one compartment. */
export function compartmentSearchText(compartment: CompartmentRecord): string {
  const parts: string[] = [compartment.title, compartment.tier, compartment.sourceRoute ?? '']
  flatten(compartment.body, parts)
  return parts.filter(part => part.length > 0).join('\n')
}

/** Search text for one keeper-block version. */
export function keeperSearchText(version: KeeperBlockVersion): string {
  return version.body
}

/** Search text for one board version. */
export function boardSearchText(version: BoardVersion): string {
  return version.text
}

function readMeta(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value
}

function writeMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value)
}

function readNumberMeta(db: DatabaseSync, key: string): number {
  const value = readMeta(db, key)
  if (value === undefined) return 0
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function readBoolMeta(db: DatabaseSync, key: string): boolean {
  return readMeta(db, key) === '1'
}

/** Whether the search map has finished building and verifying. */
export function isSearchMapReady(db: DatabaseSync): boolean {
  return readMeta(db, MAP_STATE_KEY) === 'ready'
}

function readMapRow(db: DatabaseSync, source: string, sourceId: string): MapRow | undefined {
  return db.prepare(
    `SELECT source, source_id, unicode_rowid, trigram_rowid, session_id, project_id FROM ${MAP_TABLE} WHERE source = ? AND source_id = ?`,
  ).get(source, sourceId) as MapRow | undefined
}

function writeMapRow(db: DatabaseSync, row: MapRow): void {
  db.prepare(`
    INSERT INTO ${MAP_TABLE} (source, source_id, unicode_rowid, trigram_rowid, session_id, project_id)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(source, source_id) DO UPDATE SET
      unicode_rowid = excluded.unicode_rowid,
      trigram_rowid = excluded.trigram_rowid,
      session_id = excluded.session_id,
      project_id = excluded.project_id
  `).run(row.source, row.source_id, row.unicode_rowid, row.trigram_rowid, row.session_id, row.project_id)
}

function deleteMapRow(db: DatabaseSync, source: string, sourceId: string): void {
  db.prepare(`DELETE FROM ${MAP_TABLE} WHERE source = ? AND source_id = ?`).run(source, sourceId)
}

function rowMatches(db: DatabaseSync, table: string, rowid: number, source: string, sourceId: string): boolean {
  const row = db.prepare(`SELECT source, source_id FROM ${table} WHERE rowid = ?`).get(rowid) as
    | { source: string; source_id: string }
    | undefined
  return row !== undefined && row.source === source && row.source_id === sourceId
}

function scanRowid(db: DatabaseSync, table: string, source: string, sourceId: string): FtsRow | undefined {
  return db.prepare(
    `SELECT rowid, source, source_id, session_id, project_id FROM ${table} WHERE source = ? AND source_id = ? ORDER BY rowid LIMIT 1`,
  ).get(source, sourceId) as FtsRow | undefined
}

function adoptRecentRowid(db: DatabaseSync, table: string, source: string, sourceId: string): FtsRow | undefined {
  const maxRow = db.prepare(`SELECT MAX(rowid) AS max FROM ${table}`).get() as { max: number | null }
  if (maxRow.max === null) return undefined
  for (let offset = 0; offset < MAP_RECENT_WINDOW; offset += 1) {
    const rowid = maxRow.max - offset
    if (rowid <= 0) break
    const row = db.prepare(
      `SELECT rowid, source, source_id, session_id, project_id FROM ${table} WHERE rowid = ?`,
    ).get(rowid) as FtsRow | undefined
    if (row !== undefined && row.source === source && row.source_id === sourceId) return row
  }
  return undefined
}

function deleteByRowid(db: DatabaseSync, table: string, rowid: number | null, source: string, sourceId: string): number {
  if (rowid === null) return 0
  return Number(db.prepare(
    `DELETE FROM ${table} WHERE rowid = ? AND source = ? AND source_id = ?`,
  ).run(rowid, source, sourceId).changes)
}

/**
 * Resolve the rowids of one document. A mapped rowid is always checked against
 * the row's own `source`/`source_id` before it is returned, so a stale entry
 * can never delete or read another document. A miss falls back to the old
 * unindexed scan while the map is still building; once the map is ready a miss
 * only checks the most recent rowids (rowid reuse) before concluding absence.
 */
function findSearchRowids(db: DatabaseSync, source: string, sourceId: string): SearchRowids | undefined {
  const mapped = readMapRow(db, source, sourceId)
  if (mapped !== undefined) {
    const unicodeValid = mapped.unicode_rowid !== null && rowMatches(db, UNICODE_TABLE, mapped.unicode_rowid, source, sourceId)
    const trigramValid = mapped.trigram_rowid !== null && rowMatches(db, TRIGRAM_TABLE, mapped.trigram_rowid, source, sourceId)
    if (unicodeValid && trigramValid) {
      return {
        unicodeRowid: mapped.unicode_rowid,
        trigramRowid: mapped.trigram_rowid,
        sessionId: mapped.session_id,
        projectId: mapped.project_id,
      }
    }
    let unicodeRowid = unicodeValid ? mapped.unicode_rowid : null
    let trigramRowid = trigramValid ? mapped.trigram_rowid : null
    let sessionId = mapped.session_id
    let projectId = mapped.project_id
    if (unicodeRowid === null) {
      const found = scanRowid(db, UNICODE_TABLE, source, sourceId)
      if (found !== undefined) {
        unicodeRowid = found.rowid
        sessionId = found.session_id
        projectId = found.project_id
      }
    }
    if (trigramRowid === null) {
      const found = scanRowid(db, TRIGRAM_TABLE, source, sourceId)
      if (found !== undefined) {
        trigramRowid = found.rowid
        if (unicodeRowid === null) {
          sessionId = found.session_id
          projectId = found.project_id
        }
      }
    }
    if (unicodeRowid === null && trigramRowid === null) {
      deleteMapRow(db, source, sourceId)
      return undefined
    }
    writeMapRow(db, {
      source,
      source_id: sourceId,
      unicode_rowid: unicodeRowid,
      trigram_rowid: trigramRowid,
      session_id: sessionId,
      project_id: projectId,
    })
    return { unicodeRowid, trigramRowid, sessionId, projectId }
  }
  if (isSearchMapReady(db)) {
    const unicode = adoptRecentRowid(db, UNICODE_TABLE, source, sourceId)
    const trigram = adoptRecentRowid(db, TRIGRAM_TABLE, source, sourceId)
    if (unicode === undefined && trigram === undefined) return undefined
    const sessionId = unicode?.session_id ?? trigram?.session_id ?? ''
    const projectId = unicode?.project_id ?? trigram?.project_id ?? ''
    writeMapRow(db, {
      source,
      source_id: sourceId,
      unicode_rowid: unicode?.rowid ?? null,
      trigram_rowid: trigram?.rowid ?? null,
      session_id: sessionId,
      project_id: projectId,
    })
    return {
      unicodeRowid: unicode?.rowid ?? null,
      trigramRowid: trigram?.rowid ?? null,
      sessionId,
      projectId,
    }
  }
  const unicode = scanRowid(db, UNICODE_TABLE, source, sourceId)
  const trigram = scanRowid(db, TRIGRAM_TABLE, source, sourceId)
  if (unicode === undefined && trigram === undefined) return undefined
  const sessionId = unicode?.session_id ?? trigram?.session_id ?? ''
  const projectId = unicode?.project_id ?? trigram?.project_id ?? ''
  writeMapRow(db, {
    source,
    source_id: sourceId,
    unicode_rowid: unicode?.rowid ?? null,
    trigram_rowid: trigram?.rowid ?? null,
    session_id: sessionId,
    project_id: projectId,
  })
  return {
    unicodeRowid: unicode?.rowid ?? null,
    trigramRowid: trigram?.rowid ?? null,
    sessionId,
    projectId,
  }
}

/** Read one FTS document text through the indexed map. */
export function searchTextFor(db: DatabaseSync, source: string, sourceId: string): string {
  const rowids = findSearchRowids(db, source, sourceId)
  if (rowids?.unicodeRowid == null) return ''
  const row = db.prepare(`SELECT text FROM ${UNICODE_TABLE} WHERE rowid = ?`).get(rowids.unicodeRowid) as
    | { text: string }
    | undefined
  return row?.text ?? ''
}

/** Read the session that owns one indexed document through the indexed map. */
export function searchSessionFor(db: DatabaseSync, source: string, sourceId: string): string | undefined {
  const rowids = findSearchRowids(db, source, sourceId)
  if (rowids === undefined) return undefined
  if (rowids.unicodeRowid !== null) {
    const row = db.prepare(`SELECT session_id FROM ${UNICODE_TABLE} WHERE rowid = ?`).get(rowids.unicodeRowid) as
      | { session_id: string }
      | undefined
    if (row !== undefined) return row.session_id
  }
  return rowids.sessionId
}

/** Every search document of one session, using the map when it is ready. */
export function sessionSearchDocuments(db: DatabaseSync, sessionId: string): SearchDocument[] {
  if (isSearchMapReady(db)) {
    const rows = db.prepare(`
      SELECT f.source, f.source_id, f.project_id, f.session_id, f.text
      FROM ${MAP_TABLE} m
      JOIN ${UNICODE_TABLE} f ON f.rowid = m.unicode_rowid
      WHERE m.session_id = ? AND f.source = m.source AND f.source_id = m.source_id
    `).all(sessionId) as Array<{
      source: SearchSource
      source_id: string
      project_id: string
      session_id: string
      text: string
    }>
    return rows.map(row => ({
      source: row.source,
      sourceId: row.source_id,
      projectId: row.project_id,
      sessionId: row.session_id,
      text: row.text,
    }))
  }
  const rows = db.prepare(
    `SELECT source, source_id, project_id, session_id, text FROM ${UNICODE_TABLE} WHERE session_id = ?`,
  ).all(sessionId) as Array<{
    source: SearchSource
    source_id: string
    project_id: string
    session_id: string
    text: string
  }>
  return rows.map(row => ({
    source: row.source,
    sourceId: row.source_id,
    projectId: row.project_id,
    sessionId: row.session_id,
    text: row.text,
  }))
}

/** Insert or replace one document in both FTS tables. */
export function upsertSearchDocumentSync(db: DatabaseSync, document: SearchDocument): void {
  const existing = findSearchRowids(db, document.source, document.sourceId)
  if (existing !== undefined && existing.unicodeRowid !== null && existing.trigramRowid !== null) {
    const row = db.prepare(
      `SELECT text, project_id, session_id FROM ${UNICODE_TABLE} WHERE rowid = ?`,
    ).get(existing.unicodeRowid) as { text: string; project_id: string; session_id: string } | undefined
    if (
      row !== undefined
      && row.text === document.text
      && row.project_id === document.projectId
      && row.session_id === document.sessionId
    ) {
      if (existing.sessionId !== document.sessionId || existing.projectId !== document.projectId) {
        writeMapRow(db, {
          source: document.source,
          source_id: document.sourceId,
          unicode_rowid: existing.unicodeRowid,
          trigram_rowid: existing.trigramRowid,
          session_id: document.sessionId,
          project_id: document.projectId,
        })
      }
      return
    }
  }
  if (existing !== undefined) {
    deleteByRowid(db, UNICODE_TABLE, existing.unicodeRowid, document.source, document.sourceId)
    deleteByRowid(db, TRIGRAM_TABLE, existing.trigramRowid, document.source, document.sourceId)
  }
  if (document.text.length === 0) {
    deleteMapRow(db, document.source, document.sourceId)
    return
  }
  const unicode = db.prepare(
    `INSERT INTO ${UNICODE_TABLE} (text, source, source_id, project_id, session_id) VALUES (?, ?, ?, ?, ?)`,
  ).run(document.text, document.source, document.sourceId, document.projectId, document.sessionId)
  const trigram = db.prepare(
    `INSERT INTO ${TRIGRAM_TABLE} (text, source, source_id, project_id, session_id) VALUES (?, ?, ?, ?, ?)`,
  ).run(document.text, document.source, document.sourceId, document.projectId, document.sessionId)
  writeMapRow(db, {
    source: document.source,
    source_id: document.sourceId,
    unicode_rowid: Number(unicode.lastInsertRowid),
    trigram_rowid: Number(trigram.lastInsertRowid),
    session_id: document.sessionId,
    project_id: document.projectId,
  })
}

/** Remove one document from both FTS tables. */
export function deleteSearchDocumentSync(db: DatabaseSync, source: string, sourceId: string): void {
  const existing = findSearchRowids(db, source, sourceId)
  if (existing !== undefined) {
    deleteByRowid(db, UNICODE_TABLE, existing.unicodeRowid, source, sourceId)
    deleteByRowid(db, TRIGRAM_TABLE, existing.trigramRowid, source, sourceId)
  }
  deleteMapRow(db, source, sourceId)
}

function deleteMappedRows(db: DatabaseSync, whereSql: string, parameters: readonly string[]): number {
  const rows = db.prepare(
    `SELECT source, source_id, unicode_rowid, trigram_rowid FROM ${MAP_TABLE} WHERE ${whereSql}`,
  ).all(...parameters) as Array<{
    source: string
    source_id: string
    unicode_rowid: number | null
    trigram_rowid: number | null
  }>
  let removed = 0
  for (const row of rows) {
    removed += deleteByRowid(db, UNICODE_TABLE, row.unicode_rowid, row.source, row.source_id)
    removed += deleteByRowid(db, TRIGRAM_TABLE, row.trigram_rowid, row.source, row.source_id)
  }
  return removed
}

/** Remove every FTS row of one session. */
export function deleteSessionSearchDocumentsSync(db: DatabaseSync, sessionId: string): number {
  let removed = 0
  if (isSearchMapReady(db)) {
    removed = deleteMappedRows(db, 'session_id = ?', [sessionId])
  } else {
    for (const table of [UNICODE_TABLE, TRIGRAM_TABLE]) {
      removed += Number(db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId).changes)
    }
  }
  db.prepare(`DELETE FROM ${MAP_TABLE} WHERE session_id = ?`).run(sessionId)
  return removed
}

/** Remove every FTS row of one project. */
export function deleteProjectSearchDocumentsSync(db: DatabaseSync, projectId: string): number {
  let removed = 0
  if (isSearchMapReady(db)) {
    removed = deleteMappedRows(db, 'project_id = ?', [projectId])
  } else {
    for (const table of [UNICODE_TABLE, TRIGRAM_TABLE]) {
      removed += Number(db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId).changes)
    }
  }
  db.prepare(`DELETE FROM ${MAP_TABLE} WHERE project_id = ?`).run(projectId)
  return removed
}

/**
 * Quote every user token as an FTS phrase so operators and punctuation are
 * literal. Returns null when no usable token remains.
 */
function unicodeMatchExpression(query: string): string | null {
  const tokens = query.trim().split(/\s+/u)
    .map(token => token.replaceAll('"', ''))
    .filter(token => /[\p{L}\p{N}_]/u.test(token))
  if (tokens.length === 0) return null
  return tokens.map(token => `"${token}"`).join(' ')
}

/** Trigram matching needs at least three characters. */
function trigramMatchExpression(query: string): string | null {
  const trimmed = query.trim()
  if (trimmed.length < 3) return null
  return `"${trimmed.replaceAll('"', '""')}"`
}

/**
 * Query one project's FTS index.
 * @param db - open project database.
 * @param projectId - project scope.
 * @param query - raw user query.
 * @param options - tokenizer family, source filter and limit.
 * @returns ranked hits, best first.
 */
export function searchDocuments(
  db: DatabaseSync,
  projectId: string,
  query: string,
  options: SearchOptions = {},
): SearchHit[] {
  const mode = options.mode ?? 'unicode'
  const table = mode === 'trigram' ? TRIGRAM_TABLE : UNICODE_TABLE
  const match = mode === 'trigram' ? trigramMatchExpression(query) : unicodeMatchExpression(query)
  if (match === null) return []
  const limit = options.limit ?? 20
  const parameters: Array<string | number> = [match, projectId]
  let sql = `SELECT source, source_id, session_id, text, rank FROM ${table} WHERE ${table} MATCH ? AND project_id = ?`
  if (options.source !== undefined) {
    sql += ' AND source = ?'
    parameters.push(options.source)
  }
  sql += ' ORDER BY rank LIMIT ?'
  parameters.push(limit)
  const rows = db.prepare(sql).all(...parameters) as Array<{
    source: SearchSource
    source_id: string
    session_id: string
    text: string
    rank: number
  }>
  return rows.map(row => ({
    source: row.source,
    sourceId: row.source_id,
    sessionId: row.session_id,
    text: row.text,
    score: -row.rank,
  }))
}

/**
 * Oldest session that still has prunable raw-text documents, by insertion
 * order. Ledger, compartment, keeper and board documents are excluded.
 * @param db - open project database.
 * @returns the session id, or undefined when nothing prunable remains.
 */
export function oldestPrunableSession(db: DatabaseSync): string | undefined {
  if (isSearchMapReady(db)) {
    const row = db.prepare(
      `SELECT session_id, MIN(unicode_rowid) AS first_row FROM ${MAP_TABLE}
       WHERE source IN ${PRUNABLE_SOURCES} AND unicode_rowid IS NOT NULL
       GROUP BY session_id ORDER BY first_row ASC LIMIT 1`,
    ).get() as { session_id: string } | undefined
    return row?.session_id
  }
  const row = db.prepare(
    `SELECT session_id, MIN(rowid) AS first_row FROM ${UNICODE_TABLE}
     WHERE source IN ${PRUNABLE_SOURCES}
     GROUP BY session_id ORDER BY first_row ASC LIMIT 1`,
  ).get() as { session_id: string } | undefined
  return row?.session_id
}

/** Delete every prunable document of one session from both FTS tables. */
export function deletePrunableSessionSync(db: DatabaseSync, sessionId: string): number {
  let deleted = 0
  if (isSearchMapReady(db)) {
    deleted = deleteMappedRows(db, `session_id = ? AND source IN ${PRUNABLE_SOURCES}`, [sessionId])
  } else {
    for (const table of [UNICODE_TABLE, TRIGRAM_TABLE]) {
      deleted += Number(db.prepare(
        `DELETE FROM ${table} WHERE session_id = ? AND source IN ${PRUNABLE_SOURCES}`,
      ).run(sessionId).changes)
    }
  }
  db.prepare(`DELETE FROM ${MAP_TABLE} WHERE session_id = ? AND source IN ${PRUNABLE_SOURCES}`).run(sessionId)
  return deleted
}

function ftsCounts(db: DatabaseSync, table: string): { count: number; max: number } {
  const row = db.prepare(
    `SELECT COUNT(*) AS count, COALESCE(MAX(rowid), 0) AS max FROM ${table}`,
  ).get() as { count: number; max: number }
  return { count: Number(row.count), max: Number(row.max) }
}

function mapCounts(db: DatabaseSync, column: 'unicode_rowid' | 'trigram_rowid'): { count: number; max: number } {
  const row = db.prepare(
    `SELECT COUNT(*) AS count, COALESCE(MAX(${column}), 0) AS max FROM ${MAP_TABLE} WHERE ${column} IS NOT NULL`,
  ).get() as { count: number; max: number }
  return { count: Number(row.count), max: Number(row.max) }
}

function resetMapCursors(db: DatabaseSync): void {
  writeMeta(db, MAP_UNICODE_CURSOR_KEY, '0')
  writeMeta(db, MAP_TRIGRAM_CURSOR_KEY, '0')
  writeMeta(db, MAP_STALE_CURSOR_KEY, '0')
  writeMeta(db, MAP_UNICODE_DONE_KEY, '0')
  writeMeta(db, MAP_TRIGRAM_DONE_KEY, '0')
  writeMeta(db, MAP_STALE_DONE_KEY, '0')
}

/**
 * Decide whether the map needs a rebuild or a verification pass. A cheap
 * count/max comparison catches inserts, deletes and non-max replaces made by
 * an older build; a full verification pass catches rowid reuse and stale
 * entries. Both run in bounded steps through {@link advanceSearchMapStep}.
 */
export function prepareSearchMap(db: DatabaseSync): void {
  const state = readMeta(db, MAP_STATE_KEY)
  if (state === 'building' || state === 'verifying') return
  const unicode = ftsCounts(db, UNICODE_TABLE)
  const trigram = ftsCounts(db, TRIGRAM_TABLE)
  const mapUnicode = mapCounts(db, 'unicode_rowid')
  const mapTrigram = mapCounts(db, 'trigram_rowid')
  const matches = unicode.count === mapUnicode.count
    && unicode.max === mapUnicode.max
    && trigram.count === mapTrigram.count
    && trigram.max === mapTrigram.max
  if (matches && unicode.count === 0 && trigram.count === 0) {
    writeMeta(db, MAP_STATE_KEY, 'ready')
    return
  }
  if (matches) {
    writeMeta(db, MAP_STATE_KEY, 'verifying')
    resetMapCursors(db)
    return
  }
  db.exec(`DELETE FROM ${MAP_TABLE}`)
  writeMeta(db, MAP_STATE_KEY, 'building')
  resetMapCursors(db)
}

function ftsRowidBatch(db: DatabaseSync, table: string, cursor: number, limit: number): number[] {
  try {
    // FTS5 keeps one docsize row per document keyed by rowid; reading it is a
    // cheap ordered range scan, unlike a rowid range on the virtual table.
    const rows = db.prepare(
      `SELECT id FROM ${table}_docsize WHERE id > ? ORDER BY id LIMIT ?`,
    ).all(cursor, limit) as Array<{ id: number }>
    return rows.map(row => Number(row.id))
  } catch {
    const rows = db.prepare(
      `SELECT rowid FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
    ).all(cursor, limit) as Array<{ rowid: number }>
    return rows.map(row => Number(row.rowid))
  }
}

/**
 * Advance the map build/verification by at most `budgetMs` of synchronous
 * work. Callers run this inside a transaction and yield between calls.
 * @returns true once the map is ready.
 */
export function advanceSearchMapStep(db: DatabaseSync, budgetMs: number): boolean {
  let state = readMeta(db, MAP_STATE_KEY) as MapState | undefined
  if (state === 'ready') return true
  if (state !== 'building' && state !== 'verifying') {
    prepareSearchMap(db)
    state = readMeta(db, MAP_STATE_KEY) as MapState | undefined
    if (state === 'ready') return true
  }
  const deadline = performance.now() + Math.max(0, budgetMs)
  for (;;) {
    if (!readBoolMeta(db, MAP_UNICODE_DONE_KEY)) {
      const cursor = readNumberMeta(db, MAP_UNICODE_CURSOR_KEY)
      const ids = ftsRowidBatch(db, UNICODE_TABLE, cursor, MAP_BATCH)
      if (ids.length === 0) {
        writeMeta(db, MAP_UNICODE_DONE_KEY, '1')
      } else {
        const placeholders = ids.map(() => '?').join(',')
        db.prepare(`
          INSERT INTO ${MAP_TABLE} (source, source_id, unicode_rowid, trigram_rowid, session_id, project_id)
          SELECT source, source_id, rowid, NULL, session_id, project_id
          FROM ${UNICODE_TABLE} WHERE rowid IN (${placeholders})
          ON CONFLICT(source, source_id) DO UPDATE SET
            unicode_rowid = excluded.unicode_rowid,
            session_id = excluded.session_id,
            project_id = excluded.project_id
        `).run(...ids)
        writeMeta(db, MAP_UNICODE_CURSOR_KEY, String(ids[ids.length - 1] ?? cursor))
        if (ids.length < MAP_BATCH) writeMeta(db, MAP_UNICODE_DONE_KEY, '1')
      }
      if (performance.now() >= deadline) return false
      continue
    }
    if (!readBoolMeta(db, MAP_TRIGRAM_DONE_KEY)) {
      const cursor = readNumberMeta(db, MAP_TRIGRAM_CURSOR_KEY)
      const ids = ftsRowidBatch(db, TRIGRAM_TABLE, cursor, MAP_BATCH)
      if (ids.length === 0) {
        writeMeta(db, MAP_TRIGRAM_DONE_KEY, '1')
      } else {
        const placeholders = ids.map(() => '?').join(',')
        db.prepare(`
          INSERT INTO ${MAP_TABLE} (source, source_id, unicode_rowid, trigram_rowid, session_id, project_id)
          SELECT source, source_id, NULL, rowid, session_id, project_id
          FROM ${TRIGRAM_TABLE} WHERE rowid IN (${placeholders})
          ON CONFLICT(source, source_id) DO UPDATE SET
            trigram_rowid = excluded.trigram_rowid
        `).run(...ids)
        writeMeta(db, MAP_TRIGRAM_CURSOR_KEY, String(ids[ids.length - 1] ?? cursor))
        if (ids.length < MAP_BATCH) writeMeta(db, MAP_TRIGRAM_DONE_KEY, '1')
      }
      if (performance.now() >= deadline) return false
      continue
    }
    if (!readBoolMeta(db, MAP_STALE_DONE_KEY)) {
      const cursor = readNumberMeta(db, MAP_STALE_CURSOR_KEY)
      const batch = db.prepare(
        `SELECT rowid FROM ${MAP_TABLE} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
      ).all(cursor, MAP_BATCH) as Array<{ rowid: number }>
      if (batch.length === 0) {
        writeMeta(db, MAP_STALE_DONE_KEY, '1')
      } else {
        const last = batch[batch.length - 1]?.rowid ?? cursor
        db.prepare(`
          UPDATE ${MAP_TABLE} SET unicode_rowid = NULL
          WHERE rowid > ? AND rowid <= ? AND unicode_rowid IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM ${UNICODE_TABLE} f
              WHERE f.rowid = ${MAP_TABLE}.unicode_rowid
                AND f.source = ${MAP_TABLE}.source
                AND f.source_id = ${MAP_TABLE}.source_id
            )
        `).run(cursor, last)
        db.prepare(`
          UPDATE ${MAP_TABLE} SET trigram_rowid = NULL
          WHERE rowid > ? AND rowid <= ? AND trigram_rowid IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM ${TRIGRAM_TABLE} f
              WHERE f.rowid = ${MAP_TABLE}.trigram_rowid
                AND f.source = ${MAP_TABLE}.source
                AND f.source_id = ${MAP_TABLE}.source_id
            )
        `).run(cursor, last)
        db.prepare(`
          DELETE FROM ${MAP_TABLE}
          WHERE rowid > ? AND rowid <= ? AND unicode_rowid IS NULL AND trigram_rowid IS NULL
        `).run(cursor, last)
        writeMeta(db, MAP_STALE_CURSOR_KEY, String(last))
        if (batch.length < MAP_BATCH) writeMeta(db, MAP_STALE_DONE_KEY, '1')
      }
      if (performance.now() >= deadline) return false
      continue
    }
    writeMeta(db, MAP_STATE_KEY, 'ready')
    return true
  }
}
