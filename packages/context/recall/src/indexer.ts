/**
 * Recall indexer: persists chunk metadata, keeps the FTS rows current and
 * embeds chunks into the fingerprint namespace. Re-embedding is a separate,
 * resumable pass that builds a new namespace and swaps atomically (D3 §10.2).
 *
 * @module @deepseek-ai/dsh-context-recall/indexer
 */

import { createHash } from 'node:crypto'
import type { Int8Vector } from '@deepseek-ai/dsh-embedder'
import type { ContextStore, SearchDocument } from '@deepseek-ai/dsh-context-store'
import type { EmbeddableChunk } from './chunk-store.ts'
import { listEmbeddableChunks, upsertChunkMeta } from './chunk-store.ts'
import type { RecallChunk } from './documents.ts'
import type { IndexFingerprint } from './manifest.ts'
import { fingerprintHash } from './manifest.ts'
import { countVectors, deleteInactiveVectors, embeddedChunkIds, upsertVector, vectorId } from './vectors.ts'
import { dequeueChunk, enqueueChunk, loadQueue, loadQueuedChunk } from './queue-store.ts'

/** Minimal embedder surface the indexer depends on. */
export interface EmbedderLike {
  embedOptional(texts: readonly string[], kind?: 'query' | 'doc'): Promise<Int8Vector[] | undefined>
  embed(texts: readonly string[], kind?: 'query' | 'doc'): Promise<Int8Vector[]>
  /** Optional bulk-indexing signal so the embedder CPU watchdog stays quiet. */
  setIndexing?(indexing: boolean): void
}

/** Indexer policy. */
export interface IndexerOptions {
  /** Heuristic chunk token ceiling. */
  readonly chunkTokens?: number
  /** Embedder batch size; defaults to 16. */
  readonly batchSize?: number
  /** Allow indexing while a model turn streams. */
  readonly indexDuringTurns?: boolean
  /** ANN seam threshold recorded in diagnostics. */
  readonly annThreshold?: number
  /** Clock; injectable for tests. */
  readonly now?: () => Date
  /** Called after a successful atomic swap (model GC hook). */
  readonly onSwap?: (previous: string | undefined, active: string) => void | Promise<void>
}

/** Progress of one re-embed pass. */
export interface ReembedProgress {
  readonly fingerprint: string
  readonly embedded: number
  readonly total: number
  readonly complete: boolean
}

interface ManifestRow {
  id: string
  data: string | null
  status: string
}

/** Source families whose FTS documents are owned by the recall index. */
const RECALL_FTS_SOURCES = new Set(['user-message', 'report', 'trace', 'memory', 'ledger', 'compartment', 'keeper', 'board'])

/** Time budget before addChunks yields a real event-loop turn. */
const ADD_CHUNKS_YIELD_MS = 12
/** FTS documents written per transaction inside addChunks. */
const FTS_BATCH = 32

function textHash(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

/** The per-project recall index over one open context store. */
export class RecallIndex {
  private readonly chunkTokens: number
  private readonly batchSize: number
  private readonly indexDuringTurns: boolean
  private readonly annThreshold: number
  private readonly now: () => Date
  private readonly onSwap: IndexerOptions['onSwap']
  private readonly queue: RecallChunk[] = []
  private readonly queuedIds = new Set<string>()
  private readonly inFlight = new Set<string>()
  private addChain: Promise<void> = Promise.resolve()
  private paused = false
  private indexing = false

  /**
   * @param store - open project store (its `context.db` owns the index).
   * @param embedder - optional embedder; absent means FTS-only.
   * @param options - chunk/batch policy and callbacks.
   */
  constructor(
    readonly store: ContextStore,
    readonly embedder: EmbedderLike | undefined,
    options: IndexerOptions = {},
  ) {
    this.chunkTokens = options.chunkTokens ?? 512
    this.batchSize = Math.max(1, options.batchSize ?? 16)
    this.indexDuringTurns = options.indexDuringTurns ?? false
    this.annThreshold = options.annThreshold ?? 300_000
    this.now = options.now ?? (() => new Date())
    this.onSwap = options.onSwap
    // A crash can leave queued chunks on disk; resume them before any new
    // work so the next boot drains the same queue the live path would have.
    this.restoreQueue()
    void this.flushIfReady()
  }

  /** Rehydrate durable pending chunks for this project (crash resume). */
  private restoreQueue(): void {
    for (const chunk of loadQueue(this.db, this.store.projectId)) {
      if (!this.queuedIds.has(chunk.id)) {
        this.queue.push(chunk)
        this.queuedIds.add(chunk.id)
      }
    }
  }

  private get db() {
    return this.store.db
  }

  /** Chunk token ceiling used by the document builders. */
  get maxTokens(): number {
    return this.chunkTokens
  }

  /** Whether the embedder is available at all. */
  get hasEmbedder(): boolean {
    return this.embedder !== undefined
  }

  /** The active fingerprint hash (vector namespace), when one is complete. */
  activeNamespace(): string | undefined {
    const row = this.db.prepare(
      "SELECT id FROM index_manifest WHERE project_id = ? AND kind = 'embedding' AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
    ).get(this.store.projectId) as { id: string } | undefined
    return row?.id
  }

  /** The active fingerprint object, when one is complete. */
  activeFingerprint(): IndexFingerprint | undefined {
    const row = this.db.prepare(
      "SELECT id, data, status FROM index_manifest WHERE project_id = ? AND kind = 'embedding' AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
    ).get(this.store.projectId) as ManifestRow | undefined
    if (row?.data == null) return undefined
    try {
      return JSON.parse(row.data) as IndexFingerprint
    } catch {
      return undefined
    }
  }

  /** Pause or resume live indexing (host turn streaming signal). */
  setPaused(paused: boolean): void {
    this.paused = paused
  }

  /** Whether a re-embed/reindex pass is currently running. */
  get isIndexing(): boolean {
    return this.indexing
  }

  /**
   * Persist chunk metadata and enqueue embeddable chunks. FTS documents for
   * the sources this index owns are written immediately.
   * @param chunks - prepared chunks from the document builders.
   */
  async addChunks(chunks: readonly RecallChunk[]): Promise<void> {
    if (chunks.length === 0) return
    const previous = this.addChain
    let release: () => void = () => undefined
    this.addChain = new Promise<void>((resolve) => { release = resolve })
    await previous
    try {
      await this.addChunksInner(chunks)
    } finally {
      release()
    }
  }

  private async addChunksInner(chunks: readonly RecallChunk[]): Promise<void> {
    const namespace = this.activeNamespace()
    const pendingDocuments: SearchDocument[] = []
    const flushDocuments = async (): Promise<void> => {
      if (pendingDocuments.length === 0) return
      const batch = pendingDocuments.splice(0)
      await this.store.upsertSearchDocuments(batch)
    }
    let lastYield = performance.now()
    for (const chunk of chunks) {
      if (this.store.isClosed) throw new Error('context store is closed')
      upsertChunkMeta(this.db, chunk)
      if (RECALL_FTS_SOURCES.has(chunk.source)) {
        pendingDocuments.push({
          source: chunk.source as SearchDocument['source'],
          sourceId: chunk.sourceId,
          projectId: chunk.projectId,
          sessionId: chunk.sessionId,
          text: chunk.text,
        })
      } else {
        // Ledger/compartment/keeper/board FTS rows are written by the store from
        // their context events; the chunk metadata above adds the recall fields.
      }
      if (chunk.embed) {
        const hash = textHash(chunk.text)
        if (namespace !== undefined && this.vectorMatches(namespace, chunk.id, hash)) {
          this.dropQueued(chunk.id)
        } else {
          this.enqueue(chunk)
        }
      }
      if (pendingDocuments.length >= FTS_BATCH) await flushDocuments()
      if (performance.now() - lastYield >= ADD_CHUNKS_YIELD_MS) {
        await flushDocuments()
        await yieldToEventLoop()
        lastYield = performance.now()
      }
    }
    await flushDocuments()
    void this.flushIfReady()
  }

  private vectorMatches(namespace: string, chunkId: string, hash: string): boolean {
    const row = this.db.prepare(
      'SELECT text_hash FROM embedding_vectors WHERE id = ?',
    ).get(vectorId(namespace, chunkId)) as { text_hash: string | null } | undefined
    return row !== undefined && row.text_hash === hash
  }

  private enqueue(chunk: RecallChunk): void {
    enqueueChunk(this.db, chunk, this.now())
    if (this.queuedIds.has(chunk.id)) {
      if (this.inFlight.has(chunk.id)) return
      const index = this.queue.findIndex(queued => queued.id === chunk.id)
      if (index >= 0) this.queue[index] = chunk
      else this.queue.push(chunk)
      return
    }
    this.queue.push(chunk)
    this.queuedIds.add(chunk.id)
  }

  private dropQueued(chunkId: string): void {
    if (this.inFlight.has(chunkId) || !this.queuedIds.has(chunkId)) return
    dequeueChunk(this.db, chunkId)
    this.queuedIds.delete(chunkId)
    const index = this.queue.findIndex(queued => queued.id === chunkId)
    if (index >= 0) this.queue.splice(index, 1)
  }

  /** Drain the pending embedding queue in batches when an embedder + namespace exist. */
  async flush(): Promise<number> {
    if (this.indexing) return 0
    const namespace = this.activeNamespace()
    if (this.embedder === undefined || namespace === undefined) {
      // Keep the durable queue: the next boot with an embedder resumes it.
      return 0
    }
    if (this.paused && !this.indexDuringTurns) return 0
    let written = 0
    this.indexing = true
    this.embedder.setIndexing?.(true)
    try {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, this.batchSize)
        for (const chunk of batch) this.inFlight.add(chunk.id)
        let vectors: Int8Vector[] | undefined
        try {
          vectors = await this.embedder.embedOptional(batch.map(chunk => chunk.text), 'doc')
        } catch (error) {
          // Keep the durable rows and put the batch back, but let the caller
          // see the failure exactly as before the yield refactor.
          this.queue.unshift(...batch)
          for (const chunk of batch) this.inFlight.delete(chunk.id)
          throw error
        }
        if (vectors === undefined || vectors.length !== batch.length) {
          // FTS-only until the embedder recovers; keep the durable rows and
          // put the batch back so a later flush retries it.
          this.queue.unshift(...batch)
          for (const chunk of batch) this.inFlight.delete(chunk.id)
          break
        }
        for (let index = 0; index < batch.length; index += 1) {
          const chunk = batch[index] as RecallChunk
          const vector = vectors[index]
          this.inFlight.delete(chunk.id)
          if (vector === undefined) continue
          const current = loadQueuedChunk(this.db, chunk.id)
          if (current === undefined) {
            this.queuedIds.delete(chunk.id)
            continue
          }
          if (current.text !== chunk.text) {
            // The text changed while the batch was in flight; keep the durable
            // row and re-queue the updated chunk instead of writing a stale vector.
            this.queue.push(current)
            this.queuedIds.add(current.id)
            continue
          }
          upsertVector(this.db, {
            id: chunk.id,
            projectId: chunk.projectId,
            source: chunk.source,
            sourceId: chunk.sourceId,
            modelKey: namespace,
            dimensions: vector.values.length,
            vector,
            createdAt: this.now().toISOString(),
            textHash: textHash(chunk.text),
          })
          dequeueChunk(this.db, chunk.id)
          this.queuedIds.delete(chunk.id)
          written += 1
        }
      }
    } finally {
      this.inFlight.clear()
      this.indexing = false
      this.embedder.setIndexing?.(false)
    }
    return written
  }

  private async flushIfReady(): Promise<void> {
    if (this.queue.length >= this.batchSize) await this.flush()
  }

  /**
   * Register a fingerprint as the build target. An existing active namespace
   * stays active until the new pass completes.
   * @param fingerprint - complete index identity.
   * @returns the namespace hash.
   */
  registerFingerprint(fingerprint: IndexFingerprint): string {
    const hash = fingerprintHash(fingerprint)
    const stamp = this.now().toISOString()
    this.db.prepare(`
      INSERT INTO index_manifest (id, project_id, kind, model_id, model_revision, dimensions, quantization, status, created_at, updated_at, data)
      VALUES (?, ?, 'embedding', ?, ?, ?, ?, 'building', ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        model_id = excluded.model_id,
        model_revision = excluded.model_revision,
        dimensions = excluded.dimensions,
        quantization = excluded.quantization,
        updated_at = excluded.updated_at,
        data = excluded.data
    `).run(
      hash,
      this.store.projectId,
      fingerprint.modelId,
      fingerprint.revision,
      fingerprint.dims,
      fingerprint.quant,
      stamp,
      stamp,
      JSON.stringify(fingerprint),
    )
    return hash
  }

  /** Progress of one namespace build. */
  async progress(fingerprint: string): Promise<ReembedProgress> {
    await this.store.whenSearchMapReady()
    const total = (await listEmbeddableChunks(this.db, this.store.projectId)).length
    const embedded = countVectors(this.db, this.store.projectId, fingerprint)
    return { fingerprint, embedded, total, complete: total > 0 ? embedded >= total : true }
  }

  /**
   * Re-embed every chunk into the fingerprint namespace, resuming by chunk id
   * when a previous pass was killed. On completion the namespace is swapped in
   * atomically and every older vector is deleted.
   * @param fingerprint - complete index identity.
   * @returns the completed progress.
   */
  async reembed(fingerprint: IndexFingerprint): Promise<ReembedProgress> {
    if (this.embedder === undefined) throw new Error('re-embedding requires an embedder')
    await this.store.whenSearchMapReady()
    const namespace = this.registerFingerprint(fingerprint)
    const chunks: EmbeddableChunk[] = await listEmbeddableChunks(this.db, this.store.projectId)
    const done = await embeddedChunkIds(this.db, this.store.projectId, namespace)
    const pending = chunks.filter(chunk => !done.has(chunk.id))
    this.indexing = true
    this.embedder.setIndexing?.(true)
    try {
      for (let offset = 0; offset < pending.length; offset += this.batchSize) {
        const batch = pending.slice(offset, offset + this.batchSize)
        const vectors = await this.embedder.embed(batch.map(chunk => chunk.text), 'doc')
        if (vectors.length !== batch.length) throw new Error('embedder returned the wrong vector count')
        for (let index = 0; index < batch.length; index += 1) {
          const chunk = batch[index] as EmbeddableChunk
          const vector = vectors[index]
          if (vector === undefined) continue
          upsertVector(this.db, {
            id: chunk.id,
            projectId: this.store.projectId,
            source: chunk.source,
            sourceId: chunk.sourceId,
            modelKey: namespace,
            dimensions: vector.values.length,
            vector,
            createdAt: this.now().toISOString(),
            textHash: textHash(chunk.text),
          })
        }
        this.writeProgress(namespace, Math.min(offset + batch.length, pending.length) + done.size, chunks.length)
      }
    } finally {
      this.indexing = false
      this.embedder.setIndexing?.(false)
    }
    const embedded = countVectors(this.db, this.store.projectId, namespace)
    const progress: ReembedProgress = {
      fingerprint: namespace,
      embedded,
      total: chunks.length,
      complete: chunks.length > 0 ? embedded >= chunks.length : true,
    }
    if (progress.complete) await this.swap(namespace)
    return progress
  }

  private writeProgress(namespace: string, embedded: number, total: number): void {
    const row = this.db.prepare('SELECT data FROM index_manifest WHERE id = ?').get(namespace) as { data: string | null } | undefined
    if (row === undefined) return
    let data: Record<string, unknown> = {}
    try {
      data = row.data === null ? {} : JSON.parse(row.data) as Record<string, unknown>
    } catch {
      data = {}
    }
    data.progress = { embedded, total }
    this.db.prepare('UPDATE index_manifest SET updated_at = ?, data = ? WHERE id = ?').run(this.now().toISOString(), JSON.stringify(data), namespace)
  }

  /**
   * Flip the active namespace in one transaction, retire older manifests and
   * delete their vectors. Search reads the old namespace until this commits.
   * @param namespace - completed fingerprint hash.
   */
  async swap(namespace: string): Promise<void> {
    const previous = this.activeNamespace()
    const stamp = this.now().toISOString()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare("UPDATE index_manifest SET status = 'active', updated_at = ? WHERE id = ? AND project_id = ?").run(stamp, namespace, this.store.projectId)
      this.db.prepare("UPDATE index_manifest SET status = 'retired', updated_at = ? WHERE project_id = ? AND kind = 'embedding' AND id != ?").run(stamp, this.store.projectId, namespace)
      deleteInactiveVectors(this.db, this.store.projectId, namespace)
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // Preserve the original failure.
      }
      throw error
    }
    if (previous !== namespace) await this.onSwap?.(previous, namespace)
  }

  /** Vector count in the active namespace (diagnostics). */
  activeVectorCount(): number {
    const namespace = this.activeNamespace()
    return namespace === undefined ? 0 : countVectors(this.db, this.store.projectId, namespace)
  }

  /** ANN seam: whether the active namespace exceeds the exact-scan threshold. */
  shouldUseAnn(): boolean {
    return this.activeVectorCount() > this.annThreshold
  }
}
