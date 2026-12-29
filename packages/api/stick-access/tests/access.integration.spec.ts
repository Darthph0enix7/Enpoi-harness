import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { attachRelayReceiver } from '@deepseek-ai/dsh-api-relay/carrier'
import { LinkManager, RelayClient, linkStats, type LinkStream, type SecureLink } from '@deepseek-ai/dsh-api-relay/link'
import { generateDeviceKeys } from '@deepseek-ai/dsh-api-peer'
import { signGrant, newGrantId } from '../src/grant.ts'
import {
  TestScope,
  makeIdentity,
  makeOwner,
  makeStick,
  startRelay,
  stickCardOf,
  waitFor,
  waitForRelayReady,
  waitForStickState,
  withTimeout,
  type OwnerHarness,
  type TestRelay,
} from './helpers.ts'

const scopes: TestScope[] = []
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.close()
})

function scope(): TestScope {
  const created = new TestScope()
  scopes.push(created)
  return created
}

interface Setup {
  readonly relay: TestRelay
  readonly owner: OwnerHarness
  readonly stickIdentity: ReturnType<typeof makeIdentity>
  readonly invite: string
}

async function setup(s: TestScope, options: { readonly mode?: 'add' | 'ticket'; readonly relay?: Parameters<typeof startRelay>[1] } = {}): Promise<Setup> {
  const relay = await startRelay(join(s.dir, `relay-${String(Math.random())}.json`), options.relay)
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
  const registered = await owner.owner.registerStick(stickCardOf(stickIdentity), { mode: options.mode ?? 'add' })
  if (registered.invite === undefined) throw new Error('registration did not return an invite')
  return { relay, owner, stickIdentity, invite: registered.invite }
}

async function waitForPending(owner: OwnerHarness, stickId: string) {
  return await waitFor(() => owner.owner.listPending().find(request => request.stickId === stickId), 3000, 'pending request')
}

async function approvePending(owner: OwnerHarness, stickId: string, options: { readonly expiresAt?: number } = {}) {
  const pending = await waitForPending(owner, stickId)
  return await owner.owner.approve(stickId, { linkId: pending.linkId, ...options })
}

async function refusePending(owner: OwnerHarness, stickId: string) {
  const pending = await waitForPending(owner, stickId)
  await owner.owner.refuse(stickId, { linkId: pending.linkId })
}

function makeRealReceiver(gate?: Promise<void>): {
  readonly attach: (link: SecureLink) => () => void
  readonly attached: string[]
  readonly detached: string[]
  readonly requests: Array<{ readonly path: string; readonly signal: AbortSignal }>
} {
  const attached: string[] = []
  const detached: string[] = []
  const requests: Array<{ readonly path: string; readonly signal: AbortSignal }> = []
  return {
    attached,
    detached,
    requests,
    attach: (link: SecureLink) => {
      attached.push(link.peer.deviceId)
      const dispose = attachRelayReceiver({
        link,
        handler: async (request) => {
          requests.push({ path: request.path, signal: request.signal })
          if (gate !== undefined) await gate
          return { status: 200, headers: { 'content-type': 'text/plain' }, body: new Uint8Array(Buffer.from('ok')) }
        },
      })
      return () => {
        detached.push(link.peer.deviceId)
        dispose()
      }
    },
  }
}

async function readStream(stream: LinkStream): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return new Uint8Array(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))))
}

describe('stick access happy path', () => {
  it('registers, asks, approves, verifies the grant, and attaches the receiver', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    expect(pending.pcName).toBe('Test PC')
    expect(pending.system).toBe('Linux test')
    expect(pending.user).toBe('tester')
    expect(pending.machineId).toBe('machine-hash-1')
    expect(pending.softwareVersion).toBe('1.2.3')
    expect(pending.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/u)
    const waiting = await waitForStickState(stick.stick, 'waiting')
    expect(waiting.code).toBe(pending.code)
    const grant = await approvePending(owner, stickIdentity.deviceId)
    expect(grant.stickId).toBe(stickIdentity.deviceId)
    expect(grant.machineId).toBe('machine-hash-1')
    expect(grant.ownerDeviceId).toBe(owner.pairStore.identity().deviceId)
    expect(grant.devices).toEqual([owner.pairStore.identity().deviceId])
    expect(grant.models).toEqual([])
    const approved = await waitForStickState(stick.stick, 'approved')
    expect(approved.grant?.grantId).toBe(grant.grantId)
    expect(approved.code).toBe(pending.code)
    await waitFor(() => stick.receiver.attached.length === 1, 2000, 'receiver attached')
    expect(stick.receiver.attached[0]).toBe(owner.pairStore.identity().deviceId)
    expect(owner.owner.listPending()).toEqual([])
    expect(owner.owner.listGrants()).toHaveLength(1)
    // The stick pair entry has no inbound credential and is marked as a stick.
    const pair = owner.pairStore.listPairs().find(entry => entry.deviceId === stickIdentity.deviceId)
    expect(pair?.stick).toBe(true)
    expect(owner.pairStore.secretFor(stickIdentity.deviceId)).toBeUndefined()
  })

  it('registers with a ticket invite and connects with the one-time ticket', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s, { mode: 'ticket' })
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    expect(pending.stickId).toBe(stickIdentity.deviceId)
    await approvePending(owner, stickIdentity.deviceId)
    await waitForStickState(stick.stick, 'approved')
  })
})

describe('refuse and revoke', () => {
  it('refuses a request and never repeats it in a loop', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    await waitForPending(owner, stickIdentity.deviceId)
    await refusePending(owner, stickIdentity.deviceId)
    await waitForStickState(stick.stick, 'refused')
    expect(stick.receiver.attached).toEqual([])
    expect(owner.owner.listPending()).toEqual([])
    await new Promise<void>((resolve) => { setTimeout(resolve, 120) })
    expect(stick.stick.status().state).toBe('refused')
    expect(owner.owner.listPending()).toEqual([])
  })

  it('revokes a grant, sends revoked, closes the link, and removes the pair', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    await waitForPending(owner, stickIdentity.deviceId)
    const grant = await approvePending(owner, stickIdentity.deviceId)
    await waitForStickState(stick.stick, 'approved')
    await waitFor(() => stick.receiver.attached.length === 1, 2000, 'receiver attached')
    const link = stick.stick.link
    expect(link).toBeDefined()
    expect(await owner.owner.revoke(grant.grantId)).toBe(true)
    await waitForStickState(stick.stick, 'revoked')
    await waitFor(() => stick.receiver.detached.length === 1, 2000, 'receiver detached')
    expect(owner.owner.listGrants()).toEqual([])
    expect(owner.pairStore.listPairs().find(entry => entry.deviceId === stickIdentity.deviceId)).toBeUndefined()
    if (link !== undefined) {
      await withTimeout(link.closed, 2000, 'link closed')
      expect(linkStats(link)).toEqual({ streams: 0, handlers: 0 })
    }
  })

  it('revokes one PC while a second PC with the same stick stays approved', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const first = makeStick(s, stickIdentity, invite, { machineId: async () => ({ ok: true, machineId: 'machine-a' }) })
    first.stick.start()
    await waitForPending(owner, stickIdentity.deviceId)
    const grantA = await approvePending(owner, stickIdentity.deviceId)
    await waitForStickState(first.stick, 'approved')
    first.stick.stop()
    const second = makeStick(s, stickIdentity, invite, { machineId: async () => ({ ok: true, machineId: 'machine-b' }) })
    second.stick.start()
    const pendingB = await waitForPending(owner, stickIdentity.deviceId)
    expect(pendingB.machineId).toBe('machine-b')
    const grantB = await approvePending(owner, stickIdentity.deviceId)
    await waitForStickState(second.stick, 'approved')
    await waitFor(() => second.receiver.attached.length === 1, 2000, 'second receiver attached')
    expect(await owner.owner.revoke(grantA.grantId)).toBe(true)
    expect(owner.owner.listGrants().map(grant => grant.grantId)).toEqual([grantB.grantId])
    expect(second.stick.status().state).toBe('approved')
    expect(second.receiver.detached).toEqual([])
    // The pair entry stays while another grant for the stick remains.
    expect(owner.pairStore.listPairs().find(entry => entry.deviceId === stickIdentity.deviceId)?.stick).toBe(true)
  })

  it('blocks a stick, removes it from the relay, and refuses a reconnect', async () => {
    const s = scope()
    const { relay, owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    await waitForPending(owner, stickIdentity.deviceId)
    await approvePending(owner, stickIdentity.deviceId)
    await waitForStickState(stick.stick, 'approved')
    await waitFor(() => stick.receiver.attached.length === 1, 2000, 'receiver attached')
    await owner.owner.blockStick(stickIdentity.deviceId)
    await waitForStickState(stick.stick, 'revoked')
    await waitFor(() => stick.receiver.detached.length === 1, 2000, 'receiver detached')
    expect(owner.owner.listSticks()).toEqual([])
    expect(owner.owner.listGrants()).toEqual([])
    expect(owner.pairStore.listPairs().find(entry => entry.deviceId === stickIdentity.deviceId)).toBeUndefined()
    expect(relay.server.devices().some(device => device.deviceId === stickIdentity.deviceId)).toBe(false)
    const again = makeStick(s, stickIdentity, invite)
    again.stick.start()
    await waitForStickState(again.stick, 'disconnected', 2000)
    expect(owner.owner.listPending()).toEqual([])
  })

  it('revokes while a carrier request is in flight', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const receiver = makeRealReceiver(gate)
    const stick = makeStick(s, stickIdentity, invite, { attachReceiver: receiver.attach })
    stick.stick.start()
    await waitForPending(owner, stickIdentity.deviceId)
    const grant = await approvePending(owner, stickIdentity.deviceId)
    await waitForStickState(stick.stick, 'approved')
    await waitFor(() => receiver.attached.length === 1, 2000, 'receiver attached')
    const link = await owner.owner.linkToStick(stickIdentity.deviceId)
    const stream = link.open('http', { method: 'GET', path: '/api/peer/test', headers: {} })
    stream.end()
    await waitFor(() => receiver.requests.length === 1, 2000, 'carrier request started')
    const request = receiver.requests[0]
    expect(request?.signal.aborted).toBe(false)
    await owner.owner.revoke(grant.grantId)
    await waitFor(() => request?.signal.aborted === true, 2000, 'carrier request aborted')
    await waitFor(() => receiver.detached.length === 1, 2000, 'receiver detached')
    await expect(readStream(stream)).rejects.toThrow()
    release()
  })
})

describe('expiry', () => {
  it('ends a live approval when the grant expires', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    await waitForPending(owner, stickIdentity.deviceId)
    const grant = await approvePending(owner, stickIdentity.deviceId, { expiresAt: Date.now() + 120 })
    await waitForStickState(stick.stick, 'approved')
    await waitFor(() => stick.receiver.attached.length === 1, 2000, 'receiver attached')
    await waitForStickState(stick.stick, 'revoked', 3000)
    await waitFor(() => stick.receiver.detached.length === 1, 2000, 'receiver detached')
    expect(owner.owner.listGrants().find(entry => entry.grantId === grant.grantId)).toBeUndefined()
  })

  it('checks expiry at connect and asks again instead of auto-approving', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    await waitForPending(owner, stickIdentity.deviceId)
    const grant = await approvePending(owner, stickIdentity.deviceId, { expiresAt: Date.now() + 80 })
    await waitForStickState(stick.stick, 'approved')
    stick.stick.stop()
    await new Promise<void>((resolve) => { setTimeout(resolve, 120) })
    const restarted = makeStick(s, stickIdentity, invite)
    restarted.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    expect(pending.machineId).toBe('machine-hash-1')
    expect(owner.owner.listGrants().find(entry => entry.grantId === grant.grantId)).toBeUndefined()
  })
})

describe('machine id unavailable', () => {
  it('reports the failure clearly and asks every time instead of inventing an id', async () => {
    const s = scope()
    const { relay, owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite, {
      machineId: async () => ({ ok: false, reason: 'machine id is unreadable' }),
    })
    stick.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    expect(pending.machineId).toBeNull()
    expect(pending.machineIdError).toBe('machine id is unreadable')
    const grant = await approvePending(owner, stickIdentity.deviceId)
    expect(grant.machineId).toBeNull()
    await waitForStickState(stick.stick, 'approved')
    expect(() => readFileSync(join(owner.storeDir, 'grants.json'), 'utf8')).toThrow()
    owner.owner.stop()
    const restarted = makeOwner(s, relay.url, { pairStore: owner.pairStore, storeDir: owner.storeDir })
    restarted.owner.start()
    await waitForRelayReady(restarted.owner)
    const again = await waitForPending(restarted, stickIdentity.deviceId)
    expect(again.machineId).toBeNull()
    expect(again.machineIdError).toBe('machine id is unreadable')
    expect(restarted.owner.listGrants()).toEqual([])
  })
})

describe('leaks', () => {
  it('leaves no streams, handlers, or pending requests after remote off and stop', async () => {
    const s = scope()
    let enabled = true
    const relay = await startRelay(join(s.dir, 'relay-leak.json'))
    s.onCleanup(() => relay.close())
    const owner = makeOwner(s, relay.url, { remoteEnabled: () => enabled })
    const ownerIdentity = owner.pairStore.identity()
    relay.server.addOwner({
      deviceId: ownerIdentity.deviceId,
      name: ownerIdentity.name,
      ed25519Public: ownerIdentity.keys.ed25519Public,
    })
    owner.owner.start()
    await waitForRelayReady(owner.owner)
    const stickIdentity = makeIdentity('stick')
    const registered = await owner.owner.registerStick(stickCardOf(stickIdentity), { mode: 'add' })
    const stick = makeStick(s, stickIdentity, registered.invite ?? '')
    stick.stick.start()
    await waitForPending(owner, stickIdentity.deviceId)
    await approvePending(owner, stickIdentity.deviceId)
    await waitForStickState(stick.stick, 'approved')
    const link = stick.stick.link
    expect(link).toBeDefined()
    enabled = false
    owner.owner.refresh()
    await waitForStickState(stick.stick, 'disconnected', 3000)
    if (link !== undefined) {
      await withTimeout(link.closed, 2000, 'link closed')
      expect(linkStats(link)).toEqual({ streams: 0, handlers: 0 })
    }
    expect(owner.owner.listPending()).toEqual([])
    stick.stick.stop()
    owner.owner.stop()
    expect(stick.stick.status().state).toBe('disconnected')
    expect(owner.owner.relayActive).toBe(false)
  })
})

describe('restarts and recovery', () => {
  it('keeps grants across an owner restart and auto-approves the same PC', async () => {
    const s = scope()
    const { relay, owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    await waitForPending(owner, stickIdentity.deviceId)
    const grant = await approvePending(owner, stickIdentity.deviceId)
    await waitForStickState(stick.stick, 'approved')
    owner.owner.stop()
    const restarted = makeOwner(s, relay.url, {
      pairStore: owner.pairStore,
      storeDir: owner.storeDir,
    })
    restarted.owner.start()
    await waitForRelayReady(restarted.owner)
    await waitForStickState(stick.stick, 'approved', 4000)
    expect(restarted.owner.listPending()).toEqual([])
    expect(restarted.owner.listGrants().map(entry => entry.grantId)).toEqual([grant.grantId])
  })

  it('does not write a grant to disk on the stick', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    await waitForPending(owner, stickIdentity.deviceId)
    const grant = await approvePending(owner, stickIdentity.deviceId)
    await waitForStickState(stick.stick, 'approved')
    const files = readdirSync(s.dir, { recursive: true }).map(String)
    for (const file of files) {
      const path = join(s.dir, file)
      if (!statSync(path).isFile()) continue
      if (path.startsWith(owner.storeDir)) continue
      expect(readFileSync(path, 'utf8')).not.toContain(grant.grantId)
    }
    // A fresh stick with no owner grant asks again.
    stick.stick.stop()
    owner.owner.stop()
    const freshRelay = await startRelay(join(s.dir, 'fresh-relay.json'))
    s.onCleanup(() => freshRelay.close())
    const freshOwner = makeOwner(s, freshRelay.url)
    const freshIdentity = freshOwner.pairStore.identity()
    freshRelay.server.addOwner({
      deviceId: freshIdentity.deviceId,
      name: freshIdentity.name,
      ed25519Public: freshIdentity.keys.ed25519Public,
    })
    freshOwner.owner.start()
    await waitForRelayReady(freshOwner.owner)
    const freshRegistered = await freshOwner.owner.registerStick(stickCardOf(stickIdentity), { mode: 'add' })
    const freshStick = makeStick(s, stickIdentity, freshRegistered.invite ?? '')
    freshStick.stick.start()
    const pending = await waitForPending(freshOwner, stickIdentity.deviceId)
    expect(pending.machineId).toBe('machine-hash-1')
  })

  it('recovers automatically after a relay restart', async () => {
    const s = scope()
    const statePath = join(s.dir, 'relay-restart.json')
    const relay = await startRelay(statePath)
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
    const registered = await owner.owner.registerStick(stickCardOf(stickIdentity), { mode: 'add' })
    const stick = makeStick(s, stickIdentity, registered.invite ?? '')
    stick.stick.start()
    await waitForPending(owner, stickIdentity.deviceId)
    await approvePending(owner, stickIdentity.deviceId)
    await waitForStickState(stick.stick, 'approved')
    const port = relay.address.port
    await relay.close()
    await waitForStickState(stick.stick, 'disconnected', 3000)
    const restarted = await startRelay(statePath, { port })
    s.onCleanup(() => restarted.close())
    await waitForStickState(stick.stick, 'approved', 5000)
    await waitFor(() => stick.receiver.attached.length >= 2, 3000, 'receiver reattached')
  })

  it('handles both sides connecting at once', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    await withTimeout(stick.stick.whenRelayReady(), 2000, 'stick relay ready')
    const [link] = await Promise.all([
      owner.owner.linkToStick(stickIdentity.deviceId),
      waitForPending(owner, stickIdentity.deviceId),
    ])
    expect(link.peer.deviceId).toBe(stickIdentity.deviceId)
    await approvePending(owner, stickIdentity.deviceId)
    await waitForStickState(stick.stick, 'approved')
  })
})

describe('remote switch', () => {
  it('stops the relay and closes links when Remote connection is switched off mid-link', async () => {
    const s = scope()
    let enabled = true
    const relay = await startRelay(join(s.dir, 'relay-remote.json'))
    s.onCleanup(() => relay.close())
    const owner = makeOwner(s, relay.url, { remoteEnabled: () => enabled })
    const ownerIdentity = owner.pairStore.identity()
    relay.server.addOwner({
      deviceId: ownerIdentity.deviceId,
      name: ownerIdentity.name,
      ed25519Public: ownerIdentity.keys.ed25519Public,
    })
    owner.owner.start()
    await waitForRelayReady(owner.owner)
    const stickIdentity = makeIdentity('stick')
    const registered = await owner.owner.registerStick(stickCardOf(stickIdentity), { mode: 'add' })
    const stick = makeStick(s, stickIdentity, registered.invite ?? '')
    stick.stick.start()
    await waitForPending(owner, stickIdentity.deviceId)
    await approvePending(owner, stickIdentity.deviceId)
    await waitForStickState(stick.stick, 'approved')
    await waitFor(() => stick.receiver.attached.length === 1, 2000, 'receiver attached')
    enabled = false
    owner.owner.refresh()
    expect(owner.owner.relayActive).toBe(false)
    await waitForStickState(stick.stick, 'disconnected', 3000)
    await waitFor(() => stick.receiver.detached.length === 1, 2000, 'receiver detached')
    expect(owner.owner.listPending()).toEqual([])
    enabled = true
    owner.owner.refresh()
    await waitForRelayReady(owner.owner)
    await waitForStickState(stick.stick, 'approved', 4000)
  })
})

describe('malformed and forbidden streams', () => {
  it('refuses an oversized or malformed access header', async () => {
    const s = scope()
    const { relay, owner, stickIdentity } = await setup(s)
    const ownerIdentity = owner.pairStore.identity()
    const client = new RelayClient({
      url: relay.url,
      identity: stickIdentity,
      reconnect: { initialMs: 10, maxMs: 50, jitter: 0 },
      heartbeatTimeoutMs: 1000,
      signinTimeoutMs: 500,
    })
    s.onCleanup(() => { client.stop() })
    client.start()
    await withTimeout(client.whenReady(), 2000, 'raw stick ready')
    const manager = new LinkManager({
      client,
      local: stickIdentity,
      peer: id => id === ownerIdentity.deviceId
        ? { deviceId: ownerIdentity.deviceId, name: ownerIdentity.name, ed25519Public: ownerIdentity.keys.ed25519Public }
        : undefined,
    })
    s.onCleanup(() => { manager.close() })
    const link = await withTimeout(manager.linkTo(ownerIdentity.deviceId), 3000, 'raw stick link')
    const oversized = link.open('access', {
      pcName: 'x'.repeat(10_000),
      system: 'Linux',
      user: 'tester',
      machineId: null,
      softwareVersion: '1',
    })
    await expect(readStream(oversized)).rejects.toThrow()
    const unknown = link.open('access', {
      pcName: 'PC',
      system: 'Linux',
      user: 'tester',
      machineId: null,
      softwareVersion: '1',
      extra: true,
    })
    await expect(readStream(unknown)).rejects.toThrow()
    expect(owner.owner.listPending()).toEqual([])
    const valid = link.open('access', {
      pcName: 'PC',
      system: 'Linux',
      user: 'tester',
      machineId: 'machine-hash-1',
      softwareVersion: '1',
    })
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    expect(pending.pcName).toBe('PC')
    valid.cancel('done')
  })

  it('refuses every other stream kind before and after approval', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const receiver = makeRealReceiver()
    const stick = makeStick(s, stickIdentity, invite, { attachReceiver: receiver.attach })
    stick.stick.start()
    await waitForPending(owner, stickIdentity.deviceId)
    const ownerLink = await owner.owner.linkToStick(stickIdentity.deviceId)
    const before = ownerLink.open('http', { method: 'GET', path: '/api/peer/test', headers: {} })
    await expect(readStream(before)).rejects.toThrow()
    await approvePending(owner, stickIdentity.deviceId)
    await waitForStickState(stick.stick, 'approved')
    await waitFor(() => receiver.attached.length === 1, 2000, 'receiver attached')
    const after = ownerLink.open('http', { method: 'GET', path: '/api/peer/test', headers: {} })
    after.end()
    const response = await readStream(after)
    expect(Buffer.from(response).toString('utf8')).toContain('ok')
    expect(receiver.requests).toHaveLength(1)
    // The stick cannot open http/ws streams to the owner: the owner never attaches a receiver.
    const stickLink = stick.stick.link
    expect(stickLink).toBeDefined()
    for (const [kind, header] of [
      ['http', { method: 'GET', path: '/api/peer/state', headers: {} }],
      ['http', { method: 'GET', path: '/api/connections/pair/verify', headers: {} }],
      ['ws', { path: '/api/remote.mux', headers: {} }],
    ] as const) {
      const stream = stickLink!.open(kind, header)
      await expect(readStream(stream)).rejects.toThrow()
    }
  })

  it('refuses a malformed or oversized access message from the owner', async () => {
    const s = scope()
    const relay = await startRelay(join(s.dir, 'relay-malformed-msg.json'))
    s.onCleanup(() => relay.close())
    const ownerIdentity = makeIdentity('raw-owner')
    relay.server.addOwner({
      deviceId: ownerIdentity.deviceId,
      name: ownerIdentity.name,
      ed25519Public: ownerIdentity.keys.ed25519Public,
    })
    const stickIdentity = makeIdentity('stick')
    const ownerClient = new RelayClient({
      url: relay.url,
      identity: ownerIdentity,
      reconnect: { initialMs: 10, maxMs: 50, jitter: 0 },
      heartbeatTimeoutMs: 1000,
      signinTimeoutMs: 500,
    })
    s.onCleanup(() => { ownerClient.stop() })
    ownerClient.start()
    await withTimeout(ownerClient.whenReady(), 2000, 'raw owner ready')
    await ownerClient.addDevice({
      deviceId: stickIdentity.deviceId,
      name: stickIdentity.name,
      ed25519Public: stickIdentity.keys.ed25519Public,
    })
    const invite = `enpoi-stick-invite:v1:${Buffer.from(JSON.stringify({
      version: 1,
      relayUrl: relay.url,
      owner: {
        version: 1,
        deviceId: ownerIdentity.deviceId,
        name: ownerIdentity.name,
        x25519: ownerIdentity.keys.x25519Public,
        ed25519: ownerIdentity.keys.ed25519Public,
      },
    })).toString('base64url')}`
    const stick = makeStick(s, stickIdentity, invite)
    const ownerManager = new LinkManager({
      client: ownerClient,
      local: ownerIdentity,
      peer: id => id === stickIdentity.deviceId
        ? { deviceId: stickIdentity.deviceId, name: stickIdentity.name, ed25519Public: stickIdentity.keys.ed25519Public }
        : undefined,
    })
    s.onCleanup(() => { ownerManager.close() })
    let count = 0
    ownerManager.onLink((link) => {
      link.onStream('access', async (stream) => {
        count += 1
        const payload = count === 1 ? 'not json\n' : `${'x'.repeat(20_000)}\n`
        await stream.send(new Uint8Array(Buffer.from(payload)))
        stream.end()
      })
    })
    stick.stick.start()
    await waitFor(() => count >= 2, 3000, 'malformed messages sent')
    expect(stick.stick.status().state).not.toBe('approved')
    expect(stick.receiver.attached).toEqual([])
  })

  it('rejects a grant signed by another key or for another stick or machine', async () => {
    const s = scope()
    const relay = await startRelay(join(s.dir, 'relay-raw-owner.json'))
    s.onCleanup(() => relay.close())
    const ownerIdentity = makeIdentity('raw-owner')
    relay.server.addOwner({
      deviceId: ownerIdentity.deviceId,
      name: ownerIdentity.name,
      ed25519Public: ownerIdentity.keys.ed25519Public,
    })
    const stickIdentity = makeIdentity('stick')
    const ownerClient = new RelayClient({
      url: relay.url,
      identity: ownerIdentity,
      reconnect: { initialMs: 10, maxMs: 50, jitter: 0 },
      heartbeatTimeoutMs: 1000,
      signinTimeoutMs: 500,
    })
    s.onCleanup(() => { ownerClient.stop() })
    ownerClient.start()
    await withTimeout(ownerClient.whenReady(), 2000, 'raw owner ready')
    await ownerClient.addDevice({
      deviceId: stickIdentity.deviceId,
      name: stickIdentity.name,
      ed25519Public: stickIdentity.keys.ed25519Public,
    })
    const invite = `enpoi-stick-invite:v1:${Buffer.from(JSON.stringify({
      version: 1,
      relayUrl: relay.url,
      owner: {
        version: 1,
        deviceId: ownerIdentity.deviceId,
        name: ownerIdentity.name,
        x25519: ownerIdentity.keys.x25519Public,
        ed25519: ownerIdentity.keys.ed25519Public,
      },
    })).toString('base64url')}`
    const stick = makeStick(s, stickIdentity, invite)
    const ownerManager = new LinkManager({
      client: ownerClient,
      local: ownerIdentity,
      peer: id => id === stickIdentity.deviceId
        ? { deviceId: stickIdentity.deviceId, name: stickIdentity.name, ed25519Public: stickIdentity.keys.ed25519Public }
        : undefined,
    })
    s.onCleanup(() => { ownerManager.close() })
    const attacker = generateDeviceKeys()
    const base = {
      version: 1 as const,
      grantId: newGrantId(),
      stickId: stickIdentity.deviceId,
      machineId: 'machine-hash-1',
      ownerDeviceId: ownerIdentity.deviceId,
      scope: 'access' as const,
      devices: [ownerIdentity.deviceId],
      models: [],
      issuedAt: Date.now(),
      expiresAt: null,
    }
    const grants = [
      signGrant(base, attacker),
      signGrant({ ...base, grantId: newGrantId(), stickId: '00000000-0000-4000-8000-0000000000cc' }, ownerIdentity.keys),
      signGrant({ ...base, grantId: newGrantId(), machineId: 'other-machine' }, ownerIdentity.keys),
    ]
    ownerManager.onLink((link) => {
      link.onStream('access', async (stream) => {
        for (const grant of grants) {
          await stream.send(new Uint8Array(Buffer.from(`${JSON.stringify({ type: 'approved', grant })}\n`)))
        }
      })
    })
    stick.stick.start()
    await waitFor(() => stick.events.some(event => event.type === 'grant-rejected'), 3000, 'grant rejected')
    expect(stick.stick.status().state).not.toBe('approved')
    expect(stick.receiver.attached).toEqual([])
  })
})


describe('review findings', () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) })

  it('1 a grant revoked while approve is still saving never reaches the stick', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    const approving = owner.owner.approve(stickIdentity.deviceId, { linkId: pending.linkId }).catch(() => undefined)
    const grant = owner.owner.listGrants()[0]
    if (grant !== undefined) await owner.owner.revoke(grant.grantId)
    await approving
    await sleep(200)
    expect(owner.owner.listGrants()).toHaveLength(0)
    expect(stick.stick.status().state).not.toBe('approved')
  })

  it('2 a grant revoked while a known PC reconnects does not end approved', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    const grant = await owner.owner.approve(stickIdentity.deviceId, { linkId: pending.linkId })
    await waitForStickState(stick.stick, 'approved')
    stick.stick.stop()
    await sleep(100)
    await owner.pairStore.removePair(stickIdentity.deviceId)
    const real = owner.pairStore.writeStickPair.bind(owner.pairStore)
    let entered = false
    owner.pairStore.writeStickPair = async (input) => { entered = true; await sleep(150); return await real(input) }
    const second = makeStick(s, stickIdentity, invite)
    second.stick.start()
    await waitFor(() => second.stick.status().state === 'waiting', 3000, 'reconnect waiting')
    expect(entered).toBe(false)
    await owner.owner.revoke(grant.grantId)
    await sleep(200)
    expect(owner.owner.listGrants()).toHaveLength(0)
    expect(second.stick.status().state).not.toBe('approved')
  })

  it('2b a grant revoked while a known PC reconnects without pair removal does not end approved', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    const grant = await owner.owner.approve(stickIdentity.deviceId, { linkId: pending.linkId })
    await waitForStickState(stick.stick, 'approved')
    stick.stick.stop()
    await sleep(100)
    const second = makeStick(s, stickIdentity, invite)
    second.stick.start()
    await waitFor(() => second.stick.status().state !== 'disconnected', 3000, 'reconnect')
    await owner.owner.revoke(grant.grantId)
    await sleep(300)
    expect(owner.owner.listGrants()).toHaveLength(0)
    expect(second.stick.status().state).not.toBe('approved')
  })

  it('3 a PC without a machine id is asked again on every connection', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const noId = async () => ({ ok: false as const, reason: 'no id' })
    const first = makeStick(s, stickIdentity, invite, { machineId: noId })
    first.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    await owner.owner.approve(stickIdentity.deviceId, { linkId: pending.linkId })
    await waitForStickState(first.stick, 'approved')
    first.stick.stop()
    await sleep(100)
    const second = makeStick(s, stickIdentity, invite, {
      machineId: noId,
      pcInfo: { pcName: 'Other PC', system: 'x', user: 'y', softwareVersion: '1' },
    })
    second.stick.start()
    await waitFor(() => second.stick.status().state !== 'disconnected', 3000, 'second connects')
    await sleep(200)
    expect(second.stick.status().state).toBe('waiting')
  })

  it('4 an approval for 30 days stays approved', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    await owner.owner.approve(stickIdentity.deviceId, { linkId: pending.linkId, expiresAt: Date.now() + 30 * 86_400_000 })
    await waitForStickState(stick.stick, 'approved')
    await sleep(200)
    expect(stick.stick.status().state).toBe('approved')
  })

  it('5 approving the request on screen never approves another PC that replaced it', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const first = makeStick(s, stickIdentity, invite)
    first.stick.start()
    const shown = await waitForPending(owner, stickIdentity.deviceId)
    first.stick.stop()
    const second = makeStick(s, stickIdentity, invite, { machineId: async () => ({ ok: true, machineId: 'machine-B' }) })
    second.stick.start()
    await waitFor(() => owner.owner.listPending().find(request => request.machineId === 'machine-B'), 3000, 'second pending')
    await expect(owner.owner.approve(stickIdentity.deviceId, { linkId: shown.linkId })).rejects.toThrow()
    expect(owner.owner.listGrants()).toHaveLength(0)
  })

  it('6 revoking still cuts the live link when the disk write fails', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    const grant = await owner.owner.approve(stickIdentity.deviceId, { linkId: pending.linkId })
    await waitForStickState(stick.stick, 'approved')
    const file = join(owner.storeDir, 'grants.json')
    rmSync(file)
    mkdirSync(join(file, 'x'), { recursive: true })
    await owner.owner.revoke(grant.grantId).catch(() => undefined)
    await sleep(200)
    expect(stick.stick.status().state).not.toBe('approved')
    expect(owner.owner.listGrants()).toHaveLength(0)
  })

  it('7 a stick whose owner is offline does not hammer the relay', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    owner.owner.stop()
    const stick = makeStick(s, stickIdentity, invite, { reaskDelayMs: undefined as never })
    stick.stick.start()
    await sleep(2000)
    const tries = stick.events.filter(event => event.type === 'state' && event.status.state === 'disconnected').length
    expect(tries).toBeLessThanOrEqual(6)
  })

  it('8 a card with a known id but another key does not take over the approvals', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    await owner.owner.approve(stickIdentity.deviceId, { linkId: pending.linkId })
    const forged = { ...stickIdentity, keys: generateDeviceKeys() }
    await owner.owner.registerStick(stickCardOf(forged)).catch(() => undefined)
    const stored = owner.owner.listSticks()[0]
    expect(stored?.ed25519 === stickIdentity.keys.ed25519Public || owner.owner.listGrants().length === 0).toBe(true)
  })

  it('10 removing the stick from the paired devices also ends its access', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    await owner.owner.approve(stickIdentity.deviceId, { linkId: pending.linkId })
    await waitForStickState(stick.stick, 'approved')
    stick.stick.stop()
    await sleep(100)
    await owner.pairStore.removePair(stickIdentity.deviceId)
    const second = makeStick(s, stickIdentity, invite)
    second.stick.start()
    await waitFor(() => second.stick.status().state !== 'disconnected', 3000, 'connects')
    await sleep(200)
    expect(second.stick.status().state).toBe('waiting')
    expect(owner.owner.listGrants()).toHaveLength(0)
  })

  it('11 asking again from the refused notification works', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    let asked = false
    stick.stick.onState((status) => {
      if (status.state === 'refused' && !asked) {
        asked = true
        stick.stick.requestAgain()
      }
    })
    stick.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    await owner.owner.refuse(stickIdentity.deviceId, { linkId: pending.linkId })
    await waitFor(() => owner.owner.listPending()[0], 2500, 'second request')
  })

  it('a auto-approve does not delete a stored grant when a pair write would fail', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const first = makeStick(s, stickIdentity, invite)
    first.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    await owner.owner.approve(stickIdentity.deviceId, { linkId: pending.linkId })
    await waitForStickState(first.stick, 'approved')
    first.stick.stop()
    await sleep(100)
    owner.pairStore.writeStickPair = async () => { throw new Error('temporary pair write failure') }
    const second = makeStick(s, stickIdentity, invite)
    second.stick.start()
    await waitForStickState(second.stick, 'approved', 3000)
    expect(owner.owner.listGrants()).toHaveLength(1)
  })

  it('b a stick with invalid PC info does not re-ask in a tight loop', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite, {
      pcInfo: { pcName: '', system: 's', user: 'u', softwareVersion: '1' },
      reaskDelayMs: undefined as never,
    })
    stick.stick.start()
    await sleep(700)
    const tries = stick.events.filter(event => event.type === 'state' && event.status.state === 'disconnected').length
    expect(tries).toBeLessThanOrEqual(4)
    expect(owner.owner.listPending()).toEqual([])
  })

  it('c a second access stream on one link cannot replace or end the first', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stick = makeStick(s, stickIdentity, invite)
    stick.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    const link = stick.stick.link
    expect(link).toBeDefined()
    const second = link!.open('access', {
      pcName: 'Second PC',
      system: 's',
      user: 'u',
      machineId: 'machine-hash-1',
      softwareVersion: '1',
    })
    await expect(readStream(second)).rejects.toThrow()
    const still = owner.owner.listPending()
    expect(still).toHaveLength(1)
    expect(still[0]?.linkId).toBe(pending.linkId)
    expect(still[0]?.pcName).toBe('Test PC')
  })

  it('f blockStick while the relay is offline removes the stick on the next connection after restart', async () => {
    const s = scope()
    let enabled = true
    const relay = await startRelay(join(s.dir, 'relay-block-offline.json'))
    s.onCleanup(() => relay.close())
    const owner = makeOwner(s, relay.url, { remoteEnabled: () => enabled })
    const ownerIdentity = owner.pairStore.identity()
    relay.server.addOwner({
      deviceId: ownerIdentity.deviceId,
      name: ownerIdentity.name,
      ed25519Public: ownerIdentity.keys.ed25519Public,
    })
    owner.owner.start()
    await waitForRelayReady(owner.owner)
    const stickIdentity = makeIdentity('stick')
    const registered = await owner.owner.registerStick(stickCardOf(stickIdentity), { mode: 'add' })
    const stick = makeStick(s, stickIdentity, registered.invite ?? '')
    stick.stick.start()
    const pending = await waitForPending(owner, stickIdentity.deviceId)
    await owner.owner.approve(stickIdentity.deviceId, { linkId: pending.linkId })
    await waitForStickState(stick.stick, 'approved')
    enabled = false
    owner.owner.refresh()
    expect(owner.owner.relayActive).toBe(false)
    await owner.owner.blockStick(stickIdentity.deviceId)
    expect(relay.server.devices().some(device => device.deviceId === stickIdentity.deviceId)).toBe(true)
    owner.owner.stop()
    const restarted = makeOwner(s, relay.url, {
      pairStore: owner.pairStore,
      storeDir: owner.storeDir,
      remoteEnabled: () => true,
    })
    restarted.owner.start()
    await waitForRelayReady(restarted.owner)
    await waitFor(() => !relay.server.devices().some(device => device.deviceId === stickIdentity.deviceId), 3000, 'blocked stick removed')
  })

  it('12 a damaged stick list is never overwritten after the failed load', async () => {
    const s = scope()
    const { relay, owner, stickIdentity } = await setup(s)
    owner.owner.stop()
    const file = join(owner.storeDir, 'sticks.json')
    writeFileSync(file, '{broken')
    const again = makeOwner(s, relay.url, { storeDir: owner.storeDir, pairStore: owner.pairStore })
    expect(() => { again.owner.start() }).toThrow()
    await again.owner.registerStick(stickCardOf(makeIdentity('new'))).catch(() => undefined)
    expect(readFileSync(file, 'utf8')).toBe('{broken')
    expect(stickIdentity.deviceId.length).toBeGreaterThan(0)
  })
})

describe('moving the stick to another PC', () => {
  it('PC B asks for its own approval and never inherits PC A grant or credential', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stickA = makeStick(s, stickIdentity, invite, {
      machineId: async () => ({ ok: true, machineId: 'machine-A' }),
    })
    stickA.stick.start()
    const pendingA = await waitForPending(owner, stickIdentity.deviceId)
    expect(pendingA.machineId).toBe('machine-A')
    const grantA = await owner.owner.approve(stickIdentity.deviceId, { linkId: pendingA.linkId })
    await waitForStickState(stickA.stick, 'approved')
    const tokenA = stickA.stick.status().grant?.grantId
    expect(tokenA).toBe(grantA.grantId)
    stickA.stick.stop()

    const stickB = makeStick(s, stickIdentity, invite, {
      machineId: async () => ({ ok: true, machineId: 'machine-B' }),
    })
    stickB.stick.start()
    const pendingB = await waitForPending(owner, stickIdentity.deviceId)
    expect(pendingB.machineId).toBe('machine-B')
    expect(pendingB.linkId).not.toBe(pendingA.linkId)
    const waitingB = await waitForStickState(stickB.stick, 'waiting')
    expect(waitingB.grant).toBeUndefined()
    expect(() => stickB.stick.openApproved('model', {})).toThrow(expect.objectContaining({ code: 'not-approved' }) as Error)
    expect(owner.owner.listGrants()).toHaveLength(1)
    expect(owner.owner.listGrants()[0]?.machineId).toBe('machine-A')

    const grantB = await owner.owner.approve(stickIdentity.deviceId, { linkId: pendingB.linkId })
    expect(grantB.grantId).not.toBe(grantA.grantId)
    expect(grantB.machineId).toBe('machine-B')
    const approvedB = await waitForStickState(stickB.stick, 'approved')
    expect(approvedB.grant?.grantId).toBe(grantB.grantId)
    expect(approvedB.grant?.machineId).toBe('machine-B')
  })

  it('a copied stick on two PCs at once cannot use the other PC grant', async () => {
    const s = scope()
    const { owner, stickIdentity, invite } = await setup(s)
    const stickA = makeStick(s, stickIdentity, invite, {
      machineId: async () => ({ ok: true, machineId: 'machine-A' }),
    })
    stickA.stick.start()
    const pendingA = await waitForPending(owner, stickIdentity.deviceId)
    const grantA = await owner.owner.approve(stickIdentity.deviceId, { linkId: pendingA.linkId })
    await waitForStickState(stickA.stick, 'approved')

    // Same stick identity and invite, different PC: the relay replaces A's connection.
    const stickB = makeStick(s, stickIdentity, invite, {
      machineId: async () => ({ ok: true, machineId: 'machine-B' }),
    })
    stickB.stick.start()
    const pendingB = await waitForPending(owner, stickIdentity.deviceId)
    expect(pendingB.machineId).toBe('machine-B')
    const waitingB = await waitForStickState(stickB.stick, 'waiting')
    expect(waitingB.grant).toBeUndefined()
    expect(() => stickB.stick.openApproved('model', {})).toThrow(expect.objectContaining({ code: 'not-approved' }) as Error)
    // A's link was replaced; its grant is still only for machine-A.
    await waitFor(() => stickA.stick.status().state !== 'approved', 3000, 'A link replaced')
    expect(owner.owner.listGrants().map(grant => grant.machineId)).toEqual(['machine-A'])
    expect(grantA.machineId).toBe('machine-A')
  })
})
