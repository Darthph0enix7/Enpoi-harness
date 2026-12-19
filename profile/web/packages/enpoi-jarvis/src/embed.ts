/**
 * Local embedding endpoint for the Jarvis plugin port (doc 113 §1).
 *
 * `POST /v1/embed` and `GET /v1/embed/status` on the authenticated loopback
 * endpoint, served by whatever embedder the harness currently has configured
 * (`ctx.embedder`): model `auto`, a tier, or a catalog model. Nothing here is
 * model-specific; the fingerprint comes from the live tier decision and the
 * active catalog entry, and changes produce a `status.embed.fingerprint` update
 * plus one provisional `embed.changed` stream event.
 */
import { createHash } from 'node:crypto'
import type { EmbedFingerprint, EmbedRequest, EmbedResponse, EmbedStatus } from './protocol/types.ts'

/** Hard ceiling for one embedding request (doc 113 §1). */
export const MAX_EMBED_TIMEOUT_MS = 15_000
/** Hard ceiling for texts per request (doc 113 §1). */
export const MAX_EMBED_TEXTS = 16
/** Matches the recall chunker version (`CHUNKER_VERSION` in dsh-context-recall). */
export const EMBED_CHUNKER_VERSION = 'v1'

const MAX_TEXT_CHARS = 32_768
const REQUEST_ID = /^req_[0-9A-Za-z]{8,64}$/u

/** One vector as returned by `ctx.embedder` (Int8Vector-compatible). */
export interface EmbedderVectorLike {
  readonly values: Int8Array | readonly number[]
  readonly scale: number
}

/** Catalog entry fields the fingerprint needs (structural; avoids a harness import). */
export interface EmbedModelLike {
  readonly id: string
  readonly revision: string
  readonly pooling: 'cls' | 'mean'
  readonly normalize: boolean
  readonly dims: number
  readonly prompts: { readonly query: string; readonly doc: string }
  readonly maxTokens: number
}

/** The fields of `ctx.embedder`'s tier decision the endpoint reads. */
export interface EmbedDecisionLike {
  readonly tier: string
  readonly modelId?: string
  readonly dims?: number
  readonly artifact?: {
    readonly quant?: string
    readonly files?: readonly { readonly path?: string; readonly sha256?: string }[]
  }
}

export interface EmbedderResolveLike {
  readonly decision: EmbedDecisionLike
  readonly catalog: readonly EmbedModelLike[]
}

/** Narrow structural face of `ctx.embedder` the endpoint needs. */
export interface EmbedderLike {
  status(): {
    readonly state: string; readonly modelId?: string; readonly tier?: string; readonly reason?: string; readonly lastError?: string
    readonly lastCrashReason?: string; readonly crashCount?: number; readonly circuitOpenUntil?: number; readonly circuitUntil?: number
  }
  resolve?(): Promise<EmbedderResolveLike>
  catalog?(): readonly EmbedModelLike[]
  embed?(texts: readonly string[], kind: 'query' | 'doc'): Promise<readonly EmbedderVectorLike[]>
  embedOptional?(texts: readonly string[], kind: 'query' | 'doc'): Promise<readonly EmbedderVectorLike[] | undefined>
  warmup?(): Promise<void>
}

/** One endpoint failure with a stable HTTP status and protocol error code. */
export class EmbedEndpointError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'EmbedEndpointError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate and narrow one `POST /v1/embed` body.
 * @param input - parsed JSON value.
 * @returns the typed request.
 * @throws EmbedEndpointError with HTTP 400 when the body is malformed.
 */
export function parseEmbedRequest(input: unknown): EmbedRequest {
  const bad = (message: string): never => { throw new EmbedEndpointError(400, 'embed/invalid', message) }
  if (!isRecord(input)) return bad('request body must be a JSON object')
  const allowed = ['requestId', 'kind', 'texts', 'timeoutMs', 'encoding']
  for (const key of Object.keys(input)) if (!allowed.includes(key)) bad(`unexpected property "${key}"`)
  if (typeof input.requestId !== 'string' || !REQUEST_ID.test(input.requestId)) bad('"requestId" must match ^req_[0-9A-Za-z]{8,64}$')
  if (input.kind !== 'query' && input.kind !== 'document') bad('"kind" must be "query" or "document"')
  if (!Array.isArray(input.texts)) return bad('"texts" must be an array')
  if (input.texts.length < 1) bad('"texts" must contain at least one text')
  if (input.texts.length > MAX_EMBED_TEXTS) bad(`"texts" has more than ${String(MAX_EMBED_TEXTS)} items`)
  const texts = input.texts.map((item: unknown, index: number) => {
    if (typeof item !== 'string') return bad(`"texts[${String(index)}]" must be a string`)
    if (item.length > MAX_TEXT_CHARS) return bad(`"texts[${String(index)}]" is longer than ${String(MAX_TEXT_CHARS)} characters`)
    return item as string
  })
  let timeoutMs: number | undefined
  if (input.timeoutMs !== undefined) {
    if (typeof input.timeoutMs !== 'number' || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > MAX_EMBED_TIMEOUT_MS) {
      bad(`"timeoutMs" must be an integer between 1 and ${String(MAX_EMBED_TIMEOUT_MS)}`)
    }
    timeoutMs = input.timeoutMs as number
  }
  let encoding: 'int8-base64' | 'float' | undefined
  if (input.encoding !== undefined) {
    if (input.encoding !== 'int8-base64' && input.encoding !== 'float') bad('"encoding" must be "int8-base64" or "float"')
    encoding = input.encoding as 'int8-base64' | 'float'
  }
  return {
    requestId: input.requestId as string,
    kind: input.kind as 'query' | 'document',
    texts,
    ...timeoutMs === undefined ? {} : { timeoutMs },
    ...encoding === undefined ? {} : { encoding },
  }
}

/** Canonical sorted-key JSON for fingerprint hashing. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`
}

/** Stable hash over one fingerprint (change detection and event identity). */
export function embedFingerprintHash(fingerprint: EmbedFingerprint): string {
  return createHash('sha256').update(canonical(fingerprint)).digest('hex')
}

interface SnapshotMeta {
  readonly model: string
  readonly revision: string
  readonly fingerprint: EmbedFingerprint
}

interface Snapshot {
  readonly status: EmbedStatus
  readonly meta?: SnapshotMeta
}

export interface EmbedMonitorOptions {
  /** Resolve `ctx.embedder` fresh on every call (it may mount after this plugin). */
  readonly embedder: () => EmbedderLike | undefined
  /** Default request deadline when the caller omits `timeoutMs` (capped at 15 s). */
  readonly defaultTimeoutMs?: () => number
  /** Called once per observed fingerprint transition. */
  readonly onChange?: (meta: SnapshotMeta, previous: SnapshotMeta) => void
}

/**
 * Embedding endpoint state machine: status/warmup, bounded requests, and
 * fingerprint change observation. Pure aside from the injected embedder.
 */
export class EmbedMonitor {
  private latest: EmbedStatus = { state: 'unavailable', model: null, reason: 'embedder has not been checked yet' }
  private lastMeta: SnapshotMeta | undefined
  private lastHash: string | undefined
  private disposed = false

  constructor(private readonly options: EmbedMonitorOptions) {}

  /** Last observed status (synchronous; used by `status.get`/`status.embed`). */
  lastStatus(): EmbedStatus {
    return this.latest
  }

  /** Last observed fingerprint metadata (tests/diagnostics). */
  lastFingerprint(): SnapshotMeta | undefined {
    return this.lastMeta
  }

  private observe(snapshot: Snapshot): void {
    this.latest = snapshot.status
    const meta = snapshot.meta
    if (meta === undefined) return
    this.lastMeta = meta
    const hash = embedFingerprintHash(meta.fingerprint)
    const previousHash = this.lastHash
    const previous = this.previousMeta
    this.lastHash = hash
    this.previousMeta = meta
    if (previousHash !== undefined && previousHash !== hash && previous !== undefined && !this.disposed) {
      try { this.options.onChange?.(meta, previous) } catch { /* observer must not fail the request */ }
    }
  }

  private previousMeta: SnapshotMeta | undefined

  private async snapshot(warm: boolean): Promise<Snapshot> {
    const embedder = this.options.embedder()
    if (embedder === undefined) {
      return { status: { state: 'unavailable', model: null, reason: 'embedder service is not mounted' } }
    }
    let prepared: EmbedderResolveLike | undefined
    try {
      prepared = await embedder.resolve?.()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return { status: { state: 'unavailable', model: null, reason: `embedder resolve failed: ${reason}` } }
    }
    let status: { state: string; modelId?: string; reason?: string; lastError?: string; tier?: string; lastCrashReason?: string; crashCount?: number; circuitOpenUntil?: number; circuitUntil?: number }
    try {
      status = embedder.status()
    } catch {
      status = { state: 'off' }
    }
    const decision = prepared?.decision
    const catalog = prepared?.catalog ?? (typeof embedder.catalog === 'function' ? embedder.catalog() : [])
    const model = decision?.modelId
    const modelEntry = model === undefined ? undefined : catalog.find(entry => entry.id === model)
    const artifact = decision?.artifact
    const primary = artifact?.files?.[0]
    let meta: SnapshotMeta | undefined
    if (decision !== undefined && decision.tier !== 'off' && model !== undefined && modelEntry !== undefined && artifact !== undefined) {
      const fingerprint: EmbedFingerprint = {
        model,
        revision: modelEntry.revision,
        artifactHash: primary?.sha256 ?? '',
        quantization: artifact.quant ?? 'unknown',
        dimensions: decision.dims ?? modelEntry.dims,
        pooling: modelEntry.pooling,
        normalization: modelEntry.normalize ? 'l2' : 'none',
        prompts: { query: modelEntry.prompts.query, doc: modelEntry.prompts.doc },
        maxTokens: modelEntry.maxTokens,
        chunkerVersion: EMBED_CHUNKER_VERSION,
      }
      meta = { model, revision: modelEntry.revision, fingerprint }
    }
    if (warm && meta !== undefined && status.state !== 'ready' && typeof embedder.warmup === 'function') {
      // Trigger the lazy load without blocking the status read.
      void embedder.warmup().catch(() => undefined)
    }
    let state: EmbedStatus['state']
    if (status.state === 'ready' || status.state === 'indexing') state = 'loaded'
    else if (status.state === 'loading') state = 'loading'
    else if (status.state === 'circuit-open') state = 'unavailable'
    else if (meta === undefined) state = 'unavailable'
    else state = 'unloaded'
    const reason = state === 'unavailable'
      ? (status.lastError ?? status.reason ?? (decision?.tier === 'off' ? 'embeddings are disabled (tier off)' : 'embedder has no active model'))
      : (status.reason ?? undefined)
    const snapshot: Snapshot = {
      status: {
        state,
        model: meta?.model ?? status.modelId ?? null,
        revision: meta?.revision ?? null,
        fingerprint: meta?.fingerprint ?? null,
        dimensions: meta?.fingerprint.dimensions ?? null,
        ...reason === undefined ? {} : { reason },
        ...status.lastCrashReason === undefined ? {} : { lastCrashReason: status.lastCrashReason },
        ...status.crashCount === undefined ? {} : { crashCount: status.crashCount },
        ...status.circuitOpenUntil === undefined ? {} : { circuitOpenUntil: status.circuitOpenUntil },
        ...status.circuitUntil === undefined ? {} : { circuitUntil: status.circuitUntil },
      },
      ...meta === undefined ? {} : { meta },
    }
    this.observe(snapshot)
    return snapshot
  }

  /**
   * Read current status; `warm` also asks the embedder to start loading.
   * @param warm - trigger a lazy load when the model is unloaded.
   * @returns HTTP status and JSON body for `GET /v1/embed/status`.
   */
  async status(warm = false): Promise<{ status: number; body: Record<string, unknown> }> {
    const snapshot = await this.snapshot(warm)
    return { status: 200, body: { ok: true, ...snapshot.status } }
  }

  /** Poll the active fingerprint (periodic change watch). */
  async check(): Promise<void> {
    if (this.disposed) return
    await this.snapshot(false)
  }

  /**
   * Serve one validated `POST /v1/embed` call, bounded by the caller's timeout
   * (default from options, hard-capped at 15 s) and failing fast with the
   * typed `embed/unavailable` code.
   * @param input - parsed JSON request body.
   * @returns HTTP status and JSON body.
   */
  async embed(input: unknown): Promise<{ status: number; body: unknown }> {
    let request: EmbedRequest
    try {
      request = parseEmbedRequest(input)
    } catch (error) {
      if (error instanceof EmbedEndpointError) {
        return { status: error.httpStatus, body: { ok: false, error: { code: error.code, message: error.message } } }
      }
      throw error
    }
    const unavailable = (message: string, status = 503): { status: number; body: unknown } => ({
      status,
      body: { ok: false, error: { code: 'embed/unavailable', message } },
    })
    const embedder = this.options.embedder()
    if (embedder === undefined) return unavailable('embedder service is not mounted')
    const snapshot = await this.snapshot(false)
    if (snapshot.meta === undefined) {
      return unavailable(snapshot.status.reason ?? 'embedder is unavailable')
    }
    const configured = this.options.defaultTimeoutMs?.() ?? MAX_EMBED_TIMEOUT_MS
    const timeoutMs = Math.max(1, Math.min(MAX_EMBED_TIMEOUT_MS, request.timeoutMs ?? configured))
    const kind = request.kind === 'query' ? 'query' : 'doc'
    let call: Promise<readonly EmbedderVectorLike[] | undefined>
    try {
      if (typeof embedder.embedOptional === 'function') {
        call = embedder.embedOptional(request.texts, kind)
      } else if (typeof embedder.embed === 'function') {
        call = embedder.embed(request.texts, kind).catch(() => undefined)
      } else {
        return unavailable('embedder has no embed method')
      }
    } catch (error) {
      return unavailable(error instanceof Error ? error.message : String(error))
    }
    const outcome = await new Promise<
      | { kind: 'vectors'; vectors: readonly EmbedderVectorLike[] | undefined }
      | { kind: 'timeout' }
    >((resolve) => {
      const timer = setTimeout(() => { resolve({ kind: 'timeout' }) }, timeoutMs)
      timer.unref?.()
      call.then(
        vectors => { clearTimeout(timer); resolve({ kind: 'vectors', vectors }) },
        () => { clearTimeout(timer); resolve({ kind: 'vectors', vectors: undefined }) },
      )
    })
    if (outcome.kind === 'timeout') return unavailable(`embedding did not finish within ${String(timeoutMs)}ms`)
    if (outcome.vectors === undefined) {
      let reason: string | undefined
      try { reason = embedder.status().lastError ?? embedder.status().reason } catch { /* best effort */ }
      return unavailable(reason === undefined || reason === '' ? 'embedder is unavailable' : reason)
    }
    const vectors = outcome.vectors
    if (vectors.length !== request.texts.length) {
      return unavailable(`embedder returned ${String(vectors.length)} vectors for ${String(request.texts.length)} texts`, 500)
    }
    const encoding = request.encoding ?? 'int8-base64'
    const scale = vectors[0]?.scale ?? (1 / 127)
    const encoded: (string | number[])[] = vectors.map((vector) => {
      const values = vector.values
      if (encoding === 'float') {
        const out: number[] = []
        for (let index = 0; index < values.length; index += 1) out.push((values[index] as number) * vector.scale)
        return out
      }
      const bytes = values instanceof Int8Array
        ? Buffer.from(values.buffer, values.byteOffset, values.byteLength)
        : Buffer.from(Int8Array.from(values))
      return bytes.toString('base64')
    })
    const meta = snapshot.meta
    const response: EmbedResponse = {
      model: meta.model,
      revision: meta.revision,
      fingerprint: meta.fingerprint,
      dimensions: meta.fingerprint.dimensions,
      scale,
      encoding,
      vectors: encoded,
    }
    // A request itself may observe a model switch; keep the latest snapshot fresh.
    this.latest = snapshot.status
    return { status: 200, body: response }
  }

  /** Stop observations (plugin disposal). */
  dispose(): void {
    this.disposed = true
  }
}
