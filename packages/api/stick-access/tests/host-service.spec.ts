/**
 * Owner Host service: owner gate, safe views, relay address setting, remote
 * switch, and stale request refusal.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { TestScope, makeIdentity, makeStick, stickCardOf, waitFor, waitForAsync, waitForStickState, withTimeout } from './helpers.ts'
import { makeOwnerHost, type OwnerHost } from './host-helpers.ts'

const scopes: TestScope[] = []
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.close()
})

function scope(): TestScope {
  const created = new TestScope()
  scopes.push(created)
  return created
}

async function readyOwner(options: Parameters<typeof makeOwnerHost>[1] = {}): Promise<OwnerHost> {
  const s = scope()
  const host = await makeOwnerHost(s, options)
  await withTimeout(host.service.owner.whenRelayReady(), 3000, 'owner relay ready')
  return host
}

describe('stickAccess Remote namespace', () => {
  it('refuses a session without owner access', async () => {
    const host = await readyOwner()
    await expect(host.guest.stickAccess.status()).rejects.toMatchObject({ code: 'stick-access/owner-required' })
    await expect(host.guest.stickAccess.listSticks()).rejects.toMatchObject({ code: 'stick-access/owner-required' })
    await expect(host.guest.stickAccess.setRelayUrl('')).rejects.toMatchObject({ code: 'stick-access/owner-required' })
    await expect(host.guest.stickAccess.approve({ stickId: 'x', linkId: 'y' })).rejects.toMatchObject({ code: 'stick-access/owner-required' })
  })

  it('returns no private keys, tickets, or signatures and forwards safe events', async () => {
    const host = await readyOwner()
    const events: unknown[] = []
    host.ctx.on('stick-access/changed', (event) => { events.push(event) })
    const stickIdentity = makeIdentity('stick')
    const registered = await host.owner.stickAccess.registerStick({ card: stickCardOf(stickIdentity), mode: 'ticket' })
    expect(registered.invite).toBeDefined()
    expect(JSON.stringify(registered.stick)).not.toContain('Private')
    expect(JSON.stringify(registered.stick)).not.toContain('x25519')
    expect(JSON.stringify(registered.stick)).not.toContain('ed25519')
    const sticks = await host.owner.stickAccess.listSticks()
    expect(JSON.stringify(sticks)).not.toContain('Private')
    expect(JSON.stringify(sticks)).not.toContain('ticket')
    const stick = makeStick(scope(), stickIdentity, registered.invite ?? '')
    stick.stick.start()
    const pending = await waitForAsync(async () => (await host.owner.stickAccess.listPending())[0], 3000, 'pending')
    expect(JSON.stringify(pending)).not.toContain('signature')
    const grant = await host.owner.stickAccess.approve({ stickId: stickIdentity.deviceId, linkId: pending.linkId })
    expect(JSON.stringify(grant)).not.toContain('signature')
    const grants = await host.owner.stickAccess.listGrants()
    expect(JSON.stringify(grants)).not.toContain('signature')
    expect(grants[0]).toMatchObject({ pcName: pending.pcName, system: pending.system, user: pending.user })
    await waitForStickState(stick.stick, 'approved')
    await waitFor(() => events.some(event => (event as { type?: string }).type === 'approved'), 2000, 'approved event')
    for (const event of events) {
      expect(JSON.stringify(event)).not.toContain('signature')
      expect(JSON.stringify(event)).not.toContain('Private')
    }
  })

  it('sets, changes, and clears the relay address at runtime', async () => {
    const s = scope()
    const host = await makeOwnerHost(s, { relayUrl: '', settingsUrl: '' })
    expect(host.service.owner.relayActive).toBe(false)
    expect(host.owner.stickAccess.getRelayUrl()).toBe('')
    const status = await host.owner.stickAccess.setRelayUrl(host.relay.url)
    expect(status.relayUrl).toBe(host.relay.url)
    expect(host.owner.stickAccess.getRelayUrl()).toBe(host.relay.url)
    expect(status.relayActive).toBe(true)
    await withTimeout(host.service.owner.whenRelayReady(), 3000, 'relay ready after set')
    const cleared = await host.owner.stickAccess.setRelayUrl('')
    expect(cleared.relayUrl).toBe('')
    expect(cleared.relayActive).toBe(false)
    await expect(host.owner.stickAccess.setRelayUrl('ws://relay.example.test')).rejects.toMatchObject({ code: 'stick-access/invalid-relay-url' })
    await expect(host.owner.stickAccess.setRelayUrl('https://relay.example.test')).rejects.toMatchObject({ code: 'stick-access/invalid-relay-url' })
    const again = await host.owner.stickAccess.setRelayUrl(host.relay.url)
    expect(again.relayActive).toBe(true)
    await withTimeout(host.service.owner.whenRelayReady(), 3000, 'relay ready after re-set')
    host.settings.state.relayUrl = ''
    host.ctx.emit('settings/document-updated', 'stick-access' as never, 2)
    await waitFor(() => !host.service.owner.relayActive, 2000, 'relay stopped by setting')
  })

  it('stops and restarts the relay when Remote connection is switched off and on', async () => {
    const host = await readyOwner()
    host.connections.state.enabled = false
    host.ctx.emit('connections/status-changed', {} as never)
    await waitFor(() => !host.service.owner.relayActive, 2000, 'relay stopped')
    host.connections.state.enabled = true
    host.ctx.emit('connections/status-changed', {} as never)
    await waitFor(() => host.service.owner.relayActive, 2000, 'relay restarted')
    await withTimeout(host.service.owner.whenRelayReady(), 3000, 'relay ready again')
  })

  it('blocks a stick through the Remote method', async () => {
    const host = await readyOwner()
    const stickIdentity = makeIdentity('stick')
    await host.owner.stickAccess.registerStick({ card: stickCardOf(stickIdentity), mode: 'ticket' })
    expect(await host.owner.stickAccess.listSticks()).toHaveLength(1)
    await host.owner.stickAccess.block(stickIdentity.deviceId)
    expect(await host.owner.stickAccess.listSticks()).toEqual([])
  })

  it('refuses a stale linkId and never approves another request', async () => {
    const host = await readyOwner()
    const stickIdentity = makeIdentity('stick')
    const registered = await host.owner.stickAccess.registerStick({ card: stickCardOf(stickIdentity), mode: 'ticket' })
    const stick = makeStick(scope(), stickIdentity, registered.invite ?? '')
    stick.stick.start()
    const pending = await waitForAsync(async () => (await host.owner.stickAccess.listPending())[0], 3000, 'pending')
    await expect(host.owner.stickAccess.approve({ stickId: stickIdentity.deviceId, linkId: 'stale-link' }))
      .rejects.toMatchObject({ code: 'stick-access/stale-request' })
    await expect(host.owner.stickAccess.refuse({ stickId: stickIdentity.deviceId, linkId: 'stale-link' }))
      .rejects.toMatchObject({ code: 'stick-access/stale-request' })
    expect(await host.owner.stickAccess.listGrants()).toEqual([])
    const grant = await host.owner.stickAccess.approve({ stickId: stickIdentity.deviceId, linkId: pending.linkId })
    expect(grant.stickId).toBe(stickIdentity.deviceId)
    await waitForStickState(stick.stick, 'approved')
  })
})
