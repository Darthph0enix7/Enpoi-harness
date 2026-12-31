/**
 * Tailnet discovery and caller verification (doc 135 A4): only same-user,
 * online, untagged, non-shared peers are offered; only a direct tailnet socket
 * verified through Tailscale auto-accepts; everything else falls back to the
 * normal pending pairing request.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { PairStore, tailnetProofData } from '../src/connections/store.ts'
import { fingerprint, signWithIdentity } from '../src/connections/crypto.ts'
import { ConnectionsService } from '../src/connections/service.ts'
import {
  TailnetDiscovery,
  isSameUserPeer,
  isTailnetAddress,
  parseTailnetStatus,
  parseTailnetWhois,
  type TailnetRunResult,
} from '../src/connections/tailnet.ts'

const roots: string[] = []
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-tailnet-'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const SELF_USER = 275400013988200
const OTHER_USER = 7677043907066651

function statusJson(peers: Record<string, unknown>[]): string {
  return JSON.stringify({
    Self: { ID: 'self-node', HostName: 'server', UserID: SELF_USER, TailscaleIPs: ['100.64.0.1'], Online: true },
    Peer: Object.fromEntries(peers.map((peer, index) => [`peer-${String(index)}`, peer])),
  })
}

function peer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ID: 'peer-node',
    HostName: 'laptop',
    DNSName: 'laptop.tail.ts.net.',
    UserID: SELF_USER,
    Online: true,
    TailscaleIPs: ['100.64.0.2'],
    ...overrides,
  }
}

function whoisJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    Node: {
      Name: 'laptop.tail.ts.net.',
      User: SELF_USER,
      Addresses: ['100.64.0.2/32'],
      ...overrides,
    },
    UserProfile: { ID: SELF_USER, LoginName: 'owner@example' },
  })
}

function storeAt(root: string, name: string): PairStore {
  return new PairStore({
    connectionsDir: join(root, name, 'connections'),
    identityPath: join(root, name, 'connections', 'identity.json'),
    pairsDir: join(root, name, 'connections', 'pairs'),
  })
}

function tailnetRequest(store: PairStore, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const identity = store.identity()
  const requestId = typeof overrides.requestId === 'string' ? overrides.requestId : 'tailnet-request-1234'
  const proofNonce = 'proof-nonce-1234'
  return {
    requestId,
    pollToken: 'poll-token-1234567890',
    deviceId: identity.deviceId,
    deviceName: identity.name,
    alias: 'server',
    fingerprint: fingerprint({ x25519: identity.keys.x25519Public, ed25519: identity.keys.ed25519Public }),
    publicKeys: { x25519: identity.keys.x25519Public, ed25519: identity.keys.ed25519Public },
    endpoints: [{ url: 'http://100.64.0.2:3080', kind: 'tailnet' }],
    proof: { nonce: proofNonce, signature: signWithIdentity(identity.keys, tailnetProofData(identity.deviceId, requestId, proofNonce)) },
    ...overrides,
  }
}

describe('tailnet status and whois parsing', () => {
  it('offers only online, same-user, untagged, non-shared peers', () => {
    const facts = parseTailnetStatus(statusJson([
      peer({ ID: 'ok', HostName: 'laptop', TailscaleIPs: ['100.64.0.2'] }),
      peer({ ID: 'offline', HostName: 'offline', Online: false, TailscaleIPs: ['100.64.0.3'] }),
      peer({ ID: 'other', HostName: 'other', UserID: OTHER_USER, TailscaleIPs: ['100.64.0.4'] }),
      peer({ ID: 'tagged', HostName: 'tagged', Tags: ['tag:server'], TailscaleIPs: ['100.64.0.5'] }),
      peer({ ID: 'shared', HostName: 'shared', ShareeNode: true, UserID: OTHER_USER, TailscaleIPs: ['100.64.0.6'] }),
      peer({ ID: 'self-node', HostName: 'server', TailscaleIPs: ['100.64.0.1'] }),
    ]))
    expect(facts).toBeDefined()
    const offered = (facts?.peers ?? []).filter(entry => isSameUserPeer(entry, facts!))
    expect(offered.map(entry => entry.hostName)).toEqual(['laptop'])
  })

  it('parses whois user, tags, addresses, and shared flag', () => {
    const whois = parseTailnetWhois(whoisJson({ Tags: ['tag:x'], Addresses: ['100.64.0.2/32'] }))
    expect(whois?.userId).toBe(String(SELF_USER))
    expect(whois?.tags).toEqual(['tag:x'])
    expect(whois?.addresses).toEqual(['100.64.0.2'])
    expect(whois?.shareeNode).toBe(false)
    expect(parseTailnetWhois(whoisJson({ ShareeNode: true }))?.shareeNode).toBe(true)
  })

  it('recognises tailnet addresses and rejects loopback/LAN', () => {
    expect(isTailnetAddress('100.64.0.2')).toBe(true)
    expect(isTailnetAddress('::ffff:100.64.0.2')).toBe(true)
    expect(isTailnetAddress('fd7a:115c:a1e0::1')).toBe(true)
    expect(isTailnetAddress('127.0.0.1')).toBe(false)
    expect(isTailnetAddress('192.168.1.5')).toBe(false)
  })
})

describe('tailnet discovery', () => {
  it('probes only same-user online peers and returns the harness identity', async () => {
    const run = async (_command: string, args: readonly string[]): Promise<TailnetRunResult> => {
      if (args[0] === 'status') {
        return {
          ok: true,
          stdout: statusJson([
            peer({ ID: 'ok', HostName: 'laptop', TailscaleIPs: ['100.64.0.2'] }),
            peer({ ID: 'other', HostName: 'other', UserID: OTHER_USER, TailscaleIPs: ['100.64.0.4'] }),
            peer({ ID: 'tagged', HostName: 'tagged', Tags: ['tag:server'], TailscaleIPs: ['100.64.0.5'] }),
          ]),
        }
      }
      return { ok: false }
    }
    const fetched: string[] = []
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      fetched.push(url)
      if (url === 'http://100.64.0.2:3080/api/connections/pair/identify') {
        return new Response(JSON.stringify({ ok: true, deviceId: 'laptop-id', deviceName: 'Laptop', fingerprint: 'fp-laptop' }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }
    const discovery = new TailnetDiscovery({ locate: () => '/usr/bin/tailscale', run, fetch: fetchImpl, now: () => 1_000 })
    const result = await discovery.discover()
    expect(result.available).toBe(true)
    expect(result.devices).toEqual([{
      name: 'Laptop', hostName: 'laptop', dnsName: 'laptop.tail.ts.net', address: '100.64.0.2', port: 3080,
      endpoint: 'http://100.64.0.2:3080', deviceId: 'laptop-id', fingerprint: 'fp-laptop',
    }])
    expect(fetched.every(url => url.startsWith('http://100.64.0.2:'))).toBe(true)
  })

  it('reports unavailable when Tailscale is missing or fails', async () => {
    const missing = new TailnetDiscovery({ locate: () => undefined })
    expect(await missing.discover()).toEqual({ available: false, devices: [] })
    const failing = new TailnetDiscovery({ locate: () => '/usr/bin/tailscale', run: async () => ({ ok: false }) })
    expect(await failing.discover()).toEqual({ available: false, devices: [] })
  })
})

describe('tailnet caller verification', () => {
  const status = statusJson([peer({ ID: 'peer-node', HostName: 'laptop', TailscaleIPs: ['100.64.0.2'] })])

  function discovery(whois: TailnetRunResult | undefined, statusResult: TailnetRunResult = { ok: true, stdout: status }): TailnetDiscovery {
    return new TailnetDiscovery({
      locate: () => '/usr/bin/tailscale',
      run: async (_command, args) => {
        if (args[0] === 'status') return statusResult
        if (args[0] === 'whois') return whois ?? { ok: false }
        return { ok: false }
      },
    })
  }

  it('never verifies loopback or LAN addresses', async () => {
    const d = discovery({ ok: true, stdout: whoisJson() })
    expect((await d.verifyCaller('127.0.0.1')).verified).toBe(false)
    expect((await d.verifyCaller('192.168.1.5')).verified).toBe(false)
    expect((await d.verifyCaller(undefined)).verified).toBe(false)
  })

  it('verifies the same user, untagged, non-shared node', async () => {
    const d = discovery({ ok: true, stdout: whoisJson() })
    expect(await d.verifyCaller('100.64.0.2')).toMatchObject({ verified: true })
  })

  it('refuses other users, tagged nodes, and shared nodes', async () => {
    expect((await discovery({ ok: true, stdout: whoisJson({ User: OTHER_USER }) }).verifyCaller('100.64.0.2')).verified).toBe(false)
    expect((await discovery({ ok: true, stdout: whoisJson({ Tags: ['tag:server'] }) }).verifyCaller('100.64.0.2')).verified).toBe(false)
    expect((await discovery({ ok: true, stdout: whoisJson({ ShareeNode: true }) }).verifyCaller('100.64.0.2')).verified).toBe(false)
  })

  it('falls back to the status peer list when whois fails, still enforcing the same rules', async () => {
    expect((await discovery({ ok: false }).verifyCaller('100.64.0.2')).verified).toBe(true)
    const otherStatus = statusJson([peer({ ID: 'peer-node', HostName: 'laptop', UserID: OTHER_USER, TailscaleIPs: ['100.64.0.2'] })])
    expect((await discovery({ ok: false }, { ok: true, stdout: otherStatus }).verifyCaller('100.64.0.2')).verified).toBe(false)
  })
})

describe('tailnet pairing store flow', () => {
  it('auto-accepts a verified caller and writes the pair on both sides', async () => {
    const root = scratch()
    const a = storeAt(root, 'a')
    const b = storeAt(root, 'b')
    const request = tailnetRequest(a)
    const result = await b.handleTailnetJoin(request, { verified: true })
    expect(result.status).toBe('accepted')
    if (result.status !== 'accepted') return
    expect(result.accepted.publicKeys).toBeDefined()
    expect(result.accepted.fingerprint).toBeDefined()
    expect(b.listPairs().some(pair => pair.deviceId === a.identity().deviceId)).toBe(true)
    // The caller commits with the accept facts and both sides derive the same secrets.
    const view = await a.commitPair({
      deviceId: result.accepted.deviceId,
      name: result.accepted.deviceName,
      peerPublicKeys: result.accepted.publicKeys!,
      nonce: result.accepted.nonce,
      endpoints: result.accepted.endpoints,
      fingerprint: result.accepted.fingerprint!,
      ...(result.accepted.alias === undefined ? {} : { remoteAlias: result.accepted.alias }),
    })
    expect(view.deviceId).toBe(b.identity().deviceId)
    expect(a.secretFor(b.identity().deviceId)?.sealKey).toBe(b.secretFor(a.identity().deviceId)?.sealKey)
  })

  it('queues a normal pending request when the caller is not verified', async () => {
    const root = scratch()
    const a = storeAt(root, 'a')
    const b = storeAt(root, 'b')
    const request = tailnetRequest(a)
    const result = await b.handleTailnetJoin(request, { verified: false })
    expect(result.status).toBe('pending')
    if (result.status !== 'pending') return
    expect(b.listPending().map(entry => entry.deviceId)).toEqual([a.identity().deviceId])
    expect(b.listPairs()).toEqual([])
    const accepted = await b.answerJoin(result.requestId, true)
    expect(accepted?.view.deviceId).toBe(a.identity().deviceId)
    const poll = await b.pollJoinRequest(result.requestId, result.pollToken)
    expect(poll.status).toBe('accepted')
    expect(poll.accepted?.publicKeys).toBeDefined()
    expect(poll.accepted?.fingerprint).toBeDefined()
  })

  it('refuses a tailnet request with a bad proof', async () => {
    const root = scratch()
    const a = storeAt(root, 'a')
    const b = storeAt(root, 'b')
    const request = tailnetRequest(a, { proof: { nonce: 'n', signature: 'bad' } })
    await expect(b.handleTailnetJoin(request, { verified: true })).rejects.toThrow(/proof/u)
  })

  it('tells the user to update a device that does not support tailnet pairing', async () => {
    const root = scratch()
    const fetch404 = (async () => new Response('{}', { status: 404 })) as typeof fetch
    const store = new PairStore({
      connectionsDir: join(root, 'a', 'connections'),
      identityPath: join(root, 'a', 'connections', 'identity.json'),
      pairsDir: join(root, 'a', 'connections', 'pairs'),
      fetch: fetch404,
    })
    await expect(store.approveTailnet('http://100.64.0.2:3080', 'Laptop')).rejects.toThrow(/update/u)
  })

  it('approveTailnet commits an accepted pair and persists a pending join', async () => {
    const root = scratch()
    const b = storeAt(root, 'b')
    const bIdentity = b.identity()
    const acceptedFetch = (async () => new Response(JSON.stringify({
      ok: true,
      value: {
        status: 'accepted',
        accepted: {
          deviceId: bIdentity.deviceId,
          deviceName: bIdentity.name,
          endpoints: [{ url: 'http://100.64.0.2:3080', kind: 'tailnet' }],
          nonce: 'nonce-tailnet',
          alias: 'server',
          publicKeys: { x25519: bIdentity.keys.x25519Public, ed25519: bIdentity.keys.ed25519Public },
          fingerprint: fingerprint({ x25519: bIdentity.keys.x25519Public, ed25519: bIdentity.keys.ed25519Public }),
        },
      },
    }), { status: 200 })) as typeof fetch
    const aAccepted = new PairStore({
      connectionsDir: join(root, 'a', 'connections'),
      identityPath: join(root, 'a', 'connections', 'identity.json'),
      pairsDir: join(root, 'a', 'connections', 'pairs'),
      fetch: acceptedFetch,
    })
    const accepted = await aAccepted.approveTailnet('http://100.64.0.2:3080', 'Laptop')
    expect(accepted.status).toBe('accepted')
    expect(accepted.view?.deviceId).toBe(bIdentity.deviceId)
    expect(aAccepted.listPairs().some(pair => pair.deviceId === bIdentity.deviceId)).toBe(true)

    const pendingFetch = (async () => new Response(JSON.stringify({
      ok: true,
      value: { status: 'pending', requestId: 'pending-request-1234', pollToken: 'poll-token-1234567890', expiresAt: Date.now() + 60_000 },
    }), { status: 200 })) as typeof fetch
    const aPending = new PairStore({
      connectionsDir: join(root, 'a2', 'connections'),
      identityPath: join(root, 'a2', 'connections', 'identity.json'),
      pairsDir: join(root, 'a2', 'connections', 'pairs'),
      fetch: pendingFetch,
    })
    const pending = await aPending.approveTailnet('http://100.64.0.2:3080', 'Laptop')
    expect(pending.status).toBe('pending')
    expect(pending.requestId).toBe('pending-request-1234')
  })
})

describe('tailnet pairing service routes', () => {
  async function serviceWith(root: string, tailnet: TailnetDiscovery): Promise<{
    service: ConnectionsService
    routes: Array<{ path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }>
    ctx: Context
  }> {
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
      connectionsDir: join(root, 'b', 'connections'),
      identityPath: join(root, 'b', 'connections', 'identity.json'),
      pairsDir: join(root, 'b', 'connections', 'pairs'),
      tailnet,
    })
    service.mount(ctx)
    await new Promise(resolve => setTimeout(resolve, 20))
    return { service, routes, ctx }
  }

  async function callRoute(
    routes: Array<{ path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }>,
    method: string,
    url: string,
    body: string | undefined,
    remoteAddress: string,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const captured = { status: 0, body: '' }
    const req = {
      method,
      url,
      headers: { 'content-type': 'application/json', ...headers },
      socket: { remoteAddress },
      [Symbol.asyncIterator]: async function* () {
        if (body !== undefined) yield Buffer.from(body)
      },
    } as unknown as IncomingMessage
    const res = {
      destroyed: false,
      writeHead(status: number) { captured.status = status; return this },
      end(value: string) { captured.body = value },
    } as unknown as ServerResponse
    await routes[0]!.handler(req, res)
    return { status: captured.status, body: JSON.parse(captured.body) as Record<string, unknown> }
  }

  it('auto-accepts a verified tailnet socket and queues a loopback or forwarded request', async () => {
    const root = scratch()
    const a = storeAt(root, 'a')
    const verified = new TailnetDiscovery({
      locate: () => '/usr/bin/tailscale',
      run: async (_command, args) => {
        if (args[0] === 'status') return { ok: true, stdout: statusJson([peer({ ID: 'peer-node', HostName: 'laptop', TailscaleIPs: ['100.64.0.2'] })]) }
        if (args[0] === 'whois') return { ok: true, stdout: whoisJson() }
        return { ok: false }
      },
    })
    const { routes, ctx } = await serviceWith(root, verified)
    try {
      const direct = await callRoute(routes, 'POST', '/api/connections/pair/tailnet', JSON.stringify(tailnetRequest(a)), '100.64.0.2')
      expect(direct.status).toBe(200)
      expect((direct.body.value as { status?: string }).status).toBe('accepted')

      const loopback = await callRoute(routes, 'POST', '/api/connections/pair/tailnet', JSON.stringify(tailnetRequest(a, { requestId: 'tailnet-request-loop' })), '127.0.0.1')
      expect(loopback.status).toBe(200)
      expect((loopback.body.value as { status?: string }).status).toBe('pending')

      const forwarded = await callRoute(routes, 'POST', '/api/connections/pair/tailnet', JSON.stringify(tailnetRequest(a, { requestId: 'tailnet-request-fwd' })), '100.64.0.2', { 'x-forwarded-for': '100.64.0.2' })
      expect(forwarded.status).toBe(200)
      expect((forwarded.body.value as { status?: string }).status).toBe('pending')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('identifies the harness without authentication and rejects non-tailnet approve endpoints', async () => {
    const root = scratch()
    const { service, routes, ctx } = await serviceWith(root, new TailnetDiscovery({ locate: () => undefined }))
    try {
      const identify = await callRoute(routes, 'GET', '/api/connections/pair/identify', undefined, '100.64.0.2')
      expect(identify.status).toBe(200)
      expect(identify.body.ok).toBe(true)
      expect(typeof identify.body.deviceId).toBe('string')
      expect(typeof identify.body.deviceName).toBe('string')
      expect(typeof identify.body.fingerprint).toBe('string')
      await expect(service.approveTailnet({ endpoint: 'http://192.168.1.5:3080' })).rejects.toThrow(/tailnet/u)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
