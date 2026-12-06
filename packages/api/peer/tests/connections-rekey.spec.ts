/**
 * Two-phase re-key and its grace window at the store/transport layer.
 *
 * The Host service only calls these primitives; exercising them directly keeps
 * the protocol (ack before switching, previous secrets for 24 h, idempotency,
 * half-apply healing) testable without mounting a full Host.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { PairStore } from '../src/connections/store.ts'
import { requestAad } from '../src/connections/crypto.ts'
import { open } from '../src/index.ts'
import { verifyPairingToken } from '../src/pairings.ts'

const roots: string[] = []
const servers: Server[] = []

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-rekey-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.close(() => { resolve() }) })))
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

async function readAll(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  return Buffer.concat(chunks).toString('utf8')
}

function respond(res: ServerResponse, status: number, value: object): void {
  if (res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

/** Minimal receiver for `/api/connections/pair/rekey`, mirroring the service. */
async function startRekeyReceiver(store: PairStore): Promise<string> {
  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://dsh.invalid').pathname
      if (req.method !== 'POST' || path !== '/api/connections/pair/rekey') { respond(res, 404, {}); return }
      const pairId = req.headers['x-enpoi-pair-id']
      if (typeof pairId !== 'string') { respond(res, 400, {}); return }
      const envelope = JSON.parse(await readAll(req)) as Parameters<typeof open>[1]
      const aad = requestAad('POST', path, pairId)
      let plaintext: Buffer | undefined
      for (const key of store.sealKeysForOpening(pairId)) {
        try { plaintext = open(key, envelope, aad); break } catch { /* next grace key */ }
      }
      if (plaintext === undefined) { respond(res, 400, {}); return }
      const payload = JSON.parse(plaintext.toString('utf8')) as {
        sealKey: string
        outboundToken: string
        inboundToken: string
      }
      const result = await store.applyIncomingRekey(pairId, payload)
      respond(res, 200, { ok: true, ack: result.ack })
    })()
  })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return `http://127.0.0.1:${String(port)}`
}

async function paired(root: string, endpoints: { a: string; b: string }): Promise<{
  a: PairStore
  b: PairStore
  aid: string
  bid: string
}> {
  const a = storeAt(root, 'a')
  const b = storeAt(root, 'b')
  const ai = a.identity()
  const bi = b.identity()
  await a.commitPair({
    deviceId: bi.deviceId, name: 'B',
    peerPublicKeys: { x25519: bi.keys.x25519Public, ed25519: bi.keys.ed25519Public },
    nonce: 'rekey', endpoints: [{ url: endpoints.b, kind: 'lan' }], fingerprint: 'bbbb',
  })
  await b.commitPair({
    deviceId: ai.deviceId, name: 'A',
    peerPublicKeys: { x25519: ai.keys.x25519Public, ed25519: ai.keys.ed25519Public },
    nonce: 'rekey', endpoints: [{ url: endpoints.a, kind: 'lan' }], fingerprint: 'aaaa',
  })
  return { a, b, aid: ai.deviceId, bid: bi.deviceId }
}

function freshSecrets(): { sealKey: string; outboundToken: string; inboundToken: string } {
  const token = (): string => randomBytes(32).toString('base64url')
  return { sealKey: token(), outboundToken: token(), inboundToken: token() }
}

function viewOf(store: PairStore, deviceId: string) {
  const view = store.listPairs().find(pair => pair.deviceId === deviceId)
  if (view === undefined) throw new Error('pair missing')
  return view
}

describe('two-phase re-key', () => {
  it('switches both sides to the new keys only after the peer acknowledges', async () => {
    const root = scratch()
    // Start receivers after their stores exist so the handler uses the same one.
    const aStore = storeAt(root, 'a')
    const bStore = storeAt(root, 'b')
    const aid = aStore.identity().deviceId
    const bid = bStore.identity().deviceId
    const aUrl = await startRekeyReceiver(aStore)
    const receiverUrl = await startRekeyReceiver(bStore)
    const ai = aStore.identity()
    const bi = bStore.identity()
    await aStore.commitPair({
      deviceId: bid, name: 'B',
      peerPublicKeys: { x25519: bi.keys.x25519Public, ed25519: bi.keys.ed25519Public },
      nonce: 'rekey', endpoints: [{ url: receiverUrl, kind: 'lan' }], fingerprint: 'bbbb',
    })
    await bStore.commitPair({
      deviceId: aid, name: 'A',
      peerPublicKeys: { x25519: ai.keys.x25519Public, ed25519: ai.keys.ed25519Public },
      nonce: 'rekey', endpoints: [{ url: aUrl, kind: 'lan' }], fingerprint: 'aaaa',
    })
    const oldA = aStore.secretFor(bid)!
    const oldB = bStore.secretFor(aid)!
    const next = freshSecrets()
    const notified = await aStore.postSealed(viewOf(aStore, bid), '/api/connections/pair/rekey', aid, oldA.sealKey, next)
    expect(notified).toBe(true)
    await aStore.rewriteSecrets(bid, next, { keepPrevious: true })

    const newA = aStore.secretFor(bid)!
    const newB = bStore.secretFor(aid)!
    expect(newA.sealKey).toBe(next.sealKey)
    expect(newB.sealKey).toBe(next.sealKey)
    expect(verifyPairingToken(next.outboundToken, newB.tokenHash)).toBe(true)
    expect(verifyPairingToken(next.inboundToken, newA.tokenHash)).toBe(true)
    // The previous bearer remains acceptable for the grace window on both sides.
    expect(bStore.inboundTokenHashes(aid)).toContain(oldB.tokenHash)
    expect(aStore.inboundTokenHashes(bid)).toContain(oldA.tokenHash)
  })

  it('keeps the old keys when the peer is offline', async () => {
    const root = scratch()
    const { a, aid, bid } = await paired(root, { a: 'http://127.0.0.1:1', b: 'http://127.0.0.1:1' })
    const before = a.secretFor(bid)!
    const next = freshSecrets()
    const notified = await a.postSealed(viewOf(a, bid), '/api/connections/pair/rekey', aid, before.sealKey, next)
    expect(notified).toBe(false)
    // No acknowledgement means no local switch; the pairing still authenticates
    // with exactly the old material.
    const after = a.secretFor(bid)!
    expect(after.sealKey).toBe(before.sealKey)
    expect(after.tokenHash).toBe(before.tokenHash)
    expect(after.outboundToken).toBe(before.outboundToken)
    expect(a.inboundTokenHashes(bid)).toHaveLength(1)
  })

  it('authenticates through the grace window and heals a half-applied re-key', async () => {
    const root = scratch()
    const aStore = storeAt(root, 'a')
    const bStore = storeAt(root, 'b')
    const aid = aStore.identity().deviceId
    const bid = bStore.identity().deviceId
    const aUrl = await startRekeyReceiver(aStore)
    const bUrl = await startRekeyReceiver(bStore)
    const ai = aStore.identity()
    const bi = bStore.identity()
    await aStore.commitPair({
      deviceId: bid, name: 'B',
      peerPublicKeys: { x25519: bi.keys.x25519Public, ed25519: bi.keys.ed25519Public },
      nonce: 'rekey', endpoints: [{ url: bUrl, kind: 'lan' }], fingerprint: 'bbbb',
    })
    await bStore.commitPair({
      deviceId: aid, name: 'A',
      peerPublicKeys: { x25519: ai.keys.x25519Public, ed25519: ai.keys.ed25519Public },
      nonce: 'rekey', endpoints: [{ url: aUrl, kind: 'lan' }], fingerprint: 'aaaa',
    })
    const oldA = aStore.secretFor(bid)!
    const next = freshSecrets()
    // The peer stored the new set but its acknowledgement was lost: only B
    // switches, A keeps the old material.
    await bStore.applyIncomingRekey(aid, next)
    expect(aStore.secretFor(bid)!.sealKey).toBe(oldA.sealKey)
    expect(bStore.secretFor(aid)!.sealKey).toBe(next.sealKey)
    // A -> B still authenticates: B accepts its previous inbound bearer.
    expect(bStore.inboundTokenHashes(aid).some(hash => verifyPairingToken(oldA.outboundToken, hash))).toBe(true)
    // B -> A resolves through B's previous outbound material.
    const previousB = bStore.outboundCredentials(aid).find(credential => !credential.current)
    expect(previousB).toBeDefined()
    expect(aStore.inboundTokenHashes(bid).some(hash => verifyPairingToken(previousB!.outboundToken, hash))).toBe(true)
    // Healing: B re-notifies A with the stored decision, sealed with the key A
    // still has. A stores it; both sides now use the new set.
    const renotified = await bStore.retryPendingRekey(aid)
    expect(renotified).toBe(true)
    expect(aStore.secretFor(bid)!.sealKey).toBe(next.sealKey)
    expect(bStore.secretFor(aid)!.sealKey).toBe(next.sealKey)
    expect(verifyPairingToken(next.outboundToken, bStore.secretFor(aid)!.tokenHash)).toBe(true)
    expect(verifyPairingToken(next.inboundToken, aStore.secretFor(bid)!.tokenHash)).toBe(true)
  })

  it('treats an identical incoming re-key as a no-op', async () => {
    const root = scratch()
    const aStore = storeAt(root, 'a')
    const bStore = storeAt(root, 'b')
    const aid = aStore.identity().deviceId
    const bid = bStore.identity().deviceId
    const ai = aStore.identity()
    const bi = bStore.identity()
    await aStore.commitPair({
      deviceId: bid, name: 'B',
      peerPublicKeys: { x25519: bi.keys.x25519Public, ed25519: bi.keys.ed25519Public },
      nonce: 'rekey', endpoints: [], fingerprint: 'bbbb',
    })
    await bStore.commitPair({
      deviceId: aid, name: 'A',
      peerPublicKeys: { x25519: ai.keys.x25519Public, ed25519: ai.keys.ed25519Public },
      nonce: 'rekey', endpoints: [], fingerprint: 'aaaa',
    })
    const next = freshSecrets()
    expect((await bStore.applyIncomingRekey(aid, next)).ack).toBe(true)
    const afterFirst = bStore.secretFor(aid)!
    expect((await bStore.applyIncomingRekey(aid, next)).ack).toBe(true)
    const afterSecond = bStore.secretFor(aid)!
    expect(afterSecond.sealKey).toBe(afterFirst.sealKey)
    expect(afterSecond.tokenHash).toBe(afterFirst.tokenHash)
    expect(afterSecond.outboundToken).toBe(afterFirst.outboundToken)
  })
})
