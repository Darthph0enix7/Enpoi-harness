/** Faults found in review: key pinning, identity checks, and request reuse in tailnet pairing. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PairStore, tailnetProofData } from '../src/connections/store.ts'
import { fingerprint, signWithIdentity } from '../src/connections/crypto.ts'
import { TailnetDiscovery } from '../src/connections/tailnet.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-tailnet-review-'))
  roots.push(root)
  return root
}

function storeAt(root: string, name: string, fetchImpl?: typeof fetch): PairStore {
  const connectionsDir = join(root, name, 'connections')
  return new PairStore({
    connectionsDir,
    identityPath: join(connectionsDir, 'identity.json'),
    pairsDir: join(connectionsDir, 'pairs'),
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
  })
}

function keysOf(store: PairStore): { x25519: string; ed25519: string } {
  const { keys } = store.identity()
  return { x25519: keys.x25519Public, ed25519: keys.ed25519Public }
}

function requestFrom(
  store: PairStore,
  options: { deviceId?: string; requestId?: string; pollToken?: string; fingerprint?: string } = {},
): Record<string, unknown> {
  const identity = store.identity()
  const deviceId = options.deviceId ?? identity.deviceId
  const requestId = options.requestId ?? 'review-request-0001'
  return {
    requestId,
    pollToken: options.pollToken ?? 'review-poll-token-0001',
    deviceId,
    deviceName: identity.name,
    fingerprint: options.fingerprint ?? fingerprint(keysOf(store)),
    publicKeys: keysOf(store),
    endpoints: [{ url: 'http://100.64.0.2:3080', kind: 'tailnet' }],
    proof: { nonce: 'n', signature: signWithIdentity(identity.keys, tailnetProofData(deviceId, requestId, 'n')) },
  }
}

describe('tailnet pairing review', () => {
  it('keeps the keys from the invite when the accept response carries others', async () => {
    const root = scratch()
    const host = storeAt(root, 'host')
    const evil = storeAt(root, 'evil')
    const joiner = storeAt(root, 'joiner', (async () => new Response(JSON.stringify({
      ok: true,
      value: {
        status: 'accepted',
        accepted: {
          deviceId: host.identity().deviceId, deviceName: 'host', nonce: 'nonce-1',
          endpoints: [{ url: 'http://100.64.0.9:3080', kind: 'tailnet' }],
          publicKeys: keysOf(evil), fingerprint: fingerprint(keysOf(evil)),
        },
      },
    }), { status: 200 })) as typeof fetch)
    const invite = {
      v: 1, deviceId: host.identity().deviceId, deviceName: 'host', publicKeys: keysOf(host),
      fingerprint: fingerprint(keysOf(host)), endpoints: [{ url: 'http://100.64.0.9:3080', kind: 'tailnet' }],
      nonce: 'nonce-1', createdAt: Date.now(), expiresAt: Date.now() + 60_000,
    }
    const seam = joiner as unknown as { rememberInvite(id: string, value: unknown): void }
    seam.rememberInvite('join-1', invite)
    const result = await joiner.pollJoin('http://100.64.0.9:3080', 'join-1', 'token')
    expect(result.view?.fingerprint).toBe(invite.fingerprint)
  })

  it('refuses a device id that is not a plain id', async () => {
    const root = scratch()
    const caller = storeAt(root, 'a')
    const host = storeAt(root, 'b')
    for (const verified of [true, false]) {
      await expect(host.handleTailnetJoin(requestFrom(caller, { deviceId: '../../escaped-file' }), { verified })).rejects.toThrow()
    }
    expect(host.listPending()).toEqual([])
  })

  it('shows the fingerprint of the real keys, not the claimed one', async () => {
    const root = scratch()
    const caller = storeAt(root, 'a')
    const host = storeAt(root, 'b')
    await host.handleTailnetJoin(requestFrom(caller, { fingerprint: 'aaaa-bbbb-cccc-dddd' }), { verified: false })
    expect(host.listPending()[0]?.fingerprint).toBe(fingerprint(keysOf(caller)))
  })

  it('never hands one caller the pending request of another key', async () => {
    const root = scratch()
    const caller = storeAt(root, 'a')
    const evil = storeAt(root, 'evil')
    const host = storeAt(root, 'b')
    await host.handleTailnetJoin(requestFrom(caller), { verified: false })
    const second = await host.handleTailnetJoin(requestFrom(evil, {
      deviceId: caller.identity().deviceId, requestId: 'review-request-0002', pollToken: 'review-poll-token-0002',
    }), { verified: false })
    expect(second).toMatchObject({ status: 'pending', pollToken: 'review-poll-token-0002' })
  })

  it('does not replace an existing pair with other keys without the operator', async () => {
    const root = scratch()
    const caller = storeAt(root, 'a')
    const other = storeAt(root, 'other')
    const host = storeAt(root, 'b')
    await host.handleTailnetJoin(requestFrom(caller), { verified: true })
    const result = await host.handleTailnetJoin(requestFrom(other, {
      deviceId: caller.identity().deviceId, requestId: 'review-request-0002',
    }), { verified: true })
    expect(result.status).toBe('pending')
    expect(host.listPairs()[0]?.fingerprint).toBe(fingerprint(keysOf(caller)))
  })

  it('limits how many unapproved requests can wait', async () => {
    const root = scratch()
    const caller = storeAt(root, 'a')
    const host = storeAt(root, 'b')
    for (let index = 0; index < 20; index += 1) {
      await host.handleTailnetJoin(requestFrom(caller, {
        deviceId: `review-device-${String(index)}`, requestId: `review-request-${String(index)}`,
      }), { verified: false })
    }
    await expect(host.handleTailnetJoin(requestFrom(caller, {
      deviceId: 'review-device-last', requestId: 'review-request-last',
    }), { verified: false })).rejects.toThrow(/too many/u)
  })

  it('probes devices side by side and shares one running search', async () => {
    const peers = Object.fromEntries([2, 3, 4, 5].map(index => [`p${String(index)}`, {
      ID: `n${String(index)}`, HostName: `h${String(index)}`, UserID: 1, Online: true, TailscaleIPs: [`100.64.0.${String(index)}`],
    }]))
    let running = 0
    let most = 0
    let statusReads = 0
    const discovery = new TailnetDiscovery({
      locate: () => 'tailscale',
      run: async () => {
        statusReads += 1
        return { ok: true, stdout: JSON.stringify({ Self: { ID: 's', UserID: 1 }, Peer: peers }) }
      },
      fetch: (async () => {
        running += 1
        most = Math.max(most, running)
        await new Promise(resolve => setTimeout(resolve, 20))
        running -= 1
        return new Response('{"ok":true}', { status: 200 })
      }) as typeof fetch,
    })
    const [first, second] = await Promise.all([discovery.discover(), discovery.discover()])
    expect(first.devices).toHaveLength(4)
    expect(second).toBe(first)
    expect(most).toBe(4)
    expect(statusReads).toBe(1)
  })
})
