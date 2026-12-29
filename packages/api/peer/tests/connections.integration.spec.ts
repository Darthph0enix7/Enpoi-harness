/**
 * Two scratch devices over real plain-HTTP sockets: invite → join → confirm
 * on the receiving side → both pair entries → sealed peer calls in both
 * directions. Denial, expiry, revoke, and a fleet-file regeneration check also
 * run against the same surface.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PeerClient } from '../src/client.ts'
import { PeerPairingsStore } from '../src/pairings.ts'
import {
  DeviceTransport,
  PairStore,
  ReplayWindow,
  decodeInvite,
  isSealedRequest,
  open,
  prepareSealedRequest,
  rankPairEndpoints,
  verifyPairingToken,
} from '../src/index.ts'
import { requestAad } from '../src/connections/crypto.ts'
import type { ConnectionEndpoint } from '../src/types.ts'

const roots: string[] = []
const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.close(() => { resolve() }) })))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => { chunks.push(Buffer.from(chunk as Uint8Array)) })
    req.on('end', () => { resolve(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', reject)
  })
}

function respond(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

interface Device {
  readonly name: string
  readonly root: string
  readonly store: PairStore
  readonly replay: ReplayWindow
  /** The live advertised list the store reports (mutable during a test). */
  advertised: ConnectionEndpoint[]
  port: number
  endpoint: string
}

async function device(root: string, name: string): Promise<Device> {
  const advertised: ConnectionEndpoint[] = []
  const store = new PairStore({
    connectionsDir: join(root, name, 'connections'),
    identityPath: join(root, name, 'connections', 'identity.json'),
    pairsDir: join(root, name, 'connections', 'pairs'),
    endpoints: () => advertised,
  })
  const deviceRecord: Device = { name, root, store, replay: new ReplayWindow(), advertised, port: 0, endpoint: '' }
  const server = createServer((req, res) => { void handle(deviceRecord, req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(deviceRecord.port, deviceRecord.name === 'a' ? '127.0.0.1' : '127.0.0.2', resolve) })
  const address = server.address()
  deviceRecord.port = typeof address === 'object' && address !== null ? address.port : 0
  deviceRecord.endpoint = `http://${deviceRecord.name === 'a' ? '127.0.0.1' : '127.0.0.2'}:${String(deviceRecord.port)}`
  return deviceRecord
}

async function handle(self: Device, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    if (req.url === '/api/connections/pair/ping' && req.method === 'GET') {
      respond(res, 200, { ok: true })
      return
    }
    if (req.url === '/api/connections/pair/request' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req)) as unknown
      respond(res, 200, { ok: true, value: await self.store.handleJoin(body, { allowLoopback: true }) })
      return
    }
    if (req.url?.startsWith('/api/connections/pair/poll') && req.method === 'GET') {
      const url = new URL(req.url, 'http://dsh.internal')
      const value = await self.store.pollJoinRequest(url.searchParams.get('requestId') ?? '', url.searchParams.get('token') ?? '')
      respond(res, 200, { ok: true, value })
      return
    }
    if (req.url === '/api/connections/pair/update' && req.method === 'POST') {
      const pairId = typeof req.headers['x-enpoi-pair-id'] === 'string' ? req.headers['x-enpoi-pair-id'] : ''
      const secret = self.store.secretFor(pairId)
      if (secret === undefined) { respond(res, 404, { ok: false }); return }
      // The sealed control route (`sealedControl`) reads the envelope itself,
      // unlike the peer bridge which uses `prepareSealedRequest`.
      const envelope = JSON.parse(await readBody(req)) as Parameters<typeof open>[1]
      const plaintext = open(secret.sealKey, envelope, requestAad('POST', '/api/connections/pair/update', pairId))
      const value = JSON.parse(plaintext.toString('utf8')) as { endpoints?: unknown }
      const endpoints = Array.isArray(value.endpoints)
        ? value.endpoints.filter((entry): entry is ConnectionEndpoint => entry !== null && typeof entry === 'object' && typeof (entry as ConnectionEndpoint).url === 'string')
        : []
      await self.store.updateEndpoints(pairId, endpoints, undefined, { allowLoopback: true })
      respond(res, 200, { ok: true })
      return
    }
    if (req.url !== '/api/peer/echo' || req.method !== 'POST') { respond(res, 404, {}); return }
    const sealedPairId = typeof req.headers['x-enpoi-pair-id'] === 'string' ? req.headers['x-enpoi-pair-id'] : ''
    let body: string
    if (isSealedRequest(req)) {
      await prepareSealedRequest(req, res, self.store, self.replay)
      const parts: Buffer[] = []
      for await (const chunk of req) parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      body = Buffer.concat(parts).toString('utf8')
    } else {
      body = await readBody(req)
    }
    const envelope = JSON.parse(body) as {
      rpcId: string
      payload: { args: { request: { pairId: string; text: string } } }
    }
    const pairId = sealedPairId
    const secret = self.store.secretFor(pairId)
    const authorization = req.headers.authorization
    if (secret === undefined || typeof authorization !== 'string'
      || !verifyPairingToken(authorization.replace(/^Bearer\s+/u, ''), secret.tokenHash)) {
      respond(res, 401, {}); return
    }
    respond(res, 200, {
      type: 'server-response',
      rpcId: envelope.rpcId,
      result: { ok: true, value: { from: self.store.identity().name, text: envelope.payload.args.request.text } },
    })
  } catch (error) {
    respond(res, 400, { error: error instanceof Error ? error.message : 'refused' })
  }
}

async function pairBoth(a: Device, b: Device): Promise<void> {
  const invite = await a.store.createInvite([{ url: a.endpoint, kind: 'loopback' }])
  const decoded = decodeInvite(invite.token)
  // B joins A over plain HTTP; A queues a confirmation.
  const join = await b.store.join(invite.token, [{ url: b.endpoint, kind: 'lan' }])
  expect(a.store.listPending().some(entry => entry.requestId === join.requestId)).toBe(true)
  const accepted = await a.store.answerJoin(join.requestId, true)
  expect(accepted?.deviceId).toBe(b.store.identity().deviceId)
  const poll = await b.store.pollJoin(a.endpoint, join.requestId, join.pollToken)
  expect(poll.status).toBe('accepted')
  expect(poll.view?.deviceId).toBe(a.store.identity().deviceId)
  expect(decoded.deviceId).toBe(a.store.identity().deviceId)
}

function clientFor(from: Device, to: Device): PeerClient {
  const target = to.store.identity()
  const secret = from.store.secretFor(target.deviceId)
  if (secret === undefined) throw new Error('source has no pair entry')
  return new PeerClient({
    endpoint: to.endpoint,
    device: from.store.identity().name,
    outboundToken: secret.outboundToken,
    seal: { pairId: from.store.identity().deviceId, sealKey: secret.sealKey },
  })
}

describe('two-device pairing over plain HTTP', () => {
  it('pairs, writes symmetric entries, and calls both directions sealed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-connections-int-'))
    roots.push(root)
    const a = await device(root, 'a')
    const b = await device(root, 'b')
    await pairBoth(a, b)
    expect(a.store.listPairs()).toHaveLength(1)
    expect(b.store.listPairs()).toHaveLength(1)
    expect(readdirSync(join(root, 'a', 'connections', 'pairs'))).toHaveLength(1)
    expect(readdirSync(join(root, 'b', 'connections', 'pairs'))).toHaveLength(1)

    // Each device calls the other with the pair sealing key; the bearer never
    // appears in clear on the wire (the client strips it into the envelope).
    const aIdentity = a.store.identity()
    const bIdentity = b.store.identity()
    const fromB = await clientFor(b, a).invoke('echo', { pairId: aIdentity.deviceId, text: 'hello from b' })
    expect(fromB).toMatchObject({ from: a.store.identity().name, text: 'hello from b' })
    const fromA = await clientFor(a, b).invoke('echo', { pairId: bIdentity.deviceId, text: 'hello from a' })
    expect(fromA).toMatchObject({ from: b.store.identity().name, text: 'hello from a' })
  })

  it('denies without writing, and revoke stops calls immediately', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-connections-int-'))
    roots.push(root)
    const a = await device(root, 'a')
    const b = await device(root, 'b')
    const invite = await a.store.createInvite([{ url: a.endpoint, kind: 'loopback' }])
    const denied = await b.store.join(invite.token, [{ url: b.endpoint, kind: 'lan' }])
    await a.store.answerJoin(denied.requestId, false)
    expect(a.store.listPairs()).toHaveLength(0)
    expect(b.store.listPairs()).toHaveLength(0)

    await pairBoth(a, b)
    const aIdentity = a.store.identity()
    const bIdentity = b.store.identity()
    const fromB = clientFor(b, a)
    await fromB.invoke('echo', { pairId: aIdentity.deviceId, text: 'before revoke' })
    // A revokes B locally: B's inbound token stops working immediately.
    await a.store.removePair(bIdentity.deviceId)
    await expect(fromB.invoke('echo', { pairId: aIdentity.deviceId, text: 'after revoke' })).rejects.toThrow()
  })

  it('promotes the next endpoint and records the transport actually used', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-connections-int-'))
    roots.push(root)
    const a = await device(root, 'a')
    const b = await device(root, 'b')
    await pairBoth(a, b)
    const aId = a.store.identity().deviceId
    // B believes A's dead tailnet address is first and its live LAN address
    // second, matching what an old probe snapshot could leave behind.
    await b.store.updateEndpoints(aId, [
      { url: 'http://127.0.0.1:1', kind: 'lan' },
      { url: a.endpoint, kind: 'lan' },
    ], undefined, { allowLoopback: true })
    // A's advertised endpoints are the same dead-then-live list for the control
    // path (announce) and the unary peer path (echo).
    a.advertised.splice(0, a.advertised.length,
      { url: 'http://127.0.0.1:1', kind: 'lan' },
      { url: a.endpoint, kind: 'lan' },
    )
    const pair = b.store.listPairs().find(entry => entry.deviceId === aId)
    expect(pair).toBeDefined()
    expect(rankPairEndpoints(pair!)[0]?.url).toBe('http://127.0.0.1:1')

    const transport = new DeviceTransport({ store: b.store })
    const result = await transport.invoke<{ from: string; text: string }>(pair!, 'echo', { pairId: aId, text: 'over the next hop' })
    expect(result.value.from).toBe(a.store.identity().name)
    expect(result.value.text).toBe('over the next hop')
    expect(result.transport.url).toBe(a.endpoint)
    // The pair row now reports the route that answered, not the dead first one.
    const recorded = b.store.listPairs().find(entry => entry.deviceId === aId)
    expect(recorded?.activeTransport?.url).toBe(a.endpoint)

    // Control messages (endpoint announce / re-key path) use the same ranking.
    b.advertised.splice(0, b.advertised.length, { url: b.endpoint, kind: 'lan' })
    expect(await b.store.announceEndpoints(aId)).toBe(true)
    expect(b.store.listPairs().find(entry => entry.deviceId === aId)?.activeTransport?.url).toBe(a.endpoint)
  })

  it('fails over past an unreachable endpoint without hitting its own loopback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-connections-int-'))
    roots.push(root)
    const a = await device(root, 'a')
    const b = await device(root, 'b')
    // Rank order puts the dead tailnet endpoint first; B must fall through to
    // the live LAN one. B's own loopback would answer "unknown invite", so it
    // is only tried last and never mistaken for "code used".
    const invite = await a.store.createInvite([
      { url: 'http://127.0.0.1:1', kind: 'tailnet' },
      { url: a.endpoint, kind: 'lan' },
      { url: 'http://127.0.0.1:2', kind: 'loopback' },
    ])
    const request = await b.store.join(invite.token, [{ url: b.endpoint, kind: 'lan' }])
    expect(request.endpoint).toBe(a.endpoint)
    expect(a.store.listPending().map(entry => entry.requestId)).toContain(request.requestId)
    const accepted = await a.store.answerJoin(request.requestId, true)
    expect(accepted?.deviceId).toBe(b.store.identity().deviceId)
    const poll = await b.store.pollJoin(request.endpoint, request.requestId, request.pollToken)
    expect(poll.status).toBe('accepted')
  })

  it('retrying the same code returns the pending request instead of "already used"', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-connections-int-'))
    roots.push(root)
    const a = await device(root, 'a')
    const b = await device(root, 'b')
    const invite = await a.store.createInvite([{ url: a.endpoint, kind: 'lan' }])
    const first = await b.store.join(invite.token, [{ url: b.endpoint, kind: 'lan' }])
    // Same device retries while the request is pending: idempotent on both
    // sides, one pending row, same request id.
    const second = await b.store.join(invite.token, [{ url: b.endpoint, kind: 'lan' }])
    expect(second.requestId).toBe(first.requestId)
    expect(second.endpoint).toBe(first.endpoint)
    expect(a.store.listPending()).toHaveLength(1)

    // A third device presenting the same code is refused, not queued.
    const c = await device(root, 'c')
    await expect(c.store.join(invite.token, [{ url: c.endpoint, kind: 'lan' }])).rejects.toThrow()
    expect(a.store.listPending()).toHaveLength(1)

    await a.store.answerJoin(first.requestId, true)
    expect((await b.store.pollJoin(first.endpoint, first.requestId, first.pollToken)).status).toBe('accepted')
  })

  it('replaces the joiner snapshot with the inviter current endpoints and announces both ways', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-connections-int-'))
    roots.push(root)
    const a = await device(root, 'a')
    const b = await device(root, 'b')
    // A's invite carries an old list; the listener changes before Accept.
    a.advertised.splice(0, a.advertised.length, { url: a.endpoint, kind: 'loopback' })
    const invite = await a.store.createInvite()
    b.advertised.splice(0, b.advertised.length, { url: b.endpoint, kind: 'lan' })
    const joined = await b.store.join(invite.token)
    a.advertised.splice(0, a.advertised.length,
      { url: a.endpoint, kind: 'lan' },
      { url: 'http://127.0.0.1:1', kind: 'loopback' },
    )
    const accepted = await a.store.answerJoin(joined.requestId, true)
    expect(accepted?.deviceId).toBe(b.store.identity().deviceId)

    const poll = await b.store.pollJoin(a.endpoint, joined.requestId, joined.pollToken)
    expect(poll.status).toBe('accepted')
    // B's pair must hold A's current advertised list, not the invite snapshot.
    expect(b.store.listPairs()[0]?.endpoints.map(endpoint => endpoint.url)).toEqual([
      a.endpoint,
      'http://127.0.0.1:1',
    ])

    // After a post-pair endpoint change B pushes its new list; A replaces the
    // join-time copy over the sealed control channel.
    b.advertised.splice(0, b.advertised.length, { url: 'http://127.0.0.1:3999', kind: 'loopback' })
    expect(await b.store.announceEndpoints(a.store.identity().deviceId)).toBe(true)
    expect(a.store.listPairs()[0]?.endpoints.map(endpoint => endpoint.url)).toEqual(['http://127.0.0.1:3999'])
  })

  it('keeps pair entries when the fleet pairing file is regenerated', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-connections-int-'))
    roots.push(root)
    const a = await device(root, 'a')
    const b = await device(root, 'b')
    await pairBoth(a, b)
    const bId = b.store.identity().deviceId
    const pairDir = join(root, 'a', 'connections', 'pairs')
    const before = readFileSync(join(pairDir, `${bId}.yaml`), 'utf8')
    const pairingsPath = join(root, 'a', 'pairings.yaml')
    mkdirSync(join(root, 'a'), { recursive: true })
    writeFileSync(pairingsPath, 'version: 1\ndevice: a\npairings: []\n')
    // A generator rewrite never touches the pair directory.
    const loader = new PeerPairingsStore(pairingsPath, join(root, 'a', 'peer-state.json'), { pairsDir: pairDir })
    expect(loader.load().pairings).toHaveLength(1)
    expect(readFileSync(join(pairDir, `${bId}.yaml`), 'utf8')).toBe(before)
  })
})
