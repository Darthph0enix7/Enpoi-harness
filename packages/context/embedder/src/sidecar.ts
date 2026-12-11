/**
 * Embedder sidecar: one long-lived child process that owns an ONNX Runtime
 * session and a tokenizer. It speaks the line-free IPC protocol in
 * `protocol.ts`; the host supervisor owns lifecycle, timeouts and watchdogs.
 *
 * This module is never imported by the host entry — it is forked.
 *
 * @module @deepseek-ai/dsh-embedder/sidecar
 */

/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-argument */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import * as ort from 'onnxruntime-node'
import { AutoTokenizer, env } from '@huggingface/transformers'
import { quantizeNormalized, type Int8Vector } from './quantize.ts'
import { isSidecarRequest, type SidecarModel, type SidecarReply, type SidecarRequest } from './protocol.ts'

interface LoadedModel {
  tokenizer: Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>
  session: ort.InferenceSession
  descriptor: SidecarModel
}

let loaded: LoadedModel | undefined
let shuttingDown = false

function reply(message: SidecarReply): void {
  if (process.send !== undefined) process.send(message)
}

function fail(id: number, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'SIDECAR_ERROR'
  reply({ id, type: 'error', message, code })
}

function pickOutput(session: ort.InferenceSession, outputs: ort.InferenceSession.OnnxValueMapType): { tensor: ort.Tensor } {
  for (const name of session.outputNames) {
    const value = outputs[name]
    if (value !== undefined && /sentence_embedding|embeddings|pooler/i.test(name) && value.dims.length === 2) return { tensor: value }
  }
  for (const name of session.outputNames) {
    const value = outputs[name]
    if (value !== undefined && value.dims.length === 2) return { tensor: value }
  }
  for (const name of session.outputNames) {
    const value = outputs[name]
    if (value !== undefined && value.dims.length === 3) return { tensor: value }
  }
  const name = session.outputNames[0]
  const value = name === undefined ? undefined : outputs[name]
  if (value === undefined) throw new Error('model produced no output tensor')
  return { tensor: value }
}

function meanPool(hidden: Float32Array | number[], dims: readonly number[], mask: bigint[] | null): Float32Array {
  const batch = dims[0] ?? 1
  const tokens = dims[1] ?? 0
  const width = dims[2] ?? 0
  const out = new Float32Array(batch * width)
  for (let row = 0; row < batch; row += 1) {
    let count = 0
    for (let token = 0; token < tokens; token += 1) {
      const maskValue = mask === null ? 1 : Number(mask[row * tokens + token] ?? 1n)
      if (maskValue === 0) continue
      count += maskValue
      const base = (row * tokens + token) * width
      for (let index = 0; index < width; index += 1) {
        out[row * width + index] = (out[row * width + index] as number) + (hidden[base + index] ?? 0) * maskValue
      }
    }
    if (count > 0) for (let index = 0; index < width; index += 1) out[row * width + index] = (out[row * width + index] as number) / count
  }
  return out
}

async function embed(model: LoadedModel, texts: string[], kind: 'query' | 'doc'): Promise<Int8Vector[]> {
  const { descriptor, tokenizer, session } = model
  const prefix = kind === 'query' ? descriptor.prompts.query : descriptor.prompts.doc
  const vectors: Int8Vector[] = []
  for (let start = 0; start < texts.length; start += descriptor.batchSize) {
    const batch = texts.slice(start, start + descriptor.batchSize).map(text => prefix + text)
    const encoded = await tokenizer(batch, {
      padding: true,
      truncation: true,
      max_length: descriptor.maxTokens,
      return_tensor: true,
    })
    const inputIds = encoded.input_ids
    const attention = encoded.attention_mask
    const feeds: Record<string, ort.Tensor> = {}
    const idsData = inputIds.data
    const idsDims = inputIds.dims
    const maskData = attention?.data ?? null
    for (const name of session.inputNames) {
      if (name === 'input_ids') feeds[name] = new ort.Tensor('int64', idsData, idsDims)
      else if (name === 'attention_mask') feeds[name] = new ort.Tensor('int64', maskData ?? (idsData as BigInt64Array).map(() => 1n), idsDims)
      else if (name === 'token_type_ids') feeds[name] = new ort.Tensor('int64', new BigInt64Array(idsData.length), idsDims)
      else if (/_features$/.test(name)) {
        // EmbeddingGemma 2's fused graph declares media features; text-only use feeds zeros.
        const batchSize = idsDims[0] ?? 1
        feeds[name] = new ort.Tensor('float32', new Float32Array(batchSize * 512), [batchSize, 512])
      }
    }
    const outputs = await session.run(feeds)
    const { tensor } = pickOutput(session, outputs)
    let pooled: Float32Array
    if (tensor.dims.length === 2) {
      pooled = Float32Array.from(tensor.data as Float32Array)
    } else if (descriptor.pooling === 'cls') {
      const tokens = tensor.dims[1] ?? 1
      const width = tensor.dims[2] ?? 0
      pooled = new Float32Array((tensor.dims[0] ?? 1) * width)
      for (let row = 0; row < (tensor.dims[0] ?? 1); row += 1) {
        for (let index = 0; index < width; index += 1) {
          pooled[row * width + index] = (tensor.data as Float32Array)[row * tokens * width + index] ?? 0
        }
      }
    } else {
      pooled = meanPool(tensor.data as Float32Array, tensor.dims, maskData as bigint[] | null)
    }
    const nativeDims = tensor.dims[tensor.dims.length - 1] ?? descriptor.nativeDims
    const dims = Math.min(descriptor.dims, nativeDims)
    for (let row = 0; row < batch.length; row += 1) {
      vectors.push(quantizeNormalized(pooled.subarray(row * nativeDims, (row + 1) * nativeDims), dims))
    }
  }
  return vectors
}

async function initialize(descriptor: SidecarModel): Promise<number> {
  const artifact = join(descriptor.dir, descriptor.artifact)
  if (!existsSync(artifact)) throw new Error(`artifact not found: ${artifact}`)
  const started = performance.now()
  env.allowRemoteModels = false
  env.allowLocalModels = true
  const tokenizer = await AutoTokenizer.from_pretrained(descriptor.dir, { local_files_only: true })
  const session = await ort.InferenceSession.create(artifact, {
    executionProviders: ['cpu'],
    intraOpNumThreads: descriptor.threads,
    interOpNumThreads: 1,
    graphOptimizationLevel: 'all',
    logSeverityLevel: 3,
    enableCpuMemArena: descriptor.arena,
    enableMemPattern: descriptor.arena,
  })
  loaded = { tokenizer, session, descriptor }
  return performance.now() - started
}

async function handle(request: SidecarRequest): Promise<void> {
  try {
    if (request.type === 'init') {
      const coldLoadMs = await initialize(request.model)
      reply({ id: request.id, type: 'ready', coldLoadMs, modelDir: request.model.dir })
      return
    }
    if (request.type === 'ping') {
      reply({ id: request.id, type: 'pong' })
      return
    }
    if (request.type === 'shutdown') {
      shuttingDown = true
      reply({ id: request.id, type: 'pong' })
      setImmediate(() => process.exit(0))
      return
    }
    if (loaded === undefined) throw new Error('sidecar is not initialized')
    reply({ id: request.id, type: 'vectors', vectors: await embed(loaded, request.texts, request.kind) })
  } catch (error) {
    fail(request.id, error)
  }
}

process.on('message', (message: unknown) => {
  if (!isSidecarRequest(message)) return
  void handle(message)
})
process.on('disconnect', () => {
  if (!shuttingDown) process.exit(0)
})
process.on('uncaughtException', (error) => {
  if (process.send !== undefined) process.send({ id: -1, type: 'error', message: error.message, code: 'UNCAUGHT' })
  process.exit(1)
})
process.on('unhandledRejection', (error) => {
  if (process.send !== undefined) process.send({ id: -1, type: 'error', message: String(error), code: 'UNHANDLED' })
  process.exit(1)
})
