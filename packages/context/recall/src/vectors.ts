/**
 * Int8 vector storage and exact cosine scan over `embedding_vectors` (D3 §10.2).
 * Vectors are namespaced by the index fingerprint (`model_key`); a scan is a
 * full exact pass suitable for the default 300k-chunk ceiling. ANN is a seam
 * only: {@link shouldUseAnn} reports when a deployment must swap the scan for
 * an index (sqlite-vec / HNSW), and the scan remains the correctness baseline.
 *
 * @module @deepseek-ai/dsh-context-recall/vectors
 */

import type { DatabaseSync } from 'node:sqlite'
import type { Int8Vector } from '@deepseek-ai/dsh-embedder'
import { quantizedCosine } from '@deepseek-ai/dsh-embedder'

/** Scalar type accepted by the node:sqlite statements used here. */
type SqlValue = string | number | null | Uint8Array

/** One stored vector row. */
export interface VectorRow {
  readonly id: string
  readonly projectId: string
  readonly source: string
  readonly sourceId: string
  readonly modelKey: string
  readonly dimensions: number
  readonly vector: Int8Vector
  readonly createdAt: string
  /** Hash of the text the vector was built from; absent for older rows. */
  readonly textHash?: string | undefined
}

/** One exact-scan hit. */
export interface VectorHit {
  readonly id: string
  readonly source: string
  readonly sourceId: string
  readonly score: number
}

/** Default chunk count above which a deployment should switch to ANN. */
export const DEFAULT_ANN_THRESHOLD = 300_000

/**
 * Whether the exact scan should be replaced by an ANN index.
 * @param count - vector rows in the active namespace.
 * @param threshold - configured ceiling; defaults to {@link DEFAULT_ANN_THRESHOLD}.
 * @returns true when an ANN index is required.
 */
export function shouldUseAnn(count: number, threshold: number = DEFAULT_ANN_THRESHOLD): boolean {
  return threshold > 0 && count > threshold
}

/**
 * Encode one int8 vector as 4-byte little-endian float32 scale followed by the
 * int8 components.
 * @param vector - quantized vector.
 * @returns SQLite BLOB bytes.
 */
export function encodeVector(vector: Int8Vector): Uint8Array {
  const out = new Uint8Array(4 + vector.values.length)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setFloat32(0, vector.scale, true)
  out.set(vector.values, 4)
  return out
}

/**
 * Decode one BLOB produced by {@link encodeVector}.
 * @param blob - stored bytes.
 * @returns the quantized vector.
 */
export function decodeVector(blob: Uint8Array): Int8Vector {
  if (blob.byteLength < 4) throw new TypeError('vector blob is shorter than its scale header')
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  const scale = view.getFloat32(0, true)
  return { scale, values: new Int8Array(blob.subarray(4)) }
}

/** Stable row id: one chunk can live in several namespaces without collision. */
export function vectorId(modelKey: string, chunkId: string): string {
  return `${modelKey}:${chunkId}`
}

/**
 * Insert or replace one vector row.
 * @param db - open project database.
 * @param row - vector row (namespace in `modelKey`).
 */
export function upsertVector(db: DatabaseSync, row: VectorRow): void {
  const id = vectorId(row.modelKey, row.id)
  const blob = encodeVector(row.vector)
  db.prepare(`
    INSERT INTO embedding_vectors (id, project_id, source, source_id, model_key, dimensions, vector, created_at, text_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      project_id = excluded.project_id,
      source = excluded.source,
      source_id = excluded.source_id,
      model_key = excluded.model_key,
      dimensions = excluded.dimensions,
      vector = excluded.vector,
      created_at = excluded.created_at,
      text_hash = excluded.text_hash
  `).run(id, row.projectId, row.source, row.sourceId, row.modelKey, row.dimensions, blob, row.createdAt, row.textHash ?? null)
}

/** Number of vectors in one namespace. */
export function countVectors(db: DatabaseSync, projectId: string, modelKey: string): number {
  const row = db.prepare(
    'SELECT COUNT(*) AS count FROM embedding_vectors WHERE project_id = ? AND model_key = ?',
  ).get(projectId, modelKey) as { count: number }
  return row.count
}

/** Vectors read per batch before yielding to the event loop. */
const VECTOR_BATCH = 1000
/** Time budget before a vector batch loop yields a real event-loop turn. */
const VECTOR_YIELD_MS = 12

/** Chunk ids already embedded in one namespace (resumable re-embed). */
export async function embeddedChunkIds(db: DatabaseSync, projectId: string, modelKey: string): Promise<Set<string>> {
  const prefix = `${modelKey}:`
  const statement = db.prepare(
    'SELECT rowid, id FROM embedding_vectors WHERE project_id = ? AND model_key = ? AND rowid > ? ORDER BY rowid LIMIT ?',
  )
  const ids = new Set<string>()
  let cursor = 0
  let lastYield = performance.now()
  for (;;) {
    const rows = statement.all(projectId, modelKey, cursor, VECTOR_BATCH) as Array<{ rowid: number; id: string }>
    if (rows.length === 0) break
    for (const row of rows) ids.add(row.id.startsWith(prefix) ? row.id.slice(prefix.length) : row.id)
    cursor = rows[rows.length - 1]?.rowid ?? cursor
    if (rows.length < VECTOR_BATCH) break
    if (performance.now() - lastYield >= VECTOR_YIELD_MS) {
      await new Promise(resolve => setImmediate(resolve))
      lastYield = performance.now()
    }
  }
  return ids
}

/** Delete every vector of one namespace. */
export function deleteVectorsForModelKey(db: DatabaseSync, projectId: string, modelKey: string): number {
  return Number(db.prepare(
    'DELETE FROM embedding_vectors WHERE project_id = ? AND model_key = ?',
  ).run(projectId, modelKey).changes)
}

/** Delete every vector whose namespace is not the active one (post-swap GC). */
export function deleteInactiveVectors(db: DatabaseSync, projectId: string, activeModelKey: string): number {
  return Number(db.prepare(
    'DELETE FROM embedding_vectors WHERE project_id = ? AND model_key != ?',
  ).run(projectId, activeModelKey).changes)
}

/**
 * Exact cosine scan over one namespace.
 * @param db - open project database.
 * @param projectId - project scope.
 * @param modelKey - active fingerprint namespace.
 * @param query - quantized query vector.
 * @param limit - maximum hits; defaults to 50.
 * @returns best-first hits with cosine score.
 */
export async function scanVectors(
  db: DatabaseSync,
  projectId: string,
  modelKey: string,
  query: Int8Vector,
  limit = 50,
): Promise<VectorHit[]> {
  if (limit <= 0) return []
  const statement = db.prepare(
    'SELECT rowid, source, source_id, vector FROM embedding_vectors WHERE project_id = ? AND model_key = ? AND rowid > ? ORDER BY rowid LIMIT ?',
  )
  const hits: VectorHit[] = []
  let cursor = 0
  let lastYield = performance.now()
  for (;;) {
    const rows = statement.all(projectId, modelKey, cursor, VECTOR_BATCH) as Array<{
      rowid: number
      source: string
      source_id: string
      vector: Uint8Array
    }>
    if (rows.length === 0) break
    for (const row of rows) {
      let stored: Int8Vector
      try {
        stored = decodeVector(row.vector)
      } catch {
        continue
      }
      if (stored.values.length !== query.values.length) continue
      hits.push({
        id: row.source_id,
        source: row.source,
        sourceId: row.source_id,
        score: quantizedCosine(query, stored),
      })
    }
    cursor = rows[rows.length - 1]?.rowid ?? cursor
    if (rows.length < VECTOR_BATCH) break
    if (performance.now() - lastYield >= VECTOR_YIELD_MS) {
      await new Promise(resolve => setImmediate(resolve))
      lastYield = performance.now()
    }
  }
  hits.sort((left, right) => right.score - left.score)
  return hits.slice(0, limit)
}

/** Raw SQL parameters helper retained for tests. */
export type VectorSqlValue = SqlValue
