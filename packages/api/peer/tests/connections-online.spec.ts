/**
 * Last-seen/online is derived only from a verified peer contact.
 *
 * The live bug: a paired PC showed a green dot and "last seen a minute ago"
 * while it had been offline all day, because an unauthenticated same-host
 * `/pair/ping` (loopback decoy / port collision) counted as a sighting.
 * These tests pin the store contract: only `recordVerifiedContact` advances
 * `lastSeen`, two consecutive failures mark the pair offline, and a plain
 * reachability write never fakes a sighting.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PairStore } from '../src/connections/store.ts'
import { generateDeviceKeys } from '../src/connections/crypto.ts'

const roots: string[] = []

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-online-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function pairedStore(now: { value: number }): Promise<PairStore> {
  const root = scratch()
  const store = new PairStore({
    connectionsDir: join(root, 'connections'),
    identityPath: join(root, 'connections', 'identity.json'),
    pairsDir: join(root, 'connections', 'pairs'),
    now: () => now.value,
  })
  const peer = generateDeviceKeys()
  await store.commitPair({
    deviceId: 'peer-device',
    name: 'mainpc',
    peerPublicKeys: { x25519: peer.x25519Public, ed25519: peer.ed25519Public },
    nonce: 'pair-nonce-000000001',
    endpoints: [{ url: 'http://127.0.0.1:3199', kind: 'loopback' }],
    fingerprint: 'aaaa-bbbb-cccc-dddd',
  })
  return store
}

describe('verified last-seen / online', () => {
  it('advances lastSeen only on a verified contact and derives online from freshness', async () => {
    const now = { value: 1_000_000 }
    const store = await pairedStore(now)
    expect(store.listPairs()[0]?.online).toBe(false)
    expect(store.listPairs()[0]?.lastSeen).toBeUndefined()

    await store.recordVerifiedContact('peer-device')
    const fresh = store.listPairs()[0]
    expect(fresh?.lastSeen).toBe(1_000_000)
    expect(fresh?.online).toBe(true)

    // Older than the 90 s window: stale even though the last probe succeeded.
    now.value += 91_000
    expect(store.listPairs()[0]?.online).toBe(false)
  })

  it('never advances lastSeen from a bare reachability write (unauthenticated ping)', async () => {
    const now = { value: 2_000_000 }
    const store = await pairedStore(now)
    await store.recordSeen('peer-device', { 'http://127.0.0.1:3199': true })
    expect(store.listPairs()[0]?.lastSeen).toBeUndefined()
    expect(store.listPairs()[0]?.online).toBe(false)
  })

  it('keeps online for one failed probe, then marks offline on the second', async () => {
    const now = { value: 3_000_000 }
    const store = await pairedStore(now)
    await store.recordVerifiedContact('peer-device')
    now.value += 5_000

    await store.recordProbeFailure('peer-device', 'HTTP 503')
    const afterOne = store.listPairs()[0]
    expect(afterOne?.online).toBe(true)
    expect(afterOne?.lastError).toBe('HTTP 503')
    expect(afterOne?.lastSeen).toBe(3_000_000)

    await store.recordProbeFailure('peer-device', 'unreachable')
    const afterTwo = store.listPairs()[0]
    expect(afterTwo?.online).toBe(false)
    expect(afterTwo?.lastError).toBe('unreachable')
    // A failed probe never claims a new sighting.
    expect(afterTwo?.lastSeen).toBe(3_000_000)

    // A later verified answer clears the error and the failure streak.
    now.value += 1_000
    await store.recordVerifiedContact('peer-device')
    const recovered = store.listPairs()[0]
    expect(recovered?.online).toBe(true)
    expect(recovered?.lastError).toBeUndefined()
    expect(recovered?.lastSeen).toBe(now.value)
  })
})
