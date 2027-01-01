import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ConnectionsService } from '../src/connections/service.ts'
import {
  PairStore,
  decodeInvite,
  derivePairSecrets,
  fingerprint,
  generateDeviceKeys,
  joinProofData,
  open,
  rankEndpoints,
  ReplayWindow,
  seal,
  signWithIdentity,
  verifyPairingToken,
  verifyWithIdentity,
} from '../src/index.ts'
import { PeerPairingsStore } from '../src/pairings.ts'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

const roots: string[] = []

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-connections-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function storeAt(root: string, name: string, now?: () => number): PairStore {
  return new PairStore({
    connectionsDir: join(root, name, 'connections'),
    identityPath: join(root, name, 'connections', 'identity.json'),
    pairsDir: join(root, name, 'connections', 'pairs'),
    ...(now === undefined ? {} : { now }),
  })
}

describe('pairing crypto', () => {
  it('derives the same seal key and crossed bearer tokens on both sides', () => {
    const a = generateDeviceKeys()
    const b = generateDeviceKeys()
    const fromA = derivePairSecrets(a, { x25519: b.x25519Public, ed25519: b.ed25519Public }, 'nonce-123', 'device-a', 'device-b')
    const fromB = derivePairSecrets(b, { x25519: a.x25519Public, ed25519: a.ed25519Public }, 'nonce-123', 'device-b', 'device-a')
    expect(fromA.sealKey).toBe(fromB.sealKey)
    expect(fromA.outboundToken).toBe(fromB.inboundToken)
    expect(fromA.inboundToken).toBe(fromB.outboundToken)
    expect(fromA.outboundToken).not.toBe(fromA.inboundToken)
  })

  it('seals and opens with associated data, and rejects tampering or a different AAD', () => {
    const key = Buffer.alloc(32, 7).toString('base64url')
    const aad = 'POST /api/peer/handshake device-b'
    const envelope = seal(key, JSON.stringify({ hello: 'world' }), aad)
    expect(JSON.parse(open(key, envelope, aad).toString('utf8'))).toEqual({ hello: 'world' })
    expect(() => open(key, envelope, `${aad} res`)).toThrow()
    expect(() => open(key, { ...envelope, ciphertext: `${envelope.ciphertext.slice(0, -2)}AA` }, aad)).toThrow()
    expect(() => open(Buffer.alloc(32, 8).toString('base64url'), envelope, aad)).toThrow()
  })

  it('admits a nonce once and rejects stale or future messages', () => {
    const window = new ReplayWindow(60_000)
    const now = 1_000_000
    expect(window.accept('pair', 'n1', now, now)).toBe(true)
    expect(window.accept('pair', 'n1', now, now)).toBe(false)
    expect(window.accept('pair', 'n2', now - 61_000, now)).toBe(false)
    expect(window.accept('pair', 'n3', now + 61_000, now)).toBe(false)
    expect(window.accept('other', 'n1', now, now)).toBe(true)
  })

  it('signs and verifies the join proof with the identity Ed25519 key', () => {
    const keys = generateDeviceKeys()
    const data = joinProofData('nonce', 'device-b', 'request-1', 'proof-1')
    const signature = signWithIdentity(keys, data)
    expect(verifyWithIdentity(keys.ed25519Public, data, signature)).toBe(true)
    expect(verifyWithIdentity(keys.ed25519Public, `${data}!`, signature)).toBe(false)
  })

  it('encodes a QR-able invite payload and ranks endpoints LAN → tailnet → last known', () => {
    const keys = generateDeviceKeys()
    const token = `enpoi-pair:v1:${Buffer.from(JSON.stringify({
      v: 1, deviceId: 'device-a', deviceName: 'server', fingerprint: 'abcd-ef01-2345-6789',
      publicKeys: { x25519: keys.x25519Public, ed25519: keys.ed25519Public },
      endpoints: [{ url: 'http://192.168.1.5:3080', kind: 'lan' }],
      nonce: 'nonce-1234567890', createdAt: 1, expiresAt: 2,
    })).toString('base64url')}`
    expect(decodeInvite(token).deviceId).toBe('device-a')
    expect(rankEndpoints([
      { url: 'http://last', kind: 'last-known' },
      { url: 'http://lan', kind: 'lan' },
      { url: 'https://tail', kind: 'tailnet' },
    ]).map(endpoint => endpoint.url)).toEqual(['http://lan', 'https://tail', 'http://last'])
  })
})

describe('symmetric pair store', () => {
  it('creates identity.json with mode 0600 on first use', () => {
    const root = scratch()
    const store = storeAt(root, 'a')
    const identity = store.identity()
    expect(identity.deviceId).toMatch(/^[0-9a-f-]{36}$/u)
    expect(identity.name.length).toBeGreaterThan(0)
    expect(statSync(join(root, 'a', 'connections', 'identity.json')).mode & 0o777).toBe(0o600)
  })

  it('invite → join → accept writes symmetric entries and refuses a second join', async () => {
    const root = scratch()
    const a = storeAt(root, 'a')
    const b = storeAt(root, 'b')
    const invite = await a.createInvite([{ url: 'http://127.0.0.1:3194', kind: 'loopback' }])
    const decoded = decodeInvite(invite.token)
    expect(decoded.nonce).toBe(invite.nonce)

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
      endpoints: [{ url: 'http://127.0.0.1:3195', kind: 'loopback' }],
      proof: {
        nonce: proofNonce,
        signature: signWithIdentity(identityB.keys, joinProofData(invite.nonce, identityB.deviceId, requestId, proofNonce)),
      },
    }
    const acceptedWait = await a.handleJoin(body)
    expect(acceptedWait.requestId).toBe(requestId)
    expect(a.listPending()).toHaveLength(1)
    // Retrying the same device's join is idempotent: it reuses the pending
    // request instead of failing (the 2.4 join lost its request on failover).
    const retried = await a.handleJoin(body)
    expect(retried.requestId).toBe(requestId)
    expect(a.listPending()).toHaveLength(1)

    const accepted = await a.answerJoin(requestId, true)
    expect(accepted?.deviceId).toBe(identityB.deviceId)
    expect((await a.pollJoinRequest(requestId, pollToken)).status).toBe('accepted')
    expect(a.listPairs()).toHaveLength(1)
    expect(statSync(join(root, 'a', 'connections', 'pairs', `${identityB.deviceId}.yaml`)).mode & 0o777).toBe(0o600)

    // B mirrors the accept response and derives the crossed tokens.
    const identityA = a.identity()
    const acceptedPayload = (await a.pollJoinRequest(requestId, pollToken)).accepted!
    const viewB = await b.commitPair({
      deviceId: identityA.deviceId,
      name: identityA.name,
      peerPublicKeys: { x25519: identityA.keys.x25519Public, ed25519: identityA.keys.ed25519Public },
      nonce: acceptedPayload.nonce,
      endpoints: acceptedPayload.endpoints,
      fingerprint: fingerprint({ x25519: identityA.keys.x25519Public, ed25519: identityA.keys.ed25519Public }),
    })
    expect(viewB.deviceId).toBe(identityA.deviceId)
    const entryA = a.secretFor(identityB.deviceId)!
    const entryB = b.secretFor(identityA.deviceId)!
    expect(entryA.sealKey).toBe(entryB.sealKey)
    expect(verifyPairingToken(entryA.outboundToken, entryB.tokenHash)).toBe(true)
    expect(verifyPairingToken(entryB.outboundToken, entryA.tokenHash)).toBe(true)
  })

  it('ignores pair entries after the local identity keys are reset', async () => {
    const root = scratch()
    const a = storeAt(root, 'a')
    const b = storeAt(root, 'b')
    const identityA = a.identity()
    const identityB = b.identity()
    const nonce = 'nonce-reset-1234567890'
    await a.commitPair({
      deviceId: identityB.deviceId,
      name: identityB.name,
      peerPublicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
      nonce,
      endpoints: [],
      fingerprint: 'fp',
    })
    await b.commitPair({
      deviceId: identityA.deviceId,
      name: identityA.name,
      peerPublicKeys: { x25519: identityA.keys.x25519Public, ed25519: identityA.keys.ed25519Public },
      nonce,
      endpoints: [],
      fingerprint: 'fp',
    })
    expect(a.listPairs()).toHaveLength(1)
    expect(b.listPairs()).toHaveLength(1)
    expect(b.secretFor(identityA.deviceId)).toBeDefined()

    // Reset B's identity keys: the old pair file still names the old local id.
    rmSync(join(root, 'b', 'connections', 'identity.json'))
    const resetB = b.identity()
    expect(resetB.deviceId).not.toBe(identityB.deviceId)
    expect(b.listPairs()).toHaveLength(0)
    expect(b.secretFor(identityA.deviceId)).toBeUndefined()
    const peerStore = new PeerPairingsStore(
      join(root, 'b', 'connections', 'pairings.yaml'),
      join(root, 'b', 'connections', 'peer-state.json'),
      { pairsDir: join(root, 'b', 'connections', 'pairs') },
    )
    expect(peerStore.load().pairings).toHaveLength(0)
  })

  it('shares one persisted pending store across plugin instances and a restart', async () => {
    const root = scratch()
    const paths = {
      connectionsDir: join(root, 'a', 'connections'),
      identityPath: join(root, 'a', 'connections', 'identity.json'),
      pairsDir: join(root, 'a', 'connections', 'pairs'),
    }
    // Two `enpoi-connections` mounts (the same Host can compose the plugin
    // more than once) and a restarted process all point at the same store.
    const first = new PairStore(paths)
    const second = new PairStore(paths)
    const restarted = new PairStore(paths)
    const b = storeAt(root, 'b')
    const invite = await first.createInvite([{ url: 'http://127.0.0.1:3194', kind: 'loopback' }])
    const identityB = b.identity()
    const requestId = 'request-shared'
    const pollToken = 'poll-shared-0000000000'
    const proofNonce = 'proof-shared'
    const queued = await first.handleJoin({
      requestId,
      pollToken,
      inviteNonce: invite.nonce,
      deviceId: identityB.deviceId,
      deviceName: identityB.name,
      fingerprint: fingerprint({ x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public }),
      publicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
      endpoints: [{ url: 'http://127.0.0.1:3195', kind: 'loopback' }],
      proof: {
        nonce: proofNonce,
        signature: signWithIdentity(identityB.keys, joinProofData(invite.nonce, identityB.deviceId, requestId, proofNonce)),
      },
    })
    // Reads from a different instance and from a restarted one see the join.
    expect(second.listPending().map(entry => entry.requestId)).toContain(queued.requestId)
    expect(restarted.listPending().map(entry => entry.requestId)).toContain(queued.requestId)
    // TTL is the invite's own expiry, not a shorter confirmation window.
    expect(restarted.listPending()[0]?.expiresAt).toBe(invite.expiresAt)
    // The instance that never received the join can answer it.
    const accepted = await second.answerJoin(queued.requestId, true)
    expect(accepted?.deviceId).toBe(identityB.deviceId)
    expect((await first.pollJoinRequest(queued.requestId, pollToken)).status).toBe('accepted')
    expect(first.listPairs()).toHaveLength(1)
  })

  it('denies a join without writing anything, and never accepts an unknown invite', async () => {
    const root = scratch()
    const a = storeAt(root, 'a')
    const b = storeAt(root, 'b')
    const invite = await a.createInvite([{ url: 'http://127.0.0.1:3194', kind: 'loopback' }])
    const identityB = b.identity()
    const requestId = 'request-deny'
    const proofNonce = 'proof-deny'
    await a.handleJoin({
      requestId,
      pollToken: 'poll-deny-000000000',
      inviteNonce: invite.nonce,
      deviceId: identityB.deviceId,
      deviceName: identityB.name,
      fingerprint: 'ffff-ffff-ffff-ffff',
      publicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
      endpoints: [],
      proof: {
        nonce: proofNonce,
        signature: signWithIdentity(identityB.keys, joinProofData(invite.nonce, identityB.deviceId, requestId, proofNonce)),
      },
    })
    await a.answerJoin(requestId, false)
    expect(a.listPairs()).toHaveLength(0)
    expect((await a.pollJoinRequest(requestId, 'poll-deny-000000000')).status).toBe('denied')
    await expect(a.handleJoin({ ...{}, inviteNonce: 'nope' })).rejects.toThrow()
  })

  it('expires an invite and refuses its use', async () => {
    const root = scratch()
    let now = 1_000
    const a = storeAt(root, 'a', () => now)
    const b = storeAt(root, 'b', () => now)
    const invite = await a.createInvite([{ url: 'http://127.0.0.1:3194', kind: 'loopback' }])
    now += 10 * 60 * 1000 + 1
    const identityB = b.identity()
    await expect(a.handleJoin({
      requestId: 'request-late', pollToken: 'poll-late-00000000000', inviteNonce: invite.nonce,
      deviceId: identityB.deviceId, deviceName: identityB.name, fingerprint: 'x',
      publicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
      endpoints: [],
      proof: { nonce: 'p', signature: signWithIdentity(identityB.keys, joinProofData(invite.nonce, identityB.deviceId, 'request-late', 'p')) },
    })).rejects.toThrow(/expired|used|unknown/iu)
    expect(a.listPairs()).toHaveLength(0)
  })

  it('removes a pair locally and reports it gone', async () => {
    const root = scratch()
    const a = storeAt(root, 'a')
    const b = storeAt(root, 'b')
    const identityA = a.identity()
    const identityB = b.identity()
    await a.commitPair({
      deviceId: identityB.deviceId, name: identityB.name,
      peerPublicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
      nonce: 'nonce-remove', endpoints: [{ url: 'http://127.0.0.1:3195', kind: 'loopback' }], fingerprint: 'f',
    })
    expect(a.listPairs()).toHaveLength(1)
    await a.removePair(identityB.deviceId)
    expect(a.listPairs()).toHaveLength(0)
    expect(a.secretFor(identityB.deviceId)).toBeUndefined()
    void identityA
  })
  it('marks new user pairs and lets the operator narrow access without re-upgrade', async () => {
    const root = scratch()
    const a = storeAt(root, 'a')
    const b = storeAt(root, 'b')
    const identityB = b.identity()
    await a.commitPair({
      deviceId: identityB.deviceId, name: identityB.name,
      peerPublicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
      nonce: 'nonce-access', endpoints: [{ url: 'http://127.0.0.1:3196', kind: 'loopback' }], fingerprint: 'f',
    })
    const path = join(root, 'a', 'connections', 'pairs', `${identityB.deviceId}.yaml`)
    expect(a.listPairs()[0]?.exposure).toBe('debug')
    expect(readFileSync(path, 'utf8')).toContain('exposureMigrated: 1')
    // Full control is the default; transparency is a separate opt-out.
    expect(a.listPairs()[0]?.debug).toBe(false)
    expect(readFileSync(path, 'utf8')).toContain('debug: false')
    expect(readFileSync(path, 'utf8')).toContain('debugMigrated: 1')
    const narrowed = await a.setPairExposure(identityB.deviceId, 'answer-only')
    expect(narrowed.exposure).toBe('answer-only')
    const merged = new PeerPairingsStore(join(root, 'a', 'pairings.yaml'), join(root, 'a', 'peer-state.json'), {
      pairsDir: join(root, 'a', 'connections', 'pairs'),
    })
    expect(merged.load().pairings[0]?.exposure).toBe('answer-only')
    expect(merged.load().pairings[0]?.debug).toBe(false)

    // The owner can enable transparency without changing control, and the
    // stamped migration never overwrites that later choice.
    const enabled = await a.setPairDebug(identityB.deviceId, true)
    expect(enabled.debug).toBe(true)
    expect(readFileSync(path, 'utf8')).toContain('debug: true')
    const reopened = new PeerPairingsStore(join(root, 'a', 'pairings.yaml'), join(root, 'a', 'peer-state.json'), {
      pairsDir: join(root, 'a', 'connections', 'pairs'),
    })
    expect(reopened.load().pairings[0]?.debug).toBe(true)
    expect(reopened.load().pairings[0]?.exposure).toBe('answer-only')
  })

  it('saves exec mode atomically without losing other exec keys, survives restart and re-pairing', async () => {
    const root = scratch()
    const a = storeAt(root, 'a')
    const b = storeAt(root, 'b')
    const identityB = b.identity()
    await a.commitPair({
      deviceId: identityB.deviceId, name: identityB.name,
      peerPublicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
      nonce: 'nonce-exec-mode', endpoints: [{ url: 'http://127.0.0.1:3197', kind: 'loopback' }], fingerprint: 'f',
    })
    // A user-owned debug pair with no explicit exec block shows the allow default.
    expect(a.listPairs()[0]?.execMode).toBe('allow')
    const path = join(root, 'a', 'connections', 'pairs', `${identityB.deviceId}.yaml`)
    const doc = parseYaml(readFileSync(path, 'utf8')) as { pairings: Array<Record<string, unknown>> }
    doc.pairings[0]!.exec = { workspaceRoots: [root], denyPatterns: ['rm -rf'] }
    writeFileSync(path, stringifyYaml(doc))
    const changed = await a.setPairExecMode(identityB.deviceId, 'ask')
    expect(changed.execMode).toBe('ask')
    const saved = parseYaml(readFileSync(path, 'utf8')) as { pairings: Array<{ exec?: Record<string, unknown> }> }
    expect(saved.pairings[0]?.exec).toMatchObject({ mode: 'ask', workspaceRoots: [root], denyPatterns: ['rm -rf'] })
    // Survives a fresh store (restart).
    const reopened = new PeerPairingsStore(join(root, 'a', 'pairings.yaml'), join(root, 'a', 'peer-state.json'), {
      pairsDir: join(root, 'a', 'connections', 'pairs'),
    })
    expect(reopened.load().pairings[0]?.exec?.mode).toBe('ask')
    // Re-pairing the same device carries the owner's exec block forward.
    await a.commitPair({
      deviceId: identityB.deviceId, name: identityB.name,
      peerPublicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
      nonce: 'nonce-exec-mode-2', endpoints: [{ url: 'http://127.0.0.1:3197', kind: 'loopback' }], fingerprint: 'f',
    })
    expect(a.listPairs()[0]?.execMode).toBe('ask')
    expect((await a.setPairExecMode(identityB.deviceId, 'off')).execMode).toBe('off')
  })

  it('refuses setExecMode for a paired device and allows the owner', async () => {
    const root = scratch()
    const ctx = new Context()
    try {
      const service = new ConnectionsService(ctx, {
        connectionsDir: join(root, 'connections'),
        identityPath: join(root, 'connections', 'identity.json'),
        pairsDir: join(root, 'connections', 'pairs'),
      })
      const b = storeAt(root, 'b')
      const identityB = b.identity()
      await service.store.commitPair({
        deviceId: identityB.deviceId, name: identityB.name,
        peerPublicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
        nonce: 'nonce-exec-owner', endpoints: [{ url: 'http://127.0.0.1:3198', kind: 'loopback' }], fingerprint: 'f',
      })
      Object.defineProperty(ctx, 'invocation', {
        configurable: true,
        value: { peer: { principal: { kind: 'peer-sealed', deviceId: identityB.deviceId } } },
      })
      await expect(service.setExecMode({ deviceId: identityB.deviceId, mode: 'off' }))
        .rejects.toMatchObject({ code: 'peer/forbidden', details: { reason: 'owner-only' } })
      Object.defineProperty(ctx, 'invocation', {
        configurable: true,
        value: { peer: { principal: { kind: 'owner' } } },
      })
      const result = await service.setExecMode({ deviceId: identityB.deviceId, mode: 'off' })
      expect(result.pair.execMode).toBe('off')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('PeerPairingsStore pair-directory merge', () => {
  it('loads user-owned pair entries and supersedes the same fleet peer', async () => {
    const root = scratch()
    const pairingsPath = join(root, 'pairings.yaml')
    const pairsDir = join(root, 'b', 'connections', 'pairs')
    mkdirSync(pairsDir, { recursive: true })
    writeFileSync(pairingsPath, [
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
    ].join('\n'))
    const b = storeAt(root, 'b')
    const identityB = b.identity()
    await b.commitPair({
      deviceId: identityB.deviceId, name: identityB.name,
      peerPublicKeys: { x25519: identityB.keys.x25519Public, ed25519: identityB.keys.ed25519Public },
      nonce: 'nonce-merge', endpoints: [{ url: 'http://192.168.1.5:3080', kind: 'lan' }], fingerprint: 'f',
    })
    // Rename the pair's peer id to the fleet peer so supersession is exercised.
    const file = join(pairsDir, `${identityB.deviceId}.yaml`)
    const raw = readFileSync(file, 'utf8').replace(`peer: ${identityB.deviceId}`, 'peer: laptop-id')
      .replace(`pairId: ${identityB.deviceId}`, 'pairId: laptop-id')
    writeFileSync(file, raw)

    const merged = new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'), { pairsDir })
    const loaded = merged.load()
    expect(loaded.pairings).toHaveLength(1)
    expect(loaded.pairings[0]?.peer).toBe('laptop-id')
    // Addresses live in the state file, never in the pair file.
    expect(loaded.pairings[0]?.endpoints).toBeUndefined()
    expect(loaded.pairings[0]?.sealKey).toBeDefined()
    const state = JSON.parse(readFileSync(join(root, 'b', 'connections', 'invites.json'), 'utf8')) as {
      meta: Record<string, { endpoints?: Array<{ url: string }> }>
    }
    expect(state.meta[identityB.deviceId]?.endpoints?.map(endpoint => endpoint.url)).toEqual(['http://192.168.1.5:3080'])
  })
})

describe('current endpoints', () => {
  it('rejects stale and non-harness records but keeps a live Harness that is slow or self-signed', async () => {
    const root = scratch()
    const connectionsDir = join(root, 'home', 'connections')
    const stateDir = join(root, 'home', 'state')
    mkdirSync(stateDir, { recursive: true })
    const recordPath = join(stateDir, 'web-url.json')
    const store = new PairStore({
      connectionsDir,
      identityPath: join(connectionsDir, 'identity.json'),
      pairsDir: join(connectionsDir, 'pairs'),
    })
    const previous = process.env.DSH_CONNECTIONS_ENDPOINTS
    delete process.env.DSH_CONNECTIONS_ENDPOINTS
    const server = createServer((_request, response) => { response.writeHead(303); response.end() })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    try {
      expect(await store.currentEndpoints()).toEqual([])
      for (const pid of [999999, 0, 1.5]) {
        writeFileSync(recordPath, JSON.stringify({ url: `http://127.0.0.1:${String(port)}/?token=t`, host: '127.0.0.1', port, pid, startedAt: 'x' }))
        expect(await store.currentEndpoints()).toEqual([])
      }
      writeFileSync(recordPath, JSON.stringify({ url: '', pid: process.pid, startedAt: 'x' }))
      expect(await store.currentEndpoints()).toEqual([])
      writeFileSync(recordPath, JSON.stringify({ url: `http://127.0.0.1:${String(port)}/?token=t` }))
      expect(await store.currentEndpoints()).toEqual([])

      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
      try {
        await new Promise<void>((resolve) => { child.once('spawn', () => { resolve() }) })
        // Linux can show an empty command line just after a start; an unreadable one keeps the endpoint by design.
        if (process.platform === 'linux') {
          await expect.poll(() => readFileSync(`/proc/${String(child.pid)}/cmdline`, 'utf8'), { timeout: 5_000, interval: 10 }).toContain('setInterval')
        }
        writeFileSync(recordPath, JSON.stringify({ url: `http://127.0.0.1:${String(port)}/?token=t`, host: '127.0.0.1', port, pid: child.pid, startedAt: 'x' }))
        expect(await store.currentEndpoints()).toEqual([])
      } finally {
        child.kill('SIGKILL')
      }

      writeFileSync(recordPath, JSON.stringify({ url: `http://127.0.0.1:${String(port)}/?token=t`, host: '127.0.0.1', port, pid: process.pid, startedAt: 'x' }))
      expect(await store.currentEndpoints()).toEqual([{ url: `http://127.0.0.1:${String(port)}`, kind: 'loopback' }])

      writeFileSync(recordPath, JSON.stringify({ url: `http://0.0.0.0:${String(port)}/?token=t`, host: '0.0.0.0', port, pid: process.pid, startedAt: 'x' }))
      expect(await store.currentEndpoints()).toEqual([{ url: `http://127.0.0.1:${String(port)}`, kind: 'loopback' }])

      writeFileSync(recordPath, JSON.stringify({ url: `http://[::]:${String(port)}/?token=t`, host: '::', port, pid: process.pid, startedAt: 'x' }))
      expect(await store.currentEndpoints()).toEqual([{ url: `http://[::1]:${String(port)}`, kind: 'loopback' }])
      writeFileSync(recordPath, JSON.stringify({ url: 'http://127.0.0.1:9/?token=t', host: '127.0.0.1', port: 9, pid: process.pid, startedAt: 'x' }))
      expect(await store.currentEndpoints()).toEqual([{ url: 'http://127.0.0.1:9', kind: 'loopback' }])
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
      if (previous === undefined) delete process.env.DSH_CONNECTIONS_ENDPOINTS
      else process.env.DSH_CONNECTIONS_ENDPOINTS = previous
    }
  })
  it('keeps the endpoint when the recorded Harness is slow or a self-signed HTTPS listener', async () => {
    const root = scratch()
    const connectionsDir = join(root, 'home', 'connections')
    const stateDir = join(root, 'home', 'state')
    mkdirSync(stateDir, { recursive: true })
    const recordPath = join(stateDir, 'web-url.json')
    const store = new PairStore({
      connectionsDir,
      identityPath: join(connectionsDir, 'identity.json'),
      pairsDir: join(connectionsDir, 'pairs'),
    })
    const previous = process.env.DSH_CONNECTIONS_ENDPOINTS
    delete process.env.DSH_CONNECTIONS_ENDPOINTS
    const httpsServer = createHttpsServer({
      cert: readFileSync(join(import.meta.dirname, 'fixtures/tls/cert.pem')),
      key: readFileSync(join(import.meta.dirname, 'fixtures/tls/key.pem')),
    }, (_request, response) => { response.writeHead(303); response.end() })
    await new Promise<void>((resolve) => { httpsServer.listen(0, '127.0.0.1', () => { resolve() }) })
    const address = httpsServer.address()
    const httpsPort = typeof address === 'object' && address !== null ? address.port : 0
    try {
      // Closed port: a slow/not-yet-listening live Harness still advertises its endpoint.
      writeFileSync(recordPath, JSON.stringify({ url: 'http://127.0.0.1:9/?token=t', host: '127.0.0.1', port: 9, pid: process.pid, startedAt: 'x' }))
      expect(await store.currentEndpoints()).toEqual([{ url: 'http://127.0.0.1:9', kind: 'loopback' }])
      // Self-signed HTTPS listener still proves this home's Harness.
      writeFileSync(recordPath, JSON.stringify({ url: `https://127.0.0.1:${String(httpsPort)}/?token=t`, host: '127.0.0.1', port: httpsPort, pid: process.pid, startedAt: 'x' }))
      expect(await store.currentEndpoints()).toEqual([{ url: `https://127.0.0.1:${String(httpsPort)}`, kind: 'loopback' }])
    } finally {
      await new Promise<void>((resolve) => { httpsServer.close(() => { resolve() }) })
      if (previous === undefined) delete process.env.DSH_CONNECTIONS_ENDPOINTS
      else process.env.DSH_CONNECTIONS_ENDPOINTS = previous
    }
  })

})
