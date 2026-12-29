/**
 * The real `PeerService.follow` generator seals every frame it yields when the
 * request carries `sealed` + the caller-generated stream id. This boots a real
 * PeerService over a scratch pairing with a fake Session stream, serves the
 * frames through a plain-HTTP mux on 127.0.0.1, and decodes them with the real
 * PeerClient over 127.0.0.2 as a failover endpoint.
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { Context } from '@deepseek-ai/cordis'
import { PeerClient } from '../src/client.ts'
import { openFollowFrame } from '../src/connections/transport.ts'
import { open, requestAad, responseAad, seal, type SealedEnvelope } from '../src/connections/crypto.ts'
import { PeerService } from '../src/host.ts'
import type { PeerFollowFrame } from '../src/types.ts'

const roots: string[] = []
const contexts: Context[] = []
const servers: Array<ReturnType<typeof createServer>> = []
const sockets: WebSocketServer[] = []

afterEach(async () => {
  await Promise.all(sockets.splice(0).map(server => new Promise<void>((resolve) => {
    for (const client of server.clients) client.terminate()
    server.close(() => { resolve() })
  })))
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.close(() => { resolve() }) })))
  for (const ctx of contexts.splice(0)) void ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const SNAPSHOT = {
  type: 'snapshot' as const,
  target: { device: 'host-a', sessionId: 's1' as never, exposure: 'debug' as const, alias: 'x' as never },
  header: { id: 's1' as never, version: 1, createdAt: 1 },
  cursor: 0 as never,
  state: { latch: 'idle' as const, since: 1, source: 'derived' as const, activeDescendants: 0, descendantsExact: true, pendingAsks: [] },
  records: [],
  hasMore: false,
}

function bootPeer(): { peer: PeerService; sealKey: string; pairId: string } {
  const root = mkdtempSync(join(tmpdir(), 'sealed-host-'))
  roots.push(root)
  const sealKey = randomBytes(32).toString('base64url')
  const pairId = 'device-caller'
  writeFileSync(join(root, 'pairings.yaml'), [
    'version: 1',
    'device: host-a',
    'pairings:',
    '  - alias: x',
    '    peer: ' + pairId,
    '    exposure: debug',
    '    sessionId: s1',
    '    insecure: true',
    '    pairId: ' + pairId,
    '    localPairId: host-a',
    '    sealKey: ' + sealKey,
    '    allowedWorkspaces:',
    `      - ${root}`,
  ].join('\n'))
  const ctx = new Context()
  contexts.push(ctx)
  ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) } as never)
  ctx.provide('agents', { list: () => [], get: () => undefined } as never)
  ctx.provide('sessionController', {
    executionState: () => undefined,
    follow: () => (async function* () { yield SNAPSHOT })(),
  } as never)
  ctx.provide('sessionQuery', {
    observeSession: async () => ({ header: { id: 's1', cwd: root }, cursor: 0, events: [], projections: undefined, [Symbol.dispose]: () => {} }),
    listSessions: async () => [],
  } as never)
  const peer = new PeerService(ctx, {
    pairingsPath: join(root, 'pairings.yaml'),
    bindingsPath: join(root, 'peer-state.json'),
    receiptsPath: join(root, 'receipts.json'),
  })
  return { peer, sealKey, pairId }
}

describe('real host follow seals frames', () => {
  it('yields sealed items the caller can open with the pair key', async () => {
    const { peer, sealKey, pairId } = bootPeer()
    const controller = new AbortController()
    const collected: PeerFollowFrame[] = []
    for await (const frame of peer.follow({
      target: { kind: 'alias', alias: 'x' as never },
      sealed: true,
      sealStreamId: 'stream-1',
    }, controller.signal)) {
      collected.push(openFollowFrame<PeerFollowFrame>(pairId, sealKey, 'stream-1', frame))
    }
    expect(collected.map(frame => frame.type)).toEqual(['snapshot', 'gap'])
  })

  it('streams real sealed host frames over plain HTTP on 127.0.0.1 with 127.0.0.2 in failover', async () => {
    const { peer, sealKey, pairId } = bootPeer()
    const host = createServer((req, res) => {
      void (async () => {
        const path = new URL(req.url ?? '/', 'http://x').pathname
        if (path === '/api/connections/pair/ws-proof') {
          const chunks: Buffer[] = []
          for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
          const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SealedEnvelope
          open(sealKey, envelope, requestAad('POST', path, pairId))
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, proof: 'test-proof', expiresAt: Date.now() + 30_000 }))
          return
        }
        if (path !== '/api/peer/handshake') { res.writeHead(404).end(); return }
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SealedEnvelope
        open(sealKey, envelope, requestAad('POST', path, pairId))
        const value = {
          protocolVersion: 1, harnessVersion: 'test', schemaDigest: 'digest', hostDevice: 'host-a',
          instanceId: 'instance-1', capabilities: ['sealed-follow'], pairings: [],
        }
        const body = seal(sealKey, JSON.stringify({ result: { ok: true, value } }), responseAad('POST', path, pairId))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      })()
    })
    servers.push(host)
    const wss = new WebSocketServer({ server: host })
    sockets.push(wss)
    wss.on('connection', (socket) => {
      let streamId: string | undefined
      let iterator: AsyncIterator<PeerFollowFrame> | undefined
      socket.on('message', (raw) => {
        const text = Array.isArray(raw) ? Buffer.concat(raw).toString('utf8') : raw.toString()
        const message = JSON.parse(text) as {
          type: string
          streamId: string
          payload?: { args?: { request?: { sealed?: boolean; sealStreamId?: string } } }
        }
        if (message.type !== 'open') return
        streamId = message.streamId
        expect(message.payload?.args?.request?.sealed).toBe(true)
        expect(message.payload?.args?.request?.sealStreamId).toBe(streamId)
        iterator = peer.follow({
          target: { kind: 'alias', alias: 'x' as never },
          sealed: true,
          sealStreamId: streamId,
        }, new AbortController().signal)[Symbol.asyncIterator]()
        void (async () => {
          while (streamId !== undefined) {
            const next = await iterator!.next()
            if (next.done === true) return
            socket.send(JSON.stringify({ streamId, type: 'item', value: next.value }))
          }
        })().catch(() => { socket.close() })
      })
    })
    await new Promise<void>((resolve) => { host.listen(0, '127.0.0.1', resolve) })
    const address = host.address() as AddressInfo
    const endpoint = `http://127.0.0.1:${String(address.port)}`
    const client = new PeerClient({
      endpoint,
      endpoints: [endpoint, 'http://127.0.0.2:1'],
      device: 'device-caller',
      outboundToken: 'x',
      seal: { pairId, sealKey },
      requireSealedFollow: true,
      webSocket: (url: string) => new WebSocket(url),
    })
    const frames: PeerFollowFrame[] = []
    const iterator = client.followOnce({ target: { kind: 'alias', alias: 'x' as never } }, new AbortController().signal)[Symbol.asyncIterator]()
    while (true) {
      const next = await iterator.next()
      if (next.done === true) break
      frames.push(next.value as PeerFollowFrame)
      if ((next.value as PeerFollowFrame).type === 'gap') break
    }
    expect(frames.map(frame => frame.type)).toEqual(['snapshot', 'gap'])
  })
})
