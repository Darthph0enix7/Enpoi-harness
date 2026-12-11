/**
 * Full-text documents and queries for `context.db`. Two FTS5 tables share
 * the same rows: `unicode61 remove_diacritics 2` for natural-language recall
 * (German and Turkish diacritics fold) and `trigram` for path and identifier
 * substring matching. Vectors are a later lane.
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

/** Insert or replace one document in both FTS tables. */
export function upsertSearchDocumentSync(db: DatabaseSync, document: SearchDocument): void {
  deleteSearchDocumentSync(db, document.source, document.sourceId)
  if (document.text.length === 0) return
  for (const table of [UNICODE_TABLE, TRIGRAM_TABLE]) {
    db.prepare(
      `INSERT INTO ${table} (text, source, source_id, project_id, session_id) VALUES (?, ?, ?, ?, ?)`,
    ).run(document.text, document.source, document.sourceId, document.projectId, document.sessionId)
  }
}

/** Remove one document from both FTS tables. */
export function deleteSearchDocumentSync(db: DatabaseSync, source: string, sourceId: string): void {
  for (const table of [UNICODE_TABLE, TRIGRAM_TABLE]) {
    db.prepare(`DELETE FROM ${table} WHERE source = ? AND source_id = ?`).run(source, sourceId)
  }
}

/** Remove every FTS row of one session. */
export function deleteSessionSearchDocumentsSync(db: DatabaseSync, sessionId: string): number {
  let removed = 0
  for (const table of [UNICODE_TABLE, TRIGRAM_TABLE]) {
    const result = db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId)
    removed += Number(result.changes)
  }
  return removed
}

/** Remove every FTS row of one project. */
export function deleteProjectSearchDocumentsSync(db: DatabaseSync, projectId: string): number {
  let removed = 0
  for (const table of [UNICODE_TABLE, TRIGRAM_TABLE]) {
    const result = db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId)
    removed += Number(result.changes)
  }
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
  const row = db.prepare(
    `SELECT session_id, MIN(rowid) AS first_row FROM ${UNICODE_TABLE}
     WHERE source IN ('user-message', 'report', 'trace')
     GROUP BY session_id ORDER BY first_row ASC LIMIT 1`,
  ).get() as { session_id: string } | undefined
  return row?.session_id
}

/** Delete every prunable document of one session from both FTS tables. */
export function deletePrunableSessionSync(db: DatabaseSync, sessionId: string): number {
  let deleted = 0
  for (const table of [UNICODE_TABLE, TRIGRAM_TABLE]) {
    deleted += Number(db.prepare(
      `DELETE FROM ${table} WHERE session_id = ? AND source IN ('user-message', 'report', 'trace')`,
    ).run(sessionId).changes)
  }
  return deleted
}
