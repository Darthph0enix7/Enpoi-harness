/**
 * Relay client and encrypted device link.
 *
 * `RelayClient` keeps one outbound WebSocket to the relay, signs the relay
 * challenge with the device Ed25519 key, answers heartbeats, and reconnects
 * with exponential backoff and jitter. `initiateSecureLink` and
 * `acceptSecureLink` perform the signed ephemeral X25519 handshake and return
 * a `SecureLink` with per-direction AES-256-GCM keys, counter nonces,
 * credit-based stream flow control, and bounded buffers. `LinkManager` routes
 * relay payloads to links and handshakes for known peers.
 *
 * @module @deepseek-ai/dsh-api-relay/link
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomUUID,
} from 'node:crypto'
import { WebSocket } from 'ws'
import { signWithIdentity, verifyWithIdentity, type DeviceKeys } from './crypto.ts'
import {
  decodeBase64Url,
  decodeLinkEncrypted,
  decodeLinkHandshake,
  encodeBase64Url,
  encodeLinkEncrypted,
  encodeLinkHandshake,
  encodeLinkMessage,
  encodeRelayFrame,
  CONNECT_TIMEOUT_MS,
  HANDSHAKE_TIMEOUT_MS,
  HELLO_REPLACEMENT_WINDOW_MS,
  IDLE_TIMEOUT_MS,
  LINK_FRAME_ENCRYPTED,
  LINK_FRAME_HANDSHAKE,
  MAX_CHUNK_BYTES,
  MAX_FRAME_BYTES,
  MAX_HELLO_REPLACEMENTS,
  MAX_PENDING_ENCRYPTED_BYTES,
  MAX_PENDING_ENCRYPTED_FRAMES,
  MAX_REASON_LENGTH,
  MAX_STREAMS_PER_LINK,
  parseJsonObject,
  parseLinkMessage,
  parseServerFrame,
  RATE_LIMIT_RETRY_MS,
  RELAY_PROTOCOL_QUERY,
  RELAY_PROTOCOL_V2,
  readLinkId,
  RECONNECT_INITIAL_MS,
  RECONNECT_MAX_MS,
  SIGNIN_TIMEOUT_MS,
  STREAM_WINDOW_BYTES,
  type JsonObject,
  type LinkHandshakeFrame,
  type LinkMessage,
  type RelayClientFrame,
  type RelayDeviceSummary,
  type RelayLogEntry,
  type RelayRole,
  type RelayServerFrame,
} from './protocol.ts'

/** Local device identity used for relay sign-in and link handshakes. */
export interface LinkIdentity {
  readonly deviceId: string
  readonly name: string
  readonly keys: DeviceKeys
}

/** Public identity of a paired peer. */
export interface PeerIdentity {
  readonly deviceId: string
  readonly name: string
  readonly ed25519Public: string
}

/** Transport carrying opaque link frames to one peer. */
export interface LinkTransport {
  send(frame: Uint8Array): void | Promise<void>
  onFrame(handler: (frame: Uint8Array) => void): () => void
  onClose(handler: (reason: string) => void): () => void
  close(reason: string): void
}

/** Link limits; defaults are the protocol constants. */
export interface LinkLimits {
  readonly maxStreams: number
  readonly streamWindowBytes: number
  readonly maxChunkBytes: number
  readonly maxFrameBytes: number
  readonly handshakeTimeoutMs: number
}

/** Default link limits. */
export const DEFAULT_LINK_LIMITS: LinkLimits = {
  maxStreams: MAX_STREAMS_PER_LINK,
  streamWindowBytes: STREAM_WINDOW_BYTES,
  maxChunkBytes: MAX_CHUNK_BYTES,
  maxFrameBytes: MAX_FRAME_BYTES,
  handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
}

/** Stable link failure codes. */
export type LinkErrorCode = 'closed' | 'cancelled' | 'protocol' | 'timeout' | 'refused' | 'stream-limit' | 'aborted'

/** Structured link failure. */
export class LinkError extends Error {
  /** Stable machine-readable failure code. */
  readonly code: LinkErrorCode

  /**
   * @param code - stable failure code.
   * @param message - human-readable detail.
   */
  constructor(code: LinkErrorCode, message: string) {
    super(message)
    this.name = 'LinkError'
    this.code = code
  }
}

/** One bidirectional stream on a `SecureLink`. */
export interface LinkStream extends AsyncIterable<Uint8Array> {
  readonly header: JsonObject
  /** Resolves when there is room to send more. */
  send(data: Uint8Array): Promise<void>
  end(): void
  cancel(reason: string): void
  /** Aborted by the other side's cancel and by the end of the link. */
  readonly signal: AbortSignal
}

/** Encrypted link between two paired devices. */
export interface SecureLink {
  readonly peer: { deviceId: string; name: string }
  open(kind: string, header: JsonObject, signal?: AbortSignal): LinkStream
  onStream(kind: string, handler: (stream: LinkStream) => Promise<void>): () => void
  close(reason: string): void
  readonly closed: Promise<string>
}

/** Options for one link handshake. */
export interface SecureLinkOptions {
  readonly local: LinkIdentity
  readonly peer: PeerIdentity
  readonly transport: LinkTransport
  readonly limits?: Partial<LinkLimits>
}

/** Options for accepting an incoming link handshake. */
export interface AcceptSecureLinkOptions extends SecureLinkOptions {
  readonly hello: Extract<LinkHandshakeFrame, { readonly t: 'hello' }>
}

const STREAM_KIND = /^[a-z0-9][a-z0-9._-]{0,63}$/u

function resolveLimits(limits: Partial<LinkLimits> | undefined): LinkLimits {
  return { ...DEFAULT_LINK_LIMITS, ...limits }
}

function generateEphemeral(): { readonly publicKey: string; readonly privateKey: string } {
  const pair = generateKeyPairSync('x25519')
  const pub = pair.publicKey.export({ format: 'jwk' })
  const priv = pair.privateKey.export({ format: 'jwk' })
  if (typeof pub.x !== 'string' || typeof priv.d !== 'string') {
    throw new LinkError('protocol', 'generated ephemeral key is missing raw material')
  }
  return { publicKey: pub.x, privateKey: priv.d }
}

function x25519Shared(privateKey: string, publicKey: string, peerPublicKey: string): Buffer {
  const priv = createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', d: privateKey, x: publicKey }, format: 'jwk' })
  const pub = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: peerPublicKey }, format: 'jwk' })
  return diffieHellman({ privateKey: priv, publicKey: pub })
}

function transcriptBase(initiatorId: string, responderId: string, initiatorEph: string, responderEph: string): string {
  return `enpoi-link:v1:${initiatorId}:${responderId}:${initiatorEph}:${responderEph}`
}

function signedTranscript(base: string, role: 'initiator' | 'responder'): string {
  return `${base}:${role}`
}

function deriveLinkKeys(shared: Buffer, fullTranscript: string): { readonly i2r: Buffer; readonly r2i: Buffer } {
  const salt = createHash('sha256').update(fullTranscript, 'utf8').digest()
  const root = Buffer.from(hkdfSync('sha256', shared, salt, Buffer.from('enpoi-link-v1', 'utf8'), 32))
  const i2r = Buffer.from(hkdfSync('sha256', root, salt, Buffer.from('i2r', 'utf8'), 32))
  const r2i = Buffer.from(hkdfSync('sha256', root, salt, Buffer.from('r2i', 'utf8'), 32))
  return { i2r, r2i }
}

function nonceFor(counter: bigint): Buffer {
  const nonce = Buffer.alloc(12)
  let value = counter
  for (let index = 11; index >= 4; index -= 1) {
    nonce[index] = Number(value & 0xffn)
    value >>= 8n
  }
  return nonce
}

function frameAad(direction: string, linkIdHex: string, counter: bigint): Buffer {
  return Buffer.from(`enpoi-link-frame:v1:${direction}:${linkIdHex}:${counter.toString()}`, 'utf8')
}

function linkIdOfTranscript(fullTranscript: string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(fullTranscript, 'utf8').digest().subarray(0, 8))
}

class HandshakeReader {
  private readonly queue: Uint8Array[] = []
  private waiter: { resolve: (frame: Uint8Array) => void; reject: (error: Error) => void } | undefined
  private closedReason: string | undefined
  private readonly offFrame: () => void
  private readonly offClose: () => void

  constructor(transport: LinkTransport) {
    this.offFrame = transport.onFrame((frame) => { this.receive(frame) })
    this.offClose = transport.onClose((reason) => { this.closed(reason) })
  }

  private receive(frame: Uint8Array): void {
    if (this.waiter !== undefined) {
      const waiter = this.waiter
      this.waiter = undefined
      waiter.resolve(frame)
      return
    }
    this.queue.push(frame)
  }

  private closed(reason: string): void {
    this.closedReason = reason
    if (this.waiter !== undefined) {
      const waiter = this.waiter
      this.waiter = undefined
      waiter.reject(new LinkError('closed', `transport closed: ${reason}`))
    }
  }

  next(deadline: number): Promise<Uint8Array> {
    const queued = this.queue.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    if (this.closedReason !== undefined) return Promise.reject(new LinkError('closed', `transport closed: ${this.closedReason}`))
    const remaining = deadline - Date.now()
    if (remaining <= 0) return Promise.reject(new LinkError('timeout', 'handshake timed out'))
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter !== undefined) {
          this.waiter = undefined
          reject(new LinkError('timeout', 'handshake timed out'))
        }
      }, remaining)
      timer.unref()
      this.waiter = {
        resolve: (frame) => { clearTimeout(timer); resolve(frame) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      }
    })
  }

  detach(): { readonly queued: readonly Uint8Array[]; readonly closedReason?: string } {
    this.offFrame()
    this.offClose()
    const queued = this.queue.splice(0)
    return this.closedReason === undefined ? { queued } : { queued, closedReason: this.closedReason }
  }
}

function handshakeFailure(transport: LinkTransport, reader: HandshakeReader, error: unknown): LinkError {
  reader.detach()
  transport.close('handshake-failed')
  if (error instanceof LinkError) return error
  return new LinkError('protocol', error instanceof Error ? error.message : 'handshake failed')
}

/**
 * Initiate a signed ephemeral X25519 handshake and return the encrypted link.
 * @param options - local identity, known peer identity, transport, and limits.
 * @returns the established link.
 */
export async function initiateSecureLink(options: SecureLinkOptions): Promise<SecureLink> {
  const limits = resolveLimits(options.limits)
  const deadline = Date.now() + limits.handshakeTimeoutMs
  const reader = new HandshakeReader(options.transport)
  try {
    const eph = generateEphemeral()
    await options.transport.send(encodeLinkHandshake({ t: 'hello', deviceId: options.local.deviceId, eph: eph.publicKey }))
    const ack = decodeLinkHandshake(await reader.next(deadline))
    if (ack.t !== 'hello-ack') throw new LinkError('protocol', 'expected hello-ack')
    if (ack.deviceId !== options.peer.deviceId) throw new LinkError('refused', 'peer device id mismatch')
    const base = transcriptBase(options.local.deviceId, options.peer.deviceId, eph.publicKey, ack.eph)
    if (!verifyWithIdentity(options.peer.ed25519Public, signedTranscript(base, 'responder'), ack.sig)) {
      throw new LinkError('refused', 'responder signature is invalid')
    }
    const initiatorSig = signWithIdentity(options.local.keys, signedTranscript(base, 'initiator'))
    await options.transport.send(encodeLinkHandshake({ t: 'confirm', sig: initiatorSig }))
    const shared = x25519Shared(eph.privateKey, eph.publicKey, ack.eph)
    const fullTranscript = `${base}:${initiatorSig}:${ack.sig}`
    const keys = deriveLinkKeys(shared, fullTranscript)
    const detached = reader.detach()
    return new SecureLinkImpl({
      peer: options.peer,
      transport: options.transport,
      limits,
      role: 'initiator',
      sendKey: keys.i2r,
      recvKey: keys.r2i,
      sendDirection: 'i2r',
      recvDirection: 'r2i',
      linkId: linkIdOfTranscript(fullTranscript),
      detached,
    })
  } catch (error) {
    throw handshakeFailure(options.transport, reader, error)
  }
}

/**
 * Accept an incoming signed ephemeral X25519 handshake and return the encrypted link.
 * @param options - local identity, known peer identity, transport, hello frame, and limits.
 * @returns the established link.
 */
export async function acceptSecureLink(options: AcceptSecureLinkOptions): Promise<SecureLink> {
  const limits = resolveLimits(options.limits)
  const deadline = Date.now() + limits.handshakeTimeoutMs
  const reader = new HandshakeReader(options.transport)
  try {
    if (options.hello.deviceId !== options.peer.deviceId) throw new LinkError('refused', 'peer device id mismatch')
    const eph = generateEphemeral()
    const base = transcriptBase(options.peer.deviceId, options.local.deviceId, options.hello.eph, eph.publicKey)
    const responderSig = signWithIdentity(options.local.keys, signedTranscript(base, 'responder'))
    await options.transport.send(encodeLinkHandshake({
      t: 'hello-ack',
      deviceId: options.local.deviceId,
      eph: eph.publicKey,
      sig: responderSig,
    }))
    const confirm = decodeLinkHandshake(await reader.next(deadline))
    if (confirm.t !== 'confirm') throw new LinkError('protocol', 'expected confirm')
    if (!verifyWithIdentity(options.peer.ed25519Public, signedTranscript(base, 'initiator'), confirm.sig)) {
      throw new LinkError('refused', 'initiator signature is invalid')
    }
    const shared = x25519Shared(eph.privateKey, eph.publicKey, options.hello.eph)
    const fullTranscript = `${base}:${confirm.sig}:${responderSig}`
    const keys = deriveLinkKeys(shared, fullTranscript)
    const detached = reader.detach()
    return new SecureLinkImpl({
      peer: options.peer,
      transport: options.transport,
      limits,
      role: 'responder',
      sendKey: keys.r2i,
      recvKey: keys.i2r,
      sendDirection: 'r2i',
      recvDirection: 'i2r',
      linkId: linkIdOfTranscript(fullTranscript),
      detached,
    })
  } catch (error) {
    throw handshakeFailure(options.transport, reader, error)
  }
}

interface SecureLinkInit {
  readonly peer: PeerIdentity
  readonly transport: LinkTransport
  readonly limits: LinkLimits
  readonly role: 'initiator' | 'responder'
  readonly sendKey: Buffer
  readonly recvKey: Buffer
  readonly sendDirection: string
  readonly recvDirection: string
  readonly linkId: Uint8Array
  readonly detached: { readonly queued: readonly Uint8Array[]; readonly closedReason?: string }
}

class SecureLinkImpl implements SecureLink {
  readonly peer: { deviceId: string; name: string }
  readonly closed: Promise<string>
  readonly linkIdHex: string
  private readonly linkId: Uint8Array
  private readonly transport: LinkTransport
  private readonly limits: LinkLimits
  private readonly role: 'initiator' | 'responder'
  private readonly sendKey: Buffer
  private readonly recvKey: Buffer
  private readonly sendDirection: string
  private readonly recvDirection: string
  private readonly streams = new Map<number, LinkStreamImpl>()
  private readonly handlers = new Map<string, (stream: LinkStream) => Promise<void>>()
  private readonly offFrame: () => void
  private readonly offClose: () => void
  private resolveClosed!: (reason: string) => void
  private sendCounter = 0n
  private recvCounter = 0n
  private nextStreamId: number
  private closedFlag = false
  private closedReason = ''
  private started = false
  private readonly pendingFrames: Uint8Array[]
  private readonly pendingClosedReason: string | undefined

  constructor(init: SecureLinkInit) {
    this.peer = { deviceId: init.peer.deviceId, name: init.peer.name }
    this.transport = init.transport
    this.limits = init.limits
    this.role = init.role
    this.sendKey = init.sendKey
    this.recvKey = init.recvKey
    this.sendDirection = init.sendDirection
    this.recvDirection = init.recvDirection
    this.linkId = init.linkId
    this.linkIdHex = Buffer.from(init.linkId).toString('hex')
    this.nextStreamId = init.role === 'initiator' ? 1 : 2
    this.closed = new Promise<string>((resolve) => { this.resolveClosed = resolve })
    this.pendingFrames = [...init.detached.queued]
    this.pendingClosedReason = init.detached.closedReason
    this.offFrame = this.transport.onFrame((frame) => { this.onFrame(frame) })
    this.offClose = this.transport.onClose((reason) => { this.finish(`transport: ${reason}`, false) })
    setImmediate(() => { this.start() })
  }

  private start(): void {
    if (this.started || this.closedFlag) return
    this.started = true
    const frames = this.pendingFrames.splice(0)
    for (const frame of frames) this.onFrame(frame)
    if (this.pendingClosedReason !== undefined) this.finish(`transport: ${this.pendingClosedReason}`, false)
  }

  open(kind: string, header: JsonObject, signal?: AbortSignal): LinkStream {
    if (this.closedFlag) throw new LinkError('closed', `link closed: ${this.closedReason}`)
    if (!STREAM_KIND.test(kind)) throw new LinkError('protocol', 'invalid stream kind')
    const parsedHeader = parseJsonObject(header, 'header')
    if (this.streams.size >= this.limits.maxStreams) throw new LinkError('stream-limit', 'too many open streams')
    const id = this.nextStreamId
    this.nextStreamId += 2
    const stream = new LinkStreamImpl(this, id, kind, parsedHeader, this.limits)
    this.streams.set(id, stream)
    try {
      this.sendMessage({ t: 'open', id, kind, header: parsedHeader })
    } catch (error) {
      this.streams.delete(id)
      throw error
    }
    if (signal !== undefined) {
      if (signal.aborted) {
        stream.cancel('aborted')
      } else {
        const onAbort = (): void => { stream.cancel('aborted') }
        signal.addEventListener('abort', onAbort, { once: true })
        stream.onClosed(() => { signal.removeEventListener('abort', onAbort) })
      }
    }
    return stream
  }

  onStream(kind: string, handler: (stream: LinkStream) => Promise<void>): () => void {
    if (!STREAM_KIND.test(kind)) throw new LinkError('protocol', 'invalid stream kind')
    this.handlers.set(kind, handler)
    return () => {
      if (this.handlers.get(kind) === handler) this.handlers.delete(kind)
    }
  }

  close(reason: string): void {
    this.finish(reason, true)
  }

  sendStreamMessage(message: LinkMessage): void {
    this.sendMessage(message)
  }

  removeStream(id: number): void {
    this.streams.delete(id)
  }

  stats(): { readonly streams: number; readonly handlers: number } {
    return { streams: this.streams.size, handlers: this.handlers.size }
  }

  fail(reason: string): void {
    this.finish(reason, true)
  }

  private sendMessage(message: LinkMessage): void {
    if (this.closedFlag) throw new LinkError('closed', `link closed: ${this.closedReason}`)
    try {
      this.encodeAndSend(message)
    } catch (error) {
      if (error instanceof LinkError) throw error
      this.finish('transport-error', false)
      throw new LinkError('closed', 'transport send failed')
    }
  }

  private encodeAndSend(message: LinkMessage): void {
    const plaintext = encodeLinkMessage(message)
    const counter = this.sendCounter
    const cipher = createCipheriv('aes-256-gcm', this.sendKey, nonceFor(counter))
    cipher.setAAD(frameAad(this.sendDirection, this.linkIdHex, counter))
    const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
    const wire = encodeLinkEncrypted(this.linkId, counter, body)
    if (wire.byteLength > this.limits.maxFrameBytes) throw new LinkError('protocol', 'link frame exceeds limit')
    this.sendCounter = counter + 1n
    const sent = this.transport.send(wire)
    if (sent !== undefined) void Promise.resolve(sent).catch(() => { this.finish('transport-error', false) })
  }

  private onFrame(frame: Uint8Array): void {
    if (this.closedFlag) return
    if (!this.started) {
      this.pendingFrames.push(frame)
      return
    }
    if (frame.byteLength === 0) {
      this.finish('protocol: empty-frame', true)
      return
    }
    if (frame[0] === LINK_FRAME_HANDSHAKE) {
      this.finish('protocol: unexpected-handshake', true)
      return
    }
    if (frame[0] !== LINK_FRAME_ENCRYPTED) {
      this.finish('protocol: unknown-frame', true)
      return
    }
    if (frame.byteLength > this.limits.maxFrameBytes) {
      this.finish('protocol: frame-too-large', true)
      return
    }
    let decoded: { readonly linkId: Uint8Array; readonly counter: bigint; readonly ciphertext: Uint8Array }
    try {
      decoded = decodeLinkEncrypted(frame)
    } catch {
      this.finish('protocol: malformed-frame', true)
      return
    }
    if (!Buffer.from(decoded.linkId).equals(Buffer.from(this.linkId))) return
    if (decoded.counter !== this.recvCounter) {
      this.finish('protocol: counter', true)
      return
    }
    let plaintext: Buffer
    try {
      const ciphertext = decoded.ciphertext
      if (ciphertext.byteLength < 16) throw new Error('truncated')
      const body = ciphertext.subarray(0, ciphertext.byteLength - 16)
      const tag = ciphertext.subarray(ciphertext.byteLength - 16)
      const decipher = createDecipheriv('aes-256-gcm', this.recvKey, nonceFor(decoded.counter))
      decipher.setAAD(frameAad(this.recvDirection, this.linkIdHex, decoded.counter))
      decipher.setAuthTag(tag)
      plaintext = Buffer.concat([decipher.update(body), decipher.final()])
    } catch {
      this.finish('protocol: auth', true)
      return
    }
    this.recvCounter = decoded.counter + 1n
    let message: LinkMessage
    try {
      message = parseLinkMessage(new Uint8Array(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength))
    } catch {
      this.finish('protocol: message', true)
      return
    }
    this.handleMessage(message)
  }

  private handleMessage(message: LinkMessage): void {
    switch (message.t) {
      case 'open': {
        const expectedParity = this.role === 'initiator' ? 0 : 1
        if (message.id % 2 !== expectedParity) {
          this.finish('protocol: stream-id', true)
          return
        }
        if (this.streams.has(message.id)) {
          this.finish('protocol: duplicate-stream', true)
          return
        }
        if (this.streams.size >= this.limits.maxStreams) {
          this.sendCancel(message.id, 'stream-limit')
          return
        }
        const handler = this.handlers.get(message.kind)
        if (handler === undefined) {
          this.sendCancel(message.id, 'unknown-kind')
          return
        }
        const stream = new LinkStreamImpl(this, message.id, message.kind, message.header, this.limits)
        this.streams.set(message.id, stream)
        void Promise.resolve().then(() => handler(stream)).catch(() => { stream.cancel('handler-error') })
        return
      }
      case 'data': {
        const stream = this.streams.get(message.id)
        if (stream === undefined) return
        stream.receiveData(decodeBase64Url(message.data, 'data.data', this.limits.maxChunkBytes))
        return
      }
      case 'end':
        this.streams.get(message.id)?.receiveEnd()
        return
      case 'cancel':
        this.streams.get(message.id)?.receiveCancel(message.reason)
        return
      case 'credit':
        this.streams.get(message.id)?.receiveCredit(message.n)
        return
      case 'close':
        this.finish(message.reason, false)
        return
    }
  }

  private sendCancel(id: number, reason: string): void {
    try {
      this.sendMessage({ t: 'cancel', id, reason })
    } catch {
      // The link is already closing.
    }
  }

  private finish(reason: string, notifyPeer: boolean): void {
    if (this.closedFlag) return
    this.closedFlag = true
    this.closedReason = reason
    if (notifyPeer) {
      try {
        this.encodeAndSend({ t: 'close', reason: reason.slice(0, MAX_REASON_LENGTH) })
      } catch {
        // Best effort; the transport may already be gone.
      }
    }
    this.resolveClosed(reason)
    this.pendingFrames.length = 0
    this.offFrame()
    this.offClose()
    for (const stream of [...this.streams.values()]) stream.linkClosed(reason)
    this.streams.clear()
    this.handlers.clear()
    this.transport.close(reason)
  }
}

interface SendWaiter {
  readonly needed: number
  readonly resolve: () => void
  readonly reject: (error: Error) => void
}

interface IteratorWaiter {
  readonly resolve: (result: IteratorResult<Uint8Array>) => void
  readonly reject: (error: Error) => void
}

interface PendingRequest<T> {
  readonly resolve: (value: T) => void
  readonly reject: (error: Error) => void
}

/**
 * Read the link id of an established link.
 * @param link - link returned by the handshake.
 * @returns the link id as lowercase hex, or undefined for a foreign implementation.
 */
export function getLinkId(link: SecureLink): string | undefined {
  return link instanceof SecureLinkImpl ? link.linkIdHex : undefined
}

/**
 * Read internal stream and handler counts for leak checks.
 * @param link - link returned by the handshake.
 * @returns counts, or undefined for a foreign implementation.
 */
export function linkStats(link: SecureLink): { readonly streams: number; readonly handlers: number } | undefined {
  return link instanceof SecureLinkImpl ? link.stats() : undefined
}

class LinkStreamImpl implements LinkStream {
  readonly header: JsonObject
  private readonly abort = new AbortController()
  private readonly sendWaiters: SendWaiter[] = []
  private readonly recvQueue: Uint8Array[] = []
  private readonly iteratorWaiters: IteratorWaiter[] = []
  private readonly closedCallbacks: Array<() => void> = []
  private sendCredit: number
  private recvBytes = 0
  private recvEnded = false
  private recvDone = false
  private localEnded = false
  private completed = false
  private closed = false
  private terminalError: LinkError | undefined

  constructor(
    private readonly link: SecureLinkImpl,
    private readonly id: number,
    readonly kind: string,
    header: JsonObject,
    private readonly limits: LinkLimits,
  ) {
    this.header = header
    this.sendCredit = limits.streamWindowBytes
  }

  get signal(): AbortSignal {
    return this.abort.signal
  }

  private closedNow(): boolean {
    return this.closed
  }

  onClosed(callback: () => void): void {
    if (this.closed) callback()
    else this.closedCallbacks.push(callback)
  }

  async send(data: Uint8Array): Promise<void> {
    if (this.closed) throw this.terminalError ?? new LinkError('closed', 'stream closed')
    if (this.localEnded) throw new LinkError('closed', 'stream send side ended')
    if (data.byteLength === 0) return
    let offset = 0
    while (offset < data.byteLength) {
      const end = Math.min(data.byteLength, offset + this.limits.maxChunkBytes)
      const chunk = data.subarray(offset, end)
      await this.reserveCredit(chunk.byteLength)
      if (this.closedNow()) throw this.terminalError ?? new LinkError('closed', 'stream closed')
      this.link.sendStreamMessage({ t: 'data', id: this.id, data: encodeBase64Url(chunk) })
      offset = end
    }
  }

  end(): void {
    if (this.closed || this.localEnded) return
    this.localEnded = true
    try {
      this.link.sendStreamMessage({ t: 'end', id: this.id })
    } catch {
      // The link is already closing.
    }
    if (this.recvEnded && this.recvQueue.length === 0) this.completeStream()
  }

  cancel(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.terminalError = new LinkError('cancelled', reason)
    this.abort.abort(this.terminalError)
    try {
      this.link.sendStreamMessage({ t: 'cancel', id: this.id, reason: reason.slice(0, MAX_REASON_LENGTH) })
    } catch {
      // The link is already closing.
    }
    this.link.removeStream(this.id)
    this.failWaiters(this.terminalError)
    this.notifyClosed()
  }

  receiveData(chunk: Uint8Array): void {
    if (this.closed) return
    if (this.recvBytes + chunk.byteLength > this.limits.streamWindowBytes) {
      this.link.fail('protocol: stream-window')
      return
    }
    this.recvQueue.push(chunk)
    this.recvBytes += chunk.byteLength
    this.wakeIterator()
  }

  receiveEnd(): void {
    if (this.closed) return
    this.recvEnded = true
    if (this.localEnded && this.recvQueue.length === 0) this.completeStream()
    this.wakeIterator()
  }

  receiveCancel(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.terminalError = new LinkError('cancelled', reason)
    this.abort.abort(this.terminalError)
    this.link.removeStream(this.id)
    this.failWaiters(this.terminalError)
    this.notifyClosed()
  }

  receiveCredit(n: number): void {
    if (this.closed) return
    this.sendCredit = Math.min(this.limits.streamWindowBytes, this.sendCredit + n)
    this.wakeSendWaiters()
  }

  linkClosed(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.terminalError = new LinkError('closed', `link closed: ${reason}`)
    this.abort.abort(this.terminalError)
    this.failWaiters(this.terminalError)
    this.notifyClosed()
  }

  private reserveCredit(needed: number): Promise<void> {
    if (this.sendWaiters.length === 0 && this.sendCredit >= needed) {
      this.sendCredit -= needed
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      this.sendWaiters.push({ needed, resolve, reject })
    })
  }

  private wakeSendWaiters(): void {
    while (this.sendWaiters.length > 0) {
      const waiter = this.sendWaiters[0]
      if (waiter === undefined || this.sendCredit < waiter.needed) break
      this.sendWaiters.shift()
      this.sendCredit -= waiter.needed
      waiter.resolve()
    }
  }

  private completeStream(): void {
    if (this.completed) return
    this.completed = true
    this.recvDone = true
    this.closed = true
    this.link.removeStream(this.id)
    this.notifyClosed()
  }

  private failWaiters(error: LinkError): void {
    for (const waiter of this.sendWaiters.splice(0)) waiter.reject(error)
    for (const waiter of this.iteratorWaiters.splice(0)) waiter.reject(error)
    this.recvQueue.length = 0
    this.recvBytes = 0
  }

  private notifyClosed(): void {
    for (const callback of this.closedCallbacks.splice(0)) callback()
  }

  private wakeIterator(): void {
    while (this.iteratorWaiters.length > 0) {
      const waiter = this.iteratorWaiters.shift()
      if (waiter === undefined) break
      const next = this.takeNext()
      if (next === undefined) {
        this.iteratorWaiters.unshift(waiter)
        break
      }
      if ('error' in next) waiter.reject(next.error)
      else waiter.resolve(next.result)
    }
  }

  private takeNext(): { readonly result: IteratorResult<Uint8Array> } | { readonly error: LinkError } | undefined {
    if (this.completed) return { result: { value: undefined, done: true } }
    const chunk = this.recvQueue.shift()
    if (chunk !== undefined) {
      this.recvBytes -= chunk.byteLength
      if (!this.closed && !this.recvEnded) {
        try {
          this.link.sendStreamMessage({ t: 'credit', id: this.id, n: chunk.byteLength })
        } catch {
          // The link is already closing.
        }
      }
      return { result: { value: chunk, done: false } }
    }
    if (this.terminalError !== undefined) return { error: this.terminalError }
    if (this.recvEnded) {
      if (!this.recvDone) {
        this.recvDone = true
        if (this.localEnded) this.completeStream()
      }
      return { result: { value: undefined, done: true } }
    }
    return undefined
  }

  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    return {
      next: (): Promise<IteratorResult<Uint8Array>> => {
        const next = this.takeNext()
        if (next !== undefined) {
          return 'error' in next ? Promise.reject(next.error) : Promise.resolve(next.result)
        }
        return new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
          this.iteratorWaiters.push({ resolve, reject })
        })
      },
      return: (): Promise<IteratorResult<Uint8Array>> => {
        if (!this.closed && !this.recvEnded) this.cancel('consumer-stopped')
        return Promise.resolve({ value: undefined, done: true })
      },
    }
  }
}

/** Relay client connection state. */
export type RelayClientState = 'connecting' | 'signing-in' | 'ready' | 'reconnecting' | 'closed'

/** Reconnect pacing options. */
export interface RelayReconnectOptions {
  readonly initialMs?: number
  readonly maxMs?: number
  /** Fraction of the delay removed at random; 0 disables jitter. */
  readonly jitter?: number
}

/** Relay client options. */
export interface RelayClientOptions {
  /** Relay WebSocket URL, e.g. `wss://relay.enpoi.vip`. */
  readonly url: string
  /** Local device identity. */
  readonly identity: LinkIdentity
  /** Relay host bound into the sign-in transcript; defaults to the URL host. */
  readonly relayHost?: string
  /** One-time first-contact ticket, when the device is not yet registered. */
  readonly ticket?: string
  /** One-time enrolment proof (v2 relay only). */
  readonly enrol?: {
    /** Token derived from the enrolment secret; never the secret itself. */
    readonly token: string
    readonly card: string
    readonly hmac: string
  }
  /** Relay protocol version to negotiate; default 2. */
  readonly protocol?: number
  readonly reconnect?: RelayReconnectOptions
  /** WebSocket factory; defaults to the `ws` client. */
  readonly webSocket?: (url: string) => WebSocket
  /** Client-side silence timeout before reconnecting; default 60 s. */
  readonly heartbeatTimeoutMs?: number
  /** Time allowed for challenge and welcome; default 10 s. */
  readonly signinTimeoutMs?: number
  /** Time allowed for TCP, TLS, and WebSocket upgrade; default 10 s. */
  readonly connectTimeoutMs?: number
  /** Minimum reconnect delay after a rate-limited sign-in; default 60 s. */
  readonly rateLimitRetryMs?: number
  readonly log?: (entry: RelayLogEntry) => void
  readonly now?: () => number
}

/** Input for creating a first-contact ticket. */
export interface TicketRequest {
  readonly deviceId: string
  readonly name: string
  readonly ed25519Public: string
}

/** Input for adding a node directly as a signed-in owner. */
export interface DeviceAddRequest {
  readonly deviceId: string
  readonly name: string
  readonly ed25519Public: string
}

const FATAL_ERROR_CODES: ReadonlySet<string> = new Set([
  'unauthorized',
  'ticket-invalid',
  'removed',
  'replaced',
  'enrol-invalid',
  'enrol-expired',
  'enrol-used',
  'enrol-refused',
  'expired',
  'used',
  'hmac-invalid',
  'unknown',
  'update-required',
  'already-exists',
  'blocked',
])

const TRANSIENT_ENROL_CODES: ReadonlySet<string> = new Set([
  'enrol-unconfirmed',
  'enrol-in-use',
  'enrol-timeout',
])

/**
 * Outbound relay client: challenge sign-in, heartbeat, and reconnect.
 */
export class RelayClient {
  private readonly options: RelayClientOptions
  private readonly relayHost: string
  private readonly identity: LinkIdentity
  private readonly log: (entry: RelayLogEntry) => void
  private readonly now: () => number
  private readonly initialMs: number
  private readonly maxMs: number
  private readonly jitter: number
  private readonly heartbeatTimeoutMs: number
  private readonly signinTimeoutMs: number
  private readonly connectTimeoutMs: number
  private readonly rateLimitRetryMs: number
  private readonly requestedProtocol: number
  private relayProtocol = 1
  private enrol: RelayClientOptions['enrol']
  private minReconnectDelayMs = 0
  private readonly closedPromise: Promise<string>
  private resolveClosed!: (reason: string) => void
  private ws: WebSocket | undefined
  private currentState: RelayClientState = 'closed'
  private stopped = false
  private fatal = false
  private reconnectAttempt = 0
  private reconnectTimer: NodeJS.Timeout | undefined
  private signinTimer: NodeJS.Timeout | undefined
  private connectTimer: NodeJS.Timeout | undefined
  private idleTimer: NodeJS.Timeout | undefined
  private challenge: string | undefined
  private currentRole: RelayRole | undefined
  private currentDeviceId: string | undefined
  private readonly messageHandlers = new Set<(from: string, payload: Uint8Array) => void>()
  private readonly stateHandlers = new Set<(state: RelayClientState) => void>()
  private readonly errorHandlers = new Set<(to: string | undefined, code: string, message: string) => void>()
  private readonly enrolClaimHandlers = new Set<(claim: Extract<RelayServerFrame, { readonly type: 'enrol.claim' }>) => void>()
  private readonly readyWaiters: Array<{ readonly resolve: () => void; readonly reject: (error: Error) => void }> = []
  private readonly pending = new Map<string, PendingRequest<RelayServerFrame>>()

  /**
   * @param options - relay URL, identity, ticket, reconnect pacing, and log sink.
   */
  constructor(options: RelayClientOptions) {
    this.options = options
    this.relayHost = options.relayHost ?? new URL(options.url).host
    this.identity = options.identity
    this.log = options.log ?? (() => { /* logging is opt-in */ })
    this.now = options.now ?? Date.now
    this.initialMs = options.reconnect?.initialMs ?? RECONNECT_INITIAL_MS
    this.maxMs = options.reconnect?.maxMs ?? RECONNECT_MAX_MS
    this.jitter = options.reconnect?.jitter ?? 0.5
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? IDLE_TIMEOUT_MS
    this.signinTimeoutMs = options.signinTimeoutMs ?? SIGNIN_TIMEOUT_MS
    this.connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
    this.rateLimitRetryMs = options.rateLimitRetryMs ?? RATE_LIMIT_RETRY_MS
    this.requestedProtocol = options.protocol ?? RELAY_PROTOCOL_V2
    this.enrol = options.enrol
    this.closedPromise = new Promise<string>((resolve) => { this.resolveClosed = resolve })
  }

  /** Current connection state. */
  get state(): RelayClientState {
    return this.currentState
  }

  /** Role assigned by the relay after sign-in. */
  get role(): RelayRole | undefined {
    return this.currentRole
  }

  /** Relay protocol version the relay advertised for this connection. */
  get protocol(): number {
    return this.relayProtocol
  }

  /** Device id assigned by the relay after sign-in. */
  get deviceId(): string | undefined {
    return this.currentDeviceId
  }

  /** Resolves with the terminal reason when the client stops or fails fatally. */
  get closed(): Promise<string> {
    return this.closedPromise
  }

  /** Start connecting; idempotent while a connection or reconnect timer exists. */
  start(): void {
    if (this.stopped) throw new Error('relay client is stopped')
    if (this.ws !== undefined || this.reconnectTimer !== undefined) return
    this.connect()
  }

  /** Stop reconnecting and close the socket. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.clearAllTimers()
    this.dropSocket('stopped')
  }

  /** Resolves when the client is signed in; rejects when it closes or loses a connection. */
  whenReady(): Promise<void> {
    if (this.currentState === 'ready') return Promise.resolve()
    if (this.stopped || this.fatal) return Promise.reject(new LinkError('closed', 'relay client is closed'))
    return new Promise<void>((resolve, reject) => {
      this.readyWaiters.push({ resolve, reject })
    })
  }

  /**
   * Send one opaque payload to another device.
   * @param to - target device id.
   * @param payload - link frame bytes.
   */
  send(to: string, payload: Uint8Array): void {
    if (this.currentState !== 'ready' || this.ws === undefined || this.ws.readyState !== WebSocket.OPEN) {
      throw new LinkError('closed', 'relay client is not ready')
    }
    this.sendFrame({ type: 'send', to, payload: encodeBase64Url(payload) })
  }

  /**
   * Subscribe to payloads received from other devices.
   * @param handler - called with the sender id and payload bytes.
   * @returns disposer.
   */
  onMessage(handler: (from: string, payload: Uint8Array) => void): () => void {
    this.messageHandlers.add(handler)
    return () => { this.messageHandlers.delete(handler) }
  }

  /**
   * Subscribe to connection state changes.
   * @param handler - called with the new state.
   * @returns disposer.
   */
  onState(handler: (state: RelayClientState) => void): () => void {
    this.stateHandlers.add(handler)
    return () => { this.stateHandlers.delete(handler) }
  }

  /**
   * Subscribe to relay error frames.
   * @param handler - called with the target device id when present, code, and message.
   * @returns disposer.
   */
  onError(handler: (to: string | undefined, code: string, message: string) => void): () => void {
    this.errorHandlers.add(handler)
    return () => { this.errorHandlers.delete(handler) }
  }

  /**
   * Subscribe to enrolment claims forwarded by the relay (owner only).
   * @param handler - called with the claim frame.
   * @returns disposer.
   */
  onEnrolClaim(handler: (claim: Extract<RelayServerFrame, { readonly type: 'enrol.claim' }>) => void): () => void {
    this.enrolClaimHandlers.add(handler)
    return () => { this.enrolClaimHandlers.delete(handler) }
  }

  /**
   * Register one enrolment hash with the relay (owner only, v2 relay).
   * @param hash - base64url SHA-256 of the one-time secret.
   * @param expiresAt - absolute expiry in epoch milliseconds.
   */
  createEnrolment(hash: string, expiresAt: number): Promise<void> {
    if (this.relayProtocol < RELAY_PROTOCOL_V2) {
      return Promise.reject(new LinkError('refused', 'update-required'))
    }
    const requestId = randomUUID()
    return this.request(
      { type: 'enrol.create', requestId, hash, expiresAt },
      frame => frame.type === 'enrol-created' ? true : undefined,
    ).then(() => undefined)
  }

  /**
   * Confirm or refuse one enrolment claim (owner only).
   * @param requestId - claim request id.
   * @param accept - whether the owner accepted the card.
   * @param code - refusal code when not accepted.
   */
  confirmEnrol(requestId: string, accept: boolean, code?: string): void {
    if (this.currentState !== 'ready') throw new LinkError('closed', 'relay client is not ready')
    this.sendFrame({
      type: 'enrol.confirm',
      requestId,
      accept,
      ...(code === undefined ? {} : { code }),
    })
  }

  /**
   * Ask the relay for a one-time first-contact ticket (owner only).
   * @param input - node device id, name, and Ed25519 public key.
   * @returns the ticket text and expiry timestamp.
   */
  requestTicket(input: TicketRequest): Promise<{ readonly ticket: string; readonly expiresAt: number }> {
    const requestId = randomUUID()
    return this.request(
      { type: 'ticket.create', requestId, ...input },
      frame => frame.type === 'ticket' ? { ticket: frame.ticket, expiresAt: frame.expiresAt } : undefined,
    )
  }

  /**
   * Add a node directly as a signed-in owner.
   * @param input - node device id, name, and Ed25519 public key.
   * @returns the added device id.
   */
  addDevice(input: DeviceAddRequest): Promise<string> {
    const requestId = randomUUID()
    return this.request(
      { type: 'device.add', requestId, ...input },
      frame => frame.type === 'device-added' ? frame.deviceId : undefined,
    )
  }

  /**
   * Remove one of the owner's nodes.
   * @param deviceId - node device id.
   * @returns the removed device id.
   */
  removeDevice(deviceId: string): Promise<string> {
    const requestId = randomUUID()
    return this.request(
      { type: 'device.remove', requestId, deviceId },
      frame => frame.type === 'device-removed' ? frame.deviceId : undefined,
    )
  }

  /**
   * List devices as a signed-in owner.
   * @returns device summaries.
   */
  listDevices(): Promise<readonly RelayDeviceSummary[]> {
    const requestId = randomUUID()
    return this.request(
      { type: 'device.list', requestId },
      frame => frame.type === 'devices' ? frame.devices : undefined,
    )
  }

  private request<T>(
    frame: Extract<RelayClientFrame, { readonly requestId: string }>,
    accept: (reply: RelayServerFrame) => T | undefined,
  ): Promise<T> {
    if (this.currentState !== 'ready') return Promise.reject(new LinkError('closed', 'relay client is not ready'))
    const requestId = frame.requestId
    return new Promise<T>((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: (reply) => {
          this.pending.delete(requestId)
          const value = accept(reply)
          if (value === undefined) reject(new LinkError('protocol', 'unexpected relay reply'))
          else resolve(value)
        },
        reject: (error) => {
          this.pending.delete(requestId)
          reject(error)
        },
      })
      try {
        this.sendFrame(frame)
      } catch (error) {
        const failure = error instanceof Error ? error : new Error('relay request failed')
        this.pending.get(requestId)?.reject(failure)
      }
    })
  }

  private sendFrame(frame: Parameters<typeof encodeRelayFrame>[0]): void {
    if (this.ws === undefined || this.ws.readyState !== WebSocket.OPEN) throw new LinkError('closed', 'relay client is not ready')
    const text = encodeRelayFrame(frame)
    if (Buffer.byteLength(text, 'utf8') > MAX_FRAME_BYTES) throw new LinkError('protocol', 'relay frame exceeds limit')
    this.ws.send(text)
  }

  private connect(): void {
    if (this.stopped || this.fatal) return
    this.setState(this.reconnectAttempt === 0 ? 'connecting' : 'reconnecting')
    const factory = this.options.webSocket ?? ((url: string) => new WebSocket(url))
    let ws: WebSocket
    try {
      ws = factory(this.connectionUrl())
    } catch {
      this.scheduleReconnect()
      return
    }
    this.ws = ws
    this.challenge = undefined
    this.connectTimer = setTimeout(() => {
      if (this.ws === ws) this.dropSocket('connect-timeout')
    }, this.connectTimeoutMs)
    this.connectTimer.unref()
    ws.on('open', () => {
      if (this.ws !== ws) return
      this.clearConnectTimer()
      this.setState('signing-in')
      this.armSigninTimer(ws)
    })
    ws.on('message', (data, isBinary) => {
      if (this.ws !== ws) return
      this.handleServerMessage(ws, data, isBinary)
    })
    ws.on('close', () => {
      if (this.ws !== ws) return
      this.dropSocket('connection-closed')
    })
    ws.on('error', () => {
      if (this.ws !== ws) return
      this.dropSocket('socket-error')
    })
  }

  private connectionUrl(): string {
    if (this.requestedProtocol < RELAY_PROTOCOL_V2) return this.options.url
    try {
      const url = new URL(this.options.url)
      url.searchParams.set(RELAY_PROTOCOL_QUERY, String(this.requestedProtocol))
      return url.toString()
    } catch {
      return this.options.url
    }
  }

  private handleServerMessage(ws: WebSocket, data: WebSocket.RawData, isBinary: boolean): void {
    this.armIdleTimer(ws)
    if (isBinary) {
      this.dropSocket('protocol-error')
      return
    }
    const text = typeof data === 'string'
      ? data
      : Array.isArray(data)
        ? Buffer.concat(data).toString('utf8')
        : data instanceof ArrayBuffer
          ? Buffer.from(data).toString('utf8')
          : data.toString('utf8')
    let frame: RelayServerFrame
    try {
      frame = parseServerFrame(text)
    } catch {
      this.dropSocket('protocol-error')
      return
    }
    switch (frame.type) {
      case 'challenge': {
        if (this.challenge !== undefined) {
          this.dropSocket('protocol-error')
          return
        }
        this.challenge = frame.challenge
        this.relayProtocol = frame.protocol ?? 1
        if (this.enrol !== undefined && this.relayProtocol < RELAY_PROTOCOL_V2) {
          this.fatal = true
          this.log({ at: this.now(), event: 'signin-failed', code: 'update-required' })
          this.dropSocket('update-required')
          return
        }
        const transcript = `enpoi-relay:v1:${this.relayHost}:${frame.challenge}:${this.identity.deviceId}`
        const signature = signWithIdentity(this.identity.keys, transcript)
        const base = {
          type: 'signin' as const,
          deviceId: this.identity.deviceId,
          name: this.identity.name,
          ed25519Public: this.identity.keys.ed25519Public,
          signature,
        }
        const signin = this.enrol !== undefined
          ? {
            ...base,
            enrol: this.enrol.token,
            card: this.enrol.card,
            hmac: this.enrol.hmac,
          }
          : this.options.ticket === undefined
            ? base
            : { ...base, ticket: this.options.ticket }
        try {
          this.sendFrame(signin)
        } catch {
          this.dropSocket('send-failed')
        }
        return
      }
      case 'welcome': {
        if (this.challenge === undefined || frame.deviceId !== this.identity.deviceId) {
          this.dropSocket('protocol-error')
          return
        }
        this.clearSigninTimer()
        this.currentDeviceId = frame.deviceId
        this.currentRole = frame.role
        // The one-time enrolment proof is spent once the relay accepts it.
        this.enrol = undefined
        this.reconnectAttempt = 0
        this.setState('ready')
        this.log({ at: this.now(), event: 'signin', deviceId: frame.deviceId })
        for (const waiter of this.readyWaiters.splice(0)) waiter.resolve()
        return
      }
      case 'recv': {
        let payload: Uint8Array
        try {
          payload = decodeBase64Url(frame.payload, 'recv.payload', MAX_FRAME_BYTES)
        } catch {
          this.dropSocket('protocol-error')
          return
        }
        for (const handler of [...this.messageHandlers]) handler(frame.from, payload)
        return
      }
      case 'ping':
        try {
          this.sendFrame({ type: 'pong' })
        } catch {
          this.dropSocket('send-failed')
        }
        return
      case 'pong':
        return
      case 'error':
        this.handleError(frame)
        return
      case 'ticket':
      case 'device-added':
      case 'device-removed':
      case 'devices':
      case 'enrol-created':
        this.pending.get(frame.requestId)?.resolve(frame)
        return
      case 'enrol.claim':
        for (const handler of [...this.enrolClaimHandlers]) {
          try { handler(frame) } catch { /* one bad observer must not stop the rest */ }
        }
        return
    }
  }

  private handleError(frame: Extract<RelayServerFrame, { readonly type: 'error' }>): void {
    if (frame.requestId !== undefined) {
      this.pending.get(frame.requestId)?.reject(new LinkError('refused', frame.code))
      return
    }
    if (frame.to !== undefined) {
      for (const handler of [...this.errorHandlers]) handler(frame.to, frame.code, frame.message)
      return
    }
    if (frame.code === 'rate-limited') {
      this.minReconnectDelayMs = this.rateLimitRetryMs
      this.log({ at: this.now(), event: 'rate-limited' })
      this.dropSocket('rate-limited')
      return
    }
    if (FATAL_ERROR_CODES.has(frame.code)) {
      this.fatal = true
      this.log({ at: this.now(), event: 'signin-failed', code: frame.code })
      this.dropSocket(frame.code)
      return
    }
    for (const handler of [...this.errorHandlers]) handler(undefined, frame.code, frame.message)
    if (TRANSIENT_ENROL_CODES.has(frame.code)) {
      this.dropSocket(frame.code)
    }
  }

  private armSigninTimer(ws: WebSocket): void {
    this.clearSigninTimer()
    this.signinTimer = setTimeout(() => {
      if (this.ws === ws) this.dropSocket('signin-timeout')
    }, this.signinTimeoutMs)
    this.signinTimer.unref()
  }

  private clearSigninTimer(): void {
    if (this.signinTimer !== undefined) {
      clearTimeout(this.signinTimer)
      this.signinTimer = undefined
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== undefined) {
      clearTimeout(this.connectTimer)
      this.connectTimer = undefined
    }
  }

  private armIdleTimer(ws: WebSocket): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      if (this.ws === ws) this.dropSocket('idle-timeout')
    }, this.heartbeatTimeoutMs)
    this.idleTimer.unref()
  }

  private clearAllTimers(): void {
    this.clearSigninTimer()
    this.clearConnectTimer()
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
  }

  private dropSocket(reason: string): void {
    const ws = this.ws
    this.ws = undefined
    this.clearSigninTimer()
    this.clearConnectTimer()
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    this.rejectPending(new LinkError('closed', reason))
    this.rejectReadyWaiters(new LinkError('closed', reason))
    if (ws !== undefined) {
      try { ws.terminate() } catch { /* socket already closed */ }
    }
    if (this.stopped || this.fatal) {
      this.setState('closed')
      this.resolveClosed(reason)
      return
    }
    this.setState('reconnecting')
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.fatal) return
    this.reconnectAttempt += 1
    const base = Math.min(this.maxMs, this.initialMs * 2 ** Math.max(0, this.reconnectAttempt - 1))
    const computed = Math.max(0, Math.round(base * (1 - this.jitter * Math.random())))
    const delay = Math.max(this.minReconnectDelayMs, computed)
    this.minReconnectDelayMs = 0
    this.log({ at: this.now(), event: 'reconnect' })
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.connect()
    }, delay)
  }

  private rejectPending(error: Error): void {
    for (const pending of [...this.pending.values()]) pending.reject(error)
    this.pending.clear()
  }

  private rejectReadyWaiters(error: Error): void {
    for (const waiter of this.readyWaiters.splice(0)) waiter.reject(error)
  }

  private setState(state: RelayClientState): void {
    if (this.currentState === state) return
    this.currentState = state
    for (const handler of [...this.stateHandlers]) handler(state)
  }
}

/** Relay client surface the link manager needs. */
export interface RelayClientPort {
  onMessage(handler: (from: string, payload: Uint8Array) => void): () => void
  onState(handler: (state: RelayClientState) => void): () => void
  onError(handler: (to: string | undefined, code: string, message: string) => void): () => void
  send(to: string, payload: Uint8Array): void
  whenReady(): Promise<void>
}

/** Options for the link manager. */
export interface LinkManagerOptions {
  readonly client: RelayClientPort
  readonly local: LinkIdentity
  /** Look up a paired peer's public identity by device id. */
  readonly peer: (deviceId: string) => PeerIdentity | undefined
  readonly limits?: Partial<LinkLimits>
  readonly log?: (entry: RelayLogEntry) => void
}

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T | PromiseLike<T>) => void
  readonly reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

class PeerTransport implements LinkTransport {
  private frameHandler: ((frame: Uint8Array) => void) | undefined
  private closeHandler: ((reason: string) => void) | undefined
  private readonly queue: Uint8Array[] = []
  private closed = false

  constructor(
    private readonly client: RelayClientPort,
    private readonly peerId: string,
    private readonly onDispose: () => void,
  ) {}

  send(frame: Uint8Array): void {
    if (this.closed) throw new LinkError('closed', 'transport closed')
    this.client.send(this.peerId, frame)
  }

  onFrame(handler: (frame: Uint8Array) => void): () => void {
    this.frameHandler = handler
    for (const frame of this.queue.splice(0)) handler(frame)
    return () => {
      if (this.frameHandler === handler) this.frameHandler = undefined
    }
  }

  onClose(handler: (reason: string) => void): () => void {
    this.closeHandler = handler
    if (this.closed) handler('closed')
    return () => {
      if (this.closeHandler === handler) this.closeHandler = undefined
    }
  }

  deliver(frame: Uint8Array): void {
    if (this.closed) return
    if (this.frameHandler !== undefined) {
      this.frameHandler(frame)
      return
    }
    if (this.queue.length >= 64) {
      this.close('queue-overflow')
      return
    }
    this.queue.push(frame)
  }

  close(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.queue.length = 0
    this.closeHandler?.(reason)
    this.onDispose()
  }
}

interface HandshakeState {
  readonly transport: PeerTransport
  readonly promise: Promise<SecureLink>
  readonly role: 'initiator' | 'responder'
  readonly deferred: Deferred<SecureLink>
}

interface PeerState {
  readonly deviceId: string
  link?: SecureLink | undefined
  linkTransport?: PeerTransport | undefined
  handshake?: HandshakeState | undefined
  readonly pendingEncrypted: Uint8Array[]
  pendingEncryptedBytes: number
}

/**
 * Routes relay payloads to per-peer encrypted links and handshakes.
 */
export class LinkManager {
  private readonly client: RelayClientPort
  private readonly local: LinkIdentity
  private readonly peerLookup: (deviceId: string) => PeerIdentity | undefined
  private readonly limits: LinkLimits
  private readonly log: (entry: RelayLogEntry) => void
  private readonly states = new Map<string, PeerState>()
  private readonly helloReplacements = new Map<string, number[]>()
  private readonly linkHandlers = new Set<(link: SecureLink) => void>()
  private readonly offMessage: () => void
  private readonly offState: () => void
  private readonly offError: () => void
  private closed = false

  /**
   * @param options - relay client, local identity, peer lookup, and limits.
   */
  constructor(options: LinkManagerOptions) {
    this.client = options.client
    this.local = options.local
    this.peerLookup = options.peer
    this.limits = resolveLimits(options.limits)
    this.log = options.log ?? (() => { /* logging is opt-in */ })
    this.offMessage = this.client.onMessage((from, payload) => { this.route(from, payload) })
    this.offState = this.client.onState((state) => {
      if (state !== 'ready') this.failAll('relay-disconnected')
    })
    this.offError = this.client.onError((to, code) => {
      if (to !== undefined) this.failPeer(to, code)
    })
  }

  /**
   * Open or reuse an encrypted link to a paired peer.
   * @param deviceId - peer device id.
   * @returns the established link.
   */
  async linkTo(deviceId: string): Promise<SecureLink> {
    if (this.closed) throw new LinkError('closed', 'link manager is closed')
    const state = this.stateFor(deviceId)
    if (state.link !== undefined) return state.link
    if (state.handshake !== undefined) return state.handshake.promise
    const peer = this.peerLookup(deviceId)
    if (peer === undefined) throw new LinkError('refused', `unknown peer ${deviceId}`)
    await this.client.whenReady()
    if (this.closedNow()) throw new LinkError('closed', 'link manager is closed')
    const current = this.stateFor(deviceId)
    if (current.link !== undefined) return current.link
    if (current.handshake !== undefined) return current.handshake.promise
    const pending = deferred<SecureLink>()
    current.pendingEncrypted.length = 0
    current.pendingEncryptedBytes = 0
    const transport = new PeerTransport(this.client, deviceId, () => { this.disposeTransport(current, transport) })
    const handshake: HandshakeState = { transport, promise: pending.promise, role: 'initiator', deferred: pending }
    current.handshake = handshake
    initiateSecureLink({ local: this.local, peer, transport, limits: this.limits }).then((link) => {
      if (current.handshake === handshake) current.handshake = undefined
      this.establish(current, link, transport)
      pending.resolve(link)
    }, (error: unknown) => {
      if (current.handshake === handshake) current.handshake = undefined
      transport.close('handshake-failed')
      pending.reject(error)
    })
    return pending.promise
  }

  /**
   * Subscribe to every established link, incoming or outgoing.
   * @param handler - called with the new link.
   * @returns disposer.
   */
  onLink(handler: (link: SecureLink) => void): () => void {
    this.linkHandlers.add(handler)
    return () => { this.linkHandlers.delete(handler) }
  }

  /** Close every link and handshake and stop routing. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.offMessage()
    this.offState()
    this.offError()
    this.failAll('manager-closed')
  }

  private closedNow(): boolean {
    return this.closed
  }

  private stateFor(deviceId: string): PeerState {
    let state = this.states.get(deviceId)
    if (state === undefined) {
      state = { deviceId, pendingEncrypted: [], pendingEncryptedBytes: 0 }
      this.states.set(deviceId, state)
    }
    return state
  }

  private route(from: string, payload: Uint8Array): void {
    if (this.closed || payload.byteLength === 0) return
    const tag = payload[0]
    if (tag === LINK_FRAME_HANDSHAKE) {
      let frame: LinkHandshakeFrame
      try {
        frame = decodeLinkHandshake(payload)
      } catch {
        return
      }
      if (frame.t === 'hello') {
        this.handleHello(from, frame)
        return
      }
      this.states.get(from)?.handshake?.transport.deliver(payload)
      return
    }
    if (tag === LINK_FRAME_ENCRYPTED) {
      const linkId = readLinkId(payload)
      if (linkId === undefined) return
      const state = this.states.get(from)
      if (state === undefined) return
      if (state.link !== undefined && getLinkId(state.link) === linkId) {
        state.linkTransport?.deliver(payload)
        return
      }
      if (state.handshake !== undefined) {
        this.bufferEncrypted(state, payload)
      }
    }
  }

  private bufferEncrypted(state: PeerState, payload: Uint8Array): void {
    if (state.pendingEncrypted.length >= MAX_PENDING_ENCRYPTED_FRAMES
      || state.pendingEncryptedBytes + payload.byteLength > MAX_PENDING_ENCRYPTED_BYTES) {
      return
    }
    state.pendingEncrypted.push(payload)
    state.pendingEncryptedBytes += payload.byteLength
  }

  private allowHelloReplacement(peerId: string): boolean {
    const now = Date.now()
    const recent = (this.helloReplacements.get(peerId) ?? []).filter(at => now - at < HELLO_REPLACEMENT_WINDOW_MS)
    if (recent.length >= MAX_HELLO_REPLACEMENTS) {
      this.helloReplacements.set(peerId, recent)
      return false
    }
    recent.push(now)
    this.helloReplacements.set(peerId, recent)
    if (this.helloReplacements.size > 1024) {
      const oldest = this.helloReplacements.keys().next().value
      if (oldest !== undefined) this.helloReplacements.delete(oldest)
    }
    return true
  }

  private handleHello(from: string, hello: Extract<LinkHandshakeFrame, { readonly t: 'hello' }>): void {
    if (hello.deviceId !== from) return
    const peer = this.peerLookup(from)
    if (peer === undefined) return
    const state = this.stateFor(from)
    if (state.handshake !== undefined) {
      if (state.handshake.role === 'responder') {
        if (!this.allowHelloReplacement(from)) return
        const old = state.handshake
        state.handshake = undefined
        state.pendingEncrypted.length = 0
        state.pendingEncryptedBytes = 0
        old.transport.close('replaced-hello')
        void old.promise.catch(() => { /* the deferred adopts the responder link */ })
        const responder = this.startResponder(state, peer, hello)
        old.deferred.resolve(responder)
        return
      }
      if (this.local.deviceId < from) return
      if (!this.allowHelloReplacement(from)) return
      const outgoing = state.handshake
      state.handshake = undefined
      state.pendingEncrypted.length = 0
      state.pendingEncryptedBytes = 0
      outgoing.transport.close('simultaneous')
      void outgoing.promise.catch(() => { /* the deferred adopts the responder link */ })
      const responder = this.startResponder(state, peer, hello)
      outgoing.deferred.resolve(responder)
      return
    }
    void this.startResponder(state, peer, hello).catch(() => { /* handshake failure is isolated */ })
  }

  private startResponder(
    state: PeerState,
    peer: PeerIdentity,
    hello: Extract<LinkHandshakeFrame, { readonly t: 'hello' }>,
  ): Promise<SecureLink> {
    const pending = deferred<SecureLink>()
    state.pendingEncrypted.length = 0
    state.pendingEncryptedBytes = 0
    const transport = new PeerTransport(this.client, state.deviceId, () => { this.disposeTransport(state, transport) })
    const handshake: HandshakeState = { transport, promise: pending.promise, role: 'responder', deferred: pending }
    state.handshake = handshake
    acceptSecureLink({ local: this.local, peer, transport, hello, limits: this.limits }).then((link) => {
      if (state.handshake === handshake) state.handshake = undefined
      this.establish(state, link, transport)
      pending.resolve(link)
    }, (error: unknown) => {
      if (state.handshake === handshake) state.handshake = undefined
      transport.close('handshake-failed')
      pending.reject(error)
    })
    return pending.promise
  }

  private establish(state: PeerState, link: SecureLink, transport: PeerTransport): void {
    const previous = state.link
    state.link = link
    state.linkTransport = transport
    const pending = state.pendingEncrypted.splice(0)
    state.pendingEncryptedBytes = 0
    for (const frame of pending) transport.deliver(frame)
    if (previous !== undefined && previous !== link) previous.close('replaced')
    void link.closed.then(() => {
      if (state.link === link) {
        state.link = undefined
        if (state.linkTransport === transport) state.linkTransport = undefined
      }
    })
    this.log({ at: Date.now(), event: 'link-established', deviceId: state.deviceId })
    for (const handler of [...this.linkHandlers]) {
      try {
        handler(link)
      } catch {
        // A link handler failure must not break routing for other peers.
      }
    }
  }

  private disposeTransport(state: PeerState, transport: PeerTransport): void {
    if (state.linkTransport === transport) {
      state.linkTransport = undefined
      state.link = undefined
    }
    if (state.handshake?.transport === transport) {
      state.handshake = undefined
      state.pendingEncrypted.length = 0
      state.pendingEncryptedBytes = 0
    }
  }

  private failPeer(deviceId: string, reason: string): void {
    const state = this.states.get(deviceId)
    if (state === undefined) return
    const handshake = state.handshake
    const link = state.link
    state.handshake = undefined
    state.link = undefined
    state.linkTransport = undefined
    state.pendingEncrypted.length = 0
    state.pendingEncryptedBytes = 0
    handshake?.transport.close(reason)
    link?.close(reason)
  }

  private failAll(reason: string): void {
    for (const deviceId of [...this.states.keys()]) this.failPeer(deviceId, reason)
  }
}
