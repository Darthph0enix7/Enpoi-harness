import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import {
  generateDeviceKeys,
  signWithIdentity,
} from '../src/crypto.ts'
import {
  decodeLinkHandshake,
  encodeRelayFrame,
  LINK_FRAME_ENCRYPTED,
  LINK_FRAME_HANDSHAKE,
  parseServerFrame,
  type LinkHandshakeFrame,
  type RelayClientFrame,
  type RelayLogEntry,
  type RelayServerFrame,
} from '../src/protocol.ts'
import { RelayServer, type RelayAddress, type RelayServerOptions } from '../src/server.ts'
import {
  acceptSecureLink,
  initiateSecureLink,
  LinkError,
  RelayClient,
  type LinkIdentity,
  type LinkLimits,
  type LinkTransport,
  type PeerIdentity,
  type RelayClientOptions,
  type RelayClientState,
  type SecureLink,
} from '../src/link.ts'

export function makeIdentity(name = 'device'): LinkIdentity {
  return { deviceId: randomUUID(), name, keys: generateDeviceKeys() }
}

export function peerOf(identity: LinkIdentity): PeerIdentity {
  return { deviceId: identity.deviceId, name: identity.name, ed25519Public: identity.keys.ed25519Public }
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`timeout: ${label}`)) }, ms)
    timer.unref()
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))) },
    )
  })
}

export function makeTempState(): { readonly dir: string; readonly statePath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-relay-'))
  return {
    dir,
    statePath: join(dir, 'state.json'),
    cleanup: () => { rmSync(dir, { recursive: true, force: true }) },
  }
}

export class TestScope {
  readonly temp = makeTempState()
  private readonly cleanups: Array<() => void | Promise<void>> = []

  onCleanup(cleanup: () => void | Promise<void>): void {
    this.cleanups.push(cleanup)
  }

  async close(): Promise<void> {
    for (const cleanup of this.cleanups.splice(0).reverse()) {
      try { await cleanup() } catch { /* cleanup is best effort */ }
    }
    this.temp.cleanup()
  }
}

export interface TestRelay {
  readonly server: RelayServer
  readonly address: RelayAddress
  readonly url: string
  readonly logs: RelayLogEntry[]
  waitForLog(predicate: (entry: RelayLogEntry) => boolean, ms?: number): Promise<RelayLogEntry>
  close(): Promise<void>
}

export async function startRelay(statePath: string, options: Partial<RelayServerOptions> = {}): Promise<TestRelay> {
  const logs: RelayLogEntry[] = []
  const waiters: Array<{ readonly predicate: (entry: RelayLogEntry) => boolean; readonly resolve: (entry: RelayLogEntry) => void }> = []
  const { log: extraLog, ...rest } = options
  const server = new RelayServer({
    statePath,
    host: '127.0.0.1',
    port: 0,
    heartbeatIntervalMs: 100,
    idleTimeoutMs: 5000,
    signinTimeoutMs: 1000,
    ticketTtlMs: 1000,
    failedSigninWindowMs: 1000,
    maxFailedSignins: 5,
    ...rest,
    log: (entry) => {
      logs.push(entry)
      extraLog?.(entry)
      for (const waiter of [...waiters]) {
        if (waiter.predicate(entry)) {
          waiters.splice(waiters.indexOf(waiter), 1)
          waiter.resolve(entry)
        }
      }
    },
  })
  const address = await server.listen()
  return {
    server,
    address,
    url: `ws://127.0.0.1:${String(address.port)}`,
    logs,
    waitForLog: (predicate, ms = 2000) => {
      const existing = logs.find(predicate)
      if (existing !== undefined) return Promise.resolve(existing)
      return withTimeout(new Promise<RelayLogEntry>((resolve) => { waiters.push({ predicate, resolve }) }), ms, 'log entry')
    },
    close: () => server.close(),
  }
}

export async function connectClient(
  identity: LinkIdentity,
  url: string,
  options: Partial<RelayClientOptions> = {},
): Promise<RelayClient> {
  const client = new RelayClient({
    url,
    identity,
    reconnect: { initialMs: 10, maxMs: 50, jitter: 0 },
    heartbeatTimeoutMs: 1000,
    signinTimeoutMs: 500,
    ...options,
  })
  client.start()
  await withTimeout(client.whenReady(), 2000, 'client ready')
  return client
}

export function waitForState(client: RelayClient, state: RelayClientState, ms = 2000): Promise<void> {
  if (client.state === state) return Promise.resolve()
  return withTimeout(new Promise<void>((resolve) => {
    const off = client.onState((next) => {
      if (next === state) {
        off()
        resolve()
      }
    })
  }), ms, `client state ${state}`)
}

export function signinFrame(
  identity: LinkIdentity,
  challenge: string,
  relayHost: string,
  ticket?: string,
): Extract<RelayClientFrame, { readonly type: 'signin' }> {
  const transcript = `enpoi-relay:v1:${relayHost}:${challenge}:${identity.deviceId}`
  const signature = signWithIdentity(identity.keys, transcript)
  return ticket === undefined
    ? {
      type: 'signin',
      deviceId: identity.deviceId,
      name: identity.name,
      ed25519Public: identity.keys.ed25519Public,
      signature,
    }
    : {
      type: 'signin',
      deviceId: identity.deviceId,
      name: identity.name,
      ed25519Public: identity.keys.ed25519Public,
      signature,
      ticket,
    }
}

export class RawRelayClient {
  private readonly queue: RelayServerFrame[] = []
  private waiter: { readonly resolve: (frame: RelayServerFrame) => void; readonly reject: (error: Error) => void } | undefined
  private closed = false
  private readonly closeWaiters: Array<() => void> = []

  private constructor(private readonly ws: WebSocket) {
    ws.on('message', (data, isBinary) => {
      if (isBinary) return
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
        return
      }
      if (this.waiter !== undefined) {
        const waiter = this.waiter
        this.waiter = undefined
        waiter.resolve(frame)
      } else {
        this.queue.push(frame)
      }
    })
    ws.on('close', () => {
      this.closed = true
      if (this.waiter !== undefined) {
        const waiter = this.waiter
        this.waiter = undefined
        waiter.reject(new Error('connection closed'))
      }
      for (const resolve of this.closeWaiters.splice(0)) resolve()
    })
    ws.on('error', () => { /* close follows */ })
  }

  static async connect(url: string, headers?: Readonly<Record<string, string>>): Promise<RawRelayClient> {
    const ws = headers === undefined ? new WebSocket(url) : new WebSocket(url, { headers })
    const client = new RawRelayClient(ws)
    await withTimeout(new Promise<void>((resolve, reject) => {
      if (ws.readyState === WebSocket.OPEN) {
        resolve()
        return
      }
      ws.once('open', () => { resolve() })
      ws.once('error', (error) => { reject(error) })
    }), 2000, 'raw websocket open')
    return client
  }

  nextFrame(ms = 2000): Promise<RelayServerFrame> {
    const queued = this.queue.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    if (this.closed) return Promise.reject(new Error('connection closed'))
    return withTimeout(new Promise<RelayServerFrame>((resolve, reject) => {
      this.waiter = { resolve, reject }
    }), ms, 'relay frame')
  }

  send(frame: RelayClientFrame): void {
    this.ws.send(encodeRelayFrame(frame))
  }

  sendRaw(text: string): void {
    this.ws.send(text)
  }

  waitClose(ms = 2000): Promise<void> {
    if (this.closed) return Promise.resolve()
    return withTimeout(new Promise<void>((resolve) => { this.closeWaiters.push(resolve) }), ms, 'connection close')
  }

  pause(): void {
    this.ws.pause()
  }

  resume(): void {
    this.ws.resume()
  }

  close(): void {
    try { this.ws.terminate() } catch { /* already closed */ }
  }
}

export async function rawSignin(
  url: string,
  identity: LinkIdentity,
  relayHost: string,
  ticket?: string,
  headers?: Readonly<Record<string, string>>,
): Promise<{ readonly client: RawRelayClient; readonly frame: RelayServerFrame }> {
  const client = await RawRelayClient.connect(url, headers)
  const challenge = await client.nextFrame()
  if (challenge.type !== 'challenge') throw new Error(`expected challenge, got ${challenge.type}`)
  client.send(signinFrame(identity, challenge.challenge, relayHost, ticket))
  const frame = await client.nextFrame()
  return { client, frame }
}

export class MemoryTransport implements LinkTransport {
  private frameHandler: ((frame: Uint8Array) => void) | undefined
  private closeHandler: ((reason: string) => void) | undefined
  private readonly queue: Uint8Array[] = []
  private closed = false
  deliverTo: ((frame: Uint8Array) => void) | undefined

  send(frame: Uint8Array): void {
    if (this.closed) throw new Error('transport closed')
    this.deliverTo?.(frame)
  }

  deliver(frame: Uint8Array): void {
    if (this.closed) return
    if (this.frameHandler !== undefined) {
      this.frameHandler(frame)
      return
    }
    this.queue.push(frame)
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

  close(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.closeHandler?.(reason)
    this.peer?.remoteClose(reason)
  }

  remoteClose(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.closeHandler?.(reason)
  }

  peer: MemoryTransport | undefined
}

export type Intercept = (frame: Uint8Array, direction: 'a2b' | 'b2a') => readonly Uint8Array[]

export function createMemoryPair(intercept?: Intercept): { readonly a: MemoryTransport; readonly b: MemoryTransport } {
  const a = new MemoryTransport()
  const b = new MemoryTransport()
  a.peer = b
  b.peer = a
  a.deliverTo = (frame) => {
    const out = intercept === undefined ? [frame] : intercept(frame, 'a2b')
    for (const item of out) b.deliver(item)
  }
  b.deliverTo = (frame) => {
    const out = intercept === undefined ? [frame] : intercept(frame, 'b2a')
    for (const item of out) a.deliver(item)
  }
  return { a, b }
}

export function isEncryptedFrame(frame: Uint8Array): boolean {
  return frame.byteLength > 0 && frame[0] === LINK_FRAME_ENCRYPTED
}

export function isHandshakeFrame(frame: Uint8Array): boolean {
  return frame.byteLength > 0 && frame[0] === LINK_FRAME_HANDSHAKE
}

export function decodeHello(frame: Uint8Array): Extract<LinkHandshakeFrame, { readonly t: 'hello' }> {
  const decoded = decodeLinkHandshake(frame)
  if (decoded.t !== 'hello') throw new Error('expected hello')
  return decoded
}


export class FakeRelayClient {
  readonly deviceId: string
  state: RelayClientState = 'ready'
  network: FakeRelayNetwork | undefined
  readonly sent: Array<{ readonly to: string; readonly payload: Uint8Array }> = []
  private readonly messageHandlers = new Set<(from: string, payload: Uint8Array) => void>()
  private readonly stateHandlers = new Set<(state: RelayClientState) => void>()
  private readonly errorHandlers = new Set<(to: string | undefined, code: string, message: string) => void>()

  constructor(deviceId: string) {
    this.deviceId = deviceId
  }

  onMessage(handler: (from: string, payload: Uint8Array) => void): () => void {
    this.messageHandlers.add(handler)
    return () => { this.messageHandlers.delete(handler) }
  }

  onState(handler: (state: RelayClientState) => void): () => void {
    this.stateHandlers.add(handler)
    return () => { this.stateHandlers.delete(handler) }
  }

  onError(handler: (to: string | undefined, code: string, message: string) => void): () => void {
    this.errorHandlers.add(handler)
    return () => { this.errorHandlers.delete(handler) }
  }

  send(to: string, payload: Uint8Array): void {
    if (this.state !== 'ready') throw new LinkError('closed', 'fake relay client is not ready')
    this.sent.push({ to, payload })
    this.network?.route(this.deviceId, to, payload)
  }

  whenReady(): Promise<void> {
    return this.state === 'ready' ? Promise.resolve() : Promise.reject(new LinkError('closed', 'fake relay client is closed'))
  }

  receive(from: string, payload: Uint8Array): void {
    for (const handler of [...this.messageHandlers]) handler(from, payload)
  }

  failPeer(to: string, code: string): void {
    for (const handler of [...this.errorHandlers]) handler(to, code, '')
  }

  setState(state: RelayClientState): void {
    this.state = state
    for (const handler of [...this.stateHandlers]) handler(state)
  }
}

export class FakeRelayNetwork {
  private readonly clients = new Map<string, FakeRelayClient>()
  onRoute: ((from: string, to: string, payload: Uint8Array) => boolean | undefined) | undefined

  add(client: FakeRelayClient): void {
    this.clients.set(client.deviceId, client)
    client.network = this
  }

  route(from: string, to: string, payload: Uint8Array): void {
    if (this.onRoute !== undefined && this.onRoute(from, to, payload) === false) return
    const target = this.clients.get(to)
    if (target === undefined) {
      this.clients.get(from)?.failPeer(to, 'peer-offline')
      return
    }
    target.receive(from, payload)
  }

  deliver(from: string, to: string, payload: Uint8Array): void {
    this.clients.get(to)?.receive(from, payload)
  }
}

export async function startMemoryHandshake(
  alice: LinkIdentity,
  bob: LinkIdentity,
  intercept?: Intercept,
  limits?: Partial<LinkLimits>,
  initiatorPeer = peerOf(bob),
): Promise<{
  readonly initiator: Promise<SecureLink>
  readonly responder: Promise<SecureLink>
  readonly pair: { readonly a: MemoryTransport; readonly b: MemoryTransport }
}> {
  let resolveHello!: (hello: Extract<LinkHandshakeFrame, { readonly t: 'hello' }>) => void
  const helloPromise = new Promise<Extract<LinkHandshakeFrame, { readonly t: 'hello' }>>((resolve) => { resolveHello = resolve })
  let captured = false
  const pair = createMemoryPair((frame, direction) => {
    if (direction === 'a2b' && isHandshakeFrame(frame)) {
      const decoded = decodeLinkHandshake(frame)
      if (decoded.t === 'hello' && !captured) {
        captured = true
        resolveHello(decoded)
        return []
      }
    }
    return intercept === undefined ? [frame] : intercept(frame, direction)
  })
  const initiator = initiateSecureLink({
    local: alice,
    peer: initiatorPeer,
    transport: pair.a,
    ...(limits === undefined ? {} : { limits }),
  })
  const hello = await helloPromise
  const responder = acceptSecureLink({
    local: bob,
    peer: peerOf(alice),
    transport: pair.b,
    hello,
    ...(limits === undefined ? {} : { limits }),
  })
  return { initiator, responder, pair }
}

export async function establishMemoryLink(
  alice: LinkIdentity,
  bob: LinkIdentity,
  intercept?: Intercept,
  limits?: Partial<LinkLimits>,
): Promise<{
  readonly a: SecureLink
  readonly b: SecureLink
  readonly pair: { readonly a: MemoryTransport; readonly b: MemoryTransport }
}> {
  const { initiator, responder, pair } = await startMemoryHandshake(alice, bob, intercept, limits)
  const [a, b] = await Promise.all([initiator, responder])
  return { a, b, pair }
}
