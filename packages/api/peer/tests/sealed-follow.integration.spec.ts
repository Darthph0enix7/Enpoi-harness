/**
 * Sealed `peer/follow` over a plain-HTTP LAN transport, end to end.
 *
 * Two scratch hosts on 127.0.0.1/127.0.0.2 speak the sealed unary envelope
 * (handshake/create/prompt) and a mux WebSocket whose item frames are sealed
 * per-frame with the pair key. The caller learns `sealed-follow` from the
 * handshake, opens a sealed follow, and receives the decoded turn stream. A
 * tampered ciphertext and a replayed frame both surface `peer/follow-integrity`;
 * a peer without the capability gets `peer/follow-needs-update`.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { PeerClient } from '../src/client.ts'
import { open, requestAad, responseAad, seal, type SealedEnvelope } from '../src/connections/crypto.ts'
import { sealFollowFrame } from '../src/connections/transport.ts'
import type { PeerFollowFrame } from '../src/types.ts'

const servers: Server[] = []
const sockets: WebSocketServer[] = []

afterEach(async () => {
  await Promise.all(sockets.splice(0).map(server => new Promise<void>((resolve) => {
    for (const client of server.clients) client.terminate()
    server.close(() => { resolve() })
  })))
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.close(() => { resolve() }) })))
})

function readBody(req: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.from(chunk as Uint8Array)))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

interface FakeHostOptions {
  readonly pairId: string
  readonly sealKey: string
  readonly capabilities: readonly string[]
  readonly frames: readonly PeerFollowFrame[]
  /** Send the first sealed value for every frame (a same-seq replay). */
  readonly repeatFirst?: boolean
  /** Mutate the sealed value before sending (tamper/replay proofs). */
  readonly transform?: (value: unknown, index: number) => unknown
}

/** One fake paired host: sealed unary RPC plus a sealed mux follow stream. */
async function fakeHost(bind: string, options: FakeHostOptions): Promise<string> {
  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname
      const method = path.replace('/api/peer/', '')
      const raw = await readBody(req)
      const pairId = options.pairId
      const envelope = JSON.parse(raw) as SealedEnvelope
      const inner = JSON.parse(open(options.sealKey, envelope, requestAad('POST', path, pairId)).toString('utf8')) as {
        authorization?: string
        envelope: { payload: { args: { request?: unknown } } }
      }
      if (path === '/api/connections/pair/ws-proof') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, proof: 'test-proof', expiresAt: Date.now() + 30_000 }))
        return
      }
      expect(inner.authorization).toBe('Bearer test-token')
      let value: unknown
      if (method === 'handshake') {
        value = {
          protocolVersion: 1,
          harnessVersion: 'test',
          schemaDigest: 'digest',
          hostDevice: 'host-a',
          instanceId: 'instance-1',
          capabilities: [...options.capabilities],
          pairings: [],
        }
      } else if (method === 'create') {
        value = { target: { device: 'host-a', sessionId: 's1', exposure: 'debug', alias: 'x' }, created: true }
      } else if (method === 'prompt') {
        value = { accepted: true, queued: true, mode: 'queue', hopCount: 0 }
      } else {
        value = {}
      }
      const sealed = seal(options.sealKey, JSON.stringify({ result: { ok: true, value } }), responseAad('POST', path, pairId))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(sealed))
    })()
  })
  const wss = new WebSocketServer({ server })
  sockets.push(wss)
  wss.on('connection', (socket) => {
    // Emit one frame per client ack so the client's `next()` ordering is
    // deterministic: the replay proof needs frame 2 to arrive only after the
    // caller consumed frame 1.
    let streamId: string | undefined
    let sent = 0
    let sealedValues: unknown[] | undefined
    const build = (): unknown[] => {
      const values = options.frames.map((frame, index) => sealFollowFrame({
        pairId: options.pairId, sealKey: options.sealKey, streamId: streamId ?? '', seq: index + 1, frame,
      }))
      if (options.repeatFirst === true && values.length > 1) {
        for (let index = 1; index < values.length; index += 1) values[index] = values[0]!
      }
      return values
    }
    const sendNext = (): void => {
      sealedValues ??= build()
      if (streamId === undefined || sent >= sealedValues.length) return
      const base = sealedValues[sent]
      const value = options.transform === undefined ? base : options.transform(base, sent)
      sent += 1
      socket.send(JSON.stringify({ streamId, type: 'item', value }))
    }
    socket.on('message', (raw) => {
      const text = Array.isArray(raw) ? Buffer.concat(raw).toString('utf8') : raw.toString()
      const message = JSON.parse(text) as { type: string; streamId: string; payload?: { args?: { request?: { sealed?: boolean } } } }
      if (message.type === 'open') {
        streamId = message.streamId
        expect(message.payload?.args?.request?.sealed).toBe(true)
        sendNext()
        return
      }
      if (message.type === 'item') sendNext()
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, bind, resolve) })
  const address = server.address() as AddressInfo
  return `http://${bind}:${String(address.port)}`
}

function clientFor(
  endpoint: string,
  pairId: string,
  sealKey: string,
  overrides: Partial<ConstructorParameters<typeof PeerClient>[0]> = {},
): PeerClient {
  return new PeerClient({
    endpoint,
    device: 'caller',
    outboundToken: 'test-token',
    seal: { pairId, sealKey },
    requireSealedFollow: true,
    webSocket: (url: string) => new WebSocket(url),
    ...overrides,
  })
}

const FRAMES: PeerFollowFrame[] = [
  {
    type: 'snapshot',
    target: { device: 'host-a', sessionId: 's1' as never, exposure: 'debug', alias: 'x' as never },
    header: { id: 's1' as never, version: 1, createdAt: 1 },
    cursor: 3 as never,
    state: { latch: 'idle', since: 1, source: 'derived', activeDescendants: 0, descendantsExact: true, pendingAsks: [] },
    records: [],
    hasMore: false,
  },
  { type: 'event', record: { seq: 4 as never, time: 2, type: 'assistant/message', data: { text: 'hello' } }, cursor: 4 as never },
  { type: 'end', reason: 'closed' },
]

describe('sealed follow over plain-HTTP LAN', () => {
  it('create + prompt + follow a fake turn stream sealed end to end on two loopback hosts', async () => {
    const pairId = 'device-caller'
    const sealKey = randomBytes(32).toString('base64url')
    const endpoint = await fakeHost('127.0.0.1', { pairId, sealKey, capabilities: ['sealed-follow'], frames: FRAMES })
    const other = await fakeHost('127.0.0.2', { pairId, sealKey, capabilities: ['sealed-follow'], frames: FRAMES })
    const client = clientFor(endpoint, pairId, sealKey, { endpoints: [other] })

    const handshake = await client.handshake()
    expect(handshake.capabilities).toContain('sealed-follow')
    const created = await client.create({ target: { kind: 'alias', alias: 'x' as never }, expose: 'debug' } as never)
    expect(created.created).toBe(true)
    const prompted = await client.prompt({
      target: { kind: 'alias', alias: 'x' as never },
      participant: { kind: 'peer', name: 'caller' },
      requestId: 'r1' as never,
      content: [{ type: 'text', text: 'hi' }],
    })
    expect(prompted.accepted).toBe(true)

    const collected: PeerFollowFrame[] = []
    for await (const frame of client.followOnce({ target: { kind: 'alias', alias: 'x' as never } }, new AbortController().signal)) {
      collected.push(frame)
    }
    expect(collected.map(frame => frame.type)).toEqual(['snapshot', 'event', 'end'])
    expect(collected[1]).toMatchObject({ type: 'event', record: { data: { text: 'hello' } } })
  })

  it('rejects a tampered sealed frame', async () => {
    const pairId = 'device-caller'
    const sealKey = randomBytes(32).toString('base64url')
    const endpoint = await fakeHost('127.0.0.1', {
      pairId, sealKey, capabilities: ['sealed-follow'], frames: FRAMES,
      transform: (value) => {
        const frame = value as { envelope: SealedEnvelope }
        return { ...frame, envelope: { ...frame.envelope, ciphertext: `${frame.envelope.ciphertext.slice(0, -4)}AAAA` } }
      },
    })
    const client = clientFor(endpoint, pairId, sealKey, { peerCapabilities: ['sealed-follow'] })
    await expect(async () => {
      for await (const _frame of client.followOnce({ target: { kind: 'alias', alias: 'x' as never } }, new AbortController().signal)) {
        // consume
      }
    }).rejects.toMatchObject({ code: 'peer/follow-integrity' })
  })

  it('rejects a replayed sealed frame (out of order)', async () => {
    const pairId = 'device-caller'
    const sealKey = randomBytes(32).toString('base64url')
    const endpoint = await fakeHost('127.0.0.1', {
      pairId, sealKey, capabilities: ['sealed-follow'], frames: [FRAMES[0]!, FRAMES[1]!], repeatFirst: true,
    })
    const client = clientFor(endpoint, pairId, sealKey, { peerCapabilities: ['sealed-follow'] })
    const follow = client.followOnce({ target: { kind: 'alias', alias: 'x' as never } }, new AbortController().signal)
    expect((await follow.next()).value).toMatchObject({ type: 'snapshot' })
    let replayFailure: unknown
    try { await follow.next() } catch (error) { replayFailure = error }
    expect((replayFailure as { code?: string } | undefined)?.code).toBe('peer/follow-integrity')
  })

  it('tells the caller to update a peer that cannot seal LAN follow', async () => {
    const pairId = 'device-caller'
    const sealKey = randomBytes(32).toString('base64url')
    const endpoint = await fakeHost('127.0.0.1', { pairId, sealKey, capabilities: ['bounded-follow'], frames: FRAMES })
    const client = clientFor(endpoint, pairId, sealKey)
    let failure: unknown
    try {
      for await (const _frame of client.followOnce({ target: { kind: 'alias', alias: 'x' as never } }, new AbortController().signal)) {
        // should not stream
      }
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(RemoteError)
    expect((failure as RemoteError).code).toBe('peer/follow-needs-update')
    expect((failure as Error).message).toBe('peer needs update for LAN follow')
  })
})
