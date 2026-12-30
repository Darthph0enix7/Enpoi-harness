/**
 * USB stick pair entries: no inbound credential, no session or create scope,
 * and every pairing surface leaves them alone. Also covers the best-effort
 * sealed `/revoke` caller on normal pair removal.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { PeerService, PEER_PROTOCOL_VERSION, PEER_SCHEMA_DIGEST, withLocalPeer } from '../src/index.ts'
import { HARNESS_VERSION } from '../src/version.ts'
import { ConnectionsService } from '../src/connections/service.ts'
import { PairStore } from '../src/connections/store.ts'
import { ConnectionsSyncEngine } from '../src/connections/sync/engine.ts'
import { requestAad } from '../src/connections/crypto.ts'
import { generateDeviceKeys, open } from '../src/index.ts'
import { PeerPairingsStore, parsePairingsDocument } from '../src/pairings.ts'
import { authenticateExecCaller } from '../src/remote-exec/auth.ts'
import { withPeerAuth } from '../src/host.ts'

const roots: string[] = []
const servers: Server[] = []

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-stick-pair-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.close(() => { resolve() }) })))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function storeAt(root: string, name: string): PairStore {
  return new PairStore({
    connectionsDir: join(root, name, 'connections'),
    identityPath: join(root, name, 'connections', 'identity.json'),
    pairsDir: join(root, name, 'connections', 'pairs'),
  })
}

function stickYaml(extra: Record<string, unknown> = {}): string {
  const base: Record<string, unknown> = {
    alias: 'stick',
    peer: '00000000-0000-4000-8000-0000000000aa',
    exposure: 'answer-only',
    sessionAccess: 'none',
    pairId: '00000000-0000-4000-8000-0000000000aa',
    stick: true,
    ...extra,
  }
  return [
    'version: 1',
    'device: owner',
    'pairings:',
    ...Object.entries(base).map(([key, value]) => `  - ${key}: ${String(value)}`.replace(/^  - /, '  - ')),
    '',
  ].join('\n').replace(/\n  - (?!alias)/gu, '\n    ')
}

describe('stick pair parser', () => {
  it('accepts a stick entry with no inbound credential and no session scope', () => {
    const parsed = parsePairingsDocument(stickYaml(), 'stick.yaml')
    expect(parsed.pairings[0]?.stick).toBe(true)
    expect(parsed.pairings[0]?.tokenHash).toBeUndefined()
    expect(parsed.pairings[0]?.sessionAccess).toBe('none')
  })

  it('refuses credentials, create scope, and widened session access on a stick entry', () => {
    for (const extra of [
      { tokenHash: 'sha256$' + 'a'.repeat(64) },
      { inboundToken: 'secret' },
      { outboundToken: 'secret' },
      { sealKey: 'A'.repeat(43) },
      { insecure: true },
      { create: '{ freshOnly: true }' },
      { sessionId: 'session-1' },
      { sessionAccess: 'all' },
    ]) {
      expect(() => parsePairingsDocument(stickYaml(extra), 'stick.yaml'), JSON.stringify(extra)).toThrow(/stick pair/u)
    }
  })
})

describe('stick pair is left alone by pairing surfaces', () => {
  it('migrations do not rewrite a stick entry', async () => {
    const root = scratch()
    const store = storeAt(root, 'owner')
    const pairsDir = join(root, 'owner', 'connections', 'pairs')
    await store.writeStickPair({ deviceId: '00000000-0000-4000-8000-0000000000aa', name: 'Stick', fingerprint: 'aaaa' })
    const path = join(pairsDir, '00000000-0000-4000-8000-0000000000aa.yaml')
    const before = readFileSync(path, 'utf8')
    const pairings = new PeerPairingsStore(join(root, 'pairings.yaml'), join(root, 'peer-state.json'), { pairsDir })
    const loaded = pairings.load()
    expect(loaded.pairings).toHaveLength(1)
    expect(loaded.pairings[0]?.stick).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(before).not.toContain('debug:')
    expect(before).not.toContain('exposureMigrated')
  })

  it('never resolves a stick alias and refuses every inbound credential', async () => {
    const root = scratch()
    const store = storeAt(root, 'owner')
    const stickId = '00000000-0000-4000-8000-0000000000aa'
    await store.writeStickPair({ deviceId: stickId, name: 'Stick', fingerprint: 'aaaa' })
    const pairings = new PeerPairingsStore(join(root, 'pairings.yaml'), join(root, 'peer-state.json'), {
      pairsDir: join(root, 'owner', 'connections', 'pairs'),
    })
    expect(pairings.resolve({ kind: 'alias', alias: 'stick' as never })).toBeUndefined()
    expect(() => authenticateExecCaller(pairings)).toThrow()
    expect(() => withPeerAuth('Bearer anything', () => authenticateExecCaller(pairings))).toThrow()
  })

  it('store exposes no secrets and skips probe, announce, re-key, and endpoint updates', async () => {
    const root = scratch()
    const store = storeAt(root, 'owner')
    const stickId = '00000000-0000-4000-8000-0000000000aa'
    const view = await store.writeStickPair({ deviceId: stickId, name: 'Stick', fingerprint: 'aaaa' })
    expect(view.stick).toBe(true)
    expect(view.execMode).toBeUndefined()
    expect(store.listPairs()[0]?.execMode).toBeUndefined()
    expect(store.secretFor(stickId)).toBeUndefined()
    expect(store.inboundTokenHashes(stickId)).toEqual([])
    expect(store.sealKeysForOpening(stickId)).toEqual([])
    expect(store.outboundCredentials(stickId)).toEqual([])
    expect(await store.announceEndpoints(stickId)).toBe(false)
    expect(await store.applyIncomingRekey(stickId, {
      sealKey: 'A'.repeat(43), outboundToken: 'b', inboundToken: 'c',
    })).toEqual({ ack: false })
    await expect(store.rewriteSecrets(stickId, {
      sealKey: 'A'.repeat(43), outboundToken: 'b', inboundToken: 'c',
    })).rejects.toThrow(/stick pair/u)
    await expect(store.setPairExposure(stickId, 'debug')).rejects.toThrow(/stick pair/u)
    await expect(store.setPairDebug(stickId, true)).rejects.toThrow(/stick pair/u)
    const path = join(root, 'owner', 'connections', 'pairs', `${stickId}.yaml`)
    const before = readFileSync(path, 'utf8')
    await store.updateEndpoints(stickId, [{ url: 'http://127.0.0.1:1', kind: 'loopback' }])
    await store.recordRemoteAlias(stickId, 'renamed')
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('local peer calls do not treat a stick entry as a normal paired device', async () => {
    const root = scratch()
    const store = storeAt(root, 'owner')
    const stickId = '00000000-0000-4000-8000-0000000000aa'
    await store.writeStickPair({ deviceId: stickId, name: 'Stick', fingerprint: 'aaaa' })
    const ctx = new Context()
    const service = new PeerService(ctx, {
      pairingsPath: join(root, 'pairings.yaml'),
      bindingsPath: join(root, 'peer-state.json'),
      pairsDir: join(root, 'owner', 'connections', 'pairs'),
      asksPath: join(root, 'asks.json'),
      receiptsPath: join(root, 'receipts.json'),
      inputReceiptsPath: join(root, 'input-receipts.json'),
      jobBindingsPath: join(root, 'job-bindings.json'),
      exportRoot: join(root, 'exports'),
    })
    try {
      expect(() => withLocalPeer(() => service.handshake({
        protocolVersion: PEER_PROTOCOL_VERSION,
        harnessVersion: HARNESS_VERSION,
        schemaDigest: PEER_SCHEMA_DIGEST,
        device: 'local',
      }))).toThrow(/peer authentication failed/u)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('sync engine never syncs a stick pair', async () => {
    const root = scratch()
    const store = storeAt(root, 'owner')
    const stickId = '00000000-0000-4000-8000-0000000000aa'
    await store.writeStickPair({ deviceId: stickId, name: 'Stick', fingerprint: 'aaaa' })
    let fetched = 0
    const engine = new ConnectionsSyncEngine({
      connectionsDir: store.connectionsDir,
      store,
      settings: () => undefined,
      credentials: () => undefined,
      skills: { userRoot: join(root, 'skills'), agentsRoot: join(root, 'agents') },
      bundles: () => undefined,
      onProgress: () => {},
      onProvidersApplied: () => {},
      log: () => {},
      autoStart: false,
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => { fetched += 1; throw new Error('must not fetch') }
    try {
      await engine.syncAll()
      await engine.pullAll()
      await engine.pushAll()
      expect(fetched).toBe(0)
      expect(engine.status().pairs).toEqual([])
    } finally {
      globalThis.fetch = originalFetch
      engine.dispose()
    }
  })
})

describe('pair removal notifies the peer best effort', () => {
  async function pairedWithServer(root: string, handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{
    service: ConnectionsService
    ctx: Context
    peerId: string
    endpoint: string
  }> {
    const server = createServer(handler)
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const endpoint = `http://127.0.0.1:${String(port)}`
    const ctx = new Context()
    ctx.provide('connections', { isRemoteEnabled: () => true } as never)
    const service = new ConnectionsService(ctx, {
      connectionsDir: join(root, 'connections'),
      identityPath: join(root, 'connections', 'identity.json'),
      pairsDir: join(root, 'connections', 'pairs'),
    })
    const peerId = '00000000-0000-4000-8000-0000000000bb'
    await service.store.commitPair({
      deviceId: peerId,
      name: 'Peer',
      peerPublicKeys: { x25519: generateDeviceKeys().x25519Public, ed25519: generateDeviceKeys().ed25519Public },
      nonce: 'nonce-1234567890',
      endpoints: [{ url: endpoint, kind: 'loopback' }],
      fingerprint: 'bbbb',
    })
    return { service, ctx, peerId, endpoint }
  }

  it('sends a sealed /revoke to a reachable peer and removes the pair locally', async () => {
    const root = scratch()
    let received: { pairId: string; plaintext: string } | undefined
    let sealKey = ''
    const { service, ctx, peerId } = await pairedWithServer(root, (req, res) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        const pairId = typeof req.headers['x-enpoi-pair-id'] === 'string' ? req.headers['x-enpoi-pair-id'] : ''
        const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Parameters<typeof open>[1]
        const plaintext = open(sealKey, envelope, requestAad('POST', '/api/connections/pair/revoke', pairId)).toString('utf8')
        received = { pairId, plaintext }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })()
    })
    sealKey = service.store.secretFor(peerId)?.sealKey ?? ''
    try {
      const result = await service.remove({ deviceId: peerId })
      expect(result.removed).toBe(true)
      expect(service.store.listPairs().find(pair => pair.deviceId === peerId)).toBeUndefined()
      expect(received?.pairId).toBe(service.store.identity().deviceId)
      expect(received?.plaintext).toContain('"compat"')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('removes the pair locally even when the peer is offline', async () => {
    const root = scratch()
    const { service, ctx, peerId } = await pairedWithServer(root, (_req, res) => {
      res.writeHead(500)
      res.end()
    })
    try {
      const result = await service.remove({ deviceId: peerId })
      expect(result.removed).toBe(true)
      expect(service.store.listPairs().find(pair => pair.deviceId === peerId)).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('bounds the sealed control call with a timeout', async () => {
    const root = scratch()
    const store = storeAt(root, 'owner')
    const peerId = '00000000-0000-4000-8000-0000000000cc'
    const server = createServer(() => { /* never answers */ })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    await store.commitPair({
      deviceId: peerId,
      name: 'Peer',
      peerPublicKeys: { x25519: generateDeviceKeys().x25519Public, ed25519: generateDeviceKeys().ed25519Public },
      nonce: 'nonce-1234567890',
      endpoints: [{ url: `http://127.0.0.1:${String(port)}`, kind: 'loopback' }],
      fingerprint: 'cccc',
    })
    const view = store.listPairs().find(pair => pair.deviceId === peerId)
    const secret = store.secretFor(peerId)
    expect(view).toBeDefined()
    expect(secret).toBeDefined()
    const started = Date.now()
    const ok = await store.postSealed(view, '/api/connections/pair/revoke', store.identity().deviceId, secret!.sealKey, {}, { timeoutMs: 100 })
    expect(ok).toBe(false)
    expect(Date.now() - started).toBeLessThan(1500)
  })
})
