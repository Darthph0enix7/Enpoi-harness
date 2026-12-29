/**
 * Peer connection standard (doc 132) rules 2–7 and 9: addresses, learning,
 * path choice, plain-HTTP admission, versions, messages, and records.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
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
import { fingerprint, signWithIdentity } from '../src/connections/crypto.ts'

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

async function paired(root: string, endpoints = [{ url: 'http://192.168.1.5:3080', kind: 'lan' as const }]) {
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
