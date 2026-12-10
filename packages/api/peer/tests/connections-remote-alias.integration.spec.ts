/**
 * Two real devices with *different* aliases on each side, exactly like
 * production: A is `mainpc` and calls B `serverlocal`; B is `serverlocal` and
 * calls A `mainpc`. A symmetric pair therefore stores one alias locally and a
 * different `remoteAlias` on the shared entry, and every outbound `peer.*`
 * call must present the alias the *peer* assigned to us.
 *
 * Covered here:
 *  - the real invite → join → accept → poll handshake persists `remoteAlias`
 *    on both sides;
 *  - `connections.pairs/peerSessions` and the `peerFollow` route dial with it;
 *  - one sync manifest and one exec call go through the same `DeviceTransport`;
 *  - a legacy pair with the alias stripped is backfilled through the sealed
 *    `/verify` exchange before the next call.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { Context } from '@deepseek-ai/cordis'
import { PeerClient } from '../src/client.ts'
import { ConnectionsService } from '../src/connections/service.ts'
import { DeviceTransport } from '../src/connections/device-transport.ts'
import { ReplayWindow } from '../src/connections/crypto.ts'
import { ensureIdentity } from '../src/connections/identity.ts'
import { PairStore } from '../src/connections/store.ts'
import { isSealedRequest, prepareSealedRequest, sealFollowFrame } from '../src/connections/transport.ts'
import { verifyPairingToken } from '../src/pairings.ts'
import type { ConnectionEndpoint } from '../src/types.ts'

const roots: string[] = []
const contexts: Context[] = []
const servers: Server[] = []
const sockets: WebSocketServer[] = []

vi.setConfig({ testTimeout: 30_000 })

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const wss of sockets.splice(0)) {
    for (const client of wss.clients) client.terminate()
    await new Promise<void>((resolve) => { wss.close(() => { resolve() }) })
  }
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  }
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
  readonly service: ConnectionsService
  readonly replay: ReplayWindow
  port: number
  endpoint: string
}

async function makeService(
  root: string,
  name: string,
  urls: string[],
): Promise<{ ctx: Context; service: ConnectionsService; store: PairStore }> {
  const ctx = new Context()
  contexts.push(ctx)
  // Minimal connection seams the service injects; the pairing/follow routes
  // are exercised directly by the scratch HTTP server.
  ctx.provide('connection', {
    createPeer: () => ({ dispose: async () => undefined, principal: { kind: 'owner' } }),
    fetch: { register: () => async () => undefined },
  } as never)
  ctx.provide('connection.authentication', { register: () => async () => undefined } as never)
  const connectionsDir = join(root, name, 'connections')
  const identityPath = join(connectionsDir, 'identity.json')
  ensureIdentity(identityPath, name)
  const service = new ConnectionsService(ctx, {
    connectionsDir,
    identityPath,
    pairsDir: join(connectionsDir, 'pairs'),
    endpoints: urls,
  })
  return { ctx, service, store: service.store }
}

/**
 * Minimal peer surface: bearer + alias authentication exactly like the host
 * route, plus a snapshot-only mux for `peer.follow`.
 */
async function startDevice(root: string, name: string, host: string): Promise<Device> {
  const urls: string[] = []
  const { service, store } = await makeService(root, name, urls)
  const replay = new ReplayWindow()
  const device = { name, root, store, service, replay, port: 0, endpoint: '' } as Device
  const wss = new WebSocketServer({ noServer: true })
  sockets.push(wss)
  const server = createServer((req, res) => { void handle(device, req, res) })
  servers.push(server)
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '/', 'http://dsh.internal').pathname !== '/api/remote.mux') { socket.destroy(); return }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (raw) => {
        const message = JSON.parse(String(raw)) as { type?: string; streamId?: string }
        if (message.type !== 'open' || message.streamId === undefined) return
        const [pairId] = device.store.listPairs().map(pair => pair.deviceId)
        const secret = pairId === undefined ? undefined : device.store.secretFor(pairId)
        const frame = {
          type: 'snapshot',
          cursor: 0,
          records: [],
          state: { latch: 'idle', activeDescendants: 0, descendantsExact: true, pendingAsks: [] },
        }
        // A 127.0.0.2 endpoint is plain HTTP but not loopback, so the client
        // seals follow frames exactly like a LAN pair.
        const value = pairId === undefined || secret === undefined
          ? frame
          : sealFollowFrame({ pairId, sealKey: secret.sealKey, streamId: message.streamId, seq: 1, frame })
        ws.send(JSON.stringify({ type: 'item', streamId: message.streamId, value }))
      })
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, host, resolve) })
  const address = server.address()
  device.port = typeof address === 'object' && address !== null ? address.port : 0
  device.endpoint = `http://${host}:${String(device.port)}`
  urls.push(device.endpoint)
  // The constructor's first refresh ran before the port was known; seed the
  // advertised list the invite/announce paths read.
  ;(service as unknown as { advertised: readonly ConnectionEndpoint[] }).advertised = [
    { url: device.endpoint, kind: 'loopback' },
  ]
  return device
}

/** Authenticate one sealed peer call and answer `peer/not-paired` on an alias mismatch. */
async function peerRequest(
  self: Device,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<{ request: Record<string, unknown>; pairId: string } | undefined> {
  const pairId = typeof req.headers['x-enpoi-pair-id'] === 'string' ? req.headers['x-enpoi-pair-id'] : ''
  if (isSealedRequest(req)) await prepareSealedRequest(req, res, self.store, self.replay)
  const secret = self.store.secretFor(pairId)
  const authorization = req.headers.authorization
  if (secret === undefined || typeof authorization !== 'string'
    || !verifyPairingToken(authorization.replace(/^Bearer\s+/u, ''), secret.tokenHash)) {
    respond(res, 401, {})
    return undefined
  }
  const body = JSON.parse(await readBody(req)) as { payload?: { args?: { request?: Record<string, unknown> } } }
  const request = body.payload?.args?.request ?? {}
  const expected = self.store.aliasFor(pairId)
  const alias = typeof request.alias === 'string' ? request.alias : undefined
  // Only methods that address a pairing by alias enforce it; sync methods
  // authenticate by bearer alone.
  if (alias !== undefined && alias !== expected) {
    respond(res, 200, {
      result: { ok: false, error: { code: 'peer/not-paired', message: `alias ${JSON.stringify(alias)} is not paired`, details: { alias } } },
    })
    return undefined
  }
  return { request, pairId }
}

async function handle(self: Device, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    if (req.url?.startsWith('/api/connections/pair')) {
      await (self.service as unknown as { route: (req: IncomingMessage, res: ServerResponse) => Promise<void> })
        .route(req, res)
      return
    }
    if (req.url === '/api/peer/handshake' && req.method === 'POST') {
      const authenticated = await peerRequest(self, req, res)
      if (authenticated === undefined) return
      respond(res, 200, {
        result: {
          ok: true,
          value: {
            protocolVersion: 1,
            harnessVersion: 'scratch',
            schemaDigest: 'scratch',
            methodsDigest: 'scratch',
            hostDevice: self.store.identity().name,
            capabilities: ['sealed-follow', 'session-discovery'],
            pairings: [],
          },
        },
      })
      return
    }
    if (req.url === '/api/peer/sessions' && req.method === 'POST') {
      const authenticated = await peerRequest(self, req, res)
      if (authenticated === undefined) return
      respond(res, 200, {
        result: {
          ok: true,
          value: {
            device: self.store.identity().name,
            access: 'all',
            sessions: [{ sessionId: 'scratch-session', title: 'scratch', running: false, bound: false, shared: false, participants: [], lastActivity: Date.now() }],
          },
        },
      })
      return
    }
    if (req.url === '/api/peer/exec' && req.method === 'POST') {
      const authenticated = await peerRequest(self, req, res)
      if (authenticated === undefined) return
      respond(res, 200, {
        result: {
          ok: true,
          value: { code: 0, stdout: `ran ${String(authenticated.request.command ?? '')}`, stderr: '', durationMs: 1, truncated: false, timedOut: false, cancelled: false },
        },
      })
      return
    }
    if (req.url === '/api/peer/syncManifest' && req.method === 'POST') {
      const authenticated = await peerRequest(self, req, res)
      if (authenticated === undefined) return
      respond(res, 200, { result: { ok: true, value: { categories: [], marker: 'scratch-manifest' } } })
      return
    }
    respond(res, 404, {})
  } catch (error) {
    respond(res, 500, { error: error instanceof Error ? error.message : String(error) })
  }
}

async function pair(a: Device, b: Device): Promise<void> {
  const invite = await a.service.invite()
  // B's join goes over the real HTTP pairing route on A.
  const join = await b.store.join(invite.token, [{ url: b.endpoint, kind: 'loopback' }])
  const pending = a.service.pending()
  expect(pending.map(entry => entry.requestId)).toContain(join.requestId)
  await a.service.accept({ requestId: join.requestId })
  const poll = await b.store.pollJoin(a.endpoint, join.requestId, join.pollToken)
  expect(poll.status).toBe('accepted')
}

function stripRemoteAlias(device: Device, peerId: string): void {
  const path = join(device.root, device.name, 'connections', 'pairs', `${peerId}.yaml`)
  const raw = readFileSync(path, 'utf8')
  writeFileSync(path, raw.replace(/^remoteAlias:.*\n/gmu, ''))
}

describe('symmetric pairs address the peer by its own alias', () => {
  it('persists remoteAlias through the handshake and dials it on every path', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-remote-alias-'))
    roots.push(root)
    const a = await startDevice(root, 'mainpc', '127.0.0.1')
    const b = await startDevice(root, 'serverlocal', '127.0.0.2')
    await pair(a, b)

    const aId = a.store.identity().deviceId
    const bId = b.store.identity().deviceId
    const aPair = a.store.listPairs().find(pair => pair.deviceId === bId)
    const bPair = b.store.listPairs().find(pair => pair.deviceId === aId)
    // A calls B as `serverlocal` but B knows A as `mainpc`; the shared entry
    // records the name each side must present when dialing the other.
    expect(aPair?.alias).toBe('serverlocal')
    expect(aPair?.remoteAlias).toBe('mainpc')
    expect(bPair?.alias).toBe('mainpc')
    expect(bPair?.remoteAlias).toBe('serverlocal')

    // The raw bug: dialing with the local alias the peer assigned to *it*
    // fails; dialing with the peer's alias for us succeeds.
    const aSecret = a.store.secretFor(bId)!
    const rawClient = new PeerClient({
      endpoint: b.endpoint,
      device: 'mainpc',
      outboundToken: aSecret.outboundToken,
      seal: { pairId: aId, sealKey: aSecret.sealKey },
    })
    await expect(rawClient.sessions({ alias: aPair!.alias as never })).rejects.toMatchObject({ code: 'peer/not-paired' })
    const withRemote = await rawClient.sessions({ alias: aPair!.remoteAlias as never })
    expect(withRemote.sessions[0]?.sessionId).toBe('scratch-session')

    // Production path: `connections.pairs/peerSessions` (owner admission is
    // stubbed; everything below it is the real service).
    Object.defineProperty((a.service as unknown as { ctx: object }).ctx, 'invocation', {
      configurable: true,
      value: { peer: { principal: { kind: 'owner' } } },
    })
    const sessions = await a.service.peerSessions({ deviceId: bId })
    expect(sessions.device).toBe('serverlocal')
    expect(sessions.sessions[0]?.sessionId).toBe('scratch-session')

    // `peerFollow` route relays a live mux snapshot from the same pair.
    const abort = new AbortController()
    const followRoute = (a.service as unknown as { peerFollowRoute(request: Request): Promise<Response> })
      .peerFollowRoute.bind(a.service)
    const response = await followRoute(new Request('http://dsh.local/api/connections.pairs/peerFollow', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: bId, sessionId: 'scratch-session' }),
      signal: abort.signal,
    }))
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    const first = await reader.read()
    abort.abort()
    await reader.cancel().catch(() => undefined)
    const frame = JSON.parse(new TextDecoder().decode(first.value)) as { type?: string }
    expect(frame.type).toBe('snapshot')

    // One sync manifest and one exec call over the shared DeviceTransport.
    const transport = new DeviceTransport({ store: a.store })
    const sync = await transport.invoke<{ marker?: string }>(aPair!, 'syncManifest', {})
    expect(sync.value.marker).toBe('scratch-manifest')
    const exec = await transport.invoke<{ stdout?: string }>(aPair!, 'exec', {
      alias: aPair!.remoteAlias,
      command: 'echo hi',
    })
    expect(exec.value.stdout).toBe('ran echo hi')

    // Legacy pair: remove the learned alias, then the next call backfills it
    // through the sealed verify exchange before dialing.
    stripRemoteAlias(a, bId)
    expect(a.store.remoteAliasCandidates(bId)).toContain('mainpc')
    const legacySessions = await a.service.peerSessions({ deviceId: bId })
    expect(legacySessions.sessions[0]?.sessionId).toBe('scratch-session')
    const reloaded = a.store.listPairs().find(entry => entry.deviceId === bId)
    expect(reloaded?.remoteAlias).toBe('mainpc')
  })
})
