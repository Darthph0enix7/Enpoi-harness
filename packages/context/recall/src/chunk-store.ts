/**
 * Recall chunk metadata in `recall_chunks` (migration v3). This table carries
 * the fields the FTS tables do not: stable creation time, actor, status,
 * turn/seq pointers and the source-specific pointer payload rendered by the
 * time-aware result format (D3 §7.3).
 *
 * @module @deepseek-ai/dsh-context-recall/chunk-store
 */

import type { DatabaseSync } from 'node:sqlite'
import { isSearchMapReady } from '@deepseek-ai/dsh-context-store'
import type { RecallChunk, RecallSource } from './documents.ts'

/** One persisted chunk metadata row. */
export interface StoredChunk {
  readonly id: string
  readonly projectId: string
  readonly sessionId: string
  readonly source: RecallSource
  readonly sourceId: string
  readonly chunkIndex: number
  readonly text: string
  readonly createdAt: string
  readonly actor?: string | undefined
  readonly status: 'active' | 'superseded' | 'done'
  readonly turn?: number | undefined
  readonly seqFrom?: number | undefined
  readonly seqTo?: number | undefined
  readonly pointer?: Record<string, unknown> | undefined
  readonly data?: Record<string, unknown> | undefined
}

interface ChunkRow {
  id: string
  project_id: string
  session_id: string
  source: RecallSource
  source_id: string
  chunk_index: number
  created_at: string
  actor: string | null
  status: 'active' | 'superseded' | 'done'
  turn: number | null
  seq_from: number | null
  seq_to: number | null
  pointer: string | null
  data: string | null
  text?: string
}

/** Parse a JSON column, returning undefined on malformed or absent data. */
function parseJson(value: string | null): Record<string, unknown> | undefined {
  if (value === null) return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/** Insert or update one chunk metadata row. */
export function upsertChunkMeta(db: DatabaseSync, chunk: RecallChunk): void {
  db.prepare(`
    INSERT INTO recall_chunks
      (id, project_id, session_id, source, source_id, chunk_index, created_at, actor, status, turn, seq_from, seq_to, pointer, data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      project_id = excluded.project_id,
      session_id = excluded.session_id,
      source = excluded.source,
      source_id = excluded.source_id,
      chunk_index = excluded.chunk_index,
      created_at = excluded.created_at,
      actor = excluded.actor,
      status = excluded.status,
      turn = excluded.turn,
      seq_from = excluded.seq_from,
      seq_to = excluded.seq_to,
      pointer = excluded.pointer,
      data = excluded.data
  `).run(
    chunk.id,
    chunk.projectId,
    chunk.sessionId,
    chunk.source,
    chunk.sourceId,
    chunk.chunkIndex,
    chunk.createdAt,
    chunk.actor ?? null,
    chunk.status,
    chunk.turn ?? null,
    chunk.seqFrom ?? null,
    chunk.seqTo ?? null,
    chunk.pointer === undefined ? null : JSON.stringify(chunk.pointer),
    chunk.data === undefined ? null : JSON.stringify(chunk.data),
  )
}

/** Remove every chunk metadata row for one source identity. */
export function deleteChunkMeta(db: DatabaseSync, source: RecallSource, sourceId: string): number {
  return Number(db.prepare('DELETE FROM recall_chunks WHERE source = ? AND source_id = ?').run(source, sourceId).changes)
}

/** Remove one session's chunk metadata rows. */
export function deleteSessionChunkMeta(db: DatabaseSync, sessionId: string): number {
  return Number(db.prepare('DELETE FROM recall_chunks WHERE session_id = ?').run(sessionId).changes)
}

/**
 * Load the metadata for one source identity.
 * @param db - open project database.
 * @param source - source family.
 * @param sourceId - source row id.
 * @returns stored rows ordered by chunk index.
 */
export function loadChunksBySource(db: DatabaseSync, source: RecallSource, sourceId: string): StoredChunk[] {
  const rows = db.prepare(
    'SELECT * FROM recall_chunks WHERE source = ? AND source_id = ? ORDER BY chunk_index ASC',
  ).all(source, sourceId) as unknown as ChunkRow[]
  return rows.map(row => ({
    id: row.id,
    projectId: row.project_id,
    sessionId: row.session_id,
    source: row.source,
    sourceId: row.source_id,
    chunkIndex: row.chunk_index,
    text: '',
    createdAt: row.created_at,
    actor: row.actor ?? undefined,
    status: row.status,
    turn: row.turn ?? undefined,
    seqFrom: row.seq_from ?? undefined,
    seqTo: row.seq_to ?? undefined,
    pointer: parseJson(row.pointer),
    data: parseJson(row.data),
  }))
}

/** One embeddable chunk with its text, for (re-)embedding. */
export interface EmbeddableChunk {
  readonly id: string
  readonly source: RecallSource
  readonly sourceId: string
  readonly sessionId: string
  readonly text: string
  readonly createdAt: string
}

/** Chunks read per batch before yielding to the event loop. */
const LIST_BATCH = 1000
/** Time budget before a batch loop yields a real event-loop turn. */
const LIST_YIELD_MS = 12

/**
 * List every embeddable chunk of one project, joined with its FTS text.
 * Trace (FTS-only) and any chunk without text are excluded. The scan is
 * paginated by chunk id and yields between batches so a large project does
 * not block the event loop.
 * @param db - open project database.
 * @param projectId - project scope.
 * @returns chunks in stable id order (resumable re-embed).
 */
export async function listEmbeddableChunks(db: DatabaseSync, projectId: string): Promise<EmbeddableChunk[]> {
  const textQuery = isSearchMapReady(db)
    ? `COALESCE(
         (SELECT f.text FROM fts_doc_map m
          JOIN fts_unicode f ON f.rowid = m.unicode_rowid
          WHERE m.source = c.source AND m.source_id = c.source_id
            AND f.source = c.source AND f.source_id = c.source_id),
         ''
       )`
    : `COALESCE(
         (SELECT f.text FROM fts_unicode f WHERE f.source = c.source AND f.source_id = c.source_id ORDER BY f.rowid LIMIT 1),
         ''
       )`
  const statement = db.prepare(`
    SELECT c.id, c.source, c.source_id, c.session_id, c.created_at,
           ${textQuery} AS text
    FROM recall_chunks c
    WHERE c.project_id = ? AND c.source != 'trace' AND c.id > ?
    ORDER BY c.id ASC
    LIMIT ?
  `)
  const chunks: EmbeddableChunk[] = []
  let cursor = ''
  let lastYield = performance.now()
  for (;;) {
    const rows = statement.all(projectId, cursor, LIST_BATCH) as Array<{
      id: string
      source: RecallSource
      source_id: string
      session_id: string
      created_at: string
      text: string
    }>
    if (rows.length === 0) break
    for (const row of rows) {
      if (row.text.length === 0) continue
      chunks.push({
        id: row.id,
        source: row.source,
        sourceId: row.source_id,
        sessionId: row.session_id,
        text: row.text,
        createdAt: row.created_at,
      })
    }
    cursor = rows[rows.length - 1]?.id ?? cursor
    if (rows.length < LIST_BATCH) break
    if (performance.now() - lastYield >= LIST_YIELD_MS) {
      await new Promise(resolve => setImmediate(resolve))
      lastYield = performance.now()
    }
  }
  return chunks
}
