/**
 * A stick holds no inbound credential on the owner device. Every direct HTTP
 * attempt with every token it has is refused: sealed `/api/peer/*`, the
 * `/api/connections/pair/*` control routes, and the pairing store auth.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ConnectionsService } from '@deepseek-ai/dsh-api-peer'
import { PeerPairingsStore } from '@deepseek-ai/dsh-api-peer/src/pairings.ts'
import { authenticateExecCaller } from '@deepseek-ai/dsh-api-peer/src/remote-exec/auth.ts'
import { withPeerAuth } from '@deepseek-ai/dsh-api-peer'
import { ReplayWindow } from '@deepseek-ai/dsh-api-peer'
import { prepareSealedRequest } from '@deepseek-ai/dsh-api-peer/src/connections/transport.ts'
import {
  TestScope,
  makeIdentity,
  makeOwner,
  startRelay,
  stickCardOf,
  waitForRelayReady,
} from './helpers.ts'

const scopes: TestScope[] = []
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.close(() => { resolve() }) })))
  for (const scope of scopes.splice(0)) await scope.close()
})

function scope(): TestScope {
  const created = new TestScope()
  scopes.push(created)
  return created
}

async function setup(s: TestScope) {
  const relay = await startRelay(join(s.dir, 'relay.json'))
  s.onCleanup(() => relay.close())
  const owner = makeOwner(s, relay.url)
  const ownerIdentity = owner.pairStore.identity()
  relay.server.addOwner({
    deviceId: ownerIdentity.deviceId,
    name: ownerIdentity.name,
    ed25519Public: ownerIdentity.keys.ed25519Public,
  })
  owner.owner.start()
  await waitForRelayReady(owner.owner)
  const stickIdentity = makeIdentity('stick')
  const registered = await owner.owner.registerStick(stickCardOf(stickIdentity), { mode: 'ticket' })
  return { relay, owner, stickIdentity, invite: registered.invite ?? '' }
}

function fakeRequest(url: string, headers: Record<string, string>, body = '{}'): IncomingMessage {
  return {
    url,
    method: 'POST',
    headers: { host: '192.168.1.5:3000', ...headers },
    socket: { remoteAddress: '192.168.1.9' },
    [Symbol.asyncIterator]: async function* () { yield Buffer.from(body) },
  } as never
}

function fakeResponse(): ServerResponse {
  const captured = {
    status: undefined as number | undefined,
    body: undefined as string | undefined,
    destroyed: false,
    writeHead(status: number) { captured.status = status; return captured },
    end(body?: string) { captured.body = body },
  }
  return captured as never
}

describe('stick direct HTTP attempts are refused', () => {
  it('refuses every bearer token at the pairing store and remote-exec auth', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const pairings = new PeerPairingsStore(join(s.dir, 'pairings.yaml'), join(s.dir, 'peer-state.json'), {
      pairsDir: join(owner.pairStore.connectionsDir, 'pairs'),
    })
    const loaded = pairings.load()
    const stickEntry = loaded.pairings.find(entry => entry.peer === stickIdentity.deviceId)
    expect(stickEntry?.stick).toBe(true)
    expect(stickEntry?.tokenHash).toBeUndefined()
    expect(stickEntry?.insecure).toBeUndefined()
    const tokens = [
      stickIdentity.deviceId,
      stickIdentity.keys.ed25519Public,
      stickIdentity.keys.x25519Public,
      invite,
      'anything',
    ]
    for (const token of tokens) {
      expect(() => withPeerAuth(`Bearer ${token}`, () => authenticateExecCaller(pairings))).toThrow()
    }
    expect(() => withPeerAuth(undefined, () => authenticateExecCaller(pairings))).toThrow()
  })

  it('refuses sealed /api/peer requests from the stick pair id', async () => {
    const s = scope()
    const { owner, stickIdentity } = await setup(s)
    const req = fakeRequest('/api/peer/state', {
      'x-enpoi-pair-sealed': '1',
      'x-enpoi-pair-id': stickIdentity.deviceId,
    })
    const res = fakeResponse()
    await expect(prepareSealedRequest(req, res, owner.pairStore, new ReplayWindow()))
      .rejects.toThrow(/unknown pair/u)
  })

  it('refuses every /api/connections/pair control route for the stick pair id', async () => {
    const s = scope()
    const { owner, stickIdentity } = await setup(s)
    const ctx = new Context()
    ctx.provide('connections', { isRemoteEnabled: () => true } as never)
    const service = new ConnectionsService(ctx, {
      connectionsDir: owner.pairStore.connectionsDir,
      identityPath: owner.pairStore.identityPath,
      pairsDir: owner.pairStore.pairsDir,
    })
    let handler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined
    ctx.provide('webServer', {
      register: (route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) => {
        if (route.path === '/api/connections/pair') handler = route.handler
        return () => {}
      },
    } as never)
    service.mount(ctx)
    const server = createServer((req, res) => { void handler?.(req, res) })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const base = `http://127.0.0.1:${String(port)}`
    try {
      for (const suffix of ['/verify', '/revoke', '/update', '/rekey', '/sync-setup']) {
        const response = await fetch(`${base}/api/connections/pair${suffix}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-enpoi-pair-id': stickIdentity.deviceId,
            'x-enpoi-pair-sealed': '1',
          },
          body: JSON.stringify({ v: 1, nonce: 'A'.repeat(16), ts: Date.now(), ciphertext: 'A'.repeat(32) }),
        })
        expect(response.status, suffix).toBe(401)
      }
      const join = await fetch(`${base}/api/connections/pair/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: 'request-12345678',
          pollToken: 'poll-token-1234567890',
          inviteNonce: 'unknown-nonce',
          deviceId: stickIdentity.deviceId,
          deviceName: 'stick',
          fingerprint: 'aaaa',
          publicKeys: { x25519: stickIdentity.keys.x25519Public, ed25519: stickIdentity.keys.ed25519Public },
          endpoints: [],
          proof: { nonce: 'proof', signature: 'A'.repeat(86) },
        }),
      })
      expect(join.status).toBe(400)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('refuses the sealed /api/peer middleware for the stick pair id', async () => {
    const s = scope()
    const { owner, stickIdentity } = await setup(s)
    const ctx = new Context()
    ctx.provide('connections', { isRemoteEnabled: () => true } as never)
    const service = new ConnectionsService(ctx, {
      connectionsDir: owner.pairStore.connectionsDir,
      identityPath: owner.pairStore.identityPath,
      pairsDir: owner.pairStore.pairsDir,
    })
    service.mount(ctx)
    try {
      const req = fakeRequest('/api/peer/state', {
        'x-enpoi-pair-sealed': '1',
        'x-enpoi-pair-id': stickIdentity.deviceId,
      })
      const captured = {
        status: undefined as number | undefined,
        body: undefined as string | undefined,
        destroyed: false,
        writeHead(status: number) { captured.status = status; return captured },
        end(body?: string) { captured.body = body },
      }
      let nextCalls = 0
      await ctx.waterfall(
        ctx,
        'connection/request' as never,
        req,
        captured as never,
        (async () => { nextCalls += 1 }) as never,
      )
      expect(captured.status).toBe(401)
      expect(nextCalls).toBe(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
