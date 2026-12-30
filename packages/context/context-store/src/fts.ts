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

import { createHash } from 'node:crypto'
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
const MAP_VERIFY_UNICODE_COUNT_KEY = 'fts_map_verify_unicode_count'
const MAP_VERIFY_UNICODE_MAX_KEY = 'fts_map_verify_unicode_max'
const MAP_VERIFY_TRIGRAM_COUNT_KEY = 'fts_map_verify_trigram_count'
const MAP_VERIFY_TRIGRAM_MAX_KEY = 'fts_map_verify_trigram_max'
const MAP_BUILD_UNICODE_COUNT_KEY = 'fts_map_build_unicode_count'
const MAP_BUILD_UNICODE_MAX_KEY = 'fts_map_build_unicode_max'
const MAP_BUILD_TRIGRAM_COUNT_KEY = 'fts_map_build_trigram_count'
const MAP_BUILD_TRIGRAM_MAX_KEY = 'fts_map_build_trigram_max'
const MAP_READY_UNICODE_COUNT_KEY = 'fts_map_ready_unicode_count'
const MAP_READY_UNICODE_MAX_KEY = 'fts_map_ready_unicode_max'
const MAP_READY_TRIGRAM_COUNT_KEY = 'fts_map_ready_trigram_count'
const MAP_READY_TRIGRAM_MAX_KEY = 'fts_map_ready_trigram_max'
const MAP_BATCH_KEY = 'fts_map_batch'
const MAP_BATCH = 50
const MAP_MIN_BATCH = 10
const MAP_MAX_BATCH = 200
const MAP_RECENT_WINDOW = 4
const ABSENT_ROWID = -1
const PENDING_DELETE_TABLE = 'fts_pending_delete'
const PENDING_SCOPE_DELETE_TABLE = 'fts_pending_scope_delete'
const PRUNABLE_SOURCES = "('user-message', 'report', 'trace')"

type MapState = 'building' | 'verifying' | 'ready'

interface MapRow {
  source: string
  source_id: string
  unicode_rowid: number | null
  trigram_rowid: number | null
  session_id: string
  project_id: string
  text_hash: string | null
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
  text: string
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

/** Stable content hash used to detect text changes made behind the map. */
function textHash(text: string): string {
  return createHash('sha256').update(text).digest('hex')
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

function hasPendingScopeDeletes(db: DatabaseSync): boolean {
  return db.prepare(`SELECT 1 AS present FROM ${PENDING_SCOPE_DELETE_TABLE} LIMIT 1`).get() !== undefined
}

function isScopePendingDelete(db: DatabaseSync, sessionId: string, projectId: string): boolean {
  return db.prepare(
    `SELECT 1 AS present FROM ${PENDING_SCOPE_DELETE_TABLE}
     WHERE (kind = 'session' AND scope_id = ?) OR (kind = 'project' AND scope_id = ?) LIMIT 1`,
  ).get(sessionId, projectId) !== undefined
}

function recordPendingScopeDelete(db: DatabaseSync, kind: 'session' | 'project', scopeId: string): void {
  db.prepare(
    `INSERT INTO ${PENDING_SCOPE_DELETE_TABLE} (kind, scope_id) VALUES (?, ?) ON CONFLICT DO NOTHING`,
  ).run(kind, scopeId)
}

function pendingScopeFilter(alias: string): string {
  return ` AND NOT EXISTS (
    SELECT 1 FROM ${PENDING_SCOPE_DELETE_TABLE} p
    WHERE (p.kind = 'session' AND p.scope_id = ${alias}.session_id)
       OR (p.kind = 'project' AND p.scope_id = ${alias}.project_id)
  )`
}

function readMapRow(db: DatabaseSync, source: string, sourceId: string): MapRow | undefined {
  return db.prepare(
    `SELECT source, source_id, unicode_rowid, trigram_rowid, session_id, project_id, text_hash FROM ${MAP_TABLE} WHERE source = ? AND source_id = ?`,
  ).get(source, sourceId) as MapRow | undefined
}

function writeMapRow(db: DatabaseSync, row: MapRow): void {
  db.prepare(`
    INSERT INTO ${MAP_TABLE} (source, source_id, unicode_rowid, trigram_rowid, session_id, project_id, text_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source, source_id) DO UPDATE SET
      unicode_rowid = excluded.unicode_rowid,
      trigram_rowid = excluded.trigram_rowid,
      session_id = excluded.session_id,
      project_id = excluded.project_id,
      text_hash = excluded.text_hash
  `).run(row.source, row.source_id, row.unicode_rowid, row.trigram_rowid, row.session_id, row.project_id, row.text_hash)
}

function deleteMapRow(db: DatabaseSync, source: string, sourceId: string): void {
  db.prepare(`DELETE FROM ${MAP_TABLE} WHERE source = ? AND source_id = ?`).run(source, sourceId)
}

function isValidRowid(rowid: number | null): rowid is number {
  return rowid !== null && rowid > 0
}

function rowMatches(db: DatabaseSync, table: string, rowid: number, source: string, sourceId: string): boolean {
  if (rowid <= 0) return false
  const row = db.prepare(`SELECT source, source_id FROM ${table} WHERE rowid = ?`).get(rowid) as
    | { source: string; source_id: string }
    | undefined
  return row !== undefined && row.source === source && row.source_id === sourceId
}

function scanRowid(
  db: DatabaseSync,
  table: string,
  source: string,
  sourceId: string,
  afterRowid = 0,
): FtsRow | undefined {
  // The FTS5 shadow content table is an ordinary rowid table, so `id > ?`
  // bounds the scan to the rows the map build has not reached yet.
  const contentTable = `${table}_content`
  return db.prepare(
    `SELECT id AS rowid, c1 AS source, c2 AS source_id, c4 AS session_id, c3 AS project_id, c0 AS text
     FROM ${contentTable} WHERE id > ? AND c1 = ? AND c2 = ? ORDER BY id LIMIT 1`,
  ).get(afterRowid, source, sourceId) as FtsRow | undefined
}

function scanCursorFor(db: DatabaseSync, table: string): number {
  const state = readMeta(db, MAP_STATE_KEY)
  if (state === 'building') {
    return readNumberMeta(db, table === UNICODE_TABLE ? MAP_UNICODE_CURSOR_KEY : MAP_TRIGRAM_CURSOR_KEY)
  }
  if (state === 'verifying') {
    return readNumberMeta(db, table === UNICODE_TABLE ? MAP_READY_UNICODE_MAX_KEY : MAP_READY_TRIGRAM_MAX_KEY)
  }
  return 0
}

function adoptRecentRowid(db: DatabaseSync, table: string, source: string, sourceId: string): FtsRow | undefined {
  const maxRow = db.prepare(`SELECT MAX(rowid) AS max FROM ${table}`).get() as { max: number | null }
  if (maxRow.max === null) return undefined
  for (let offset = 0; offset < MAP_RECENT_WINDOW; offset += 1) {
    const rowid = maxRow.max - offset
    if (rowid <= 0) break
    const row = db.prepare(
      `SELECT rowid, source, source_id, session_id, project_id, text FROM ${table} WHERE rowid = ?`,
    ).get(rowid) as FtsRow | undefined
    if (row !== undefined && row.source === source && row.source_id === sourceId) return row
  }
  return undefined
}

function rowIsPendingDeleted(db: DatabaseSync, row: FtsRow): boolean {
  return hasPendingScopeDeletes(db) && isScopePendingDelete(db, row.session_id, row.project_id)
}

function deleteByRowid(db: DatabaseSync, table: string, rowid: number | null, source: string, sourceId: string): number {
  if (rowid === null || rowid <= 0) return 0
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
 * `allowScan` is false on the write path so a new document never triggers a
 * full FTS scan while the map is still being built.
 */
function findSearchRowids(
  db: DatabaseSync,
  source: string,
  sourceId: string,
  allowScan = true,
  needTrigram = true,
): SearchRowids | undefined {
  const ready = isSearchMapReady(db)
  const mapped = readMapRow(db, source, sourceId)
  if (mapped !== undefined) {
    if (hasPendingScopeDeletes(db) && isScopePendingDelete(db, mapped.session_id, mapped.project_id)) {
      return undefined
    }
    let unicodeRowid: number | null = null
    let trigramRowid: number | null = mapped.trigram_rowid
    let unicodeAbsent = false
    let trigramAbsent = false
    let sessionId = mapped.session_id
    let projectId = mapped.project_id
    if (isValidRowid(mapped.unicode_rowid) && rowMatches(db, UNICODE_TABLE, mapped.unicode_rowid, source, sourceId)) {
      unicodeRowid = mapped.unicode_rowid
    } else if (mapped.unicode_rowid === ABSENT_ROWID || ready || !allowScan) {
      unicodeAbsent = true
    } else {
      const found = scanRowid(db, UNICODE_TABLE, source, sourceId, scanCursorFor(db, UNICODE_TABLE))
      if (found !== undefined && !rowIsPendingDeleted(db, found)) {
        unicodeRowid = found.rowid
        sessionId = found.session_id
        projectId = found.project_id
      } else {
        unicodeAbsent = true
      }
    }
    if (needTrigram) {
      if (isValidRowid(mapped.trigram_rowid) && rowMatches(db, TRIGRAM_TABLE, mapped.trigram_rowid, source, sourceId)) {
        trigramRowid = mapped.trigram_rowid
      } else if (mapped.trigram_rowid === ABSENT_ROWID || ready || !allowScan) {
        trigramRowid = null
        trigramAbsent = true
      } else {
        const found = scanRowid(db, TRIGRAM_TABLE, source, sourceId, scanCursorFor(db, TRIGRAM_TABLE))
        if (found !== undefined && !rowIsPendingDeleted(db, found)) {
          trigramRowid = found.rowid
          if (unicodeRowid === null) {
            sessionId = found.session_id
            projectId = found.project_id
          }
        } else {
          trigramRowid = null
          trigramAbsent = true
        }
      }
    }
    const nextUnicode = unicodeRowid ?? (unicodeAbsent ? ABSENT_ROWID : null)
    const nextTrigram = trigramRowid ?? (trigramAbsent ? ABSENT_ROWID : null)
    if (
      nextUnicode !== mapped.unicode_rowid
      || nextTrigram !== mapped.trigram_rowid
      || sessionId !== mapped.session_id
      || projectId !== mapped.project_id
    ) {
      writeMapRow(db, {
        source,
        source_id: sourceId,
        unicode_rowid: nextUnicode,
        trigram_rowid: nextTrigram,
        session_id: sessionId,
        project_id: projectId,
        text_hash: mapped.text_hash,
      })
    }
    if (unicodeRowid === null && trigramRowid === null) return undefined
    return { unicodeRowid, trigramRowid, sessionId, projectId }
  }
  if (ready) {
    const unicode = adoptRecentRowid(db, UNICODE_TABLE, source, sourceId)
    const trigram = needTrigram ? adoptRecentRowid(db, TRIGRAM_TABLE, source, sourceId) : undefined
    if (unicode === undefined && trigram === undefined) return undefined
    if (unicode !== undefined && rowIsPendingDeleted(db, unicode)) return undefined
    if (trigram !== undefined && rowIsPendingDeleted(db, trigram)) return undefined
    const sessionId = unicode?.session_id ?? trigram?.session_id ?? ''
    const projectId = unicode?.project_id ?? trigram?.project_id ?? ''
    writeMapRow(db, {
      source,
      source_id: sourceId,
      unicode_rowid: unicode?.rowid ?? ABSENT_ROWID,
      trigram_rowid: trigram?.rowid ?? (needTrigram ? ABSENT_ROWID : null),
      session_id: sessionId,
      project_id: projectId,
      text_hash: null,
    })
    return {
      unicodeRowid: unicode?.rowid ?? null,
      trigramRowid: trigram?.rowid ?? null,
      sessionId,
      projectId,
    }
  }
  if (!allowScan) return undefined
  const unicode = adoptRecentRowid(db, UNICODE_TABLE, source, sourceId)
    ?? scanRowid(db, UNICODE_TABLE, source, sourceId, scanCursorFor(db, UNICODE_TABLE))
  const trigram = needTrigram
    ? adoptRecentRowid(db, TRIGRAM_TABLE, source, sourceId)
      ?? scanRowid(db, TRIGRAM_TABLE, source, sourceId, scanCursorFor(db, TRIGRAM_TABLE))
    : undefined
  if (unicode === undefined && trigram === undefined) return undefined
  if (unicode !== undefined && rowIsPendingDeleted(db, unicode)) return undefined
  if (trigram !== undefined && rowIsPendingDeleted(db, trigram)) return undefined
  const sessionId = unicode?.session_id ?? trigram?.session_id ?? ''
  const projectId = unicode?.project_id ?? trigram?.project_id ?? ''
  writeMapRow(db, {
    source,
    source_id: sourceId,
    unicode_rowid: unicode?.rowid ?? ABSENT_ROWID,
    trigram_rowid: trigram?.rowid ?? (needTrigram ? ABSENT_ROWID : null),
    session_id: sessionId,
    project_id: projectId,
    text_hash: null,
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
  const rowids = findSearchRowids(db, source, sourceId, true, false)
  if (rowids?.unicodeRowid == null) return ''
  const row = db.prepare(`SELECT text FROM ${UNICODE_TABLE} WHERE rowid = ?`).get(rowids.unicodeRowid) as
    | { text: string }
    | undefined
  return row?.text ?? ''
}

/** Read the session that owns one indexed document through the indexed map. */
export function searchSessionFor(db: DatabaseSync, source: string, sourceId: string): string | undefined {
  const rowids = findSearchRowids(db, source, sourceId, true, false)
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
  const pending = hasPendingScopeDeletes(db)
  if (isSearchMapReady(db)) {
    const rows = db.prepare(`
      SELECT f.source, f.source_id, f.project_id, f.session_id, f.text
      FROM ${MAP_TABLE} m
      JOIN ${UNICODE_TABLE} f ON f.rowid = m.unicode_rowid
      WHERE m.session_id = ? AND m.unicode_rowid > 0
        AND f.source = m.source AND f.source_id = m.source_id
        ${pending ? pendingScopeFilter('m') : ''}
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
    `SELECT source, source_id, project_id, session_id, text FROM ${UNICODE_TABLE} WHERE session_id = ?${pending ? pendingScopeFilter(UNICODE_TABLE) : ''}`,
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
  const existing = findSearchRowids(db, document.source, document.sourceId, false)
  const hash = document.text.length > 0 ? textHash(document.text) : null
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
          text_hash: hash,
        })
      }
      return
    }
  }
  const deletedUnicode: number[] = []
  const deletedTrigram: number[] = []
  if (existing !== undefined) {
    if (existing.unicodeRowid !== null
      && deleteByRowid(db, UNICODE_TABLE, existing.unicodeRowid, document.source, document.sourceId) > 0) {
      deletedUnicode.push(existing.unicodeRowid)
    }
    if (existing.trigramRowid !== null
      && deleteByRowid(db, TRIGRAM_TABLE, existing.trigramRowid, document.source, document.sourceId) > 0) {
      deletedTrigram.push(existing.trigramRowid)
    }
  }
  if (document.text.length === 0) {
    deleteMapRow(db, document.source, document.sourceId)
    recordFtsChanges(db, { deleted: deletedUnicode, inserted: [] }, { deleted: deletedTrigram, inserted: [] })
    return
  }
  const unicode = db.prepare(
    `INSERT INTO ${UNICODE_TABLE} (text, source, source_id, project_id, session_id) VALUES (?, ?, ?, ?, ?)`,
  ).run(document.text, document.source, document.sourceId, document.projectId, document.sessionId)
  const trigram = db.prepare(
    `INSERT INTO ${TRIGRAM_TABLE} (text, source, source_id, project_id, session_id) VALUES (?, ?, ?, ?, ?)`,
  ).run(document.text, document.source, document.sourceId, document.projectId, document.sessionId)
  const unicodeRowid = Number(unicode.lastInsertRowid)
  const trigramRowid = Number(trigram.lastInsertRowid)
  writeMapRow(db, {
    source: document.source,
    source_id: document.sourceId,
    unicode_rowid: unicodeRowid,
    trigram_rowid: trigramRowid,
    session_id: document.sessionId,
    project_id: document.projectId,
    text_hash: hash,
  })
  recordFtsChanges(
    db,
    { deleted: deletedUnicode, inserted: [unicodeRowid] },
    { deleted: deletedTrigram, inserted: [trigramRowid] },
  )
}

/** Remove one document from both FTS tables. */
export function deleteSearchDocumentSync(db: DatabaseSync, source: string, sourceId: string): void {
  const existing = findSearchRowids(db, source, sourceId, false)
  const deletedUnicode: number[] = []
  const deletedTrigram: number[] = []
  if (existing !== undefined) {
    if (existing.unicodeRowid !== null
      && deleteByRowid(db, UNICODE_TABLE, existing.unicodeRowid, source, sourceId) > 0) {
      deletedUnicode.push(existing.unicodeRowid)
    }
    if (existing.trigramRowid !== null
      && deleteByRowid(db, TRIGRAM_TABLE, existing.trigramRowid, source, sourceId) > 0) {
      deletedTrigram.push(existing.trigramRowid)
    }
  } else if (!isSearchMapReady(db)) {
    // The build has not reached this document yet; let it delete the row when
    // it does instead of scanning both FTS tables on the live path.
    db.prepare(
      `INSERT INTO ${PENDING_DELETE_TABLE} (source, source_id) VALUES (?, ?) ON CONFLICT DO NOTHING`,
    ).run(source, sourceId)
  }
  deleteMapRow(db, source, sourceId)
  recordFtsChanges(db, { deleted: deletedUnicode, inserted: [] }, { deleted: deletedTrigram, inserted: [] })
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
  const deletedUnicode: number[] = []
  const deletedTrigram: number[] = []
  for (const row of rows) {
    const unicodeRemoved = deleteByRowid(db, UNICODE_TABLE, row.unicode_rowid, row.source, row.source_id)
    const trigramRemoved = deleteByRowid(db, TRIGRAM_TABLE, row.trigram_rowid, row.source, row.source_id)
    removed += unicodeRemoved + trigramRemoved
    if (unicodeRemoved > 0 && row.unicode_rowid !== null) deletedUnicode.push(row.unicode_rowid)
    if (trigramRemoved > 0 && row.trigram_rowid !== null) deletedTrigram.push(row.trigram_rowid)
  }
  recordFtsChanges(db, { deleted: deletedUnicode, inserted: [] }, { deleted: deletedTrigram, inserted: [] })
  return removed
}

/** Remove every FTS row of one session. */
export function deleteSessionSearchDocumentsSync(db: DatabaseSync, sessionId: string): number {
  const ready = isSearchMapReady(db)
  // Delete the rows the map already knows about; while the map is still
  // building, the build pass removes the rest and search filters the scope.
  const removed = deleteMappedRows(db, 'session_id = ?', [sessionId])
  if (!ready) recordPendingScopeDelete(db, 'session', sessionId)
  db.prepare(`DELETE FROM ${MAP_TABLE} WHERE session_id = ?`).run(sessionId)
  return removed
}

/** Remove every FTS row of one project. */
export function deleteProjectSearchDocumentsSync(db: DatabaseSync, projectId: string): number {
  const ready = isSearchMapReady(db)
  const removed = deleteMappedRows(db, 'project_id = ?', [projectId])
  if (!ready) recordPendingScopeDelete(db, 'project', projectId)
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
  if (hasPendingScopeDeletes(db)) {
    sql += ` AND NOT EXISTS (
      SELECT 1 FROM ${PENDING_SCOPE_DELETE_TABLE} p
      WHERE (p.kind = 'session' AND p.scope_id = ${table}.session_id)
         OR (p.kind = 'project' AND p.scope_id = ${table}.project_id)
    )`
  }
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
  const pending = hasPendingScopeDeletes(db)
  if (isSearchMapReady(db)) {
    const row = db.prepare(
      `SELECT session_id, MIN(unicode_rowid) AS first_row FROM ${MAP_TABLE}
       WHERE source IN ${PRUNABLE_SOURCES} AND unicode_rowid > 0
       ${pending ? pendingScopeFilter(MAP_TABLE) : ''}
       GROUP BY session_id ORDER BY first_row ASC LIMIT 1`,
    ).get() as { session_id: string } | undefined
    return row?.session_id
  }
  const row = db.prepare(
    `SELECT session_id, MIN(rowid) AS first_row FROM ${UNICODE_TABLE}
     WHERE source IN ${PRUNABLE_SOURCES}
     ${pending ? pendingScopeFilter(UNICODE_TABLE) : ''}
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
  try {
    // FTS5 keeps one docsize row per document keyed by rowid. Counting that
    // ordinary table is O(n) over a tiny table instead of a virtual-table scan.
    const row = db.prepare(
      `SELECT COUNT(*) AS count, COALESCE(MAX(id), 0) AS max FROM ${table}_docsize`,
    ).get() as { count: number; max: number }
    return { count: row.count, max: row.max }
  } catch {
    const row = db.prepare(
      `SELECT COUNT(*) AS count, COALESCE(MAX(rowid), 0) AS max FROM ${table}`,
    ).get() as { count: number; max: number }
    return { count: row.count, max: row.max }
  }
}

function ftsMax(db: DatabaseSync, table: string): number {
  try {
    const row = db.prepare(`SELECT COALESCE(MAX(id), 0) AS max FROM ${table}_docsize`).get() as { max: number }
    return row.max
  } catch {
    const row = db.prepare(`SELECT COALESCE(MAX(rowid), 0) AS max FROM ${table}`).get() as { max: number }
    return row.max
  }
}

interface ReadyCounts {
  unicodeCount: number
  unicodeMax: number
  trigramCount: number
  trigramMax: number
}

function readReadyCounts(db: DatabaseSync): ReadyCounts | undefined {
  const rows = db.prepare(
    'SELECT key, value FROM meta WHERE key IN (?, ?, ?, ?)',
  ).all(
    MAP_READY_UNICODE_COUNT_KEY,
    MAP_READY_UNICODE_MAX_KEY,
    MAP_READY_TRIGRAM_COUNT_KEY,
    MAP_READY_TRIGRAM_MAX_KEY,
  ) as Array<{ key: string; value: string }>
  if (rows.length === 0) return undefined
  const values = new Map(rows.map(row => [row.key, row.value]))
  if (!values.has(MAP_READY_UNICODE_COUNT_KEY)) return undefined
  const number = (key: string): number => {
    const value = values.get(key)
    if (value === undefined) return 0
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return {
    unicodeCount: number(MAP_READY_UNICODE_COUNT_KEY),
    unicodeMax: number(MAP_READY_UNICODE_MAX_KEY),
    trigramCount: number(MAP_READY_TRIGRAM_COUNT_KEY),
    trigramMax: number(MAP_READY_TRIGRAM_MAX_KEY),
  }
}

function writeReadyCounts(db: DatabaseSync, counts: ReadyCounts): void {
  db.prepare(`
    INSERT INTO meta (key, value) VALUES (?, ?), (?, ?), (?, ?), (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(
    MAP_READY_UNICODE_COUNT_KEY, String(counts.unicodeCount),
    MAP_READY_UNICODE_MAX_KEY, String(counts.unicodeMax),
    MAP_READY_TRIGRAM_COUNT_KEY, String(counts.trigramCount),
    MAP_READY_TRIGRAM_MAX_KEY, String(counts.trigramMax),
  )
}

function applyTableChange(
  db: DatabaseSync,
  counts: ReadyCounts,
  table: 'unicode' | 'trigram',
  deleted: readonly number[],
  inserted: readonly number[],
): void {
  const validDeleted = deleted.filter(id => id > 0)
  const validInserted = inserted.filter(id => id > 0)
  if (validDeleted.length === 0 && validInserted.length === 0) return
  const countKey = table === 'unicode' ? 'unicodeCount' : 'trigramCount'
  const maxKey = table === 'unicode' ? 'unicodeMax' : 'trigramMax'
  let count = counts[countKey] + validInserted.length - validDeleted.length
  if (count < 0) count = 0
  let max = counts[maxKey]
  for (const id of validInserted) if (id > max) max = id
  const deletedMax = validDeleted.some(id => id === max)
  if (deletedMax) {
    const insertedAtOrAbove = validInserted.some(id => id >= max)
    if (!insertedAtOrAbove) {
      max = ftsMax(db, table === 'unicode' ? UNICODE_TABLE : TRIGRAM_TABLE)
    }
  }
  counts[countKey] = count
  counts[maxKey] = max
}

/**
 * Keep the ready counts in step with normal writes so the next open verifies
 * instead of rebuilding. Writes by an older build do not update these counts
 * and are still caught by the verification pass.
 */
function recordFtsChanges(
  db: DatabaseSync,
  unicode: { readonly deleted: readonly number[]; readonly inserted: readonly number[] },
  trigram: { readonly deleted: readonly number[]; readonly inserted: readonly number[] },
): void {
  if (!isSearchMapReady(db)) return
  const counts = readReadyCounts(db)
  if (counts === undefined) return
  applyTableChange(db, counts, 'unicode', unicode.deleted, unicode.inserted)
  applyTableChange(db, counts, 'trigram', trigram.deleted, trigram.inserted)
  writeReadyCounts(db, counts)
}

/** Reset the map bookkeeping before a full rebuild writes its documents. */
export function resetSearchMapForRebuild(db: DatabaseSync): void {
  db.exec(`DELETE FROM ${PENDING_DELETE_TABLE}`)
  db.exec(`DELETE FROM ${PENDING_SCOPE_DELETE_TABLE}`)
  writeReadyCounts(db, { unicodeCount: 0, unicodeMax: 0, trigramCount: 0, trigramMax: 0 })
  writeMeta(db, MAP_STATE_KEY, 'ready')
}

function resetMapCursors(db: DatabaseSync): void {
  writeMeta(db, MAP_UNICODE_CURSOR_KEY, '0')
  writeMeta(db, MAP_TRIGRAM_CURSOR_KEY, '0')
  writeMeta(db, MAP_STALE_CURSOR_KEY, '0')
  writeMeta(db, MAP_UNICODE_DONE_KEY, '0')
  writeMeta(db, MAP_TRIGRAM_DONE_KEY, '0')
  writeMeta(db, MAP_STALE_DONE_KEY, '0')
  writeMeta(db, MAP_VERIFY_UNICODE_COUNT_KEY, '0')
  writeMeta(db, MAP_VERIFY_UNICODE_MAX_KEY, '0')
  writeMeta(db, MAP_VERIFY_TRIGRAM_COUNT_KEY, '0')
  writeMeta(db, MAP_VERIFY_TRIGRAM_MAX_KEY, '0')
  writeMeta(db, MAP_BUILD_UNICODE_COUNT_KEY, '0')
  writeMeta(db, MAP_BUILD_UNICODE_MAX_KEY, '0')
  writeMeta(db, MAP_BUILD_TRIGRAM_COUNT_KEY, '0')
  writeMeta(db, MAP_BUILD_TRIGRAM_MAX_KEY, '0')
}

/**
 * Decide whether the map needs a rebuild or a verification pass. A cheap
 * count/max comparison catches inserts, deletes and non-max replaces made by
 * an older build; a full verification pass catches rowid reuse and stale
 * entries. Both run in bounded steps through {@link advanceSearchMapStep}.
 * A pass interrupted by a crash is restarted from scratch because its cursors
 * cannot be trusted after an older build wrote to the FTS tables.
 */
export function prepareSearchMap(db: DatabaseSync): void {
  const state = readMeta(db, MAP_STATE_KEY)
  if (state === 'building' || state === 'verifying') {
    writeMeta(db, MAP_STATE_KEY, 'building')
    resetMapCursors(db)
    return
  }
  const hasMapRow = db.prepare(`SELECT 1 AS present FROM ${MAP_TABLE} LIMIT 1`).get() !== undefined
  if (!hasMapRow) {
    writeMeta(db, MAP_STATE_KEY, 'building')
    resetMapCursors(db)
    return
  }
  // The verification pass counts the map rows it walks, so the open path does
  // not need a synchronous COUNT(*) over the whole map or the FTS tables.
  writeMeta(db, MAP_STATE_KEY, 'verifying')
  resetMapCursors(db)
  writeMeta(db, MAP_UNICODE_DONE_KEY, '1')
  writeMeta(db, MAP_TRIGRAM_DONE_KEY, '1')
}

function ftsRowidBatch(db: DatabaseSync, table: string, cursor: number, limit: number): number[] {
  try {
    // FTS5 keeps one docsize row per document keyed by rowid; reading it is a
    // cheap ordered range scan, unlike a rowid range on the virtual table.
    const rows = db.prepare(
      `SELECT id FROM ${table}_docsize WHERE id > ? ORDER BY id LIMIT ?`,
    ).all(cursor, limit) as Array<{ id: number }>
    return rows.map(row => row.id)
  } catch {
    const rows = db.prepare(
      `SELECT rowid FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
    ).all(cursor, limit) as Array<{ rowid: number }>
    return rows.map(row => row.rowid)
  }
}

function readBatchSize(db: DatabaseSync): number {
  const value = readNumberMeta(db, MAP_BATCH_KEY)
  if (value < MAP_MIN_BATCH || value > MAP_MAX_BATCH) return MAP_BATCH
  return Math.floor(value)
}

function adaptBatchSize(db: DatabaseSync, batchSize: number, elapsedMs: number, budgetMs: number): number {
  const budget = Math.max(1, budgetMs)
  let next = batchSize
  if (elapsedMs > budget / 2) next = Math.max(MAP_MIN_BATCH, Math.floor(batchSize / 2))
  else if (elapsedMs < budget / 4) next = Math.min(MAP_MAX_BATCH, batchSize * 2)
  if (next !== batchSize) writeMeta(db, MAP_BATCH_KEY, String(next))
  return next
}

/**
 * Map one batch of FTS rowids. Duplicate `(source, source_id)` rows are
 * collapsed by keeping the newest rowid and deleting the older row, which
 * matches the old delete-all-then-insert semantics and keeps the map count
 * equal to the FTS count.
 */
function processMapBatch(
  db: DatabaseSync,
  table: string,
  column: 'unicode_rowid' | 'trigram_rowid',
  ids: readonly number[],
): { count: number; max: number } {
  const selectMap = db.prepare(
    `SELECT source, source_id, unicode_rowid, trigram_rowid, session_id, project_id, text_hash FROM ${MAP_TABLE} WHERE source = ? AND source_id = ?`,
  )
  const selectPending = db.prepare(
    `SELECT 1 AS present FROM ${PENDING_DELETE_TABLE} WHERE source = ? AND source_id = ?`,
  )
  const insertMap = db.prepare(
    `INSERT INTO ${MAP_TABLE} (source, source_id, unicode_rowid, trigram_rowid, session_id, project_id, text_hash) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
  const updateMap = db.prepare(
    `UPDATE ${MAP_TABLE} SET ${column} = ?, session_id = ?, project_id = ?, text_hash = ? WHERE source = ? AND source_id = ?`,
  )
  const deleteFts = db.prepare(
    `DELETE FROM ${table} WHERE rowid = ? AND source = ? AND source_id = ?`,
  )
  const deleteMap = db.prepare(`DELETE FROM ${MAP_TABLE} WHERE source = ? AND source_id = ?`)
  const pendingScopes = hasPendingScopeDeletes(db)
  const pendingDeletes = db.prepare(`SELECT 1 AS present FROM ${PENDING_DELETE_TABLE} LIMIT 1`).get() !== undefined
  let count = 0
  let max = 0
  if (ids.length === 0) return { count, max }
  const placeholders = ids.map(() => '?').join(', ')
  const rows = db.prepare(
    `SELECT id AS rowid, c1 AS source, c2 AS source_id, c4 AS session_id, c3 AS project_id, c0 AS text FROM ${table}_content WHERE id IN (${placeholders})`,
  ).all(...ids) as unknown as FtsRow[]
  for (const row of rows) {
    if (pendingDeletes && selectPending.get(row.source, row.source_id) !== undefined) {
      deleteFts.run(row.rowid, row.source, row.source_id)
      continue
    }
    if (pendingScopes && isScopePendingDelete(db, row.session_id, row.project_id)) {
      deleteFts.run(row.rowid, row.source, row.source_id)
      deleteMap.run(row.source, row.source_id)
      continue
    }
    const hash = textHash(row.text)
    const mapped = selectMap.get(row.source, row.source_id) as MapRow | undefined
    if (mapped === undefined) {
      insertMap.run(
        row.source,
        row.source_id,
        column === 'unicode_rowid' ? row.rowid : null,
        column === 'trigram_rowid' ? row.rowid : null,
        row.session_id,
        row.project_id,
        hash,
      )
      count += 1
      if (row.rowid > max) max = row.rowid
      continue
    }
    const existing = mapped[column]
    if (existing !== null && existing > 0 && existing !== row.rowid) {
      if (row.rowid > existing) {
        deleteFts.run(existing, row.source, row.source_id)
        updateMap.run(row.rowid, row.session_id, row.project_id, hash, row.source, row.source_id)
        if (row.rowid > max) max = row.rowid
      } else {
        deleteFts.run(row.rowid, row.source, row.source_id)
      }
      continue
    }
    updateMap.run(row.rowid, row.session_id, row.project_id, hash, row.source, row.source_id)
    count += 1
    if (row.rowid > max) max = row.rowid
  }
  return { count, max }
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
      const batchSize = readBatchSize(db)
      const ids = ftsRowidBatch(db, UNICODE_TABLE, cursor, batchSize)
      const started = performance.now()
      if (ids.length === 0) {
        writeMeta(db, MAP_UNICODE_DONE_KEY, '1')
      } else {
        const kept = processMapBatch(db, UNICODE_TABLE, 'unicode_rowid', ids)
        writeMeta(db, MAP_BUILD_UNICODE_COUNT_KEY, String(readNumberMeta(db, MAP_BUILD_UNICODE_COUNT_KEY) + kept.count))
        writeMeta(db, MAP_BUILD_UNICODE_MAX_KEY, String(Math.max(readNumberMeta(db, MAP_BUILD_UNICODE_MAX_KEY), kept.max)))
        writeMeta(db, MAP_UNICODE_CURSOR_KEY, String(ids[ids.length - 1] ?? cursor))
        if (ids.length < batchSize) writeMeta(db, MAP_UNICODE_DONE_KEY, '1')
      }
      adaptBatchSize(db, batchSize, performance.now() - started, budgetMs)
      if (performance.now() >= deadline) return false
      continue
    }
    if (!readBoolMeta(db, MAP_TRIGRAM_DONE_KEY)) {
      const cursor = readNumberMeta(db, MAP_TRIGRAM_CURSOR_KEY)
      const batchSize = readBatchSize(db)
      const ids = ftsRowidBatch(db, TRIGRAM_TABLE, cursor, batchSize)
      const started = performance.now()
      if (ids.length === 0) {
        writeMeta(db, MAP_TRIGRAM_DONE_KEY, '1')
      } else {
        const kept = processMapBatch(db, TRIGRAM_TABLE, 'trigram_rowid', ids)
        writeMeta(db, MAP_BUILD_TRIGRAM_COUNT_KEY, String(readNumberMeta(db, MAP_BUILD_TRIGRAM_COUNT_KEY) + kept.count))
        writeMeta(db, MAP_BUILD_TRIGRAM_MAX_KEY, String(Math.max(readNumberMeta(db, MAP_BUILD_TRIGRAM_MAX_KEY), kept.max)))
        writeMeta(db, MAP_TRIGRAM_CURSOR_KEY, String(ids[ids.length - 1] ?? cursor))
        if (ids.length < batchSize) writeMeta(db, MAP_TRIGRAM_DONE_KEY, '1')
      }
      adaptBatchSize(db, batchSize, performance.now() - started, budgetMs)
      if (performance.now() >= deadline) return false
      continue
    }
    if (!readBoolMeta(db, MAP_STALE_DONE_KEY)) {
      const cursor = readNumberMeta(db, MAP_STALE_CURSOR_KEY)
      const batchSize = readBatchSize(db)
      const started = performance.now()
      const rows = db.prepare(`
        SELECT m.rowid AS map_rowid, m.source, m.source_id, m.unicode_rowid, m.trigram_rowid,
               m.session_id, m.project_id, m.text_hash,
               u.source AS u_source, u.source_id AS u_source_id, u.session_id AS u_session_id,
               u.project_id AS u_project_id, u.text AS u_text,
               t.source AS t_source, t.source_id AS t_source_id
        FROM ${MAP_TABLE} m
        LEFT JOIN ${UNICODE_TABLE} u ON u.rowid = m.unicode_rowid
        LEFT JOIN ${TRIGRAM_TABLE} t ON t.rowid = m.trigram_rowid
        WHERE m.rowid > ? ORDER BY m.rowid LIMIT ?
      `).all(cursor, batchSize) as Array<{
        map_rowid: number
        source: string
        source_id: string
        unicode_rowid: number | null
        trigram_rowid: number | null
        session_id: string
        project_id: string
        text_hash: string | null
        u_source: string | null
        u_source_id: string | null
        u_session_id: string | null
        u_project_id: string | null
        u_text: string | null
        t_source: string | null
        t_source_id: string | null
      }>
      if (rows.length === 0) {
        writeMeta(db, MAP_STALE_DONE_KEY, '1')
      } else {
        const last = rows[rows.length - 1]?.map_rowid ?? cursor
        const updateUnicode = db.prepare(
          `UPDATE ${MAP_TABLE} SET unicode_rowid = ?, text_hash = ? WHERE rowid = ?`,
        )
        const updateTrigram = db.prepare(
          `UPDATE ${MAP_TABLE} SET trigram_rowid = ? WHERE rowid = ?`,
        )
        const deleteMap = db.prepare(`DELETE FROM ${MAP_TABLE} WHERE rowid = ?`)
        let unicodeCount = 0
        let unicodeMax = 0
        let trigramCount = 0
        let trigramMax = 0
        for (const row of rows) {
          let unicodeRowid = row.unicode_rowid
          let trigramRowid = row.trigram_rowid
          let hash = row.text_hash
          if (unicodeRowid !== null && unicodeRowid > 0) {
            const matches = row.u_source === row.source && row.u_source_id === row.source_id
            if (!matches) {
              unicodeRowid = ABSENT_ROWID
            } else {
              if (row.u_session_id !== row.session_id || row.u_project_id !== row.project_id) {
                // An older build changed the owner columns in place; rebuild.
                writeMeta(db, MAP_STATE_KEY, 'building')
                resetMapCursors(db)
                return false
              }
              const currentHash = textHash(row.u_text ?? '')
              if (hash === null) {
                hash = currentHash
              } else if (hash !== currentHash) {
                // An older build replaced the text in place; rebuild.
                writeMeta(db, MAP_STATE_KEY, 'building')
                resetMapCursors(db)
                return false
              }
            }
          }
          if (trigramRowid !== null && trigramRowid > 0) {
            const matches = row.t_source === row.source && row.t_source_id === row.source_id
            if (!matches) trigramRowid = ABSENT_ROWID
          }
          if (unicodeRowid !== row.unicode_rowid || hash !== row.text_hash) {
            updateUnicode.run(unicodeRowid, hash, row.map_rowid)
          }
          if (trigramRowid !== row.trigram_rowid) {
            updateTrigram.run(trigramRowid, row.map_rowid)
          }
          const unicodePresent = unicodeRowid !== null && unicodeRowid > 0
          const trigramPresent = trigramRowid !== null && trigramRowid > 0
          if (!unicodePresent && !trigramPresent) {
            deleteMap.run(row.map_rowid)
          } else {
            if (unicodeRowid !== null && unicodeRowid > 0) {
              unicodeCount += 1
              if (unicodeRowid > unicodeMax) unicodeMax = unicodeRowid
            }
            if (trigramRowid !== null && trigramRowid > 0) {
              trigramCount += 1
              if (trigramRowid > trigramMax) trigramMax = trigramRowid
            }
          }
        }
        const totalUnicodeCount = readNumberMeta(db, MAP_VERIFY_UNICODE_COUNT_KEY) + unicodeCount
        const totalUnicodeMax = Math.max(readNumberMeta(db, MAP_VERIFY_UNICODE_MAX_KEY), unicodeMax)
        const totalTrigramCount = readNumberMeta(db, MAP_VERIFY_TRIGRAM_COUNT_KEY) + trigramCount
        const totalTrigramMax = Math.max(readNumberMeta(db, MAP_VERIFY_TRIGRAM_MAX_KEY), trigramMax)
        writeMeta(db, MAP_VERIFY_UNICODE_COUNT_KEY, String(totalUnicodeCount))
        writeMeta(db, MAP_VERIFY_UNICODE_MAX_KEY, String(totalUnicodeMax))
        writeMeta(db, MAP_VERIFY_TRIGRAM_COUNT_KEY, String(totalTrigramCount))
        writeMeta(db, MAP_VERIFY_TRIGRAM_MAX_KEY, String(totalTrigramMax))
        writeMeta(db, MAP_STALE_CURSOR_KEY, String(last))
        if (rows.length < batchSize) writeMeta(db, MAP_STALE_DONE_KEY, '1')
      }
      adaptBatchSize(db, batchSize, performance.now() - started, budgetMs)
      if (performance.now() >= deadline) return false
      continue
    }
    const verifyUnicodeCount = readNumberMeta(db, MAP_VERIFY_UNICODE_COUNT_KEY)
    const verifyUnicodeMax = readNumberMeta(db, MAP_VERIFY_UNICODE_MAX_KEY)
    const verifyTrigramCount = readNumberMeta(db, MAP_VERIFY_TRIGRAM_COUNT_KEY)
    const verifyTrigramMax = readNumberMeta(db, MAP_VERIFY_TRIGRAM_MAX_KEY)
    const currentState = readMeta(db, MAP_STATE_KEY)
    let expectedUnicodeCount: number
    let expectedUnicodeMax: number
    let expectedTrigramCount: number
    let expectedTrigramMax: number
    if (currentState === 'building') {
      expectedUnicodeCount = readNumberMeta(db, MAP_BUILD_UNICODE_COUNT_KEY)
      expectedUnicodeMax = readNumberMeta(db, MAP_BUILD_UNICODE_MAX_KEY)
      expectedTrigramCount = readNumberMeta(db, MAP_BUILD_TRIGRAM_COUNT_KEY)
      expectedTrigramMax = readNumberMeta(db, MAP_BUILD_TRIGRAM_MAX_KEY)
    } else if (readMeta(db, MAP_READY_UNICODE_COUNT_KEY) !== undefined) {
      expectedUnicodeCount = readNumberMeta(db, MAP_READY_UNICODE_COUNT_KEY)
      expectedUnicodeMax = readNumberMeta(db, MAP_READY_UNICODE_MAX_KEY)
      expectedTrigramCount = readNumberMeta(db, MAP_READY_TRIGRAM_COUNT_KEY)
      expectedTrigramMax = readNumberMeta(db, MAP_READY_TRIGRAM_MAX_KEY)
    } else {
      const unicode = ftsCounts(db, UNICODE_TABLE)
      const trigram = ftsCounts(db, TRIGRAM_TABLE)
      expectedUnicodeCount = unicode.count
      expectedUnicodeMax = unicode.max
      expectedTrigramCount = trigram.count
      expectedTrigramMax = trigram.max
    }
    const matches = verifyUnicodeCount === expectedUnicodeCount
      && verifyUnicodeMax === expectedUnicodeMax
      && verifyTrigramCount === expectedTrigramCount
      && verifyTrigramMax === expectedTrigramMax
      && ftsMax(db, UNICODE_TABLE) === verifyUnicodeMax
      && ftsMax(db, TRIGRAM_TABLE) === verifyTrigramMax
    if (!matches) {
      // An older build wrote while this pass was running; rebuild from scratch.
      writeMeta(db, MAP_STATE_KEY, 'building')
      resetMapCursors(db)
      return false
    }
    writeMeta(db, MAP_READY_UNICODE_COUNT_KEY, String(verifyUnicodeCount))
    writeMeta(db, MAP_READY_UNICODE_MAX_KEY, String(verifyUnicodeMax))
    writeMeta(db, MAP_READY_TRIGRAM_COUNT_KEY, String(verifyTrigramCount))
    writeMeta(db, MAP_READY_TRIGRAM_MAX_KEY, String(verifyTrigramMax))
    db.exec(`DELETE FROM ${PENDING_DELETE_TABLE}`)
    db.exec(`DELETE FROM ${PENDING_SCOPE_DELETE_TABLE}`)
    writeMeta(db, MAP_STATE_KEY, 'ready')
    return true
  }
}
