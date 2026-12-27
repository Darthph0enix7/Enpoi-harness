import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import type { PeerAlias } from '../../peer/src/types.ts'
import { PeerClient } from '../../peer/src/client.ts'
import { attachRelayReceiver, createRelayCarrier, validateRelayPath } from '../src/carrier.ts'
import { LinkManager, type LinkStream, type SecureLink } from '../src/link.ts'
import type { JsonObject } from '../src/protocol.ts'
import {
  connectClient,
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
    expect(seenHeaders).toEqual({ authorization: 'Bearer token', 'content-type': 'application/json' })
    expect(good.ended).toBe(true)
    dispose()
  })

  it('validates the default allow-list', () => {
    expect(validateRelayPath('/api/peer/handshake')).toBe('/api/peer/handshake')
    expect(() => validateRelayPath('/api/peer/../x')).toThrow()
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
