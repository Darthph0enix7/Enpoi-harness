/**
 * Pair metadata (last-seen, health, transport) is written on every verified
 * contact. Under a busy first-sync it must not take the invites writer lock per
 * call, so a 2 s default timeout never surfaces as a failed sync or setup.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PairStore } from '../src/connections/store.ts'

const roots: string[] = []

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-meta-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** Store A with one paired peer B, whose keys come from a second identity. */
async function paired(root: string): Promise<{ store: PairStore; peerId: string; invitesPath: string }> {
  const store = new PairStore({
    connectionsDir: join(root, 'a', 'connections'),
    identityPath: join(root, 'a', 'connections', 'identity.json'),
    pairsDir: join(root, 'a', 'connections', 'pairs'),
    now: () => 1_000,
  })
  const peer = new PairStore({
    connectionsDir: join(root, 'b', 'connections'),
    identityPath: join(root, 'b', 'connections', 'identity.json'),
    pairsDir: join(root, 'b', 'connections', 'pairs'),
  })
  const peerIdentity = peer.identity()
  await store.commitPair({
    deviceId: peerIdentity.deviceId,
    name: 'mainpc',
    peerPublicKeys: { x25519: peerIdentity.keys.x25519Public, ed25519: peerIdentity.keys.ed25519Public },
    nonce: 'test',
    endpoints: [{ url: 'http://b.test', kind: 'lan' }],
    fingerprint: 'bbbb',
  })
  return { store, peerId: peerIdentity.deviceId, invitesPath: join(root, 'a', 'connections', 'invites.json') }
}

describe('pair metadata under lock contention', () => {
  it('coalesces concurrent metadata writes without surfacing a lock timeout', async () => {
    const root = scratch()
    const { store, peerId, invitesPath } = await paired(root)
    // Hold the invites lock from a live process (the parent), which the store
    // cannot reclaim, so any per-call lock acquisition would wait and fail.
    writeFileSync(`${invitesPath}.lock`, `${process.ppid} deadbeef\n`, { mode: 0o600 })

    const writes = Array.from({ length: 40 }, (_, index) =>
      store.recordVerifiedContact(peerId, 2_000 + index))
    // Every call resolves immediately: metadata never takes the lock inline.
    await Promise.all(writes)
    await store.recordActiveTransport(peerId, { url: 'http://b.test', kind: 'lan', at: 2_100 })
    await store.recordProbeFailure(peerId, 'transient')

    // Reads reflect the coalesced values before the flush is possible.
    const view = store.listPairs().find(pair => pair.deviceId === peerId)
    expect(view?.lastSeen).toBe(2_039)
    expect(view?.activeTransport?.url).toBe('http://b.test')
    expect(view?.lastError).toBe('transient')

    // The persisted document still awaits the flush (the lock is held).
    const before = JSON.parse(readFileSync(invitesPath, 'utf8')) as { meta: Record<string, { lastSeen?: number }> }
    expect(before.meta[peerId]?.lastSeen).toBeUndefined()

    rmSync(`${invitesPath}.lock`, { force: true })
    await store.flushMetaNow()
    const after = JSON.parse(readFileSync(invitesPath, 'utf8')) as {
      meta: Record<string, { lastSeen?: number; probeFailures?: number; lastError?: string }>
    }
    expect(after.meta[peerId]?.lastSeen).toBe(2_039)
    expect(after.meta[peerId]?.probeFailures).toBe(1)
    expect(after.meta[peerId]?.lastError).toBe('transient')
    store.dispose()
  })

  it('skips the write when a flushed value does not change', async () => {
    const root = scratch()
    const { store, peerId, invitesPath } = await paired(root)
    await store.recordVerifiedContact(peerId, 3_000)
    await store.flushMetaNow()
    const first = statSync(invitesPath).mtimeMs
    await new Promise(resolve => setTimeout(resolve, 20))
    await store.recordVerifiedContact(peerId, 3_000)
    await store.flushMetaNow()
    // Nothing changed, so the document was not replaced again.
    expect(statSync(invitesPath).mtimeMs).toBe(first)
    store.dispose()
  })
})
