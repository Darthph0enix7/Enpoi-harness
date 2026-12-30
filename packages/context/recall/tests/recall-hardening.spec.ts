/** Recall hardening: text-hash invalidation, flush errors, metadata scope and interleaving. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { openContextStore, type ContextStore } from '@deepseek-ai/dsh-context-store'
import type { Int8Vector } from '@deepseek-ai/dsh-embedder'
import type { RecallChunk } from '../src/documents.ts'
import { RecallIndex, type EmbedderLike } from '../src/indexer.ts'
import type { IndexFingerprint } from '../src/manifest.ts'
import { queueSize } from '../src/queue-store.ts'
import { searchRecall } from '../src/retrieval.ts'
import { encodeVector } from '../src/vectors.ts'
import { ProjectBackfill } from '../src/backfill.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await (cleanups.pop() as () => Promise<void>)()
})

async function makeStore(): Promise<{ store: ContextStore; projectId: string }> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-recall-hardening-'))
  const projectId = 'project-a'
  const store = await openContextStore({ dshHome: home, projectId })
  cleanups.push(async () => {
    await store.close().catch(() => undefined)
    await rm(home, { recursive: true, force: true })
  })
  return { store, projectId }
}

function vectorFor(text: string, dims = 8): Int8Vector {
  const values = new Int8Array(dims)
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  for (let index = 0; index < dims; index += 1) {
    values[index] = ((hash >>> (index % 24)) % 31) - 15
  }
  return { values, scale: 1 / 127 }
}

function fingerprint(quant = 'q1'): IndexFingerprint {
  return {
    modelId: 'minilm-l6-v2',
    component: 'text',
    revision: 'rev-1',
    artifact: 'onnx/model_quantized.onnx',
    sha256: 'a'.repeat(64),
    quant,
    dims: 8,
    mrl: false,
    pooling: 'mean',
    normalize: true,
    promptTemplate: { query: '', doc: '' },
    maxTokens: 512,
    chunker: 'v1',
  }
}

function chunk(sourceId: string, text: string, overrides: Partial<RecallChunk> = {}): RecallChunk {
  return {
    id: `user-message:${sourceId}:0`,
    projectId: 'project-a',
    sessionId: 'session-a',
    source: 'user-message',
    sourceId,
    chunkIndex: 0,
    text,
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'active',
    embed: true,
    ...overrides,
  }
}

function userEvents(count: number): SessionEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    type: 'user/message',
    seq: index,
    time: Date.now(),
    data: {
      id: `m-${index}`,
      role: 'user',
      content: [{ type: 'text', text: `alpha directive number ${index}` }],
      source: { kind: 'user' },
    },
    surfaceOp: 'append',
  }) as unknown as SessionEvent)
}

describe('recall hardening', () => {
  it('invalidates text_hash when an older build updates a vector without touching it', async () => {
    const { store, projectId } = await makeStore()
    const embedder: EmbedderLike = {
      embed: async texts => texts.map(text => vectorFor(text)),
      embedOptional: async texts => texts.map(text => vectorFor(text)),
    }
    const index = new RecallIndex(store, embedder, { chunkTokens: 64 })
    const namespace = index.registerFingerprint(fingerprint())
    await index.swap(namespace)
    const first = chunk('seq:1', 'hello alpha world')
    await index.addChunks([first])
    expect(await index.flush()).toBe(1)
    const id = `${namespace}:${first.id}`
    const before = store.db.prepare('SELECT text_hash FROM embedding_vectors WHERE id = ?').get(id) as {
      text_hash: string | null
    }
    expect(before.text_hash).toBeTruthy()

    // Simulate 2.80 updating the vector without touching text_hash.
    store.db.prepare('UPDATE embedding_vectors SET vector = ?, created_at = ? WHERE id = ?').run(
      encodeVector(vectorFor('different text')),
      new Date().toISOString(),
      id,
    )
    const after = store.db.prepare('SELECT text_hash FROM embedding_vectors WHERE id = ?').get(id) as {
      text_hash: string | null
    }
    expect(after.text_hash).toBeNull()

    // The same text must be re-enqueued instead of being treated as embedded.
    await index.addChunks([first])
    expect(queueSize(store.db, projectId)).toBe(1)

    // Our own update with new text writes a fresh hash and is not invalidated.
    const changed = chunk('seq:1', 'changed beta text')
    await index.addChunks([changed])
    expect(await index.flush()).toBe(1)
    const fresh = store.db.prepare('SELECT text_hash FROM embedding_vectors WHERE id = ?').get(id) as {
      text_hash: string | null
    }
    expect(fresh.text_hash).toBeTruthy()
    expect(fresh.text_hash).not.toBe(before.text_hash)
  })

  it('keeps embedOptional failures visible to flush callers', async () => {
    const { store, projectId } = await makeStore()
    let fail = true
    const embedder: EmbedderLike = {
      embed: async texts => texts.map(text => vectorFor(text)),
      embedOptional: async (texts) => {
        if (fail) throw new Error('embedder down')
        return texts.map(text => vectorFor(text))
      },
    }
    const index = new RecallIndex(store, embedder, { chunkTokens: 64 })
    const namespace = index.registerFingerprint(fingerprint())
    await index.swap(namespace)
    await index.addChunks([chunk('seq:1', 'hello alpha world')])
    await expect(index.flush()).rejects.toThrow('embedder down')
    expect(queueSize(store.db, projectId)).toBe(1)
    fail = false
    expect(await index.flush()).toBe(1)
    expect(queueSize(store.db, projectId)).toBe(0)
  })

  it('resolves recall metadata without filtering by project_id', async () => {
    const { store, projectId } = await makeStore()
    await store.whenSearchMapReady()
    await store.upsertSearchDocument({
      source: 'user-message',
      sourceId: 'seq:1',
      projectId,
      sessionId: 's1',
      text: 'alpha beta gamma',
    })
    store.db.prepare(`
      INSERT INTO recall_chunks
        (id, project_id, session_id, source, source_id, chunk_index, created_at, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('c1', 'other-project', 's1', 'user-message', 'seq:1', 0, '2026-01-01T00:00:00.000Z', 'active')
    const result = await searchRecall(store, 'alpha', undefined, undefined, {
      now: new Date('2026-01-02T00:00:00.000Z'),
    })
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0]?.sessionId).toBe('s1')
    expect(result.hits[0]?.createdAt).toBe('2026-01-01T00:00:00.000Z')
  })

  it('serializes concurrent addChunks without losing or duplicating chunks', async () => {
    const { store } = await makeStore()
    const index = new RecallIndex(store, undefined, { chunkTokens: 64 })
    const first = Array.from({ length: 50 }, (_, i) => chunk(`a:${i}`, `alpha ${i}`))
    const second = Array.from({ length: 50 }, (_, i) => chunk(`b:${i}`, `beta ${i}`))
    await Promise.all([index.addChunks(first), index.addChunks(second)])
    expect(store.search('alpha', { limit: 100 })).toHaveLength(50)
    expect(store.search('beta', { limit: 100 })).toHaveLength(50)
    const count = store.db.prepare('SELECT COUNT(*) AS n FROM recall_chunks').get() as { n: number }
    expect(count.n).toBe(100)
  })

  it('does not let one failed addChunks block later ones', async () => {
    const { store } = await makeStore()
    const index = new RecallIndex(store, undefined, { chunkTokens: 64 })
    const original = store.upsertSearchDocuments.bind(store)
    let fail = true
    store.upsertSearchDocuments = async (documents) => {
      if (fail) {
        fail = false
        throw new Error('boom')
      }
      return original(documents)
    }
    await expect(index.addChunks([chunk('seq:1', 'first alpha')])).rejects.toThrow('boom')
    await index.addChunks([chunk('seq:2', 'second beta')])
    expect(store.search('second beta')).toHaveLength(1)
  })

  it('rejects addChunks cleanly when the store closes mid-batch', async () => {
    const { store } = await makeStore()
    const index = new RecallIndex(store, undefined, { chunkTokens: 64 })
    const chunks = Array.from({ length: 2_000 }, (_, i) => chunk(`c:${i}`, `text ${i} ` + 'alpha '.repeat(50)))
    const promise = index.addChunks(chunks)
    setTimeout(() => { void store.close() }, 5)
    await expect(promise).rejects.toThrow(/closed/u)
  })

  it('does not advance the backfill cursor when addChunks fails', async () => {
    const { store, projectId } = await makeStore()
    const index = new RecallIndex(store, undefined, { chunkTokens: 64 })
    const events = userEvents(4)
    let fail = true
    const original = index.addChunks.bind(index)
    index.addChunks = async (chunks) => {
      if (fail) {
        fail = false
        throw new Error('boom')
      }
      return original(chunks)
    }
    const runner = new ProjectBackfill({
      store,
      index,
      projectId,
      listSessions: async () => [{ id: 'session-1' }],
      readEvents: async () => events,
      belongs: () => true,
      chunkTokens: 64,
      batchEvents: 2,
    })
    await expect(runner.start()).rejects.toThrow('boom')
    const state = store.db.prepare(
      'SELECT cursor, done FROM backfill_state WHERE project_id = ? AND session_id = ?',
    ).get(projectId, 'session-1') as { cursor: number; done: number }
    expect(state.cursor).toBe(0)
    expect(state.done).toBe(0)
    await runner.start()
    expect(runner.status().eventsDone).toBe(4)
  })

  it('handles addChunks interleaved with flush without losing vectors', async () => {
    const { store, projectId } = await makeStore()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const embedder: EmbedderLike = {
      embed: async texts => texts.map(text => vectorFor(text)),
      embedOptional: async (texts) => {
        await gate
        return texts.map(text => vectorFor(text))
      },
    }
    const index = new RecallIndex(store, embedder, { chunkTokens: 64, batchSize: 10 })
    const namespace = index.registerFingerprint(fingerprint())
    await index.swap(namespace)
    await index.addChunks([chunk('seq:1', 'first alpha'), chunk('seq:2', 'second beta')])
    const flushing = index.flush()
    await index.addChunks([chunk('seq:3', 'third gamma')])
    release()
    await flushing
    await index.flush()
    expect(queueSize(store.db, projectId)).toBe(0)
    const vectors = store.db.prepare('SELECT COUNT(*) AS n FROM embedding_vectors').get() as { n: number }
    expect(vectors.n).toBe(3)
  })
})
