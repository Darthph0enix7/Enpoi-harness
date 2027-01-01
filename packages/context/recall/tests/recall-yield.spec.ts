/** Large recall scans yield to the event loop instead of blocking it. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openContextStore, type ContextStore } from '@deepseek-ai/dsh-context-store'
import { listEmbeddableChunks } from '../src/chunk-store.ts'
import { embeddedChunkIds, encodeVector, scanVectors } from '../src/vectors.ts'
import { searchRecall } from '../src/retrieval.ts'

const homes: string[] = []

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-recall-yield-'))
  homes.push(home)
  return home
}

afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})

class LoopProbe {
  private last = performance.now()
  private max = 0
  private readonly timer: ReturnType<typeof setInterval>
  constructor() {
    this.timer = setInterval(() => {
      const now = performance.now()
      const delay = now - this.last
      if (delay > this.max) this.max = delay
      this.last = now
    }, 10)
  }
  async start(): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 30))
    this.max = 0
    this.last = performance.now()
  }
  async stop(): Promise<number> {
    await new Promise(resolve => setTimeout(resolve, 30))
    const value = this.max
    clearInterval(this.timer)
    return value
  }
}

/**
 * Smallest worst-case delay over a few runs. A scan that blocks the loop does so
 * on every run; a pause caused by a busy machine does not repeat each time.
 */
async function measure<T>(operation: () => Promise<T> | T): Promise<{ value: T; maxDelay: number }> {
  let best: { value: T; maxDelay: number } | undefined
  for (let attempt = 0; attempt < 4 && (best === undefined || best.maxDelay >= 50); attempt += 1) {
    const probe = new LoopProbe()
    await probe.start()
    const value = await operation()
    const maxDelay = await probe.stop()
    if (best === undefined || maxDelay < best.maxDelay) best = { value, maxDelay }
  }
  return best!
}

const CHUNKS = 20_000
const VECTORS = 20_000
const MODEL_KEY = 'model-key'

async function seed(store: ContextStore, projectId: string): Promise<void> {
  const insertChunk = store.db.prepare(
    'INSERT INTO recall_chunks (id, project_id, session_id, source, source_id, chunk_index, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const insertUnicode = store.db.prepare(
    'INSERT INTO fts_unicode (text, source, source_id, project_id, session_id) VALUES (?, ?, ?, ?, ?)',
  )
  const insertTrigram = store.db.prepare(
    'INSERT INTO fts_trigram (text, source, source_id, project_id, session_id) VALUES (?, ?, ?, ?, ?)',
  )
  const insertMap = store.db.prepare(
    'INSERT INTO fts_doc_map (source, source_id, unicode_rowid, trigram_rowid, session_id, project_id, text_hash) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  store.db.exec('BEGIN')
  try {
    for (let index = 0; index < CHUNKS; index += 1) {
      const id = `chunk-${index}`
      const sourceId = `src-${index}`
      const text = `chunk ${index} alpha beta gamma delta epsilon zeta`
      insertChunk.run(id, projectId, 's1', 'user-message', sourceId, 0, '2026-01-01T00:00:00.000Z', 'active')
      const unicode = insertUnicode.run(text, 'user-message', sourceId, projectId, 's1')
      const trigram = insertTrigram.run(text, 'user-message', sourceId, projectId, 's1')
      insertMap.run(
        'user-message',
        sourceId,
        Number(unicode.lastInsertRowid),
        Number(trigram.lastInsertRowid),
        's1',
        projectId,
        null,
      )
    }
    store.db.exec('COMMIT')
  } catch (error) {
    store.db.exec('ROLLBACK')
    throw error
  }
  const vector = encodeVector({ scale: 1, values: new Int8Array(384) })
  const insertVector = store.db.prepare(
    'INSERT INTO embedding_vectors (id, project_id, source, source_id, model_key, dimensions, vector, created_at, text_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  store.db.exec('BEGIN')
  try {
    for (let index = 0; index < VECTORS; index += 1) {
      insertVector.run(
        `${MODEL_KEY}:chunk-${index}`,
        projectId,
        'user-message',
        `src-${index}`,
        MODEL_KEY,
        384,
        vector,
        '2026-01-01T00:00:00.000Z',
        null,
      )
    }
    store.db.exec('COMMIT')
  } catch (error) {
    store.db.exec('ROLLBACK')
    throw error
  }
}

describe('recall large scans', () => {
  it('yields while listing chunks, reading vectors and searching', async () => {
    const home = await tempHome()
    const projectId = 'project-a'
    const store = await openContextStore({ dshHome: home, projectId })
    try {
      await store.whenSearchMapReady()
      await seed(store, projectId)

      const listed = await measure(() => listEmbeddableChunks(store.db, projectId))
      expect(listed.value).toHaveLength(CHUNKS)
      expect(listed.maxDelay).toBeLessThan(50)

      const embedded = await measure(() => embeddedChunkIds(store.db, projectId, MODEL_KEY))
      expect(embedded.value.size).toBe(VECTORS)
      expect(embedded.maxDelay).toBeLessThan(50)

      const query = { scale: 1, values: new Int8Array(384) }
      const scanned = await measure(() => scanVectors(store.db, projectId, MODEL_KEY, query, 50))
      expect(scanned.value).toHaveLength(50)
      expect(scanned.maxDelay).toBeLessThan(50)

      const searched = await measure(() => searchRecall(store, 'chunk 19999', query, MODEL_KEY, { limit: 10 }))
      expect(searched.value.hits.length).toBeGreaterThan(0)
      expect(searched.maxDelay).toBeLessThan(50)
    } finally {
      await store.close()
    }
  }, 120_000)
})
