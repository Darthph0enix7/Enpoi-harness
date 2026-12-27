/**
 * Stick Host service: no invite means no client, invite persistence, ticket
 * removal after sign-in, client replacement events, and fast startup with an
 * unreachable relay.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeInvite, encodeInvite } from '../src/card.ts'
import { TestScope, makeIdentity, waitFor, waitForAsync, withTimeout } from './helpers.ts'
import { makeOwnerHost, makeStickHost } from './host-helpers.ts'

const scopes: TestScope[] = []
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.close()
})

function scope(): TestScope {
  const created = new TestScope()
  scopes.push(created)
  return created
}

describe('stickAccessStick Remote namespace', () => {
  it('refuses a session without owner access', async () => {
    const s = scope()
    const host = makeStickHost(s)
    await expect(host.guest.stickAccessStick.state()).rejects.toMatchObject({ code: 'stick-access/owner-required' })
    await expect(host.guest.stickAccessStick.importInvite('bad')).rejects.toMatchObject({ code: 'stick-access/owner-required' })
  })

  it('has no client and no invite file without an invite', async () => {
    const s = scope()
    const host = makeStickHost(s)
    expect(host.service.client).toBeUndefined()
    const state = await host.owner.stickAccessStick.state()
    expect(state.hasInvite).toBe(false)
    expect(state.state).toBe('disconnected')
    expect(existsSync(join(host.storeDir, 'invite.txt'))).toBe(false)
    expect(existsSync(join(host.storeDir, 'identity.json'))).toBe(true)
  })

  it('persists the invite, drops the used ticket, and survives a restart', async () => {
    const s = scope()
    const owner = await makeOwnerHost(s)
    await withTimeout(owner.service.owner.whenRelayReady(), 3000, 'owner relay ready')
    const first = makeStickHost(s, {
      machineId: async () => ({ ok: true, machineId: 'machine-stick' }),
      pcInfo: { pcName: 'Stick PC', system: 'Linux', user: 'tester', softwareVersion: '1.0' },
    })
    const card = await first.owner.stickAccessStick.card()
    const registered = await owner.owner.stickAccess.registerStick({ card, mode: 'ticket' })
    const invite = registered.invite ?? ''
    expect(decodeInvite(invite).ticket).toBeDefined()
    const events: Array<unknown> = []
    first.ctx.on('stick-access/client-changed', (client) => { events.push(client) })
    const imported = await first.owner.stickAccessStick.importInvite(invite)
    expect(imported.hasInvite).toBe(true)
    expect(first.service.client).toBeDefined()
    expect(events.length).toBe(1)
    expect(events[0]).toBe(first.service.client)
    await withTimeout(first.service.client!.whenRelayReady(), 3000, 'stick relay ready')
    const invitePath = join(first.storeDir, 'invite.txt')
    await waitFor(() => decodeInvite(readFileSync(invitePath, 'utf8')).ticket === undefined, 3000, 'ticket dropped')
    const cardBefore = await first.owner.stickAccessStick.card()
    await first.ctx.fiber.dispose()
    const second = makeStickHost(s, { storeDir: first.storeDir })
    expect(second.service.client).toBeDefined()
    const state = await second.owner.stickAccessStick.state()
    expect(state.hasInvite).toBe(true)
    expect(state.card).toBe(cardBefore)
    expect(decodeInvite(readFileSync(invitePath, 'utf8')).ticket).toBeUndefined()
    const disconnected = await second.owner.stickAccessStick.disconnect()
    expect(disconnected.hasInvite).toBe(false)
    expect(second.service.client).toBeUndefined()
    expect(existsSync(invitePath)).toBe(false)
  })

  it('does not delay startup when the relay is unreachable', async () => {
    const s = scope()
    const ownerIdentity = makeIdentity('owner')
    const invite = encodeInvite({
      version: 1,
      relayUrl: 'ws://127.0.0.1:1',
      owner: {
        version: 1,
        deviceId: ownerIdentity.deviceId,
        name: ownerIdentity.name,
        x25519: ownerIdentity.keys.x25519Public,
        ed25519: ownerIdentity.keys.ed25519Public,
      },
    })
    const host = makeStickHost(s)
    const started = performance.now()
    const state = await host.owner.stickAccessStick.importInvite(invite)
    const elapsed = performance.now() - started
    expect(state.hasInvite).toBe(true)
    expect(host.service.client).toBeDefined()
    expect(elapsed).toBeLessThan(500)
  })

  it('rebuilds the client when the local web server appears', async () => {
    const s = scope()
    const owner = await makeOwnerHost(s)
    await withTimeout(owner.service.owner.whenRelayReady(), 3000, 'owner relay ready')
    const stick = makeStickHost(s, {
      machineId: async () => ({ ok: true, machineId: 'machine-stick' }),
      pcInfo: { pcName: 'Stick PC', system: 'Linux', user: 'tester', softwareVersion: '1.0' },
    })
    const card = await stick.owner.stickAccessStick.card()
    const registered = await owner.owner.stickAccess.registerStick({ card, mode: 'ticket' })
    const clients: Array<unknown> = []
    stick.ctx.on('stick-access/client-changed', (client) => { clients.push(client) })
    await stick.owner.stickAccessStick.importInvite(registered.invite ?? '')
    expect(clients).toHaveLength(1)
    stick.ctx.provide('webServer', { port: 4321, protocol: 'http:' } as never)
    await waitFor(() => clients.length >= 2, 2000, 'client rebuilt for web server')
    expect(clients[1]).not.toBe(clients[0])
  })

  it('never writes a grant to the stick store', async () => {
    const s = scope()
    const owner = await makeOwnerHost(s)
    await withTimeout(owner.service.owner.whenRelayReady(), 3000, 'owner relay ready')
    const stick = makeStickHost(s, {
      machineId: async () => ({ ok: true, machineId: 'machine-stick' }),
      pcInfo: { pcName: 'Stick PC', system: 'Linux', user: 'tester', softwareVersion: '1.0' },
    })
    const card = await stick.owner.stickAccessStick.card()
    const registered = await owner.owner.stickAccess.registerStick({ card, mode: 'ticket' })
    await stick.owner.stickAccessStick.importInvite(registered.invite ?? '')
    const pending = await waitForAsync(async () => (await owner.owner.stickAccess.listPending())[0], 3000, 'pending')
    const grant = await owner.owner.stickAccess.approve({ stickId: pending.stickId, linkId: pending.linkId })
    await waitForAsync(async () => (await stick.owner.stickAccessStick.state()).state === 'approved', 3000, 'stick approved')
    const files = readdirSync(stick.storeDir)
    expect(files).not.toContain('grants.json')
    for (const file of files) {
      expect(readFileSync(join(stick.storeDir, file), 'utf8')).not.toContain(grant.grantId)
    }
  })
})
