/**
 * `PeerClient` carrier over a `SecureLink`, plus the receiving side that
 * forwards only allow-listed paths to an explicitly supplied local handler or
 * base URL.
 *
 * The carrier is never an open proxy: absolute URLs, other origins, `..`,
 * encoded traversal, and paths outside the allow-list are refused. Hop-by-hop,
 * cookie, host, and forwarded headers are stripped in both directions.
 *
 * @module @deepseek-ai/dsh-api-relay/carrier
 */

import { randomBytes } from 'node:crypto'
import { WebSocket } from 'ws'
import { parseJsonObject, WS_BACKPRESSURE_BYTES, type JsonObject, type RelayLogEntry } from './protocol.ts'
import type { LinkStream, SecureLink } from './link.ts'

/** Header carrying the per-attachment relay proof; stripped from remote input. */
export const RELAY_PROOF_HEADER = 'x-enpoi-relay-proof'

/** Default path allow-list for the receiving side. */
export const DEFAULT_ALLOWED_PATHS: readonly string[] = [
  '/api/peer/',
  '/api/peer.exec/',
  '/api/remote.mux',
  '/api/connections/pair/',
]

/** Maximum size of one carrier control frame (HTTP response header or WS message). */
export const MAX_CARRIER_FRAME_BYTES = 8 * 1024 * 1024

/** Maximum HTTP request or response body forwarded over one stream. */
export const MAX_CARRIER_BODY_BYTES = 8 * 1024 * 1024

/** Stable carrier failure codes. */
export type CarrierErrorCode = 'invalid-path' | 'forbidden-host' | 'invalid-request' | 'truncated' | 'too-large' | 'aborted'

/** Structured carrier failure. */
export class CarrierError extends Error {
  /** Stable machine-readable failure code. */
  readonly code: CarrierErrorCode

  /**
   * @param code - stable failure code.
   * @param message - human-readable detail.
   */
  constructor(code: CarrierErrorCode, message: string) {
    super(message)
    this.name = 'CarrierError'
    this.code = code
  }
}

/** Minimal WebSocket surface `PeerClient` expects. */
export interface CarrierWebSocket {
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void
  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void
}

/** Options for the calling-side carrier. */
export interface RelayCarrierOptions {
  /** Resolve the `SecureLink` for the target device. */
  readonly link: () => Promise<SecureLink>
  /** Synthetic endpoint origin used by `PeerClient`; default `https://relay.invalid`. */
  readonly endpoint?: string
  readonly allowedPaths?: readonly string[]
}

/** `fetch` and WebSocket implementations for `PeerClient`. */
export interface RelayCarrier {
  readonly fetch: typeof fetch
  readonly webSocket: (url: string, headers?: Readonly<Record<string, string>>) => CarrierWebSocket
}

/** One HTTP request received from a remote device. */
export interface LocalRelayRequest {
  readonly method: string
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array
  readonly signal: AbortSignal
}

/** One HTTP response returned to a remote device. */
export interface LocalRelayResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array
}

/** Minimal local WebSocket surface the receiving side uses. */
export interface LocalWebSocket {
  on(event: 'open', listener: () => void): void
  on(event: 'message', listener: (data: WebSocket.RawData, isBinary: boolean) => void): void
  on(event: 'close', listener: (code: number, reason: Buffer) => void): void
  on(event: 'error', listener: (error: Error) => void): void
  send(data: string | Uint8Array, options?: { binary?: boolean }): void
  close(code?: number, reason?: string): void
  pause(): void
  resume(): void
}

/** Options for the receiving side. */
export interface RelayReceiverOptions {
  readonly link: SecureLink
  /** Local base URL, e.g. `http://127.0.0.1:3080`. Required for WebSocket forwarding. */
  readonly baseUrl?: string
  /** Local HTTP handler; used instead of `baseUrl` for HTTP streams. */
  readonly handler?: (request: LocalRelayRequest) => Promise<LocalRelayResponse>
  readonly allowedPaths?: readonly string[]
  readonly fetch?: typeof fetch
  /** Local WebSocket factory; defaults to the `ws` client. */
  readonly webSocket?: (url: string, headers: Readonly<Record<string, string>>) => LocalWebSocket
  readonly log?: (entry: RelayLogEntry) => void
  /** Per-attachment proof header value; generated when omitted. */
  readonly proof?: string
  /** Receives the proof value used for this attachment. */
  readonly onProof?: (proof: string) => void
}

const HOP_BY_HOP: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

const STRIPPED_REQUEST: ReadonlySet<string> = new Set([
  ...HOP_BY_HOP,
  'cookie',
  'host',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'cf-connecting-ip',
  'cf-ray',
  'cf-visitor',
  'true-client-ip',
  'content-length',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-protocol',
  'sec-websocket-accept',
  RELAY_PROOF_HEADER,
])

const STRIPPED_RESPONSE: ReadonlySet<string> = new Set([
  ...HOP_BY_HOP,
  'set-cookie',
  'content-encoding',
  'content-length',
])

const ALLOWED_METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate a request path against the allow-list and traversal rules.
 * @param raw - path with optional query, starting with `/`.
 * @param allowed - allowed path prefixes or exact paths.
 * @returns the decoded path with its query.
 */
export function validateRelayPath(raw: string, allowed: readonly string[] = DEFAULT_ALLOWED_PATHS): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) {
    throw new CarrierError('invalid-path', 'path is missing or too long')
  }
  if (!raw.startsWith('/') || raw.startsWith('//')) throw new CarrierError('invalid-path', 'path must be root-relative')
  if (raw.includes('\\') || /[\u0000-\u001f\u007f]/u.test(raw)) throw new CarrierError('invalid-path', 'path contains forbidden characters')
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(raw)) throw new CarrierError('invalid-path', 'absolute URLs are refused')
  if (/%2e|%2f|%5c|%00/iu.test(raw)) throw new CarrierError('invalid-path', 'encoded traversal is refused')
  const queryIndex = raw.indexOf('?')
  const rawPath = queryIndex === -1 ? raw : raw.slice(0, queryIndex)
  const query = queryIndex === -1 ? '' : raw.slice(queryIndex)
  let decoded = rawPath
  for (let round = 0; round < 3; round += 1) {
    let next: string
    try {
      next = decodeURIComponent(decoded)
    } catch {
      throw new CarrierError('invalid-path', 'path is not valid percent-encoding')
    }
    if (next === decoded) break
    decoded = next
    if (decoded.includes('\\') || decoded.includes('//') || !decoded.startsWith('/')) {
      throw new CarrierError('invalid-path', 'decoded path is not root-relative')
    }
    if (/(^|\/)\.\.?(\/|$)/u.test(decoded)) throw new CarrierError('invalid-path', 'path traversal is refused')
  }
  for (const segment of decoded.split('/')) {
    if (segment === '..' || segment === '.') throw new CarrierError('invalid-path', 'path traversal is refused')
  }
  const matches = (candidate: string): boolean => allowed.some(prefix => prefix.endsWith('/') ? candidate.startsWith(prefix) : candidate === prefix)
  if (!matches(rawPath) || !matches(decoded)) throw new CarrierError('invalid-path', 'path is outside the allow-list')
  return `${decoded}${query}`
}

/**
 * Strip hop-by-hop, cookie, host, and forwarded headers.
 * @param headers - raw header map.
 * @param mode - request or response direction.
 * @returns a lower-cased sanitized header map.
 */
export function sanitizeHeaders(headers: Readonly<Record<string, string>>, mode: 'request' | 'response'): Record<string, string> {
  const stripped = new Set(mode === 'request' ? STRIPPED_REQUEST : STRIPPED_RESPONSE)
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'connection' || typeof value !== 'string') continue
    for (const token of value.split(',')) {
      const name = token.trim().toLowerCase()
      if (name.length > 0) stripped.add(name)
    }
  }
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value !== 'string') continue
    const lower = key.toLowerCase()
    if (stripped.has(lower)) continue
    if (/[\r\n]/u.test(value)) continue
    out[lower] = value
  }
  return out
}

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (headers === undefined) return out
  if (headers instanceof Headers) {
    headers.forEach((value, key) => { out[key] = value })
    return out
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[key] = value
    return out
  }
  for (const [key, value] of Object.entries(headers)) out[key] = value
  return out
}

function bodyToBytes(body: BodyInit | null | undefined): Uint8Array {
  if (body === undefined || body === null) return new Uint8Array(0)
  if (typeof body === 'string') return new Uint8Array(Buffer.from(body, 'utf8'))
  if (body instanceof Uint8Array) return body
  if (body instanceof ArrayBuffer) return new Uint8Array(body)
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
  if (body instanceof URLSearchParams) return new Uint8Array(Buffer.from(body.toString(), 'utf8'))
  throw new CarrierError('invalid-request', 'unsupported request body type')
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const chunk of chunks) total += chunk.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(bytes)
}

function encodeFramed(payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + payload.byteLength)
  new DataView(out.buffer).setUint32(0, payload.byteLength, false)
  out.set(payload, 4)
  return out
}

function encodeWsMessage(type: 0 | 1 | 2, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + payload.byteLength)
  out[0] = type
  out.set(payload, 1)
  return encodeFramed(out)
}

class StreamReader {
  private buffer: Uint8Array = new Uint8Array(0)
  private readonly iterator: AsyncIterator<Uint8Array>

  constructor(stream: LinkStream) {
    this.iterator = stream[Symbol.asyncIterator]()
  }

  async readExact(length: number): Promise<Uint8Array> {
    while (this.buffer.byteLength < length) {
      const next = await this.iterator.next()
      if (next.done === true) throw new CarrierError('truncated', 'stream ended before the frame was complete')
      this.buffer = concatBytes([this.buffer, next.value])
    }
    const out = this.buffer.slice(0, length)
    this.buffer = this.buffer.slice(length)
    return out
  }

  async readFrameOrEnd(): Promise<Uint8Array | undefined> {
    if (this.buffer.byteLength === 0) {
      const next = await this.iterator.next()
      if (next.done === true) return undefined
      this.buffer = next.value
    }
    while (this.buffer.byteLength < 4) {
      const next = await this.iterator.next()
      if (next.done === true) throw new CarrierError('truncated', 'stream ended before the frame was complete')
      this.buffer = concatBytes([this.buffer, next.value])
    }
    const length = new DataView(this.buffer.buffer, this.buffer.byteOffset, 4).getUint32(0, false)
    if (length > MAX_CARRIER_FRAME_BYTES) throw new CarrierError('too-large', 'carrier frame exceeds limit')
    while (this.buffer.byteLength < 4 + length) {
      const next = await this.iterator.next()
      if (next.done === true) throw new CarrierError('truncated', 'stream ended before the frame was complete')
      this.buffer = concatBytes([this.buffer, next.value])
    }
    const frame = this.buffer.slice(4, 4 + length)
    this.buffer = this.buffer.slice(4 + length)
    return frame
  }

  async readFrame(): Promise<Uint8Array> {
    const frame = await this.readFrameOrEnd()
    if (frame === undefined) throw new CarrierError('truncated', 'stream ended before the frame was complete')
    return frame
  }

  async readAll(): Promise<Uint8Array> {
    const chunks: Uint8Array[] = []
    if (this.buffer.byteLength > 0) {
      chunks.push(this.buffer)
      this.buffer = new Uint8Array(0)
    }
    let total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
    for (;;) {
      const next = await this.iterator.next()
      if (next.done === true) break
      total += next.value.byteLength
      if (total > MAX_CARRIER_BODY_BYTES) throw new CarrierError('too-large', 'carrier body exceeds limit')
      chunks.push(next.value)
    }
    return concatBytes(chunks)
  }
}

function isAborted(signal: AbortSignal | null | undefined): boolean {
  return signal?.aborted === true
}

function sameOrigin(url: URL, endpoint: URL): boolean {
  if (url.host !== endpoint.host) return false
  const httpLike = (protocol: string): boolean => protocol === 'http:' || protocol === 'https:'
  const wsLike = (protocol: string): boolean => protocol === 'ws:' || protocol === 'wss:'
  if (httpLike(url.protocol) && httpLike(endpoint.protocol)) return url.protocol === endpoint.protocol
  if (wsLike(url.protocol) && httpLike(endpoint.protocol)) return true
  return url.protocol === endpoint.protocol
}

function parseUrl(input: RequestInfo | URL, endpoint: URL): URL {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  let url: URL
  try {
    url = new URL(raw, endpoint)
  } catch {
    throw new CarrierError('invalid-request', 'request URL is invalid')
  }
  if (!sameOrigin(url, endpoint)) throw new CarrierError('forbidden-host', 'request origin is not the configured endpoint')
  return url
}

function parseHeaderObject(value: unknown, label: string): Record<string, string> {
  const parsed = parseJsonObject(value, label)
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(parsed)) {
    if (typeof item !== 'string') throw new CarrierError('invalid-request', `${label}.${key} must be a string`)
    out[key] = item
  }
  return out
}

function headerField(header: JsonObject, key: string): unknown {
  return Object.hasOwn(header, key) ? header[key] : undefined
}

function methodField(value: unknown): string {
  if (typeof value !== 'string') throw new CarrierError('invalid-request', 'method must be a string')
  const method = value.toUpperCase()
  if (!ALLOWED_METHODS.has(method)) throw new CarrierError('invalid-request', 'method is not allowed')
  return method
}

function statusField(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 100 || value > 599) {
    throw new CarrierError('invalid-request', 'response status is invalid')
  }
  return value
}

/**
 * Create `fetch` and WebSocket implementations for `PeerClient` over a link.
 * @param options - link resolver, synthetic endpoint, and path allow-list.
 * @returns the carrier functions.
 */
export function createRelayCarrier(options: RelayCarrierOptions): RelayCarrier {
  const endpoint = new URL(options.endpoint ?? 'https://relay.invalid')
  const allowed = options.allowedPaths ?? DEFAULT_ALLOWED_PATHS

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = parseUrl(input, endpoint)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new CarrierError('invalid-request', 'fetch requires an HTTP URL')
    const path = validateRelayPath(`${url.pathname}${url.search}`, allowed)
    const method = methodField(init?.method ?? 'GET')
    const headers = sanitizeHeaders(headersToRecord(init?.headers), 'request')
    const body = bodyToBytes(init?.body)
    if (body.byteLength > MAX_CARRIER_BODY_BYTES) throw new CarrierError('too-large', 'request body exceeds limit')
    const signal = init?.signal ?? undefined
    if (isAborted(signal)) throw new CarrierError('aborted', 'request aborted')
    const link = await options.link()
    if (isAborted(signal)) throw new CarrierError('aborted', 'request aborted')
    const stream = link.open('http', { method, path, headers }, signal ?? undefined)
    try {
      if (body.byteLength > 0) await stream.send(body)
      stream.end()
      const reader = new StreamReader(stream)
      const headerBytes = await reader.readFrame()
      let parsed: unknown
      try {
        parsed = JSON.parse(Buffer.from(headerBytes).toString('utf8'))
      } catch {
        throw new CarrierError('invalid-request', 'response header is not JSON')
      }
      if (!isRecord(parsed)) throw new CarrierError('invalid-request', 'response header must be an object')
      const status = statusField(parsed.status)
      const responseHeaders = sanitizeHeaders(parseHeaderObject(parsed.headers, 'response.headers'), 'response')
      const responseBody = await reader.readAll()
      const emptyBody = method === 'HEAD' || status === 204 || status === 205 || status === 304
      return new Response(emptyBody ? null : copyBytes(responseBody), { status, headers: responseHeaders })
    } catch (error) {
      stream.cancel('carrier-error')
      throw error
    }
  }

  const webSocket = (url: string, headers?: Readonly<Record<string, string>>): CarrierWebSocket => {
    const parsed = parseUrl(url, endpoint)
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') throw new CarrierError('invalid-request', 'websocket requires a WS URL')
    const path = validateRelayPath(`${parsed.pathname}${parsed.search}`, allowed)
    const sanitized = sanitizeHeaders(headers ?? {}, 'request')
    const listeners = new Map<string, Set<(event: unknown) => void>>()
    let stream: LinkStream | undefined
    let closed = false
    let sendChain: Promise<void> = Promise.resolve()
    const isClosed = (): boolean => closed
    const emit = (type: string, event: unknown): void => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event)
    }
    const finish = (code: number, reason: string): void => {
      if (isClosed()) return
      closed = true
      emit('close', { code, reason })
    }
    const fail = (error: unknown): void => {
      if (isClosed()) return
      emit('error', error)
      finish(1006, error instanceof Error ? error.message : 'carrier error')
    }
    const socket: CarrierWebSocket = {
      send(data: string): void {
        if (closed || stream === undefined) throw new Error('carrier websocket is not open')
        const frame = encodeWsMessage(0, new Uint8Array(Buffer.from(data, 'utf8')))
        sendChain = sendChain
          .then(async () => { if (stream !== undefined) await stream.send(frame) })
          .catch((error: unknown) => { fail(error) })
      },
      close(code?: number, reason?: string): void {
        if (closed) return
        closed = true
        const closeCode = code ?? 1000
        const closeReason = reason ?? ''
        const closeFrame = encodeWsMessage(2, new Uint8Array(Buffer.from(JSON.stringify({ code: closeCode, reason: closeReason }), 'utf8')))
        sendChain = sendChain
          .then(async () => {
            if (stream !== undefined) {
              await stream.send(closeFrame)
              stream.end()
            }
          })
          .catch(() => { /* stream already closed */ })
          .finally(() => { emit('close', { code: closeCode, reason: closeReason }) })
      },
      addEventListener(type, listener): void {
        let set = listeners.get(type)
        if (set === undefined) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(listener)
      },
      removeEventListener(type, listener): void {
        listeners.get(type)?.delete(listener)
      },
    }
    void (async () => {
      try {
        const link = await options.link()
        if (isClosed()) return
        stream = link.open('ws', { path, headers: sanitized })
        queueMicrotask(() => { if (!isClosed()) emit('open', {}) })
        const reader = new StreamReader(stream)
        for (;;) {
          const frame = await reader.readFrameOrEnd()
          if (frame === undefined) {
            finish(1000, '')
            break
          }
          if (frame.byteLength < 1) throw new CarrierError('invalid-request', 'websocket frame is empty')
          const type = frame[0]
          const payload = frame.subarray(1)
          if (type === 0) emit('message', { data: Buffer.from(payload).toString('utf8') })
          else if (type === 1) emit('message', { data: payload })
          else if (type === 2) {
            let close: { code?: unknown; reason?: unknown } = {}
            try {
              close = JSON.parse(Buffer.from(payload).toString('utf8')) as { code?: unknown; reason?: unknown }
            } catch {
              // Malformed close control falls back to a normal close.
            }
            const code = typeof close.code === 'number' ? close.code : 1000
            const reason = typeof close.reason === 'string' ? close.reason : ''
            finish(code, reason)
            try { stream.end() } catch { /* stream already closed */ }
            break
          } else throw new CarrierError('invalid-request', 'websocket frame type is invalid')
        }
      } catch (error) {
        if (!isClosed()) {
          if (error instanceof Error && error.name === 'LinkError' && (error as { code?: string }).code === 'cancelled') {
            finish(1000, 'cancelled')
          } else {
            fail(error)
          }
        }
      }
    })()
    return socket
  }

  return { fetch: fetchImpl, webSocket }
}

function localBaseUrl(baseUrl: string): URL {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    throw new CarrierError('invalid-request', 'local base URL is invalid')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CarrierError('invalid-request', 'local base URL must be http or https')
  }
  return url
}

function localTarget(base: URL, path: string): URL {
  const target = new URL(path, base)
  if (target.origin !== base.origin) throw new CarrierError('forbidden-host', 'local target escaped the base URL')
  return target
}

function wsTarget(base: URL, path: string): URL {
  const target = new URL(path, base)
  if (target.origin !== base.origin) throw new CarrierError('forbidden-host', 'local target escaped the base URL')
  target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:'
  return target
}

function toUint8Array(data: WebSocket.RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

/**
 * Attach the receiving side of a link: forward allow-listed HTTP and WebSocket
 * streams to the supplied local handler or base URL.
 * @param options - link, local target, allow-list, and log sink.
 * @returns a disposer that removes both stream handlers.
 */
export function attachRelayReceiver(options: RelayReceiverOptions): () => void {
  const allowed = options.allowedPaths ?? DEFAULT_ALLOWED_PATHS
  const base = options.baseUrl === undefined ? undefined : localBaseUrl(options.baseUrl)
  const log = options.log ?? (() => { /* logging is opt-in */ })
  const fetchImpl = options.fetch ?? globalThis.fetch
  const wsFactory = options.webSocket ?? ((url: string, headers: Readonly<Record<string, string>>) => new WebSocket(url, { headers }))
  const proof = options.proof ?? randomBytes(32).toString('base64url')
  options.onProof?.(proof)

  const handleHttp = async (stream: LinkStream): Promise<void> => {
    try {
      const header = stream.header
      const method = methodField(headerField(header, 'method'))
      const rawPath = headerField(header, 'path')
      if (typeof rawPath !== 'string') throw new CarrierError('invalid-request', 'path must be a string')
      const path = validateRelayPath(rawPath, allowed)
      const headers = sanitizeHeaders(parseHeaderObject(headerField(header, 'headers'), 'headers'), 'request')
      headers[RELAY_PROOF_HEADER] = proof
      const reader = new StreamReader(stream)
      const body = await reader.readAll()
      let response: LocalRelayResponse
      if (options.handler !== undefined) {
        response = await options.handler({ method, path, headers, body, signal: stream.signal })
      } else {
        if (base === undefined) throw new CarrierError('invalid-request', 'no local handler or base URL configured')
        const target = localTarget(base, path)
        const responseInit: RequestInit = {
          method,
          headers,
          redirect: 'manual',
          signal: stream.signal,
          ...(body.byteLength > 0 && method !== 'GET' && method !== 'HEAD' ? { body: copyBytes(body) } : {}),
        }
        const local = await fetchImpl(target, responseInit)
        const responseBody = new Uint8Array(await local.arrayBuffer())
        if (responseBody.byteLength > MAX_CARRIER_BODY_BYTES) throw new CarrierError('too-large', 'local response exceeds limit')
        const responseHeaders: Record<string, string> = {}
        local.headers.forEach((value, key) => { responseHeaders[key] = value })
        response = { status: local.status, headers: responseHeaders, body: responseBody }
      }
      const status = statusField(response.status)
      const responseHeaders = sanitizeHeaders(response.headers, 'response')
      if (response.body.byteLength > MAX_CARRIER_BODY_BYTES) throw new CarrierError('too-large', 'local response exceeds limit')
      const headerBytes = new Uint8Array(Buffer.from(JSON.stringify({ status, headers: responseHeaders }), 'utf8'))
      await stream.send(encodeFramed(headerBytes))
      if (response.body.byteLength > 0) await stream.send(response.body)
      stream.end()
      log({ at: Date.now(), event: 'forward', deviceId: options.link.peer.deviceId, bytes: body.byteLength + response.body.byteLength })
    } catch {
      stream.cancel('receiver-error')
    }
  }

  const handleWs = (stream: LinkStream): Promise<void> => {
    try {
      if (base === undefined) throw new CarrierError('invalid-request', 'no local base URL configured for websocket forwarding')
      const header = stream.header
      const rawPath = headerField(header, 'path')
      if (typeof rawPath !== 'string') throw new CarrierError('invalid-request', 'path must be a string')
      const path = validateRelayPath(rawPath, allowed)
      const headers = sanitizeHeaders(parseHeaderObject(headerField(header, 'headers'), 'headers'), 'request')
      headers[RELAY_PROOF_HEADER] = proof
      const target = wsTarget(base, path)
      const local = wsFactory(target.toString(), headers)
      let closed = false
      let sendChain: Promise<void> = Promise.resolve()
      let pendingBytes = 0
      let paused = false
      const closeLocal = (): void => {
        if (closed) return
        closed = true
        try { local.close() } catch { /* socket already closed */ }
      }
      local.on('open', () => {
        void (async () => {
          try {
            const reader = new StreamReader(stream)
            for (;;) {
              const frame = await reader.readFrameOrEnd()
              if (frame === undefined) {
                closed = true
                local.close(1000, '')
                break
              }
              if (frame.byteLength < 1) throw new CarrierError('invalid-request', 'websocket frame is empty')
              const type = frame[0]
              const payload = frame.subarray(1)
              if (type === 0) local.send(Buffer.from(payload).toString('utf8'))
              else if (type === 1) local.send(payload, { binary: true })
              else if (type === 2) {
                let close: { code?: unknown; reason?: unknown } = {}
                try {
                  close = JSON.parse(Buffer.from(payload).toString('utf8')) as { code?: unknown; reason?: unknown }
                } catch {
                  // Malformed close control falls back to a normal close.
                }
                const code = typeof close.code === 'number' ? close.code : 1000
                const reason = typeof close.reason === 'string' ? close.reason : ''
                closed = true
                local.close(code, reason)
                break
              } else throw new CarrierError('invalid-request', 'websocket frame type is invalid')
            }
          } catch {
            closeLocal()
          }
        })()
      })
      local.on('message', (data, isBinary) => {
        if (closed) return
        const payload = toUint8Array(data)
        const frame = encodeWsMessage(isBinary ? 1 : 0, payload)
        pendingBytes += frame.byteLength
        if (!paused && pendingBytes > WS_BACKPRESSURE_BYTES) {
          paused = true
          local.pause()
        }
        sendChain = sendChain.then(async () => {
          try {
            await stream.send(frame)
          } finally {
            pendingBytes = Math.max(0, pendingBytes - frame.byteLength)
            if (paused && pendingBytes < WS_BACKPRESSURE_BYTES) {
              paused = false
              local.resume()
            }
          }
        }).catch(() => { closeLocal() })
      })
      local.on('close', (code, reason) => {
        if (closed) return
        closed = true
        const closeFrame = encodeWsMessage(2, new Uint8Array(Buffer.from(JSON.stringify({ code, reason: reason.toString('utf8') }), 'utf8')))
        sendChain = sendChain
          .then(async () => {
            await stream.send(closeFrame)
            stream.end()
          })
          .catch(() => { /* stream already closed */ })
      })
      local.on('error', () => {
        if (closed) return
        closed = true
        stream.cancel('local-ws-error')
      })
      stream.signal.addEventListener('abort', closeLocal, { once: true })
      log({ at: Date.now(), event: 'forward-ws', deviceId: options.link.peer.deviceId })
    } catch {
      stream.cancel('receiver-error')
    }
    return Promise.resolve()
  }

  const offHttp = options.link.onStream('http', handleHttp)
  const offWs = options.link.onStream('ws', handleWs)
  return () => {
    offHttp()
    offWs()
  }
}
