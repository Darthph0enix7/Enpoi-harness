/**
 * Durable live-embed queue in `context.db` (migration v4). A chunk is written
 * here in the same turn it is indexed, so an abrupt exit cannot lose queued
 * chunks; the indexer drains it on the next boot and deletes each row only
 * after its vector is committed.
 *
 * @module @deepseek-ai/dsh-context-recall/queue-store
 */

import type { DatabaseSync } from 'node:sqlite'
import type { RecallChunk, RecallSource } from './documents.ts'

interface QueueRow {
  chunk_id: string
  project_id: string
  session_id: string
  source: RecallSource
  source_id: string
  chunk_index: number
  text: string
  created_at: string
}

/**
 * Persist one embeddable chunk. The text is stored so a crash can resume
 * without replaying the session log; a re-add updates the text in place.
 * @param db - open project database.
 * @param chunk - chunk that needs a vector.
 * @param now - enqueue timestamp.
 */
export function enqueueChunk(db: DatabaseSync, chunk: RecallChunk, now: Date = new Date()): void {
  db.prepare(`
    INSERT INTO embed_queue
      (chunk_id, project_id, session_id, source, source_id, chunk_index, text, created_at, enqueued_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chunk_id) DO UPDATE SET
      project_id = excluded.project_id,
      session_id = excluded.session_id,
      source = excluded.source,
      source_id = excluded.source_id,
      chunk_index = excluded.chunk_index,
      text = excluded.text,
      created_at = excluded.created_at
  `).run(
    chunk.id,
    chunk.projectId,
    chunk.sessionId,
    chunk.source,
    chunk.sourceId,
    chunk.chunkIndex,
    chunk.text,
    chunk.createdAt,
    now.toISOString(),
  )
}

/** Remove one chunk after its vector is committed. */
export function dequeueChunk(db: DatabaseSync, chunkId: string): number {
  return Number(db.prepare('DELETE FROM embed_queue WHERE chunk_id = ?').run(chunkId).changes)
}

/** Remove every queued chunk for one project (project deletion). */
export function deleteProjectQueue(db: DatabaseSync, projectId: string): number {
  return Number(db.prepare('DELETE FROM embed_queue WHERE project_id = ?').run(projectId).changes)
}

function toChunk(row: QueueRow): RecallChunk {
  return {
    id: row.chunk_id,
    projectId: row.project_id,
    sessionId: row.session_id,
    source: row.source,
    sourceId: row.source_id,
    chunkIndex: row.chunk_index,
    text: row.text,
    createdAt: row.created_at,
    status: 'active' as const,
    embed: true,
  }
}

/**
 * Load the pending queue for one project in enqueue order.
 * @param db - open project database.
 * @param projectId - project scope.
 * @returns durable chunks in FIFO order.
 */
export function loadQueue(db: DatabaseSync, projectId: string): RecallChunk[] {
  const rows = db.prepare(
    'SELECT chunk_id, project_id, session_id, source, source_id, chunk_index, text, created_at FROM embed_queue WHERE project_id = ? ORDER BY enqueued_at ASC, chunk_id ASC',
  ).all(projectId) as unknown as QueueRow[]
  return rows.map(toChunk)
}

/** Load one durable queued chunk by id (used to detect a text change mid-flight). */
export function loadQueuedChunk(db: DatabaseSync, chunkId: string): RecallChunk | undefined {
  const row = db.prepare(
    'SELECT chunk_id, project_id, session_id, source, source_id, chunk_index, text, created_at FROM embed_queue WHERE chunk_id = ?',
  ).get(chunkId) as QueueRow | undefined
  return row === undefined ? undefined : toChunk(row)
}

/** Number of pending queue rows for one project (diagnostics/tests). */
export function queueSize(db: DatabaseSync, projectId: string): number {
  const row = db.prepare('SELECT COUNT(*) AS count FROM embed_queue WHERE project_id = ?').get(projectId) as { count: number }
  return Number(row.count)
}
