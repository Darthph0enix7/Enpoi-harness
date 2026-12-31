/**
 * Peer connection standard (doc 132) rules 2–7 and 9: addresses, learning,
 * path choice, plain-HTTP admission, versions, messages, and records.
 */
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  endpointKindOf,
  filterEndpoints,
  isLocalRequest,
  isLoopbackHostname,
  rankConnectionEndpoints,
} from '@deepseek-ai/dsh-connections-contract'
import { PairStore, joinProofData } from '../src/connections/store.ts'
import { fingerprint, open, ReplayWindow, requestAad, responseAad, seal, signWithIdentity, type SealedEnvelope } from '../src/connections/crypto.ts'
import { DeviceTransport } from '../src/connections/device-transport.ts'
import { buildSealedRequest, prepareSealedRequest } from '../src/connections/transport.ts'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { PeerClient } from '../src/client.ts'
import { ConnectionsService } from '../src/connections/service.ts'
import { PEER_CAPABILITIES, PeerService } from '../src/host.ts'
import { transportFailureNeverSent } from '../src/connections/transport-error.ts'
import { PeerPairingsStore } from '../src/pairings.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { PeerAdminService } from '../src/admin/service.ts'
import { authenticateExecCaller } from '../src/remote-exec/auth.ts'
import type { AddressInfo } from 'node:net'

const roots: string[] = []

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-standard-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function storeAt(root: string, name: string): PairStore {
  return new PairStore({
    connectionsDir: join(root, name, 'connections'),
    identityPath: join(root, name, 'connections', 'identity.json'),
    pairsDir: join(root, name, 'connections', 'pairs'),
  })
}

async function paired(
  root: string,
  endpoints: readonly { readonly url: string; readonly kind: 'tailnet' | 'lan' | 'loopback' | 'last-known' }[] = [
    { url: 'http://192.168.1.5:3080', kind: 'lan' },
  ],
) {
  const a = storeAt(root, 'a')
  const b = storeAt(root, 'b')
  const identityB = b.identity()
  await a.commitPair({
    deviceId: identityB.deviceId,
    name: 'laptop',
    peerPublicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
    nonce: 'nonce-standard',
    endpoints,
    fingerprint: 'aaaa-bbbb-cccc-dddd',
  })
  return { a, b, peerId: identityB.deviceId }
}

describe('rule 2: addresses', () => {
  it('derives the kind from the address itself', () => {
    expect(endpointKindOf('http://127.0.0.1:3080')).toBe('loopback')
    expect(endpointKindOf('http://[::1]:3080')).toBe('loopback')
    expect(endpointKindOf('http://localhost:3080')).toBe('loopback')
    expect(endpointKindOf('http://[::ffff:127.0.0.1]:3080')).toBe('loopback')
    expect(endpointKindOf('https://host.tail.ts.net:8443')).toBe('tailnet')
    expect(endpointKindOf('http://100.64.1.2:3080')).toBe('tailnet')
    expect(endpointKindOf('https://192.168.1.5:8443')).toBe('lan')
    expect(endpointKindOf('http://192.168.1.5:3080')).toBe('lan')
    expect(isLoopbackHostname('::ffff:7f00:1')).toBe(true)
  })

  it('drops loopback unless the caller is on the same machine', () => {
    const endpoints = [
      { url: 'http://127.0.0.1:3080', kind: 'loopback' as const },
      { url: 'http://192.168.1.5:3080', kind: 'lan' as const },
    ]
    expect(filterEndpoints(endpoints, { allowLoopback: false }).map(e => e.url)).toEqual(['http://192.168.1.5:3080'])
    expect(filterEndpoints(endpoints, { allowLoopback: true }).map(e => e.url)).toEqual([
      'http://127.0.0.1:3080', 'http://192.168.1.5:3080',
    ])
  })

  it('decides locality from the socket and forwarding header, never the Host header', () => {
    expect(isLocalRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'remote.example' } })).toBe(true)
    expect(isLocalRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '203.0.113.7' } })).toBe(false)
    expect(isLocalRequest({ socket: { remoteAddress: '10.0.0.9' }, headers: { host: 'localhost:3080' } })).toBe(false)
  })

  it('never stores loopback for a remote device and ignores stored loopback on load', async () => {
    const root = scratch()
    const { a, peerId } = await paired(root)
    await a.updateEndpoints(peerId, [
      { url: 'http://127.0.0.1:3080', kind: 'loopback' },
      { url: 'http://192.168.1.9:3080', kind: 'lan' },
    ])
    const view = a.listPairs().find(pair => pair.deviceId === peerId)
    expect(view?.endpoints.map(e => e.url)).toEqual(['http://192.168.1.9:3080'])

    // A stored loopback entry beside a remote address is ignored on load.
    const invitesPath = join(root, 'a', 'connections', 'invites.json')
    const doc = JSON.parse(readFileSync(invitesPath, 'utf8')) as {
      meta: Record<string, { endpoints: Array<{ url: string; kind: string }> }>
    }
    doc.meta[peerId]!.endpoints = [
      { url: 'http://127.0.0.1:3080', kind: 'loopback' },
      { url: 'http://192.168.1.9:3080', kind: 'lan' },
    ]
    writeFileSync(invitesPath, JSON.stringify(doc))
    expect(a.listPairs().find(pair => pair.deviceId === peerId)?.endpoints.map(e => e.url)).toEqual(['http://192.168.1.9:3080'])
  })

  it('keeps a legacy loopback-only pairing loadable and repairs it on the next update', async () => {
    const root = scratch()
    const { a, peerId } = await paired(root, [{ url: 'http://127.0.0.1:3080', kind: 'loopback' }])
    expect(a.listPairs().find(pair => pair.deviceId === peerId)?.endpoints.map(e => e.url)).toEqual(['http://127.0.0.1:3080'])
    await a.updateEndpoints(peerId, [{ url: 'http://192.168.1.9:3080', kind: 'lan' }])
    expect(a.listPairs().find(pair => pair.deviceId === peerId)?.endpoints.map(e => e.url)).toEqual(['http://192.168.1.9:3080'])
  })

  it('never replaces a non-empty list with an update that leaves no usable address', async () => {
    const root = scratch()
    const { a, peerId } = await paired(root)
    await a.updateEndpoints(peerId, [{ url: 'http://127.0.0.1:3080', kind: 'loopback' }])
    expect(a.listPairs().find(pair => pair.deviceId === peerId)?.endpoints.map(e => e.url)).toEqual(['http://192.168.1.5:3080'])
  })

  it('strips loopback from a join that arrives over a non-loopback socket', async () => {
    const root = scratch()
    const a = storeAt(root, 'a')
    const b = storeAt(root, 'b')
    const invite = await a.createInvite([{ url: 'http://192.168.1.5:3080', kind: 'lan' }])
    const identityB = b.identity()
    const requestId = 'request-0001'
    const pollToken = 'poll-token-000000000000'
    const proofNonce = 'proof-nonce'
    const body = {
      requestId,
      pollToken,
      inviteNonce: invite.nonce,
      deviceId: identityB.deviceId,
      deviceName: identityB.name,
      fingerprint: fingerprint({ x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public }),
      publicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
      endpoints: [
        { url: 'http://127.0.0.1:3195', kind: 'loopback' },
        { url: 'http://192.168.1.7:3195', kind: 'lan' },
      ],
      proof: {
        nonce: proofNonce,
        signature: signWithIdentity(identityB.keys, joinProofData(invite.nonce, identityB.deviceId, requestId, proofNonce)),
      },
    }
    await a.handleJoin(body, { allowLoopback: false })
    expect(a.listPending()[0]?.endpoints.map(e => e.url)).toEqual(['http://192.168.1.7:3195'])
  })

  it('backs up an old pair file that still carries addresses before rewriting it', async () => {
    const root = scratch()
    const { a, peerId } = await paired(root)
    const pairPath = join(root, 'a', 'connections', 'pairs', `${peerId}.yaml`)
    // Simulate a 2.80 pair file that still stores addresses.
    const raw = readFileSync(pairPath, 'utf8')
    writeFileSync(pairPath, raw.replace('pairId:', 'endpoints:\n      - http://192.168.1.5:3080\n    endpoint: http://192.168.1.5:3080\n    pairId:'))
    await a.updateEndpoints(peerId, [{ url: 'http://192.168.1.9:3080', kind: 'lan' }])
    const backup = join(root, 'a', 'connections', 'pairs-backup', `${peerId}.yaml`)
    expect(existsSync(backup)).toBe(true)
    expect(readFileSync(backup, 'utf8')).toContain('http://192.168.1.5:3080')
    expect(readFileSync(pairPath, 'utf8')).not.toContain('endpoints:')
  })
})

describe('rule 4: path choice', () => {
  it('ranks confirmed working first, then LAN, then Tailscale, then last known', () => {
    const ranked = rankConnectionEndpoints([
      { url: 'http://last', kind: 'last-known' },
      { url: 'https://tail.tail.ts.net', kind: 'tailnet' },
      { url: 'http://192.168.1.5:3080', kind: 'lan' },
      { url: 'http://127.0.0.1:3080', kind: 'loopback' },
    ], { 'http://last': true })
    expect(ranked.map(e => e.url)).toEqual([
      'http://last', 'http://192.168.1.5:3080', 'https://tail.tail.ts.net', 'http://127.0.0.1:3080',
    ])
  })
})

describe('rule 3: learning new addresses', () => {
  it('carries endpoints in a sealed verify request and reply and learns both ways', async () => {
    const root = scratch()
    const a = new PairStore({
      connectionsDir: join(root, 'a', 'connections'),
      identityPath: join(root, 'a', 'connections', 'identity.json'),
      pairsDir: join(root, 'a', 'connections', 'pairs'),
      endpoints: () => [{ url: 'http://192.168.1.5:3080', kind: 'lan' }],
      port: () => 3080,
    })
    const b = storeAt(root, 'b')
    const identityB = b.identity()
    const peerId = identityB.deviceId
    await a.commitPair({
      deviceId: peerId,
      name: 'laptop',
      peerPublicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
      nonce: 'nonce-standard',
      endpoints: [{ url: 'http://192.168.1.5:3080', kind: 'lan' }],
      fingerprint: 'aaaa-bbbb-cccc-dddd',
    })
    const aId = a.identity().deviceId
    const secret = a.secretFor(peerId)!
    const seen: Array<{ endpoints?: unknown; port?: number }> = []
    const server = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SealedEnvelope
        const inner = JSON.parse(open(secret.sealKey, envelope, requestAad('POST', '/api/connections/pair/verify', aId)).toString('utf8')) as {
          endpoints?: unknown
          port?: number
        }
        seen.push(inner)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          deviceId: peerId,
          endpoints: [{ url: 'http://192.168.1.77:3080', kind: 'lan' }],
          port: 3080,
        }))
      })()
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const port = (server.address() as AddressInfo).port
    try {
      await a.updateEndpoints(peerId, [{ url: `http://127.0.0.1:${String(port)}`, kind: 'loopback' }], undefined, { allowLoopback: true })
      const view = a.listPairs().find(pair => pair.deviceId === peerId)!
      const transport = new DeviceTransport({ store: a })
      const result = await transport.probe(view, aId, secret.sealKey)
      expect(result.ok).toBe(true)
      expect(seen[0]?.endpoints).toEqual([{ url: 'http://192.168.1.5:3080', kind: 'lan' }])
      expect(seen[0]?.port).toBe(3080)
      expect(a.listPairs().find(pair => pair.deviceId === peerId)?.endpoints.map(e => e.url)).toEqual(['http://192.168.1.77:3080'])
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it('extracts sender endpoints and port from a sealed peer request', async () => {
    const root = scratch()
    const { a, peerId } = await paired(root)
    const secret = a.secretFor(peerId)!
    const sealed = buildSealedRequest({
      pairId: peerId,
      sealKey: secret.sealKey,
      authorization: 'Bearer x',
      envelope: { type: 'client-request' },
      method: 'POST',
      path: '/api/peer/state',
      endpoints: [{ url: 'http://192.168.1.88:3080', kind: 'lan' }],
      port: 3080,
    })
    const req = {
      url: '/api/peer/state',
      method: 'POST',
      headers: { ...sealed.headers },
      socket: { remoteAddress: '192.168.1.88' },
      on() { return this },
      once() { return this },
      emit() { return true },
      [Symbol.asyncIterator]: async function* () { yield Buffer.from(sealed.body) },
    } as never
    const res = { writeHead() { return this }, write() { return true }, end() { return this }, once() { return this } } as never
    let learned: { endpoints: readonly unknown[]; port: number | undefined } | undefined
    await prepareSealedRequest(req, res, a, new ReplayWindow(), {
      onSenderEndpoints: (_pairId, endpoints, port) => { learned = { endpoints, port } },
    })
    expect(learned).toEqual({ endpoints: [{ url: 'http://192.168.1.88:3080', kind: 'lan' }], port: 3080 })
  })

  it('records a candidate from a direct LAN socket and promotes it only after a sealed check', async () => {
    const root = scratch()
    const { a, peerId } = await paired(root)
    await a.recordCandidate(peerId, 'http://192.168.1.90:3080')
    expect(a.candidatesFor(peerId).map(e => e.url)).toEqual(['http://192.168.1.90:3080'])
    // The candidate is not in the pair's endpoint list until a sealed check confirms it.
    expect(a.listPairs().find(pair => pair.deviceId === peerId)?.endpoints.map(e => e.url)).toEqual(['http://192.168.1.5:3080'])
    await a.promoteCandidate(peerId, 'http://192.168.1.90:3080')
    expect(a.listPairs().find(pair => pair.deviceId === peerId)?.endpoints.map(e => e.url)).toEqual([
      'http://192.168.1.90:3080', 'http://192.168.1.5:3080',
    ])
    expect(a.candidatesFor(peerId)).toEqual([])
  })

  it('keeps a failed announcement pending and retries it until delivered', async () => {
    const root = scratch()
    const { a, peerId } = await paired(root, [{ url: 'http://127.0.0.1:1', kind: 'loopback' }])
    // No listener at the peer address: the announcement fails and stays pending.
    expect(await a.announceEndpoints(peerId, [{ url: 'http://127.0.0.1:2', kind: 'loopback' }])).toBe(false)
    await a.flushMetaNow()
    const invites = JSON.parse(readFileSync(join(root, 'a', 'connections', 'invites.json'), 'utf8')) as {
      meta: Record<string, { pendingAnnounce?: { endpoints: Array<{ url: string }> } }>
    }
    expect(invites.meta[peerId]?.pendingAnnounce?.endpoints.map(e => e.url)).toEqual(['http://127.0.0.1:2'])
    // A newer announcement replaces the pending one.
    expect(await a.announceEndpoints(peerId, [{ url: 'http://127.0.0.1:3', kind: 'loopback' }])).toBe(false)
    await a.flushMetaNow()
    const replaced = JSON.parse(readFileSync(join(root, 'a', 'connections', 'invites.json'), 'utf8')) as {
      meta: Record<string, { pendingAnnounce?: { endpoints: Array<{ url: string }> } }>
    }
    expect(replaced.meta[peerId]?.pendingAnnounce?.endpoints.map(e => e.url)).toEqual(['http://127.0.0.1:3'])
  })

  it('keeps the last working address as a fallback with a fixed limit', async () => {
    const root = scratch()
    const { a, peerId } = await paired(root)
    for (let index = 0; index < 6; index += 1) {
      await a.recordActiveTransport(peerId, { url: `http://192.168.1.${String(10 + index)}:3080`, kind: 'lan', at: index })
    }
    const view = a.listPairs().find(pair => pair.deviceId === peerId)!
    const fallback = view.endpoints.filter(endpoint => endpoint.kind === 'last-known')
    expect(fallback.length).toBeLessThanOrEqual(4)
    expect(fallback[0]?.url).toBe('http://192.168.1.15:3080')
  })
})

describe('rule 4: effectful calls are never sent twice', () => {
  it('reports result-unknown instead of retrying an effectful call on another path', async () => {
    let firstHits = 0
    let secondHits = 0
    const first = createServer((req) => { firstHits += 1; req.socket.destroy() })
    const second = createServer((_req, res) => { secondHits += 1; res.writeHead(200).end('{}') })
    await new Promise<void>((resolve) => { first.listen(0, '127.0.0.1', () => { resolve() }) })
    await new Promise<void>((resolve) => { second.listen(0, '127.0.0.1', () => { resolve() }) })
    const p1 = (first.address() as AddressInfo).port
    const p2 = (second.address() as AddressInfo).port
    try {
      const client = new PeerClient({
        endpoint: `http://127.0.0.1:${String(p1)}`,
        endpoints: [`http://127.0.0.1:${String(p2)}`],
        device: 'caller',
        peerName: 'laptop',
      })
      await expect(client.prompt({
        target: { kind: 'alias', alias: 'x' as never },
        participant: { kind: 'peer', name: 'caller' },
        requestId: 'r1' as never,
        content: [{ type: 'text', text: 'hi' }],
      })).rejects.toMatchObject({ code: 'peer/result-unknown' })
      expect(firstHits).toBe(1)
      expect(secondHits).toBe(0)
    } finally {
      await new Promise<void>((resolve) => { first.close(() => { resolve() }) })
      await new Promise<void>((resolve) => { second.close(() => { resolve() }) })
    }
  })

  it('retries a read-only call on the next path', async () => {
    let secondHits = 0
    const first = createServer((req) => { req.socket.destroy() })
    const second = createServer((_req, res) => {
      secondHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ result: { ok: true, value: { cursor: 1 } } }))
    })
    await new Promise<void>((resolve) => { first.listen(0, '127.0.0.1', () => { resolve() }) })
    await new Promise<void>((resolve) => { second.listen(0, '127.0.0.1', () => { resolve() }) })
    const p1 = (first.address() as AddressInfo).port
    const p2 = (second.address() as AddressInfo).port
    try {
      const client = new PeerClient({
        endpoint: `http://127.0.0.1:${String(p1)}`,
        endpoints: [`http://127.0.0.1:${String(p2)}`],
        device: 'caller',
      })
      await expect(client.state({ kind: 'alias', alias: 'x' as never })).resolves.toMatchObject({ cursor: 1 })
      expect(secondHits).toBe(1)
    } finally {
      await new Promise<void>((resolve) => { first.close(() => { resolve() }) })
      await new Promise<void>((resolve) => { second.close(() => { resolve() }) })
    }
  })
})

describe('rule 5: plain-HTTP admission and security', () => {
  it('admits sealed requests as peer-sealed and restricts them to peer/* and peer.exec/*', async () => {
    const root = scratch()
    const ctx = new Context()
    const providers: Array<{ authenticate: (request: unknown) => unknown }> = []
    const policies: Array<{ kind: string; policy: { bindings: () => Array<{ role: { actions: readonly string[] } }> } }> = []
    const routes: Array<{ path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }> = []
    const created: Array<{ principal: { kind: string; deviceId?: string } }> = []
    ctx.provide('connections', { isRemoteEnabled: () => true } as never)
    ctx.provide('connection', {
      createPeer: (options: { principal: { kind: string; deviceId?: string } }) => {
        created.push(options)
        return { principal: options.principal, signal: { aborted: false }, dispose: async () => undefined }
      },
      authentication: {
        register: (provider: { authenticate: (request: unknown) => unknown }) => {
          providers.push(provider)
          return async () => undefined
        },
      },
      fetch: { register: () => async () => undefined },
    } as never)
    ctx.provide('connection.authentication', {
      register: (provider: { authenticate: (request: unknown) => unknown }) => { providers.push(provider); return async () => undefined },
    } as never)
    ctx.provide('remoteAccess', {
      registerPolicy: (kind: string, policy: { bindings: () => Array<{ role: { actions: readonly string[] } }> }) => {
        policies.push({ kind, policy })
        return () => undefined
      },
    } as never)
    ctx.provide('webServer', {
      register: (route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) => {
        routes.push(route)
        return () => undefined
      },
    } as never)
    const service = new ConnectionsService(ctx, {
      connectionsDir: join(root, 'connections'),
      identityPath: join(root, 'connections', 'identity.json'),
      pairsDir: join(root, 'connections', 'pairs'),
    })
    service.mount(ctx)
    await new Promise(resolve => setTimeout(resolve, 20))
    try {
      // Sealed /api/peer admission returns the peer-sealed principal.
      const sealedPeer = providers[0]!.authenticate({
        url: '/api/peer/state',
        headers: { 'x-enpoi-pair-sealed': '1', 'x-enpoi-pair-id': 'caller-id' },
      }) as { principal?: { kind?: string } } | undefined
      expect(sealedPeer?.principal?.kind).toBe('peer-sealed')
      // The policy allows peer/* and peer.exec/* only.
      const policy = policies.find(entry => entry.kind === 'peer-sealed')
      expect(policy).toBeDefined()
      const actions = policy!.policy.bindings()[0]!.role.actions
      expect(actions).toContain('peer/state')
      expect(actions).toContain('peer.exec/run')
      expect(actions).not.toContain('terminal/stream')
      expect(actions).not.toContain('connections.pairs/list')
      // Finding D: peer.admin/* is explicitly allowed for peer-sealed and
      // relies on PeerAdminService's own credential + debug exposure gate.
      expect(actions).toContain('peer.admin/info')
      expect(actions).toContain('peer.admin/update')
      expect(actions).toContain('peer.admin/restart')
      expect(actions).not.toContain('sessions/list')
      expect(actions).not.toContain('terminal/attach')
      expect(actions).not.toContain('settings/get')
      // Both full-access (debug) and restricted (answer-only) pairings use this
      // peer-sealed principal, so neither can call the owner's sideChat namespace.
      expect(actions).not.toContain('sideChat/ask')
      expect(actions).not.toContain('sideChat/threads')
      expect(actions).not.toContain('sideChat/stop')
      expect(actions).not.toContain('sideChat/close')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('mints a single-use proof bound to the pair and path for the mux upgrade', async () => {
    const root = scratch()
    const ctx = new Context()
    const providers: Array<{ authenticate: (request: unknown) => unknown }> = []
    const routes: Array<{ path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }> = []
    ctx.provide('connections', { isRemoteEnabled: () => true } as never)
    ctx.provide('connection', {
      createPeer: (options: { principal: { kind: string; deviceId?: string } }) => ({
        principal: options.principal, signal: { aborted: false }, dispose: async () => undefined,
      }),
      authentication: {
        register: (provider: { authenticate: (request: unknown) => unknown }) => {
          providers.push(provider)
          return async () => undefined
        },
      },
      fetch: { register: () => async () => undefined },
    } as never)
    ctx.provide('connection.authentication', {
      register: (provider: { authenticate: (request: unknown) => unknown }) => { providers.push(provider); return async () => undefined },
    } as never)
    ctx.provide('webServer', {
      register: (route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) => {
        routes.push(route)
        return () => undefined
      },
    } as never)
    const service = new ConnectionsService(ctx, {
      connectionsDir: join(root, 'connections'),
      identityPath: join(root, 'connections', 'identity.json'),
      pairsDir: join(root, 'connections', 'pairs'),
    })
    service.mount(ctx)
    await new Promise(resolve => setTimeout(resolve, 20))
    try {
      const a = service.store
      const b = storeAt(root, 'b')
      const identityB = b.identity()
      await a.commitPair({
        deviceId: identityB.deviceId,
        name: 'laptop',
        peerPublicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
        nonce: 'nonce-proof',
        endpoints: [{ url: 'http://192.168.1.5:3080', kind: 'lan' }],
        fingerprint: 'aaaa-bbbb-cccc-dddd',
      })
      const secret = a.secretFor(identityB.deviceId)!
      const pairId = identityB.deviceId
      const envelope = seal(secret.sealKey, JSON.stringify({ path: '/api/remote.mux' }), requestAad('POST', '/api/connections/pair/ws-proof', pairId))
      const captured: { status?: number; body?: string } = {}
      const req = {
        url: '/api/connections/pair/ws-proof',
        method: 'POST',
        headers: { 'x-enpoi-pair-id': pairId, 'x-enpoi-pair-sealed': '1' },
        socket: { remoteAddress: '192.168.1.5' },
        [Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify(envelope)) },
      } as unknown as IncomingMessage
      const res = {
        destroyed: false,
        writeHead(status: number) { captured.status = status; return this },
        end(body: string) { captured.body = body },
      } as unknown as ServerResponse
      await routes[0]!.handler(req, res)
      expect(captured.status).toBe(200)
      const minted = JSON.parse(captured.body ?? '{}') as { ok?: boolean; proof?: string }
      expect(minted.ok).toBe(true)
      expect(typeof minted.proof).toBe('string')
      const admitted = providers[0]!.authenticate({
        url: '/api/remote.mux',
        headers: { 'x-enpoi-pair-id': pairId, 'x-enpoi-pair-proof': minted.proof },
      }) as { principal?: { kind?: string; deviceId?: string } } | undefined
      expect(admitted?.principal).toEqual({ kind: 'peer-sealed', deviceId: pairId })
      // Single use: the same proof is refused on a second upgrade.
      expect(providers[0]!.authenticate({
        url: '/api/remote.mux',
        headers: { 'x-enpoi-pair-id': pairId, 'x-enpoi-pair-proof': minted.proof },
      })).toBeUndefined()
      // Bound to the path: a proof minted for the mux cannot open another path.
      const otherEnvelope = seal(
        secret.sealKey,
        JSON.stringify({ path: '/api/other' }),
        requestAad('POST', '/api/connections/pair/ws-proof', pairId),
      )
      const req2 = {
        url: '/api/connections/pair/ws-proof',
        method: 'POST',
        headers: { 'x-enpoi-pair-id': pairId, 'x-enpoi-pair-sealed': '1' },
        socket: { remoteAddress: '192.168.1.5' },
        [Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify(otherEnvelope)) },
      } as unknown as IncomingMessage
      const captured2: { status?: number; body?: string } = {}
      const res2 = {
        destroyed: false,
        writeHead(status: number) { captured2.status = status; return this },
        end(body: string) { captured2.body = body },
      } as unknown as ServerResponse
      await routes[0]!.handler(req2, res2)
      const minted2 = JSON.parse(captured2.body ?? '{}') as { proof?: string }
      expect(providers[0]!.authenticate({
        url: '/api/remote.mux',
        headers: { 'x-enpoi-pair-id': pairId, 'x-enpoi-pair-proof': minted2.proof },
      })).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('never sends the bearer in clear WebSocket headers on plain HTTP', async () => {
    const seen: Array<{ url: string; headers?: Readonly<Record<string, string>> }> = []
    const bodies: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/api/connections/pair/ws-proof')) {
        bodies.push(typeof init?.body === 'string' ? init.body : '')
        return new Response(JSON.stringify({ ok: true, proof: 'single-use-proof' }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ result: { ok: true, value: { protocolVersion: 1, harnessVersion: 'h', schemaDigest: 'd', hostDevice: 'h', capabilities: ['sealed-follow'], pairings: [] } } }), { status: 200 })
    })
    const client = new PeerClient({
      endpoint: 'http://192.168.1.5:3080',
      device: 'caller',
      outboundToken: 'secret-bearer',
      seal: { pairId: 'pair-1', sealKey: 'A'.repeat(43) },
      peerCapabilities: ['sealed-follow', 'ws-proof'],
      fetch: fetchImpl,
      webSocket: (url, headers) => {
        seen.push({ url, ...(headers === undefined ? {} : { headers }) })
        return {
          send() {}, close() {}, addEventListener() {}, removeEventListener() {},
        }
      },
    })
    const controller = new AbortController()
    const iterator = client.followOnce({ target: { kind: 'alias', alias: 'x' as never } }, controller.signal)[Symbol.asyncIterator]()
    const pending = iterator.next()
    await new Promise(resolve => setTimeout(resolve, 20))
    controller.abort()
    await pending.catch(() => undefined)
    expect(seen[0]?.headers).toEqual({ 'x-enpoi-pair-id': 'pair-1', 'x-enpoi-pair-proof': 'single-use-proof' })
    expect(JSON.stringify(seen[0]?.headers)).not.toContain('secret-bearer')
    expect(bodies[0]).not.toContain('secret-bearer')
  })

  it('refuses plain-LAN follow with a bearer and no seal instead of leaking it', async () => {
    const client = new PeerClient({
      endpoint: 'http://192.168.1.5:3080',
      device: 'caller',
      peerName: 'laptop',
      outboundToken: 'secret-bearer',
      webSocket: () => ({ send() {}, close() {}, addEventListener() {}, removeEventListener() {} }),
    })
    await expect(async () => {
      for await (const _frame of client.followOnce({ target: { kind: 'alias', alias: 'x' as never } }, new AbortController().signal)) {
        // should refuse before opening
      }
    }).rejects.toMatchObject({ code: 'peer/follow-needs-update', message: 'Update laptop' })
  })
})

describe('rule 6: versions', () => {
  function bootHost(root: string): PeerService {
    writeFileSync(join(root, 'pairings.yaml'), [
      'version: 1',
      'device: host-a',
      'pairings:',
      '  - alias: laptop',
      '    peer: laptop-id',
      '    exposure: debug',
      '    sessionId: s1',
      '    insecure: true',
      '    pairId: laptop-id',
      '    localPairId: host-a',
    ].join('\n'))
    const ctx = new Context()
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) } as never)
    ctx.provide('agents', { list: () => [], get: () => undefined } as never)
    ctx.provide('sessionController', { executionState: () => undefined, follow: () => (async function* () {})() } as never)
    ctx.provide('sessionQuery', {
      observeSession: async () => ({ header: { id: 's1', cwd: root }, cursor: 0, events: [], projections: undefined, [Symbol.dispose]: () => {} }),
      listSessions: async () => [],
    } as never)
    return new PeerService(ctx, {
      pairingsPath: join(root, 'pairings.yaml'),
      bindingsPath: join(root, 'peer-state.json'),
      receiptsPath: join(root, 'receipts.json'),
    })
  }

  it('accepts a 2.80 handshake that states only protocolVersion 1', () => {
    const root = scratch()
    const peer = bootHost(root)
    const value = peer.handshake({ protocolVersion: 1, harnessVersion: '2.80', schemaDigest: 'd', device: 'laptop-id' })
    expect(value.protocolVersion).toBe(1)
    expect(value.minProtocolVersion).toBe(1)
    expect(value.maxProtocolVersion).toBe(1)
  })

  it('accepts overlapping ranges and rejects non-overlapping ones naming the device to update', () => {
    const root = scratch()
    const peer = bootHost(root)
    expect(peer.handshake({
      protocolVersion: 2, minProtocolVersion: 1, maxProtocolVersion: 2,
      harnessVersion: 'new', schemaDigest: 'd', device: 'laptop-id',
    }).protocolVersion).toBe(1)
    // Peer is too old: name the peer device.
    try {
      peer.handshake({
        protocolVersion: 0, minProtocolVersion: 0, maxProtocolVersion: 0,
        harnessVersion: 'old', schemaDigest: 'd', device: 'laptop-id',
      })
      expect.unreachable('must reject')
    } catch (error) {
      expect((error as { code?: string }).code).toBe('peer/version-skew')
      expect((error as Error).message).toBe('Update laptop-id')
    }
    // Host is too old: name this host.
    try {
      peer.handshake({
        protocolVersion: 3, minProtocolVersion: 2, maxProtocolVersion: 3,
        harnessVersion: 'future', schemaDigest: 'd', device: 'laptop-id',
      })
      expect.unreachable('must reject')
    } catch (error) {
      expect((error as { code?: string }).code).toBe('peer/version-skew')
      expect((error as Error).message).toBe('Update host-a')
    }
  })

  it('client sends its range and accepts a 2.80 response without range fields', async () => {
    const seen: Array<Record<string, unknown>> = []
    const server = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { payload: { args: { request: Record<string, unknown> } } }
        seen.push(body.payload.args.request)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ result: { ok: true, value: {
          protocolVersion: 1, harnessVersion: '2.80', schemaDigest: 'd', hostDevice: 'host-a',
          instanceId: 'i', capabilities: [], pairings: [],
        } } }))
      })()
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const port = (server.address() as AddressInfo).port
    try {
      const client = new PeerClient({ endpoint: `http://127.0.0.1:${String(port)}`, device: 'caller', peerName: 'host-a' })
      const value = await client.handshake()
      expect(value.protocolVersion).toBe(1)
      expect(seen[0]).toMatchObject({ protocolVersion: 1, minProtocolVersion: 1, maxProtocolVersion: 1 })
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it('client rejects a non-overlapping response naming the device to update', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ result: { ok: true, value: {
        protocolVersion: 3, minProtocolVersion: 2, maxProtocolVersion: 3,
        harnessVersion: 'future', schemaDigest: 'd', hostDevice: 'host-a',
        instanceId: 'i', capabilities: [], pairings: [],
      } } }))
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const port = (server.address() as AddressInfo).port
    try {
      const client = new PeerClient({ endpoint: `http://127.0.0.1:${String(port)}`, device: 'caller', peerName: 'host-a' })
      await expect(client.handshake()).rejects.toMatchObject({ code: 'peer/version-skew', message: 'Update caller' })
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })
})

describe('rule 7: messages and unauthenticated answers', () => {
  it('maps 401 to wrong-key and 5xx to target-error with rule 7 text', async () => {
    const server = createServer((req, res) => {
      if (req.url?.endsWith('/state')) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'peer authentication failed' }))
        return
      }
      res.writeHead(500).end('boom')
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const port = (server.address() as AddressInfo).port
    try {
      const client = new PeerClient({ endpoint: `http://127.0.0.1:${String(port)}`, device: 'caller', peerName: 'laptop' })
      await expect(client.state({ kind: 'alias', alias: 'x' as never })).rejects.toMatchObject({
        code: 'peer/wrong-key',
        message: "laptop does not accept this device's key. Pair again.",
      })
      await expect(client.handshake()).rejects.toMatchObject({
        code: 'peer/target-error',
        message: 'laptop answered with an error',
      })
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it('maps remote-access denial to peer/forbidden naming the permission', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ result: { ok: false, error: {
        code: 'remote-access/denied',
        message: 'remote access: terminal/attach: access denied (no-allow)',
        details: { action: 'terminal/attach', reason: 'no-allow' },
      } } }))
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const port = (server.address() as AddressInfo).port
    try {
      const client = new PeerClient({ endpoint: `http://127.0.0.1:${String(port)}`, device: 'caller', peerName: 'laptop' })
      await expect(client.state({ kind: 'alias', alias: 'x' as never })).rejects.toMatchObject({
        code: 'peer/forbidden',
        message: 'Action not permitted: terminal/attach',
      })
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it('answers unknown pair and wrong key identically on sealed control routes', async () => {
    const root = scratch()
    const ctx = new Context()
    const routes: Array<{ path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }> = []
    ctx.provide('connections', { isRemoteEnabled: () => true } as never)
    ctx.provide('connection', {
      createPeer: () => ({ principal: { kind: 'peer-sealed', deviceId: 'sealed' }, signal: { aborted: false }, dispose: async () => undefined }),
      authentication: { register: () => async () => undefined },
      fetch: { register: () => async () => undefined },
    } as never)
    ctx.provide('connection.authentication', { register: () => async () => undefined } as never)
    ctx.provide('webServer', {
      register: (route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) => {
        routes.push(route)
        return () => undefined
      },
    } as never)
    const service = new ConnectionsService(ctx, {
      connectionsDir: join(root, 'connections'),
      identityPath: join(root, 'connections', 'identity.json'),
      pairsDir: join(root, 'connections', 'pairs'),
    })
    service.mount(ctx)
    await new Promise(resolve => setTimeout(resolve, 20))
    try {
      const call = async (pairId: string, body: string): Promise<{ status?: number; body?: string }> => {
        const captured: { status?: number; body?: string } = {}
        const req = {
          url: '/api/connections/pair/verify',
          method: 'POST',
          headers: { 'x-enpoi-pair-id': pairId, 'x-enpoi-pair-sealed': '1' },
          socket: { remoteAddress: '192.168.1.5' },
          [Symbol.asyncIterator]: async function* () { yield Buffer.from(body) },
        } as unknown as IncomingMessage
        const res = {
          destroyed: false,
          writeHead(status: number) { captured.status = status; return this },
          end(value: string) { captured.body = value },
        } as unknown as ServerResponse
        await routes[0]!.handler(req, res)
        return captured
      }
      const unknown = await call('unknown-device', JSON.stringify({ v: 1, nonce: 'n', ts: Date.now(), ciphertext: 'AAAA' }))
      const wrongKey = await call('known-device', JSON.stringify({ v: 1, nonce: 'n', ts: Date.now(), ciphertext: 'AAAA' }))
      expect(unknown.status).toBe(401)
      expect(wrongKey.status).toBe(401)
      expect(unknown.body).toBe(wrongKey.body)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('rule 9: records', () => {
  it('keeps addresses out of the pair file and in the state file', async () => {
    const root = scratch()
    const { peerId } = await paired(root)
    const pairFile = readFileSync(join(root, 'a', 'connections', 'pairs', `${peerId}.yaml`), 'utf8')
    expect(pairFile).not.toContain('endpoints:')
    expect(pairFile).not.toContain('endpoint:')
    const state = JSON.parse(readFileSync(join(root, 'a', 'connections', 'invites.json'), 'utf8')) as {
      meta: Record<string, { endpoints?: Array<{ url: string }> }>
    }
    expect(state.meta[peerId]?.endpoints?.map(e => e.url)).toEqual(['http://192.168.1.5:3080'])
  })

  it('keeps a removal note until the peer has been told', async () => {
    const root = scratch()
    const { a, peerId } = await paired(root)
    await a.removePair(peerId)
    expect(a.pendingRemovalNotes()[peerId]).toBeDefined()
    await a.clearRemovalNote(peerId)
    expect(a.pendingRemovalNotes()[peerId]).toBeUndefined()
  })
})

describe('2.80 compatibility', () => {
  it('loads a legacy pair file that still carries endpoints', async () => {
    const root = scratch()
    const a = storeAt(root, 'a')
    const b = storeAt(root, 'b')
    const identityA = a.identity()
    const identityB = b.identity()
    const pairsDir = join(root, 'a', 'connections', 'pairs')
    mkdirSync(pairsDir, { recursive: true })
    writeFileSync(join(pairsDir, `${identityB.deviceId}.yaml`), [
      'version: 1',
      'device: a',
      'pairings:',
      '  - alias: laptop',
      `    peer: ${identityB.deviceId}`,
      '    exposure: debug',
      '    endpoints:',
      '      - http://192.168.1.5:3080',
      '    endpoint: http://192.168.1.5:3080',
      `    pairId: ${identityB.deviceId}`,
      `    localPairId: ${identityA.deviceId}`,
      '    sealKey: ' + 'A'.repeat(43),
      '    tokenHash: sha256$' + 'a'.repeat(64),
      '    outboundToken: ' + 'B'.repeat(43),
      '    create:',
      '      freshOnly: true',
    ].join('\n'))
    const view = a.listPairs().find(pair => pair.deviceId === identityB.deviceId)
    expect(view?.endpoints.map(e => e.url)).toEqual(['http://192.168.1.5:3080'])
  })

  it('keeps old follow over Tailscale HTTPS working with the bearer header', async () => {
    const seen: Array<Readonly<Record<string, string>> | undefined> = []
    const client = new PeerClient({
      endpoint: 'https://host.tail.ts.net:8443',
      device: 'caller',
      outboundToken: 'old-bearer',
      webSocket: (_url, headers) => {
        seen.push(headers)
        return { send() {}, close() {}, addEventListener() {}, removeEventListener() {} }
      },
    })
    const controller = new AbortController()
    const iterator = client.followOnce({ target: { kind: 'alias', alias: 'x' as never } }, controller.signal)[Symbol.asyncIterator]()
    const pending = iterator.next()
    await new Promise(resolve => setTimeout(resolve, 20))
    controller.abort()
    await pending.catch(() => undefined)
    expect(seen[0]).toEqual({ authorization: 'Bearer old-bearer' })
  })
})

describe('finding 1: effectful calls retry only when the request provably never left', () => {
  async function closedPort(): Promise<number> {
    const server = createServer()
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const port = (server.address() as AddressInfo).port
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    return port
  }

  it('tries the next path when the first connection is refused', async () => {
    const deadPort = await closedPort()
    let secondHits = 0
    const second = createServer((_req, res) => {
      secondHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ result: { ok: true, value: { accepted: true, queued: true, mode: 'queue', hopCount: 0 } } }))
    })
    await new Promise<void>((resolve) => { second.listen(0, '127.0.0.1', () => { resolve() }) })
    const livePort = (second.address() as AddressInfo).port
    try {
      const client = new PeerClient({
        endpoint: `http://127.0.0.1:${String(deadPort)}`,
        endpoints: [`http://127.0.0.1:${String(livePort)}`],
        device: 'caller',
        peerName: 'laptop',
      })
      await expect(client.prompt({
        target: { kind: 'alias', alias: 'x' as never },
        participant: { kind: 'peer', name: 'caller' },
        requestId: 'r1' as never,
        content: [{ type: 'text', text: 'hi' }],
      })).resolves.toMatchObject({ accepted: true })
      expect(secondHits).toBe(1)
    } finally {
      await new Promise<void>((resolve) => { second.close(() => { resolve() }) })
    }
  })

  it('reports result-unknown and sends once when the server destroys the socket after receiving the request', async () => {
    let firstHits = 0
    let secondHits = 0
    const first = createServer((req) => {
      firstHits += 1
      req.socket.destroy()
    })
    const second = createServer((_req, res) => {
      secondHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ result: { ok: true, value: { accepted: true } } }))
    })
    await new Promise<void>((resolve) => { first.listen(0, '127.0.0.1', () => { resolve() }) })
    await new Promise<void>((resolve) => { second.listen(0, '127.0.0.1', () => { resolve() }) })
    const p1 = (first.address() as AddressInfo).port
    const p2 = (second.address() as AddressInfo).port
    try {
      const client = new PeerClient({
        endpoint: `http://127.0.0.1:${String(p1)}`,
        endpoints: [`http://127.0.0.1:${String(p2)}`],
        device: 'caller',
        peerName: 'laptop',
      })
      await expect(client.prompt({
        target: { kind: 'alias', alias: 'x' as never },
        participant: { kind: 'peer', name: 'caller' },
        requestId: 'r1' as never,
        content: [{ type: 'text', text: 'hi' }],
      })).rejects.toMatchObject({ code: 'peer/result-unknown' })
      expect(firstHits).toBe(1)
      expect(secondHits).toBe(0)
    } finally {
      await new Promise<void>((resolve) => { first.close(() => { resolve() }) })
      await new Promise<void>((resolve) => { second.close(() => { resolve() }) })
    }
  })

  it('reports target-unreachable when every path fails before sending', async () => {
    const p1 = await closedPort()
    const p2 = await closedPort()
    const client = new PeerClient({
      endpoint: `http://127.0.0.1:${String(p1)}`,
      endpoints: [`http://127.0.0.1:${String(p2)}`],
      device: 'caller',
      peerName: 'laptop',
    })
    await expect(client.prompt({
      target: { kind: 'alias', alias: 'x' as never },
      participant: { kind: 'peer', name: 'caller' },
      requestId: 'r1' as never,
      content: [{ type: 'text', text: 'hi' }],
    })).rejects.toMatchObject({ code: 'peer/target-unreachable' })
  })
})

describe('finding 2: live follow against 2.80', () => {
  const SEAL_KEY = 'A'.repeat(43)
  const PAIR_ID = 'pair-1'

  function sealedHandshake(capabilities: readonly string[]): Response {
    const value = {
      protocolVersion: 1, harnessVersion: '2.80', schemaDigest: 'd', hostDevice: 'host-a',
      instanceId: 'i', capabilities, pairings: [],
    }
    const envelope = seal(SEAL_KEY, JSON.stringify({ result: { ok: true, value } }), responseAad('POST', '/api/peer/handshake', PAIR_ID))
    return new Response(JSON.stringify(envelope), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  function fetchWithoutProof(onProof: () => void): (input: RequestInfo | URL) => Promise<Response> {
    return async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/api/connections/pair/ws-proof')) { onProof(); return new Response('{}', { status: 404 }) }
      return sealedHandshake([])
    }
  }

  function followClient(endpoint: string, fetchImpl: typeof fetch, seen: Array<Readonly<Record<string, string>> | undefined>): PeerClient {
    return new PeerClient({
      endpoint,
      device: 'caller',
      peerName: 'laptop',
      outboundToken: 'old-bearer',
      seal: { pairId: PAIR_ID, sealKey: SEAL_KEY },
      fetch: fetchImpl,
      webSocket: (_url, headers) => {
        seen.push(headers)
        return { send() {}, close() {}, addEventListener() {}, removeEventListener() {} }
      },
    })
  }

  async function runFollow(client: PeerClient): Promise<unknown> {
    const controller = new AbortController()
    const iterator = client.followOnce({ target: { kind: 'alias', alias: 'x' as never } }, controller.signal)[Symbol.asyncIterator]()
    const pending = iterator.next().then(() => undefined, (error: unknown) => error)
    await new Promise(resolve => setTimeout(resolve, 30))
    controller.abort()
    return await pending
  }

  it('uses the bearer header on loopback and Tailscale plain HTTP when the peer lacks ws-proof', async () => {
    for (const endpoint of ['http://127.0.0.1:3080', 'http://100.64.1.2:3080']) {
      const seen: Array<Readonly<Record<string, string>> | undefined> = []
      let proofCalls = 0
      const fetchImpl = fetchWithoutProof(() => { proofCalls += 1 })
      const client = followClient(endpoint, fetchImpl, seen)
      await runFollow(client)
      expect(proofCalls, endpoint).toBe(0)
      expect(seen[0], endpoint).toEqual({ authorization: 'Bearer old-bearer' })
    }
  })

  it('refuses plain LAN follow for a 2.80 peer without sending the bearer', async () => {
    const seen: Array<Readonly<Record<string, string>> | undefined> = []
    let proofCalls = 0
    const fetchImpl = fetchWithoutProof(() => { proofCalls += 1 })
    const client = followClient('http://192.168.1.5:3080', fetchImpl, seen)
    const failure = await runFollow(client)
    expect(failure).toMatchObject({ code: 'peer/follow-needs-update', message: 'Update laptop' })
    expect(proofCalls).toBe(0)
    expect(seen).toEqual([])
  })

  it('maps ws-proof failures to rule 7 codes', async () => {
    const cases: Array<{ status?: number; body?: unknown; network?: boolean; code: string }> = [
      { status: 401, code: 'peer/wrong-key' },
      { status: 403, body: { ok: false, code: 'peer/remote-off', device: 'laptop' }, code: 'peer/remote-off' },
      { status: 404, code: 'peer/follow-needs-update' },
      { status: 500, code: 'peer/target-error' },
      { network: true, code: 'peer/target-unreachable' },
    ]
    for (const entry of cases) {
      const seen: Array<Readonly<Record<string, string>> | undefined> = []
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.endsWith('/api/connections/pair/ws-proof')) {
          if (entry.network === true) throw new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) })
          return new Response(JSON.stringify(entry.body ?? {}), { status: entry.status ?? 200, headers: { 'content-type': 'application/json' } })
        }
        return sealedHandshake(['ws-proof', 'sealed-follow'])
      })
      const client = followClient('http://192.168.1.5:3080', fetchImpl, seen)
      const failure = await runFollow(client)
      expect(failure, JSON.stringify(entry)).toMatchObject({ code: entry.code })
    }
  })

  it('advertises ws-proof in the host handshake', () => {
    expect(PEER_CAPABILITIES).toContain('ws-proof')
  })
})

describe('finding 3: candidate port is the plain listener port', () => {
  it('sends the configured plain listener port, not the first advertised HTTPS port', async () => {
    const root = scratch()
    const a = new PairStore({
      connectionsDir: join(root, 'a', 'connections'),
      identityPath: join(root, 'a', 'connections', 'identity.json'),
      pairsDir: join(root, 'a', 'connections', 'pairs'),
      endpoints: () => [
        { url: 'https://host.tail.ts.net:8443', kind: 'tailnet' },
        { url: 'http://192.168.1.5:3080', kind: 'lan' },
      ],
      port: () => 3080,
    })
    const b = storeAt(root, 'b')
    const identityB = b.identity()
    const peerId = identityB.deviceId
    await a.commitPair({
      deviceId: peerId,
      name: 'laptop',
      peerPublicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
      nonce: 'nonce-port',
      endpoints: [{ url: 'http://192.168.1.5:3080', kind: 'lan' }],
      fingerprint: 'aaaa-bbbb-cccc-dddd',
    })
    const aId = a.identity().deviceId
    const secret = a.secretFor(peerId)!
    const seen: Array<{ port?: number }> = []
    const server = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SealedEnvelope
        const inner = JSON.parse(open(secret.sealKey, envelope, requestAad('POST', '/api/connections/pair/verify', aId)).toString('utf8')) as { port?: number }
        seen.push(inner)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, deviceId: peerId }))
      })()
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const port = (server.address() as AddressInfo).port
    try {
      await a.updateEndpoints(peerId, [{ url: `http://127.0.0.1:${String(port)}`, kind: 'loopback' }], undefined, { allowLoopback: true })
      const view = a.listPairs().find(pair => pair.deviceId === peerId)!
      await new DeviceTransport({ store: a }).probe(view, aId, secret.sealKey)
      expect(seen[0]?.port).toBe(3080)
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it('sends no port when the plain listener port is unknown', async () => {
    const root = scratch()
    const a = new PairStore({
      connectionsDir: join(root, 'a', 'connections'),
      identityPath: join(root, 'a', 'connections', 'identity.json'),
      pairsDir: join(root, 'a', 'connections', 'pairs'),
      endpoints: () => [{ url: 'https://host.tail.ts.net:8443', kind: 'tailnet' }],
    })
    const b = storeAt(root, 'b')
    const identityB = b.identity()
    const peerId = identityB.deviceId
    await a.commitPair({
      deviceId: peerId,
      name: 'laptop',
      peerPublicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
      nonce: 'nonce-port2',
      endpoints: [{ url: 'http://192.168.1.5:3080', kind: 'lan' }],
      fingerprint: 'aaaa-bbbb-cccc-dddd',
    })
    const aId = a.identity().deviceId
    const secret = a.secretFor(peerId)!
    const seen: Array<{ port?: number }> = []
    const server = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SealedEnvelope
        const inner = JSON.parse(open(secret.sealKey, envelope, requestAad('POST', '/api/connections/pair/verify', aId)).toString('utf8')) as { port?: number }
        seen.push(inner)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, deviceId: peerId }))
      })()
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const port = (server.address() as AddressInfo).port
    try {
      await a.updateEndpoints(peerId, [{ url: `http://127.0.0.1:${String(port)}`, kind: 'loopback' }], undefined, { allowLoopback: true })
      const view = a.listPairs().find(pair => pair.deviceId === peerId)!
      await new DeviceTransport({ store: a }).probe(view, aId, secret.sealKey)
      expect(seen[0]?.port).toBeUndefined()
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })
})

describe('finding 4: every caller sends and learns addresses', () => {
  it('ConnectionsService.connectPeer passes localEndpoints, localPort and onPeerEndpoints', async () => {
    const root = scratch()
    const ctx = new Context()
    ctx.provide('connections', { isRemoteEnabled: () => true } as never)
    ctx.provide('connection', {
      createPeer: () => ({ principal: { kind: 'peer-sealed', deviceId: 'sealed' }, signal: { aborted: false }, dispose: async () => undefined }),
      authentication: { register: () => async () => undefined },
      fetch: { register: () => async () => undefined },
    } as never)
    ctx.provide('connection.authentication', { register: () => async () => undefined } as never)
    ctx.provide('webServer', { protocol: 'http:', port: 3080, register: () => () => undefined } as never)
    const service = new ConnectionsService(ctx, {
      connectionsDir: join(root, 'connections'),
      identityPath: join(root, 'connections', 'identity.json'),
      pairsDir: join(root, 'connections', 'pairs'),
    })
    service.mount(ctx)
    await new Promise(resolve => setTimeout(resolve, 20))
    try {
      const b = storeAt(root, 'b')
      const identityB = b.identity()
      await service.store.commitPair({
        deviceId: identityB.deviceId,
        name: 'laptop',
        peerPublicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
        nonce: 'nonce-caller',
        endpoints: [{ url: 'http://192.168.1.5:3080', kind: 'lan' }],
        fingerprint: 'aaaa-bbbb-cccc-dddd',
      })
      const connected = await (service as unknown as {
        connectPeer(id: string): Promise<{ client: { options: {
          localEndpoints?: () => Promise<readonly { url: string }[]>
          localPort?: number
          onPeerEndpoints?: (endpoints: readonly { url: string; kind: string }[]) => Promise<void>
        } } }>
      }).connectPeer(identityB.deviceId)
      const options = connected.client.options
      expect(typeof options.localEndpoints).toBe('function')
      expect(options.localPort).toBe(3080)
      expect(typeof options.onPeerEndpoints).toBe('function')
      await options.onPeerEndpoints?.([{ url: 'http://192.168.1.77:3080', kind: 'lan' }])
      expect(service.store.listPairs().find(pair => pair.deviceId === identityB.deviceId)?.endpoints.map(e => e.url))
        .toEqual(['http://192.168.1.77:3080'])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('finding 6: removal note carries only what the revoke needs', () => {
  it('keeps the seal key and endpoints, retries the sealed revoke, and clears on acknowledgement', async () => {
    const root = scratch()
    const { a, peerId } = await paired(root)
    const secret = a.secretFor(peerId)!
    await a.removePair(peerId)
    const note = a.pendingRemovalNotes()[peerId]
    expect(note).toBeDefined()
    expect(note?.sealKey).toBe(secret.sealKey)
    expect(note?.endpoints.map(e => e.url)).toEqual(['http://192.168.1.5:3080'])
    expect(note?.expiresAt).toBeGreaterThan(Date.now())
    // The note must not authenticate any incoming call.
    expect(a.secretFor(peerId)).toBeUndefined()
    expect(a.sealKeysForOpening(peerId)).toEqual([])
    expect(a.inboundTokenHashes(peerId)).toEqual([])
    expect(a.outboundCredentials(peerId)).toEqual([])

    const senderId = a.identity().deviceId
    let revokes = 0
    const server = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SealedEnvelope
        open(secret.sealKey, envelope, requestAad('POST', '/api/connections/pair/revoke', senderId))
        revokes += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })()
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const port = (server.address() as AddressInfo).port
    try {
      // Point the note at the live server and retry.
      const invitesPath = join(root, 'a', 'connections', 'invites.json')
      const doc = JSON.parse(readFileSync(invitesPath, 'utf8')) as {
        removed: Record<string, { endpoints: Array<{ url: string; kind: string }> }>
      }
      doc.removed[peerId]!.endpoints = [{ url: `http://127.0.0.1:${String(port)}`, kind: 'loopback' }]
      writeFileSync(invitesPath, JSON.stringify(doc))
      expect(await a.retryRemovalNote(peerId)).toBe(true)
      expect(revokes).toBe(1)
      expect(a.pendingRemovalNotes()[peerId]).toBeUndefined()
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it('drops the note when the same device is paired again and prunes expired notes', async () => {
    const root = scratch()
    const { a, peerId } = await paired(root)
    await a.removePair(peerId)
    expect(a.pendingRemovalNotes()[peerId]).toBeDefined()
    const b = storeAt(root, 'b')
    const identityB = b.identity()
    await a.commitPair({
      deviceId: peerId,
      name: 'laptop',
      peerPublicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
      nonce: 'nonce-repair',
      endpoints: [{ url: 'http://192.168.1.5:3080', kind: 'lan' }],
      fingerprint: 'aaaa-bbbb-cccc-dddd',
    })
    expect(a.pendingRemovalNotes()[peerId]).toBeUndefined()

    await a.removePair(peerId)
    const invitesPath = join(root, 'a', 'connections', 'invites.json')
    const doc = JSON.parse(readFileSync(invitesPath, 'utf8')) as {
      removed: Record<string, { expiresAt: number }>
    }
    doc.removed[peerId]!.expiresAt = Date.now() - 1
    writeFileSync(invitesPath, JSON.stringify(doc))
    expect(a.pendingRemovalNotes()[peerId]).toBeUndefined()
  })
})

describe('finding 7: superseded fleet rows are backed up, never rewritten', () => {
  function setupFleet(root: string, managed: boolean): { pairingsPath: string; pairsDir: string; fleetText: string } {
    const pairingsPath = join(root, 'pairings.yaml')
    const pairsDir = join(root, 'connections', 'pairs')
    mkdirSync(pairsDir, { recursive: true })
    const fleetText = [
      ...(managed ? [] : ['# dsh-managed: false']),
      'version: 1',
      'device: this-host',
      'pairings:',
      '  - alias: fleet-laptop',
      '    peer: laptop-id',
      '    exposure: answer-only',
      '    create:',
      '      freshOnly: true',
      '    endpoint: https://fleet.example',
      '',
    ].join('\n')
    writeFileSync(pairingsPath, fleetText)
    writeFileSync(join(pairsDir, 'laptop-id.yaml'), [
      'version: 1',
      'device: this-host',
      'pairings:',
      '  - alias: laptop',
      '    peer: laptop-id',
      '    exposure: debug',
      '    pairId: laptop-id',
      '    localPairId: this-host',
      '    sealKey: ' + 'A'.repeat(43),
      '    tokenHash: sha256$' + 'a'.repeat(64),
      '    outboundToken: ' + 'B'.repeat(43),
      '    create:',
      '      freshOnly: true',
    ].join('\n'))
    return { pairingsPath, pairsDir, fleetText }
  }

  it('copies a superseded fleet row to a backup file and leaves pairings.yaml untouched', () => {
    const root = scratch()
    const { pairingsPath, pairsDir, fleetText } = setupFleet(root, true)
    const store = new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'), { pairsDir })
    const loaded = store.load()
    expect(loaded.pairings.map(p => p.alias)).toEqual(['laptop'])
    expect(readFileSync(pairingsPath, 'utf8')).toBe(fleetText)
    const backup = join(root, 'connections', 'pairs-backup', 'fleet-superseded.yaml')
    expect(existsSync(backup)).toBe(true)
    const backed = readFileSync(backup, 'utf8')
    expect(backed).toContain('fleet-laptop')
    expect(backed).toContain('https://fleet.example')
  })

  it('does not rewrite an operator-owned pairings.yaml (dsh-managed: false)', () => {
    const root = scratch()
    const { pairingsPath, pairsDir, fleetText } = setupFleet(root, false)
    const store = new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'), { pairsDir })
    store.load()
    expect(readFileSync(pairingsPath, 'utf8')).toBe(fleetText)
    expect(existsSync(join(root, 'connections', 'pairs-backup', 'fleet-superseded.yaml'))).toBe(true)
  })
})

describe('finding 8: unary plain HTTP without a seal never sends the bearer on LAN', () => {
  it('refuses a plain LAN call with a bearer and no seal', async () => {
    let fetches = 0
    const client = new PeerClient({
      endpoint: 'http://192.168.1.5:3080',
      device: 'caller',
      peerName: 'laptop',
      outboundToken: 'secret-bearer',
      fetch: async () => { fetches += 1; return new Response('{}') },
    })
    const failure = await client.state({ kind: 'alias', alias: 'x' as never }).then(() => undefined, (error: unknown) => error)
    expect((failure as { code?: string }).code).toBe('peer/unsealed-lan')
    expect((failure as Error).message).toMatch(/seal|HTTPS/u)
    expect(fetches).toBe(0)
  })

  it('keeps loopback and Tailscale plain HTTP allowed with the bearer', async () => {
    for (const endpoint of ['http://127.0.0.1:3080', 'http://100.64.1.2:3080']) {
      const headers: Array<Record<string, string>> = []
      const client = new PeerClient({
        endpoint,
        device: 'caller',
        outboundToken: 'secret-bearer',
        fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
          headers.push(Object.fromEntries(new Headers(init?.headers).entries()))
          return new Response(JSON.stringify({ result: { ok: true, value: { cursor: 1 } } }), { status: 200 })
        },
      })
      await expect(client.state({ kind: 'alias', alias: 'x' as never })).resolves.toMatchObject({ cursor: 1 })
      expect(headers[0]?.authorization, endpoint).toBe('Bearer secret-bearer')
    }
  })
})

describe('finding B: transportFailureNeverSent requires proof of the connect phase', () => {
  const err = (code: string, syscall?: string): Error =>
    Object.assign(new Error(code), { code, ...(syscall === undefined ? {} : { syscall }) })

  it.each([
    ['ECONNREFUSED', undefined, true],
    ['ENOTFOUND', undefined, true],
    ['EAI_AGAIN', undefined, true],
    ['UND_ERR_CONNECT_TIMEOUT', undefined, true],
    ['ETIMEDOUT', 'connect', true],
    ['ETIMEDOUT', 'read', false],
    ['ETIMEDOUT', 'write', false],
    ['ETIMEDOUT', undefined, false],
    ['EHOSTUNREACH', 'connect', true],
    ['EHOSTUNREACH', undefined, false],
    ['ENETUNREACH', 'connect', true],
    ['ENETUNREACH', undefined, false],
    ['EPROTO', 'connect', true],
    ['EPROTO', undefined, false],
    ['ECONNRESET', undefined, false],
    ['EPIPE', undefined, false],
    ['UND_ERR_SOCKET', undefined, false],
    ['SOMETHING_NEW', undefined, false],
  ])('%s syscall=%s -> %s', (code, syscall, expected) => {
    expect(transportFailureNeverSent(err(code, syscall))).toBe(expected)
  })

  it('requires every nested AggregateError attempt to prove it', () => {
    const aggregate = (errors: unknown[]): Error => Object.assign(new Error('fetch failed'), { errors })
    expect(transportFailureNeverSent(aggregate([err('ECONNREFUSED'), err('ECONNREFUSED')]))).toBe(true)
    expect(transportFailureNeverSent(aggregate([err('ECONNREFUSED'), err('SOMETHING_NEW')]))).toBe(false)
    expect(transportFailureNeverSent(aggregate([err('ECONNREFUSED'), err('ETIMEDOUT', 'read')]))).toBe(false)
    expect(transportFailureNeverSent(aggregate([err('ECONNREFUSED'), aggregate([err('ECONNREFUSED')])]))).toBe(true)
    expect(transportFailureNeverSent(aggregate([err('ECONNREFUSED'), aggregate([err('ECONNRESET')])]))).toBe(false)
    expect(transportFailureNeverSent(aggregate([]))).toBe(false)
  })

  it('reads the code through a cause chain', () => {
    const wrapped = new TypeError('fetch failed', { cause: err('ECONNREFUSED') })
    expect(transportFailureNeverSent(wrapped)).toBe(true)
    const ambiguous = new TypeError('fetch failed', { cause: err('ETIMEDOUT', 'read') })
    expect(transportFailureNeverSent(ambiguous)).toBe(false)
    const wrapper = Object.assign(new Error('unreachable'), { code: 'peer/target-unreachable', cause: err('ECONNREFUSED') })
    expect(transportFailureNeverSent(wrapper)).toBe(true)
    const wrapperAmbiguous = Object.assign(new Error('unreachable'), { code: 'peer/target-unreachable', cause: err('ECONNRESET') })
    expect(transportFailureNeverSent(wrapperAmbiguous)).toBe(false)
  })
})

describe('finding D: admin authorize reads the sealed pair id', () => {
  it('resolves the exact non-stick pairing and enforces debug exposure', async () => {
    const root = scratch()
    const store = storeAt(root, 'host')
    const caller = storeAt(root, 'caller')
    const callerIdentity = caller.identity()
    await store.commitPair({
      deviceId: callerIdentity.deviceId,
      name: 'caller',
      peerPublicKeys: { x25519: callerIdentity.keys.x25519Public, ed25519: callerIdentity.keys.ed25519Public },
      nonce: 'nonce-admin-sealed',
      endpoints: [{ url: 'http://192.168.1.5:3080', kind: 'lan' }],
      fingerprint: 'aaaa-bbbb-cccc-dddd',
    })
    const pairsDir = join(root, 'host', 'connections', 'pairs')
    // A stick entry with the same peer id must never be selected.
    writeFileSync(join(pairsDir, 'stick.yaml'), [
      'version: 1',
      'device: host',
      'pairings:',
      '  - alias: stick',
      `    peer: ${callerIdentity.deviceId}`,
      '    exposure: answer-only',
      '    sessionAccess: none',
      `    pairId: ${callerIdentity.deviceId}`,
      '    stick: true',
    ].join('\n'))
    const pairings = new PeerPairingsStore(join(root, 'pairings.yaml'), join(root, 'peer-state.json'), { pairsDir })
    const ctx = new Context()
    const admin = new PeerAdminService(ctx, { pairings, home: root })
    const symbol = Symbol.for('dsh.gateway.streamSealedPair')
    const storage = new AsyncLocalStorage<string | undefined>()
    ;(globalThis as Record<PropertyKey, unknown>)[symbol] = storage
    try {
      await storage.run(callerIdentity.deviceId, async () => {
        const { pairing } = authenticateExecCaller(pairings)
        expect(pairing.alias).toBe('caller')
        expect(pairing.stick).toBeUndefined()
        expect(admin.info({ alias: 'caller' }).ok).toBe(true)
      })
      // Answer-only exposure is refused by PeerAdminService itself.
      const pairPath = join(pairsDir, `${callerIdentity.deviceId}.yaml`)
      const doc = parseYaml(readFileSync(pairPath, 'utf8')) as { pairings: Array<Record<string, unknown>> }
      doc.pairings[0]!.exposure = 'answer-only'
      writeFileSync(pairPath, stringifyYaml(doc))
      pairings.reload()
      await storage.run(callerIdentity.deviceId, async () => {
        expect(() => admin.info({ alias: 'caller' })).toThrow(/full-control/u)
      })
    } finally {
      Reflect.deleteProperty(globalThis, symbol)
      await ctx.fiber.dispose()
    }
  })
})

describe('finding E: removal retry records nothing and cannot revoke a new pairing', () => {
  it('does not recreate meta, emit pair events, or list the removed device after a successful retry', async () => {
    const root = scratch()
    const { a, peerId } = await paired(root)
    const secret = a.secretFor(peerId)!
    await a.removePair(peerId)
    const events: Array<{ type: string; deviceId?: string }> = []
    a.onEvent((event) => { events.push({ type: event.type, ...(event.deviceId === undefined ? {} : { deviceId: event.deviceId }) }) })
    const senderId = a.identity().deviceId
    const server = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SealedEnvelope
        open(secret.sealKey, envelope, requestAad('POST', '/api/connections/pair/revoke', senderId))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, endpoints: [{ url: 'http://192.168.1.99:3080', kind: 'lan' }] }))
      })()
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const port = (server.address() as AddressInfo).port
    try {
      const invitesPath = join(root, 'a', 'connections', 'invites.json')
      const doc = JSON.parse(readFileSync(invitesPath, 'utf8')) as {
        removed: Record<string, { endpoints: Array<{ url: string; kind: string }> }>
      }
      doc.removed[peerId]!.endpoints = [{ url: `http://127.0.0.1:${String(port)}`, kind: 'loopback' }]
      writeFileSync(invitesPath, JSON.stringify(doc))
      expect(await a.retryRemovalNote(peerId)).toBe(true)
      await a.flushMetaNow()
      const after = JSON.parse(readFileSync(invitesPath, 'utf8')) as {
        meta: Record<string, unknown>
        removed?: Record<string, unknown>
      }
      expect(after.meta[peerId]).toBeUndefined()
      expect(after.removed?.[peerId]).toBeUndefined()
      expect(a.listPairs().some(pair => pair.deviceId === peerId)).toBe(false)
      expect(events.filter(event => event.deviceId === peerId)).toEqual([])
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it('drops the note after the fixed maximum age while the peer stays offline', async () => {
    const root = scratch()
    let now = 1_000_000
    const a = new PairStore({
      connectionsDir: join(root, 'a', 'connections'),
      identityPath: join(root, 'a', 'connections', 'identity.json'),
      pairsDir: join(root, 'a', 'connections', 'pairs'),
      now: () => now,
    })
    const b = storeAt(root, 'b')
    const identityB = b.identity()
    await a.commitPair({
      deviceId: identityB.deviceId,
      name: 'laptop',
      peerPublicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
      nonce: 'nonce-expire',
      endpoints: [{ url: 'http://192.168.1.5:3080', kind: 'lan' }],
      fingerprint: 'aaaa-bbbb-cccc-dddd',
    })
    await a.removePair(identityB.deviceId)
    expect(a.pendingRemovalNotes()[identityB.deviceId]).toBeDefined()
    now += 7 * 24 * 60 * 60 * 1000 + 1
    expect(a.pendingRemovalNotes()[identityB.deviceId]).toBeUndefined()
    expect(await a.retryRemovalNote(identityB.deviceId)).toBe(false)
  })

  it('refuses an old-key revoke after the other side re-paired, including during re-key grace', async () => {
    const root = scratch()
    const { a, peerId } = await paired(root)
    const oldSecret = a.secretFor(peerId)!
    await a.removePair(peerId)
    // B re-paired with A: new key K2, plus a grace key K3 from a later re-key.
    const b = storeAt(root, 'b')
    const identityB = b.identity()
    const newKey = 'C'.repeat(43)
    const graceKey = 'D'.repeat(43)
    const pairsDirB = join(root, 'b', 'connections', 'pairs')
    mkdirSync(pairsDirB, { recursive: true })
    writeFileSync(join(pairsDirB, `${a.identity().deviceId}.yaml`), [
      'version: 1',
      'device: b',
      'pairings:',
      '  - alias: a',
      `    peer: ${a.identity().deviceId}`,
      '    exposure: debug',
      `    pairId: ${a.identity().deviceId}`,
      `    localPairId: ${identityB.deviceId}`,
      `    sealKey: ${newKey}`,
      `    previousSealKey: ${graceKey}`,
      `    previousTokenHash: sha256$${'a'.repeat(64)}`,
      `    previousOutboundToken: ${'E'.repeat(43)}`,
      `    previousExpiresAt: ${Date.now() + 60_000}`,
      '    tokenHash: sha256$' + 'b'.repeat(64),
      `    outboundToken: ${'F'.repeat(43)}`,
      '    create:',
      '      freshOnly: true',
    ].join('\n'))
    const ctx = new Context()
    const routes: Array<{ path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }> = []
    ctx.provide('connections', { isRemoteEnabled: () => true } as never)
    ctx.provide('connection', {
      createPeer: () => ({ principal: { kind: 'peer-sealed', deviceId: 'sealed' }, signal: { aborted: false }, dispose: async () => undefined }),
      authentication: { register: () => async () => undefined },
      fetch: { register: () => async () => undefined },
    } as never)
    ctx.provide('connection.authentication', { register: () => async () => undefined } as never)
    ctx.provide('webServer', {
      register: (route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) => {
        routes.push(route)
        return () => undefined
      },
    } as never)
    const serviceB = new ConnectionsService(ctx, {
      connectionsDir: join(root, 'b', 'connections'),
      identityPath: join(root, 'b', 'connections', 'identity.json'),
      pairsDir: pairsDirB,
    })
    serviceB.mount(ctx)
    await new Promise(resolve => setTimeout(resolve, 20))
    const server = createServer((req, res) => { void routes[0]?.handler(req, res) })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const port = (server.address() as AddressInfo).port
    try {
      const invitesPath = join(root, 'a', 'connections', 'invites.json')
      const doc = JSON.parse(readFileSync(invitesPath, 'utf8')) as {
        removed: Record<string, { endpoints: Array<{ url: string; kind: string }> }>
      }
      doc.removed[peerId]!.endpoints = [{ url: `http://127.0.0.1:${String(port)}`, kind: 'loopback' }]
      writeFileSync(invitesPath, JSON.stringify(doc))
      expect(await a.retryRemovalNote(peerId)).toBe(false)
      expect(a.pendingRemovalNotes()[peerId]).toBeDefined()
      expect(serviceB.store.listPairs().some(pair => pair.deviceId === a.identity().deviceId)).toBe(true)
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
      await ctx.fiber.dispose()
    }
    void oldSecret
  })

  it('does not let one blackholed endpoint starve the sealed revoke on a working path', async () => {
    const root = scratch()
    const { a, peerId } = await paired(root)
    const secret = a.secretFor(peerId)!
    const senderId = a.identity().deviceId
    // A stale LAN address that accepts TCP and never answers, ranked before
    // the working path (the real-device case: the Mac moved to Tailscale).
    const blackhole = createServer(() => { /* never answers */ })
    const working = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SealedEnvelope
        open(secret.sealKey, envelope, requestAad('POST', '/api/connections/pair/revoke', senderId))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })()
    })
    await new Promise<void>((resolve) => { blackhole.listen(0, '127.0.0.1', () => { resolve() }) })
    await new Promise<void>((resolve) => { working.listen(0, '127.0.0.1', () => { resolve() }) })
    const blackholePort = (blackhole.address() as AddressInfo).port
    const workingPort = (working.address() as AddressInfo).port
    try {
      const view = a.listPairs().find(pair => pair.deviceId === peerId)!
      const withEndpoints = {
        ...view,
        endpoints: [
          { url: `http://127.0.0.1:${String(blackholePort)}`, kind: 'loopback' as const },
          { url: `http://127.0.0.1:${String(workingPort)}`, kind: 'loopback' as const },
        ],
      }
      const started = Date.now()
      const ok = await a.postSealed(withEndpoints, '/api/connections/pair/revoke', senderId, secret.sealKey, {}, { timeoutMs: 2_000 })
      expect(ok).toBe(true)
      expect(Date.now() - started).toBeLessThan(2_500)
    } finally {
      await new Promise<void>((resolve) => { blackhole.close(() => { resolve() }) })
      await new Promise<void>((resolve) => { working.close(() => { resolve() }) })
    }
  })
})

describe('finding F: superseded fleet backup is cached, atomic, and failure-safe', () => {
  function setup(root: string): { pairingsPath: string; pairsDir: string; fleetText: string } {
    const pairingsPath = join(root, 'pairings.yaml')
    const pairsDir = join(root, 'connections', 'pairs')
    mkdirSync(pairsDir, { recursive: true })
    const fleetText = [
      'version: 1',
      'device: this-host',
      'pairings:',
      '  - alias: fleet-laptop',
      '    peer: laptop-id',
      '    exposure: answer-only',
      '    create:',
      '      freshOnly: true',
      '    endpoint: https://fleet.example',
      '',
    ].join('\n')
    writeFileSync(pairingsPath, fleetText)
    writeFileSync(join(pairsDir, 'laptop-id.yaml'), [
      'version: 1',
      'device: this-host',
      'pairings:',
      '  - alias: laptop',
      '    peer: laptop-id',
      '    exposure: debug',
      '    pairId: laptop-id',
      '    localPairId: this-host',
      '    sealKey: ' + 'A'.repeat(43),
      '    tokenHash: sha256$' + 'a'.repeat(64),
      '    outboundToken: ' + 'B'.repeat(43),
      '    create:',
      '      freshOnly: true',
    ].join('\n'))
    return { pairingsPath, pairsDir, fleetText }
  }

  it('writes the backup atomically with mode 0600 and does not touch it on later loads', () => {
    const root = scratch()
    const { pairingsPath, pairsDir, fleetText } = setup(root)
    const warnings: string[] = []
    const store = new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'), {
      pairsDir,
      onWarning: (message) => { warnings.push(message) },
    })
    store.load()
    const backup = join(root, 'connections', 'pairs-backup', 'fleet-superseded.yaml')
    expect(existsSync(backup)).toBe(true)
    expect(statSync(backup).mode & 0o777).toBe(0o600)
    expect(readdirSync(join(root, 'connections', 'pairs-backup')).filter(name => name.includes('.tmp'))).toEqual([])
    const before = statSync(backup).mtimeMs
    // Replace the backup with a directory and force a reload: the cached backup
    // must not be read or written again, and no warning is emitted.
    rmSync(backup)
    mkdirSync(backup)
    writeFileSync(pairingsPath, `${fleetText}\n`)
    const loaded = store.load()
    expect(loaded.pairings.map(p => p.alias)).toEqual(['laptop'])
    expect(warnings.filter(message => message.includes('back up superseded'))).toEqual([])
    expect(statSync(backup).isDirectory()).toBe(true)
    void before
  })

  it('keeps loading and authenticating when the backup cannot be written', () => {
    const root = scratch()
    const { pairingsPath, pairsDir } = setup(root)
    mkdirSync(join(root, 'connections', 'pairs-backup'), { recursive: true })
    mkdirSync(join(root, 'connections', 'pairs-backup', 'fleet-superseded.yaml'))
    const warnings: string[] = []
    const store = new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'), {
      pairsDir,
      onWarning: (message) => { warnings.push(message) },
    })
    const loaded = store.load()
    expect(loaded.pairings.map(p => p.alias)).toEqual(['laptop'])
    expect(warnings.some(message => message.includes('back up superseded'))).toBe(true)
  })
})
