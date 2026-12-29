/**
 * Sealed plain-HTTP transport for paired devices.
 *
 * Tailnet HTTPS needs no extra layer. A LAN endpoint without TLS seals every
 * peer request and response body with the pair key: the bearer and RPC
 * envelope travel inside AES-256-GCM, the wire carries only a nonce and
 * ciphertext, and the receiver rejects duplicates and stale messages. Loopback
 * callers keep using the unchanged transport.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/transport
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { open, followAad, requestAad, responseAad, seal, ReplayWindow, type SealedEnvelope } from './crypto.ts'

/** Request header naming the pair whose key seals the body. */
export const SEALED_PAIR_HEADER = 'x-enpoi-pair-id'
/** Request/response header marking a sealed body. */
export const SEALED_HEADER = 'x-enpoi-pair-sealed'

/** Secret source for inbound sealed requests. */
export interface SealSecretSource {
  secretFor(deviceId: string): { readonly sealKey: string } | undefined
  /** Current then grace seal keys; older peers only implement `secretFor`. */
  sealKeysForOpening?(deviceId: string): readonly string[]
}

/** The plaintext carried inside one sealed peer request. */
export interface SealedRequestPayload {
  readonly authorization?: string
  readonly envelope: unknown
  /** Sender's current advertised addresses (ignored by older peers). */
  readonly endpoints?: unknown
  /** Sender's listening port, used with the socket address as a candidate. */
  readonly port?: number
}

/** Options for learning the sender's addresses from a sealed request. */
export interface SealedRequestOptions {
  /** Called with the sender's advertised endpoints and listening port. */
  readonly onSenderEndpoints?: (
    pairId: string,
    endpoints: readonly unknown[],
    port: number | undefined,
  ) => void | Promise<void>
  /** Endpoints this host advertises in the sealed response. */
  readonly responseEndpoints?: () => readonly unknown[]
}

/** Whether this request opts into the sealed transport. */
export function isSealedRequest(req: IncomingMessage): boolean {
  return req.headers[SEALED_HEADER] === '1' && typeof req.headers[SEALED_PAIR_HEADER] === 'string'
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function readEnvelope(value: unknown): SealedEnvelope | undefined {
  const raw = record(value)
  if (raw === undefined) return undefined
  if (typeof raw.v !== 'number' || typeof raw.nonce !== 'string' || typeof raw.ts !== 'number'
    || typeof raw.ciphertext !== 'string') {
    return undefined
  }
  return { v: raw.v, nonce: raw.nonce, ts: raw.ts, ciphertext: raw.ciphertext }
}

/**
 * Decrypt and rewrite one sealed request in place.
 *
 * The decrypted RPC envelope is pushed back onto the request stream, the
 * Authorization header is restored from inside the seal, and the response
 * writer is wrapped so the bridge writes ciphertext without knowing it. The
 * caller then invokes `next()` exactly as for an ordinary request.
 *
 * @param req - incoming HTTP request.
 * @param res - response owned by the sealed exchange.
 * @param source - pair store lookup by device id.
 * @param replay - shared replay window.
 * @returns true when the request was sealed and has been prepared; false when
 * the caller should continue without touching the body.
 * @throws when the pair is unknown, the envelope is invalid, or the tag fails.
 */
export async function prepareSealedRequest(
  req: IncomingMessage,
  res: ServerResponse,
  source: SealSecretSource,
  replay: ReplayWindow,
  options: SealedRequestOptions = {},
): Promise<boolean> {
  await Promise.resolve()
  if (!isSealedRequest(req)) return false
  const pairId = req.headers[SEALED_PAIR_HEADER] as string
  const secret = source.secretFor(pairId)
  if (secret === undefined) throw new Error('sealed request names an unknown pair')
  const keys = source.sealKeysForOpening?.(pairId) ?? [secret.sealKey]
  const path = req.url ?? '/'
  const method = req.method ?? 'POST'
  // The bridge consumes the request stream after this middleware returns, so
  // the sealed bytes are read here and the stream is replaced by the decrypted
  // envelope. The cap is independent of deployment configuration.
  const chunks: Buffer[] = []
  const max = 2 * 1024 * 1024
  let bytes = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    bytes += buffer.byteLength
    if (bytes > max) throw new Error('sealed request exceeds the transport cap')
    chunks.push(buffer)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  let envelope: SealedEnvelope | undefined
  try {
    envelope = readEnvelope(JSON.parse(raw) as unknown)
  } catch {
    envelope = undefined
  }
  if (envelope === undefined) throw new Error('sealed request body is not an envelope')
  if (!replay.accept(pairId, envelope.nonce, envelope.ts)) throw new Error('sealed request replayed or expired')
  let plaintext: Buffer | undefined
  let openedKey: string | undefined
  for (const key of keys) {
    try {
      plaintext = open(key, envelope, requestAad(method, path, pairId))
      openedKey = key
      break
    } catch {
      // A half-applied re-key may still be presenting the previous seal key.
    }
  }
  if (plaintext === undefined || openedKey === undefined) throw new Error('sealed request could not be opened')
  let inner: SealedRequestPayload | undefined
  try {
    const parsed = JSON.parse(plaintext.toString('utf8')) as unknown
    const rawInner = record(parsed)
    if (rawInner !== undefined && typeof rawInner.authorization === 'string') {
      inner = {
        authorization: rawInner.authorization,
        envelope: rawInner.envelope,
        ...(Array.isArray(rawInner.endpoints) ? { endpoints: rawInner.endpoints } : {}),
        ...(typeof rawInner.port === 'number' && Number.isSafeInteger(rawInner.port) ? { port: rawInner.port } : {}),
      }
    }
  } catch {
    inner = undefined
  }
  if (inner === undefined) throw new Error('sealed request payload is malformed')
  if (options.onSenderEndpoints !== undefined) {
    try {
      await options.onSenderEndpoints(
        pairId,
        Array.isArray(inner.endpoints) ? inner.endpoints : [],
        inner.port,
      )
    } catch {
      // Learning addresses must never fail an authenticated request.
    }
  }
  const body = Buffer.from(JSON.stringify(inner.envelope), 'utf8')
  if (typeof inner.authorization === 'string') req.headers.authorization = inner.authorization
  Reflect.deleteProperty(req.headers, SEALED_HEADER)
  Reflect.deleteProperty(req.headers, SEALED_PAIR_HEADER)
  req.headers['content-length'] = String(body.byteLength)
  // Present the decrypted buffer exactly once to every later consumer shape:
  // `for await`, `read()`, and the older `on('data')`/pipe consumers all see
  // the same plaintext instead of the sealed bytes that were already consumed.
  let delivered = false
  const deliver = (): void => {
    if (delivered) return
    delivered = true
    req.emit('data', body)
    req.emit('end')
  }
  const originalOn = req.on.bind(req)
  const originalOnce = req.once.bind(req)
  req.on = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
    const result = originalOn(event, listener)
    if (event === 'data') queueMicrotask(deliver)
    return result
  }) as typeof req.on
  req.once = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
    const result = originalOnce(event, listener)
    if (event === 'data') queueMicrotask(deliver)
    return result
  }) as typeof req.once
  req[Symbol.asyncIterator] = async function* (): AsyncIterableIterator<Buffer> {
    await Promise.resolve()
    if (delivered) return
    delivered = true
    yield body
  }
  ;(req as IncomingMessage & { read: () => Buffer | null }).read = (): Buffer | null => {
    if (delivered) return null
    delivered = true
    return body
  }

  wrapSealedResponse(res, pairId, openedKey, method, path, options.responseEndpoints)
  return true
}

function wrapSealedResponse(
  res: ServerResponse,
  pairId: string,
  sealKey: string,
  method: string,
  path: string,
  responseEndpoints?: () => readonly unknown[],
): void {
  const chunks: Buffer[] = []
  let status = 200
  let headers: Record<string, string | number | readonly string[]> = {}
  const originalWriteHead = res.writeHead.bind(res)
  const originalWrite = res.write.bind(res)
  const originalEnd = res.end.bind(res)
  const capture = (chunk: unknown): void => {
    if (typeof chunk === 'string') chunks.push(Buffer.from(chunk, 'utf8'))
    else if (chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk))
  }
  // The bridge writes a small JSON body for unary peer calls. Buffering is the
  // only way to seal the whole response; streams do not use this transport.
  res.writeHead = ((nextStatus: number, nextHeaders?: Record<string, unknown>): ServerResponse => {
    status = nextStatus
    headers = (nextHeaders ?? {}) as Record<string, string | number | readonly string[]>
    return res
  }) as typeof res.writeHead
  res.write = ((chunk: unknown, encoding?: unknown, callback?: unknown): boolean => {
    capture(chunk)
    const done = typeof encoding === 'function' ? encoding : typeof callback === 'function' ? callback : undefined
    if (typeof done === 'function') (done as () => void)()
    return true
  }) as typeof res.write
  res.end = ((chunk?: unknown, encoding?: unknown, callback?: unknown): ServerResponse => {
    if (chunk !== undefined) capture(chunk)
    let plaintext = Buffer.concat(chunks)
    if (responseEndpoints !== undefined) {
      try {
        const parsed: unknown = JSON.parse(plaintext.toString('utf8'))
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const endpoints = responseEndpoints()
          if (endpoints.length > 0) {
            plaintext = Buffer.from(JSON.stringify({ ...(parsed as Record<string, unknown>), endpoints }), 'utf8')
          }
        }
      } catch {
        // A non-JSON response is sealed unchanged.
      }
    }
    const sealed = seal(sealKey, plaintext, responseAad(method, path, pairId))
    const body = JSON.stringify(sealed)
    const out = {
      ...headers,
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
      [SEALED_HEADER]: '1',
      [SEALED_PAIR_HEADER]: pairId,
    }
    originalWriteHead(status, out)
    const done = typeof encoding === 'function' ? encoding : typeof callback === 'function' ? callback : undefined
    ;(originalEnd as (chunk: string, enc?: BufferEncoding, cb?: () => void) => void)(
      body, typeof encoding === 'string' ? encoding as BufferEncoding : 'utf8', typeof done === 'function' ? done as () => void : undefined,
    )
    return res
  }) as typeof res.end
  // A socket teardown must not leave the origin writer half-patched.
  res.once('close', () => {
    res.writeHead = originalWriteHead
    res.write = originalWrite
    res.end = originalEnd
  })
}

/** Build the sealed outer body a caller sends instead of the plain envelope. */
export function buildSealedRequest(input: {
  readonly pairId: string
  readonly sealKey: string
  readonly authorization?: string
  readonly envelope: unknown
  readonly method: string
  readonly path: string
  readonly endpoints?: readonly unknown[]
  readonly port?: number
}): { body: string; headers: Record<string, string> } {
  const sealed = seal(
    input.sealKey,
    JSON.stringify({
      authorization: input.authorization,
      envelope: input.envelope,
      ...(input.endpoints === undefined ? {} : { endpoints: input.endpoints }),
      ...(input.port === undefined ? {} : { port: input.port }),
    }),
    requestAad(input.method, input.path, input.pairId),
  )
  return {
    body: JSON.stringify(sealed),
    headers: {
      'content-type': 'application/json',
      [SEALED_HEADER]: '1',
      [SEALED_PAIR_HEADER]: input.pairId,
    },
  }
}

/** Open one sealed response body from the peer. */
export function openSealedResponse(
  pairId: string,
  sealKey: string,
  method: string,
  path: string,
  body: unknown,
): unknown {
  const envelope = readEnvelope(body)
  if (envelope === undefined) throw new Error('sealed response is not an envelope')
  return JSON.parse(open(sealKey, envelope, responseAad(method, path, pairId)).toString('utf8')) as unknown
}

/**
 * One `peer/follow` item sealed on a plain-HTTP LAN transport. The mux envelope
 * still carries `streamId`/`type`, but the session content itself lives only in
 * the ciphertext. `seq` is the 1-based stream position and is bound into the
 * AAD, so the receiver rejects a frame that was reordered, dropped, duplicated,
 * or moved to another stream before it ever decodes the payload.
 */
export interface SealedFollowFrame {
  readonly sealed: true
  readonly seq: number
  readonly envelope: SealedEnvelope
}

/** Whether a mux item value is a sealed follow frame. */
export function isSealedFollowFrame(value: unknown): value is SealedFollowFrame {
  const raw = record(value)
  return raw !== undefined
    && raw.sealed === true
    && typeof raw.seq === 'number'
    && Number.isSafeInteger(raw.seq)
    && raw.seq >= 1
    && readEnvelope(raw.envelope) !== undefined
}

/**
 * Seal one follow frame for the plain-HTTP LAN transport.
 * @param input - pair id, shared seal key, mux stream id, 1-based sequence, and the frame value.
 * @returns the wire value the host puts in `{type:'item', value}`.
 */
export function sealFollowFrame(input: {
  readonly pairId: string
  readonly sealKey: string
  readonly streamId: string
  readonly seq: number
  readonly frame: unknown
}): SealedFollowFrame {
  return {
    sealed: true,
    seq: input.seq,
    envelope: seal(
      input.sealKey,
      JSON.stringify(input.frame),
      followAad(input.pairId, input.streamId, input.seq),
    ),
  }
}

/**
 * Open one sealed follow frame from the peer.
 * @param pairId - the calling device's pair id (this receiver's known id).
 * @param sealKey - the shared pair seal key.
 * @param streamId - the mux stream the frame arrived on.
 * @param value - the mux item value.
 * @returns the decoded frame.
 * @throws when the value is not a sealed frame or its tag/AAD does not verify.
 */
export function openFollowFrame<T>(
  pairId: string,
  sealKey: string,
  streamId: string,
  value: unknown,
): T {
  if (!isSealedFollowFrame(value)) throw new Error('follow frame is not sealed')
  const envelope = readEnvelope(value.envelope)
  if (envelope === undefined) throw new Error('sealed follow frame is not an envelope')
  return JSON.parse(
    open(sealKey, envelope, followAad(pairId, streamId, value.seq)).toString('utf8'),
  ) as T
}
