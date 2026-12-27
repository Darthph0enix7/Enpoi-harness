import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RelayClient } from '@deepseek-ai/dsh-api-relay/link'
import { generateDeviceKeys } from '@deepseek-ai/dsh-api-peer'
import { decodeInvite } from '../src/card.ts'
import {
  TestScope,
  makeIdentity,
  makeOwner,
  makeStick,
  startRelay,
  stickCardOf,
  waitForRelayReady,
  waitForStickState,
  withTimeout,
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

async function ownerWithRelay(s: TestScope, ticketTtlMs = 1000) {
  const relay = await startRelay(join(s.dir, `relay-${String(Math.random())}.json`), { ticketTtlMs })
  s.onCleanup(() => relay.close())
  const owner = makeOwner(s, relay.url)
  const identity = owner.pairStore.identity()
  relay.server.addOwner({ deviceId: identity.deviceId, name: identity.name, ed25519Public: identity.keys.ed25519Public })
  owner.owner.start()
  await waitForRelayReady(owner.owner)
  return { relay, owner }
}

function clientFor(url: string, identity: ReturnType<typeof makeIdentity>, ticket: string): RelayClient {
  return new RelayClient({
    url,
    identity,
    ticket,
    reconnect: { initialMs: 10, maxMs: 50, jitter: 0 },
    heartbeatTimeoutMs: 1000,
    signinTimeoutMs: 500,
  })
}

describe('one-time tickets', () => {
  it('refuses a ticket used by another device or another key', async () => {
    const s = scope()
    const { relay, owner } = await ownerWithRelay(s)
    const stick = makeIdentity('stick')
    const ticket = await owner.owner.registerStick(stickCardOf(stick), { mode: 'ticket' })
    const invite = ticket.invite ?? ''
    const ticketText = decodeInvite(invite).ticket ?? ''
    const first = clientFor(relay.url, stick, ticketText)
    s.onCleanup(() => { first.stop() })
    first.start()
    await withTimeout(first.whenReady(), 2000, 'first ticket sign-in')
    // The same device reconnecting with the same ticket is already registered.
    const again = clientFor(relay.url, stick, ticketText)
    s.onCleanup(() => { again.stop() })
    again.start()
    await withTimeout(again.whenReady(), 2000, 'same device reconnect')
    // Another device with the same ticket is refused.
    const other = makeIdentity('other')
    const second = clientFor(relay.url, other, ticketText)
    s.onCleanup(() => { second.stop() })
    second.start()
    await expect(withTimeout(second.whenReady(), 2000, 'other device ticket')).rejects.toThrow()
    // The same device id with another key is refused.
    const impostor = { deviceId: stick.deviceId, name: stick.name, keys: generateDeviceKeys() }
    const third = clientFor(relay.url, impostor, ticketText)
    s.onCleanup(() => { third.stop() })
    third.start()
    await expect(withTimeout(third.whenReady(), 2000, 'impostor ticket')).rejects.toThrow()
  })

  it('refuses an expired ticket', async () => {
    const s = scope()
    const { relay, owner } = await ownerWithRelay(s, 30)
    const stick = makeIdentity('stick')
    const registered = await owner.owner.registerStick(stickCardOf(stick), { mode: 'ticket' })
    const invite = registered.invite ?? ''
    const ticketText = decodeInvite(invite).ticket ?? ''
    await new Promise<void>((resolve) => { setTimeout(resolve, 80) })
    const client = clientFor(relay.url, stick, ticketText)
    s.onCleanup(() => { client.stop() })
    client.start()
    await expect(withTimeout(client.whenReady(), 2000, 'expired ticket')).rejects.toThrow()
  })

  it('surfaces an expired ticket on the stick client without creating a pending request', async () => {
    const s = scope()
    const { owner } = await ownerWithRelay(s, 30)
    const stickIdentity = makeIdentity('stick')
    const registered = await owner.owner.registerStick(stickCardOf(stickIdentity), { mode: 'ticket' })
    await new Promise<void>((resolve) => { setTimeout(resolve, 80) })
    const stick = makeStick(s, stickIdentity, registered.invite ?? '')
    stick.stick.start()
    await waitForStickState(stick.stick, 'disconnected', 2000)
    expect(owner.owner.listPending()).toEqual([])
  })
})
