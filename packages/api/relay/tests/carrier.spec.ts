import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import type { PeerAlias } from '../../peer/src/types.ts'
import { PeerClient } from '../../peer/src/client.ts'
import { attachRelayReceiver, createRelayCarrier, validateRelayPath, type LocalWebSocket } from '../src/carrier.ts'
import { LinkManager, type LinkStream, type SecureLink } from '../src/link.ts'
import type { JsonObject } from '../src/protocol.ts'
import {
  connectClient,
  establishMemoryLink,
  makeIdentity,
  peerOf,
  startRelay,
  TestScope,
  withTimeout,
} from './helpers.ts'

const scopes: TestScope[] = []
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.close()
})

function scope(): TestScope {
  const created = new TestScope()
  scopes.push(created)
  return created
}

class FakeStream implements LinkStream {
  readonly header: JsonObject
  readonly signal: AbortSignal
  readonly sent: Uint8Array[] = []
  ended = false
  cancelled: string | undefined
  private readonly abort = new AbortController()

  constructor(header: JsonObject) {
    this.header = header
    this.signal = this.abort.signal
  }

  async send(data: Uint8Array): Promise<void> {
    this.sent.push(data)
  }

  end(): void {
    this.ended = true
  }

  cancel(reason: string): void {
    this.cancelled = reason
    this.abort.abort()
  }

  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    return {
      next: () => Promise.resolve({ value: undefined, done: true }),
    }
  }
}

class FakeLink implements SecureLink {
  readonly peer = { deviceId: 'device-0001', name: 'peer' }
  readonly closed = new Promise<string>(() => { /* never resolves */ })
  readonly handlers = new Map<string, (stream: LinkStream) => Promise<void>>()

  open(): LinkStream {
    throw new Error('not used')
  }

  onStream(kind: string, handler: (stream: LinkStream) => Promise<void>): () => void {
    this.handlers.set(kind, handler)
    return () => { this.handlers.delete(kind) }
  }

  close(): void { /* not used */ }
}

describe('carrier path and host rules', () => {
  it('refuses traversal, absolute URLs, and other hosts before opening a link', async () => {
    let linkCalls = 0
    const carrier = createRelayCarrier({
      endpoint: 'https://relay.invalid',
      link: async () => {
        linkCalls += 1
        throw new Error('link should not be opened')
      },
    })
    for (const url of [
      'https://relay.invalid/api/peer/../admin',
      'https://relay.invalid/api/peer/%2e%2e/admin',
      'https://relay.invalid/api/peer/%252e%252e/admin',
      'https://relay.invalid/api/other/x',
      'https://relay.invalid/api/remote.mux/extra',
      'https://evil.example/api/peer/handshake',
      'http://relay.invalid/api/peer/handshake',
    ]) {
      await expect(carrier.fetch(url, { method: 'POST' }), url).rejects.toThrow()
    }
    expect(linkCalls).toBe(0)
    for (const url of [
      'wss://relay.invalid/api/peer/../x',
      'wss://relay.invalid/api/other/x',
      'wss://evil.example/api/remote.mux',
    ]) {
      expect(() => carrier.webSocket(url), url).toThrow()
    }
    expect(linkCalls).toBe(0)
  })

  it('refuses traversal on the receiving side and strips headers', async () => {
    const link = new FakeLink()
    let called = false
    let seenHeaders: Readonly<Record<string, string>> | undefined
    const dispose = attachRelayReceiver({
      link,
      handler: async (request) => {
        called = true
        seenHeaders = request.headers
        return { status: 200, headers: { 'content-type': 'text/plain' }, body: new Uint8Array([1]) }
      },
    })
    const handler = link.handlers.get('http')
    expect(handler).toBeDefined()
    for (const path of ['/api/peer/../admin', '/api/peer/%2e%2e/admin', 'http://evil.example/api/peer/x', '/api/other/x']) {
      const stream = new FakeStream({ method: 'POST', path, headers: {} })
      await handler?.(stream)
      expect(stream.cancelled, path).toBe('receiver-error')
    }
    expect(called).toBe(false)
    const good = new FakeStream({
      method: 'POST',
      path: '/api/peer/handshake',
      headers: {
        authorization: 'Bearer token',
        cookie: 'a=b',
        host: 'evil',
        'x-forwarded-for': '1.2.3.4',
        'content-type': 'application/json',
      },
    })
    await handler?.(good)
    expect(called).toBe(true)
    expect(seenHeaders).toMatchObject({ authorization: 'Bearer token', 'content-type': 'application/json' })
    expect(typeof seenHeaders?.['x-enpoi-relay-proof']).toBe('string')
    expect(seenHeaders?.['x-enpoi-relay-proof']?.length).toBeGreaterThan(20)
    expect(good.ended).toBe(true)
    dispose()
  })

  it('validates the default allow-list', () => {
    expect(validateRelayPath('/api/peer/handshake')).toBe('/api/peer/handshake')
    expect(validateRelayPath('/api/peer.exec/exec')).toBe('/api/peer.exec/exec')
    expect(() => validateRelayPath('/api/peer/../x')).toThrow()
  })

  it('strips a remote-supplied relay proof and adds its own per-attachment proof', async () => {
    const link = new FakeLink()
    let seen: Readonly<Record<string, string>> | undefined
    const dispose = attachRelayReceiver({
      link,
      proof: 'receiver-proof',
      handler: async (request) => {
        seen = request.headers
        return { status: 200, headers: {}, body: new Uint8Array(0) }
      },
    })
    const stream = new FakeStream({
      method: 'POST',
      path: '/api/peer.exec/exec',
      headers: { authorization: 'Bearer token', 'x-enpoi-relay-proof': 'forged' },
    })
    await link.handlers.get('http')?.(stream)
    expect(seen?.['x-enpoi-relay-proof']).toBe('receiver-proof')
    expect(seen?.authorization).toBe('Bearer token')
    dispose()
  })

  it('strips a caller-supplied relay proof before sending over the link', async () => {
    let opened: JsonObject | undefined
    const link = {
      open: (_kind: string, header: JsonObject) => {
        opened = header
        throw new Error('stop')
      },
    } as unknown as SecureLink
    const carrier = createRelayCarrier({ link: async () => link })
    await expect(carrier.fetch('https://relay.invalid/api/peer/handshake', {
      method: 'POST',
      headers: { authorization: 'Bearer token', 'x-enpoi-relay-proof': 'forged' },
    })).rejects.toThrow()
    const headers = opened?.headers as Record<string, string>
    expect(headers['x-enpoi-relay-proof']).toBeUndefined()
    expect(headers.authorization).toBe('Bearer token')
  })
})

describe('PeerClient through the carrier', () => {
  it('performs a unary call and a follow stream against a local test server', async () => {
    const s = scope()
    const local = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      request.on('end', () => {
        if (request.url === '/api/peer/handshake') {
          response.setHeader('content-type', 'application/json')
          response.end(JSON.stringify({
            result: {
              ok: true,
              value: {
                protocolVersion: 1,
                harnessVersion: 'test',
                schemaDigest: 'digest',
                hostDevice: 'local',
                capabilities: [],
                pairings: [],
              },
            },
          }))
          return
        }
        response.statusCode = 404
        response.end('{}')
      })
    })
    const wss = new WebSocketServer({ noServer: true })
    local.on('upgrade', (request, socket, head) => {
      if (request.url !== '/api/remote.mux') {
        socket.destroy()
        return
      }
      wss.handleUpgrade(request, socket, head, (ws) => { wss.emit('connection', ws, request) })
    })
    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const text = typeof data === 'string'
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : data instanceof ArrayBuffer
              ? Buffer.from(data).toString('utf8')
              : data.toString('utf8')
        const frame = JSON.parse(text) as { type?: string; streamId?: string }
        if (frame.type !== 'open' || typeof frame.streamId !== 'string') return
        const streamId = frame.streamId
        ws.send(JSON.stringify({
          streamId,
          type: 'item',
          value: {
            type: 'snapshot',
            target: { device: 'local', sessionId: 'sess-1', exposure: 'debug' },
            header: { id: 'sess-1', version: 1, createdAt: 0 },
            cursor: 0,
            state: { latch: 'idle', since: 0, source: 'derived', activeDescendants: 0, descendantsExact: true, pendingAsks: [] },
            records: [],
            hasMore: false,
          },
        }))
        ws.send(JSON.stringify({ streamId, type: 'item', value: { type: 'end', reason: 'closed' } }))
      })
    })
    await new Promise<void>((resolve) => { local.listen(0, '127.0.0.1', resolve) })
    s.onCleanup(() => new Promise<void>((resolve) => {
      for (const client of wss.clients) client.terminate()
      wss.close(() => { local.close(() => { resolve() }) })
    }))
    const localUrl = `http://127.0.0.1:${String((local.address() as AddressInfo).port)}`

    const relay = await startRelay(s.temp.statePath)
    s.onCleanup(() => relay.close())
    const owner = makeIdentity('owner')
    relay.server.addOwner({ deviceId: owner.deviceId, name: owner.name, ed25519Public: owner.keys.ed25519Public })
    const ownerClient = await connectClient(owner, relay.url)
    s.onCleanup(() => { ownerClient.stop() })
    const node = makeIdentity('stick')
    await ownerClient.addDevice({ deviceId: node.deviceId, name: node.name, ed25519Public: node.keys.ed25519Public })
    const nodeClient = await connectClient(node, relay.url)
    s.onCleanup(() => { nodeClient.stop() })
    const ownerManager = new LinkManager({
      client: ownerClient,
      local: owner,
      peer: id => id === node.deviceId ? peerOf(node) : undefined,
    })
    s.onCleanup(() => { ownerManager.close() })
    const nodeManager = new LinkManager({
      client: nodeClient,
      local: node,
      peer: id => id === owner.deviceId ? peerOf(owner) : undefined,
    })
    s.onCleanup(() => { nodeManager.close() })
    const nodeLinkPromise = new Promise<SecureLink>((resolve) => { nodeManager.onLink(resolve) })
    const ownerLink = await ownerManager.linkTo(node.deviceId)
    const nodeLink = await withTimeout(nodeLinkPromise, 2000, 'node link')
    const disposeReceiver = attachRelayReceiver({ link: nodeLink, baseUrl: localUrl })
    s.onCleanup(disposeReceiver)
    const carrier = createRelayCarrier({
      endpoint: 'https://relay.invalid',
      link: async () => ownerLink,
    })
    const peer = new PeerClient({
      endpoint: 'https://relay.invalid',
      device: 'owner',
      fetch: carrier.fetch,
      webSocket: carrier.webSocket,
    })
    const handshake = await withTimeout(peer.handshake(), 3000, 'peer handshake')
    expect(handshake.hostDevice).toBe('local')
    const controller = new AbortController()
    const frames: string[] = []
    for await (const frame of peer.followOnce({ target: { kind: 'alias', alias: 'x' as PeerAlias } }, controller.signal)) {
      frames.push(frame.type)
    }
    expect(frames).toEqual(['snapshot', 'end'])
  })
})


class FakeLocalWebSocket implements LocalWebSocket {
  private readonly listeners = new Map<string, Array<(...args: never[]) => void>>()
  private readonly listenerWaiters = new Map<string, Array<() => void>>()
  pauseCalls = 0
  resumeCalls = 0
  closed = false

  on(event: 'open', listener: () => void): void
  on(event: 'message', listener: (data: WebSocket.RawData, isBinary: boolean) => void): void
  on(event: 'close', listener: (code: number, reason: Buffer) => void): void
  on(event: 'error', listener: (error: Error) => void): void
  on(event: string, listener: (...args: never[]) => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    for (const resolve of this.listenerWaiters.get(event)?.splice(0) ?? []) resolve()
  }

  waitForListener(event: string): Promise<void> {
    if ((this.listeners.get(event)?.length ?? 0) > 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const waiters = this.listenerWaiters.get(event) ?? []
      waiters.push(resolve)
      this.listenerWaiters.set(event, waiters)
    })
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) Reflect.apply(listener, undefined, args)
  }

  send(): void { /* messages are observed through the link stream */ }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.emit('close', 1000, Buffer.alloc(0))
  }

  pause(): void { this.pauseCalls += 1 }

  resume(): void { this.resumeCalls += 1 }
}

describe('round 2 carrier findings', () => {
  it('delivers a 5 MiB HTTP answer through the carrier', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const { a, b } = await establishMemoryLink(alice, bob)
    const big = new Uint8Array(5 * 1024 * 1024).fill(7)
    const dispose = attachRelayReceiver({
      link: b,
      handler: async (request) => {
        expect(request.body.byteLength).toBe(3)
        return { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: big }
      },
    })
    const carrier = createRelayCarrier({ endpoint: 'https://relay.invalid', link: async () => a })
    const response = await withTimeout(
      carrier.fetch('https://relay.invalid/api/peer/big', { method: 'POST', body: new Uint8Array([1, 2, 3]) }),
      5000,
      'big http answer',
    )
    const body = new Uint8Array(await response.arrayBuffer())
    expect(body.byteLength).toBe(big.byteLength)
    expect(body[0]).toBe(7)
    dispose()
    a.close('done')
    b.close('done')
  })

  it('delivers a 5 MiB WebSocket message through the carrier', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const { a, b } = await establishMemoryLink(alice, bob)
    const big = new Uint8Array(5 * 1024 * 1024).fill(9)
    const local = createServer()
    const wss = new WebSocketServer({ noServer: true })
    local.on('upgrade', (request, socket, head) => {
      wss.handleUpgrade(request, socket, head, (ws) => { wss.emit('connection', ws, request) })
    })
    wss.on('connection', (ws) => {
      ws.send(big, { binary: true })
      ws.close(4000, 'bye')
    })
    await new Promise<void>((resolve) => { local.listen(0, '127.0.0.1', resolve) })
    const localUrl = `http://127.0.0.1:${String((local.address() as AddressInfo).port)}`
    const dispose = attachRelayReceiver({ link: b, baseUrl: localUrl })
    const carrier = createRelayCarrier({ endpoint: 'https://relay.invalid', link: async () => a })
    const socket = carrier.webSocket('wss://relay.invalid/api/remote.mux')
    const messages: Uint8Array[] = []
    let closeResolve!: (event: { code: number; reason: string }) => void
    const closePromise = new Promise<{ code: number; reason: string }>((resolve) => { closeResolve = resolve })
    socket.addEventListener('message', (event) => {
      const data = (event as { data: unknown }).data
      if (data instanceof Uint8Array) messages.push(data)
    })
    socket.addEventListener('close', (event) => {
      closeResolve(event as { code: number; reason: string })
    })
    await withTimeout(closePromise, 5000, 'big ws close')
    expect(messages.length).toBe(1)
    expect(messages[0]?.byteLength).toBe(big.byteLength)
    dispose()
    for (const client of wss.clients) client.terminate()
    await new Promise<void>((resolve) => { wss.close(() => { local.close(() => { resolve() }) }) })
    a.close('done')
    b.close('done')
  })

  it('cancels a request after the request body was fully read', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const { a, b } = await establishMemoryLink(alice, bob)
    let handlerStarted!: () => void
    const handlerStartedPromise = new Promise<void>((resolve) => { handlerStarted = resolve })
    let abortedResolve!: () => void
    const abortedPromise = new Promise<void>((resolve) => { abortedResolve = resolve })
    const dispose = attachRelayReceiver({
      link: b,
      handler: async (request) => {
        handlerStarted()
        await new Promise<void>((resolve) => {
          if (request.signal.aborted) {
            abortedResolve()
            resolve()
            return
          }
          request.signal.addEventListener('abort', () => { abortedResolve(); resolve() }, { once: true })
        })
        return { status: 200, headers: {}, body: new Uint8Array() }
      },
    })
    const carrier = createRelayCarrier({ endpoint: 'https://relay.invalid', link: async () => a })
    const controller = new AbortController()
    const fetchPromise = carrier.fetch('https://relay.invalid/api/peer/cancel', {
      method: 'POST',
      body: new Uint8Array([1, 2, 3]),
      signal: controller.signal,
    })
    await withTimeout(handlerStartedPromise, 2000, 'handler started')
    controller.abort()
    await expect(withTimeout(fetchPromise, 2000, 'aborted fetch')).rejects.toThrow()
    await withTimeout(abortedPromise, 2000, 'handler aborted')
    dispose()
    a.close('done')
    b.close('done')
  })

  it('runs onClosed callbacks when a stream completes normally', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const { a, b } = await establishMemoryLink(alice, bob)
    b.onStream('complete', async (stream) => {
      for await (const _chunk of stream) { /* drain */ }
      stream.end()
    })
    const controller = new AbortController()
    let added = 0
    let removed = 0
    const signal = controller.signal
    const originalAdd = signal.addEventListener.bind(signal)
    const originalRemove = signal.removeEventListener.bind(signal)
    signal.addEventListener = ((...args: Parameters<typeof signal.addEventListener>) => {
      added += 1
      originalAdd(...args)
    }) as typeof signal.addEventListener
    signal.removeEventListener = ((...args: Parameters<typeof signal.removeEventListener>) => {
      removed += 1
      originalRemove(...args)
    }) as typeof signal.removeEventListener
    const stream = a.open('complete', {}, signal)
    await stream.send(new Uint8Array([1, 2, 3]))
    stream.end()
    for await (const _chunk of stream) { /* drain */ }
    expect(added).toBeGreaterThan(0)
    expect(removed).toBeGreaterThanOrEqual(added)
    a.close('done')
    b.close('done')
  })

  it('delivers the last WebSocket messages and the real close code and reason', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const { a, b } = await establishMemoryLink(alice, bob)
    const local = createServer()
    const wss = new WebSocketServer({ noServer: true })
    local.on('upgrade', (request, socket, head) => {
      wss.handleUpgrade(request, socket, head, (ws) => { wss.emit('connection', ws, request) })
    })
    wss.on('connection', (ws) => {
      for (let index = 0; index < 10; index += 1) ws.send(`message-${String(index)}`)
      ws.close(4000, 'bye')
    })
    await new Promise<void>((resolve) => { local.listen(0, '127.0.0.1', resolve) })
    const localUrl = `http://127.0.0.1:${String((local.address() as AddressInfo).port)}`
    const dispose = attachRelayReceiver({ link: b, baseUrl: localUrl })
    const carrier = createRelayCarrier({ endpoint: 'https://relay.invalid', link: async () => a })
    const socket = carrier.webSocket('wss://relay.invalid/api/remote.mux')
    const messages: string[] = []
    let closeResolve!: (event: { code: number; reason: string }) => void
    const closePromise = new Promise<{ code: number; reason: string }>((resolve) => { closeResolve = resolve })
    let errorSeen = false
    socket.addEventListener('message', (event) => {
      const data = (event as { data: unknown }).data
      if (typeof data === 'string') messages.push(data)
    })
    socket.addEventListener('error', () => { errorSeen = true })
    socket.addEventListener('close', (event) => { closeResolve(event as { code: number; reason: string }) })
    const close = await withTimeout(closePromise, 3000, 'clean close')
    expect(errorSeen).toBe(false)
    expect(messages).toEqual(Array.from({ length: 10 }, (_value, index) => `message-${String(index)}`))
    expect(close.code).toBe(4000)
    expect(close.reason).toBe('bye')
    dispose()
    for (const client of wss.clients) client.terminate()
    await new Promise<void>((resolve) => { wss.close(() => { local.close(() => { resolve() }) }) })
    a.close('done')
    b.close('done')
  })

  it('delivers the last client WebSocket messages before closing', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const { a, b } = await establishMemoryLink(alice, bob)
    const local = createServer()
    const wss = new WebSocketServer({ noServer: true })
    local.on('upgrade', (request, socket, head) => {
      wss.handleUpgrade(request, socket, head, (ws) => { wss.emit('connection', ws, request) })
    })
    const received: string[] = []
    let closeResolve!: (code: number, reason: string) => void
    const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
      closeResolve = (code, reason) => { resolve({ code, reason }) }
    })
    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const text = typeof data === 'string'
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : data instanceof ArrayBuffer
              ? Buffer.from(data).toString('utf8')
              : data.toString('utf8')
        received.push(text)
      })
      ws.on('close', (code, reason) => { closeResolve(code, reason.toString()) })
    })
    await new Promise<void>((resolve) => { local.listen(0, '127.0.0.1', resolve) })
    const localUrl = `http://127.0.0.1:${String((local.address() as AddressInfo).port)}`
    const dispose = attachRelayReceiver({ link: b, baseUrl: localUrl })
    const carrier = createRelayCarrier({ endpoint: 'https://relay.invalid', link: async () => a })
    const socket = carrier.webSocket('wss://relay.invalid/api/remote.mux')
    await new Promise<void>((resolve) => { socket.addEventListener('open', () => { resolve() }) })
    for (let index = 0; index < 10; index += 1) socket.send(`client-${String(index)}`)
    socket.close(4001, 'client-bye')
    const close = await withTimeout(closePromise, 3000, 'client close')
    expect(received).toEqual(Array.from({ length: 10 }, (_value, index) => `client-${String(index)}`))
    expect(close.code).toBe(4001)
    expect(close.reason).toBe('client-bye')
    dispose()
    for (const client of wss.clients) client.terminate()
    await new Promise<void>((resolve) => { wss.close(() => { local.close(() => { resolve() }) }) })
    a.close('done')
    b.close('done')
  })

  it('pauses and resumes the local WebSocket under back-pressure', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const { a, b } = await establishMemoryLink(alice, bob)
    const fake = new FakeLocalWebSocket()
    const dispose = attachRelayReceiver({
      link: b,
      baseUrl: 'http://127.0.0.1:1',
      webSocket: () => {
        queueMicrotask(() => { fake.emit('open') })
        return fake
      },
    })
    const stream = a.open('ws', { path: '/api/remote.mux', headers: {} })
    await withTimeout(fake.waitForListener('message'), 2000, 'receiver attached')
    for (let index = 0; index < 40; index += 1) {
      fake.emit('message', Buffer.alloc(64 * 1024, 1), true)
    }
    expect(fake.pauseCalls).toBeGreaterThan(0)
    let resumeResolve!: () => void
    const resumePromise = new Promise<void>((resolve) => { resumeResolve = resolve })
    const originalResume = fake.resume.bind(fake)
    fake.resume = () => { originalResume(); resumeResolve() }
    const drain = (async () => {
      for await (const _chunk of stream) {
        if (fake.resumeCalls > 0) break
      }
    })()
    await withTimeout(resumePromise, 3000, 'local websocket resume')
    stream.cancel('done')
    await drain.catch(() => { /* stream cancelled */ })
    dispose()
    a.close('done')
    b.close('done')
  })

  it('aborts the local HTTP request when the stream is cancelled', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const { a, b } = await establishMemoryLink(alice, bob)
    let requestSeen!: () => void
    const requestSeenPromise = new Promise<void>((resolve) => { requestSeen = resolve })
    let abortedResolve!: () => void
    const abortedPromise = new Promise<void>((resolve) => { abortedResolve = resolve })
    const local = createServer((request, response) => {
      requestSeen()
      request.on('aborted', () => { abortedResolve() })
      response.on('close', () => { abortedResolve() })
      void response
    })
    await new Promise<void>((resolve) => { local.listen(0, '127.0.0.1', resolve) })
    const localUrl = `http://127.0.0.1:${String((local.address() as AddressInfo).port)}`
    const dispose = attachRelayReceiver({ link: b, baseUrl: localUrl })
    const carrier = createRelayCarrier({ endpoint: 'https://relay.invalid', link: async () => a })
    const controller = new AbortController()
    const fetchPromise = carrier.fetch('https://relay.invalid/api/peer/slow', {
      method: 'POST',
      body: new Uint8Array([1, 2, 3]),
      signal: controller.signal,
    })
    await withTimeout(requestSeenPromise, 2000, 'local request seen')
    controller.abort()
    await expect(withTimeout(fetchPromise, 2000, 'aborted fetch')).rejects.toThrow()
    await withTimeout(abortedPromise, 2000, 'local request aborted')
    dispose()
    await new Promise<void>((resolve) => { local.close(() => { resolve() }) })
    a.close('done')
    b.close('done')
  })
})
