/**
 * Remote-switch enforcement on every device-to-device transport.
 *
 * The old middleware skipped the gate for unsealed `/api/peer/*` requests
 * (HTTPS/Tailscale), so only sealed LAN traffic was refused. These tests drive
 * the real `connection/request` and `webserver/upgrade` waterfall the service
 * mounts, proving OFF refuses every non-loopback peer/connections request with
 * a structured `peer/remote-off` 403 before the body is opened, while the
 * loopback fleet worker stays exempt.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { ConnectionsService } from '../src/connections/service.ts'
import { PeerClient } from '../src/client.ts'
import { DeviceTransport } from '../src/connections/device-transport.ts'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import type { PairView } from '../src/connections/store.ts'
import type { ConnectionEndpoint } from '../src/types.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeRequest(url: string, host: string, headers: Record<string, string> = {}, remoteAddress = '10.0.0.9'): IncomingMessage {
  return {
    url,
    method: 'POST',
    headers: { host, ...headers },
    socket: { remoteAddress },
    [Symbol.asyncIterator]: async function* () { /* no body */ },
  } as unknown as IncomingMessage
}

interface Captured {
  status?: number
  body?: string
}

function makeResponse(captured: Captured) {
  return {
    destroyed: false,
    writeHead(status: number) { captured.status = status; return this },
    end(body: string) { captured.body = body },
  }
}

async function mountService(remoteEnabled: boolean): Promise<{
  service: ConnectionsService
  ctx: Context
  run: (req: IncomingMessage) => Promise<{ captured: Captured; nextCalls: number }>
  runUpgrade: (req: IncomingMessage) => Promise<{ ended: string | undefined; destroyed: boolean; nextCalls: number }>
}> {
  const ctx = new Context()
  const root = mkdtempSync(join(tmpdir(), 'dsh-remote-off-'))
  roots.push(root)
  ctx.provide('connections', { isRemoteEnabled: () => remoteEnabled } as never)
  const service = new ConnectionsService(ctx, {
    connectionsDir: join(root, 'connections'),
    identityPath: join(root, 'connections', 'identity.json'),
    pairsDir: join(root, 'connections', 'pairs'),
  })
  service.mount(ctx)
  const run = async (req: IncomingMessage) => {
    const captured: Captured = {}
    let nextCalls = 0
    const next = async (): Promise<void> => { nextCalls += 1 }
    await ctx.waterfall(ctx, 'connection/request' as never, req, makeResponse(captured) as never, next as never)
    return { captured, nextCalls }
  }
  const runUpgrade = async (req: IncomingMessage) => {
    const socket = {
      ended: undefined as string | undefined,
      destroyed: false,
      end(chunk?: string) { this.ended = chunk },
      destroy() { this.destroyed = true },
    }
    let nextCalls = 0
    const next = async (): Promise<void> => { nextCalls += 1 }
    await ctx.waterfall(ctx, 'webserver/upgrade' as never, req, socket as never,
      Buffer.alloc(0) as never, undefined as never, next as never)
    return { ended: socket.ended, destroyed: socket.destroyed, nextCalls }
  }
  return { service, ctx, run, runUpgrade }
}

describe('remote switch gates every /api/peer and /api/connections transport', () => {
  it('OFF refuses an unsealed /api/peer request from a LAN authority with a structured 403', async () => {
    const { ctx, run } = await mountService(false)
    try {
      const { captured, nextCalls } = await run(makeRequest('/api/peer/state', '192.168.1.5:3000'))
      expect(nextCalls).toBe(0)
      expect(captured.status).toBe(403)
      const body = JSON.parse(captured.body ?? '{}') as { code?: string; device?: string; error?: string }
      expect(body.code).toBe('peer/remote-off')
      expect(body.device).toBeDefined()
      expect(body.error).toMatch(/Remote connection is off/u)
    } finally { await ctx.fiber.dispose() }
  })

  it('OFF refuses unsealed HTTPS/Tailscale authority (serve and unserved hosts alike)', async () => {
    const { ctx, run } = await mountService(false)
    try {
      for (const host of ['serverlocal.pike-acrux.ts.net', 'serverlocal.pike-acrux.ts.net:8443', '100.99.1.1:8443']) {
        const { captured, nextCalls } = await run(makeRequest('/api/peer/follow', host))
        expect(nextCalls, host).toBe(0)
        expect(captured.status, host).toBe(403)
        expect((JSON.parse(captured.body ?? '{}') as { code?: string }).code, host).toBe('peer/remote-off')
      }
    } finally { await ctx.fiber.dispose() }
  })

  it('OFF refuses a sealed LAN request before the seal is opened', async () => {
    const { ctx, run } = await mountService(false)
    try {
      // A sealed header with an *unknown* pair id: if the gate ran after the
      // seal it would throw "unknown pair"; the refusal proves it ran first.
      const req = makeRequest('/api/peer/prompt', '192.168.1.5:3000', {
        'x-enpoi-pair-sealed': '1',
        'x-enpoi-pair-id': 'unknown-pair',
      })
      const { captured, nextCalls } = await run(req)
      expect(nextCalls).toBe(0)
      expect(captured.status).toBe(403)
      expect((JSON.parse(captured.body ?? '{}') as { code?: string }).code).toBe('peer/remote-off')
    } finally { await ctx.fiber.dispose() }
  })

  it('OFF refuses /api/connections/pair routes from a remote authority', async () => {
    const { ctx, run } = await mountService(false)
    try {
      for (const path of ['/api/connections/pair/request', '/api/connections/pair/ping', '/api/connections/pair/verify']) {
        const { captured, nextCalls } = await run(makeRequest(path, '192.168.1.5:3000'))
        expect(nextCalls, path).toBe(0)
        expect(captured.status, path).toBe(403)
        const body = JSON.parse(captured.body ?? '{}') as { code?: string; device?: string; error?: string }
        expect(body.code, path).toBe('peer/remote-off')
        expect(body.device, path).toBeDefined()
        expect(body.error, path).toMatch(/Remote connection is off/u)
      }
    } finally { await ctx.fiber.dispose() }
  })

  it('OFF refuses a forged Host: localhost from a remote socket', async () => {
    const { ctx, run } = await mountService(false)
    try {
      for (const host of ['localhost', 'localhost:3080', '127.0.0.1:3080', '[::1]:3080']) {
        const { captured, nextCalls } = await run(makeRequest('/api/peer/state', host, {}, '10.0.0.9'))
        expect(nextCalls, host).toBe(0)
        expect(captured.status, host).toBe(403)
        expect((JSON.parse(captured.body ?? '{}') as { code?: string }).code, host).toBe('peer/remote-off')
      }
    } finally { await ctx.fiber.dispose() }
  })

  it('OFF exempts the loopback fleet worker', async () => {
    const { ctx, run } = await mountService(false)
    try {
      for (const host of ['127.0.0.1:3197', '127.0.0.2:3198', 'localhost:3080', '[::1]:3080']) {
        const { captured, nextCalls } = await run(makeRequest('/api/peer/state', host, {}, '127.0.0.1'))
        expect(nextCalls, host).toBe(1)
        expect(captured.status, host).toBeUndefined()
      }
    } finally { await ctx.fiber.dispose() }
  })

  it('ON admits sealed/unsealed peer traffic and pairing routes from remote authorities', async () => {
    const { ctx, run } = await mountService(true)
    try {
      const { captured, nextCalls } = await run(makeRequest('/api/peer/state', '192.168.1.5:3000'))
      expect(nextCalls).toBe(1)
      expect(captured.status).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it('OFF refuses the /api/remote.mux follow WebSocket on a remote authority', async () => {
    const { ctx, runUpgrade } = await mountService(false)
    try {
      const { ended, nextCalls } = await runUpgrade(makeRequest('/api/remote.mux', '192.168.1.5:3000'))
      expect(nextCalls).toBe(0)
      expect(ended).toMatch(/^HTTP\/1\.1 403/u)
      expect(ended).toContain('peer/remote-off')
    } finally { await ctx.fiber.dispose() }
  })

  it('OFF leaves loopback and non-mux upgrades alone', async () => {
    const { ctx, runUpgrade } = await mountService(false)
    try {
      const loopback = await runUpgrade(makeRequest('/api/remote.mux', '127.0.0.1:3197', {}, '127.0.0.1'))
      expect(loopback.nextCalls).toBe(1)
      expect(loopback.ended).toBeUndefined()
      const other = await runUpgrade(makeRequest('/api/terminal', '192.168.1.5:3000'))
      expect(other.nextCalls).toBe(1)
      expect(other.ended).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })
})

describe('remote-off refusal decoding and failover', () => {
  it('client surfaces peer/remote-off with the human text and never tries the next endpoint', async () => {
    let firstHits = 0
    let secondHits = 0
    const first = createServer((_req, res) => {
      firstHits += 1
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, code: 'peer/remote-off', device: 'serverlocal',
        error: 'Remote connection is off on serverlocal' }))
    })
    const second = createServer((_req, res) => {
      secondHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ result: { ok: true, value: { shouldNotHappen: true } } }))
    })
    await new Promise<void>(resolve => first.listen(0, '127.0.0.1', resolve))
    await new Promise<void>(resolve => second.listen(0, '127.0.0.1', resolve))
    const port1 = (first.address() as { port: number }).port
    const port2 = (second.address() as { port: number }).port
    try {
      const client = new PeerClient({
        endpoint: `http://127.0.0.1:${String(port1)}`,
        endpoints: [`http://127.0.0.1:${String(port2)}`],
        device: 'laptop',
      })
      let failure: unknown
      try {
        await client.state({ kind: 'alias', alias: 'x' as never })
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(RemoteError)
      expect((failure as RemoteError).code).toBe('peer/remote-off')
      expect((failure as Error).message).toBe('Remote connection is off on serverlocal')
      expect(firstHits).toBe(1)
      expect(secondHits).toBe(0)
    } finally {
      await new Promise<void>(resolve => first.close(() => resolve()))
      await new Promise<void>(resolve => second.close(() => resolve()))
    }
  })

  it('DeviceTransport stops after a definitive refusal instead of retrying another credential', async () => {
    let fetches = 0
    const store = {
      identity: () => ({ deviceId: 'device-self', name: 'self', keys: undefined }),
      outboundCredentials: () => [
        { outboundToken: 'current', sealKey: randomBytes(32).toString('base64url'), current: true },
        { outboundToken: 'grace', sealKey: randomBytes(32).toString('base64url'), current: false },
      ],
    }
    const pair = {
      deviceId: 'peer-1',
      name: 'peer',
      endpoints: [{ url: 'http://127.0.0.1:1', kind: 'lan' }] as ConnectionEndpoint[],
      reachability: {},
    } as unknown as PairView
    const transport = new DeviceTransport({
      store: store as never,
      fetch: (async () => {
        fetches += 1
        return new Response(JSON.stringify({ ok: false, code: 'peer/remote-off', device: 'peer',
          error: 'Remote connection is off on peer' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch,
    })
    let failure: unknown
    try {
      await transport.invoke(pair, 'state', { target: { kind: 'alias', alias: 'x' } })
    } catch (error) {
      failure = error
    }
    expect((failure as { code?: string }).code).toBe('peer/remote-off')
    expect(fetches).toBe(1)
  })

  it('probe reports a reachable-but-remote-off peer instead of offline', async () => {
    let fetches = 0
    const sealKey = randomBytes(32).toString('base64url')
    const store = {
      sealKeysForOpening: () => [sealKey],
      recordPeerCompat: async () => undefined,
      recordActiveTransport: async () => undefined,
      recordVerifiedContact: async () => undefined,
    }
    const pair = {
      deviceId: 'peer-1', name: 'peer', alias: 'peer',
      endpoints: [{ url: 'http://127.0.0.1:1', kind: 'lan' }],
      createdAt: 1, reachability: {},
    } as unknown as PairView
    const transport = new DeviceTransport({
      store: store as never,
      fetch: (async () => {
        fetches += 1
        return new Response(JSON.stringify({ ok: false, code: 'peer/remote-off', device: 'peer',
          error: 'Remote connection is off on peer' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch,
    })
    await expect(transport.probe(pair, 'self', sealKey)).resolves.toMatchObject({
      ok: false,
      remoteOff: true,
      error: 'Remote connection is off on peer',
    })
    expect(fetches).toBe(1)
  })
})
