import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { makeIdentity, makeOwner, makeStick, startRelay, stickCardOf, TestScope, waitFor, waitForRelayReady, waitForStickState, type TestRelay } from './helpers.ts'

const sleep = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms) })

describe('revoking and reconnecting', () => {
  let scope: TestScope
  let relay: TestRelay
  beforeEach(async () => {
    scope = new TestScope()
    relay = await startRelay(join(scope.dir, 'relay.json'))
    scope.onCleanup(() => relay.close())
  })
  afterEach(async () => { await scope.close() })

  async function setup(machineId: string | null = 'machine-hash-1') {
    const h = makeOwner(scope, relay.url)
    const id = h.pairStore.identity()
    relay.server.addOwner({ deviceId: id.deviceId, name: id.name, ed25519Public: id.keys.ed25519Public })
    h.owner.start()
    await waitForRelayReady(h.owner)
    const identity = makeIdentity('stick')
    const { invite } = await h.owner.registerStick(stickCardOf(identity))
    const provider = async () => machineId === null
      ? { ok: false as const, reason: 'unreadable' }
      : { ok: true as const, machineId }
    const s = makeStick(scope, identity, invite!, { machineId: provider })
    s.stick.start()
    await waitForStickState(s.stick, 'waiting')
    const pending = await waitFor(() => h.owner.listPending()[0])
    return { ...h, ...s, identity, invite: invite!, pending, provider }
  }

  it('approving again after a revoke restores the pair entry and later reconnects need no question', async () => {
    const t = await setup()
    const first = await t.owner.approve(t.identity.deviceId, { linkId: t.pending.linkId })
    await waitForStickState(t.stick, 'approved')
    await t.owner.revoke(first.grantId)
    await waitForStickState(t.stick, 'revoked')
    await sleep(100)
    t.stick.requestAgain()
    const again = await waitFor(() => t.owner.listPending()[0])
    await t.owner.approve(t.identity.deviceId, { linkId: again.linkId })
    await waitForStickState(t.stick, 'approved')
    expect(t.pairStore.isStickPair(t.identity.deviceId)).toBe(true)
    t.stick.stop()
    await sleep(100)
    const next = makeStick(scope, t.identity, t.invite, { machineId: t.provider })
    next.stick.start()
    await waitForStickState(next.stick, 'approved')
    expect(t.owner.listPending()).toHaveLength(0)
  })

  it('asking again while a request is open keeps that request and its code', async () => {
    const t = await setup()
    const code = t.stick.status().code
    expect(code).toBe(t.pending.code)
    t.stick.requestAgain()
    await sleep(200)
    expect(t.stick.status()).toMatchObject({ state: 'waiting', code })
    expect(t.owner.listPending().map(request => request.linkId)).toEqual([t.pending.linkId])
    await t.owner.approve(t.identity.deviceId, { linkId: t.pending.linkId })
    await waitForStickState(t.stick, 'approved')
    t.stick.requestAgain()
    await sleep(100)
    expect(t.stick.status().state).toBe('approved')
  })

  it('ignores an approval that arrives after its connection closed', async () => {
    const t = await setup()
    const grant = await t.owner.approve(t.identity.deviceId, { linkId: t.pending.linkId })
    await waitForStickState(t.stick, 'approved')
    const link = t.stick.link!
    t.owner.stop()
    await waitForStickState(t.stick, 'disconnected')
    const attached = t.receiver.attached.length
    const late = t.stick as unknown as { handleMessage(from: typeof link, message: unknown): void }
    late.handleMessage(link, { type: 'approved', grant })
    expect(t.stick.status().state).toBe('disconnected')
    expect(t.stick.status().grant).toBeUndefined()
    expect(t.receiver.attached.length).toBe(attached)
  })

  it('attaches the receiver to the newest connection only', async () => {
    const t = await setup()
    await t.owner.approve(t.identity.deviceId, { linkId: t.pending.linkId })
    await waitForStickState(t.stick, 'approved')
    for (let i = 0; i < 6; i++) {
      const old = t.stick.link
      old?.close('test')
      await waitFor(() => t.stick.link !== undefined && t.stick.link !== old && t.stick.status().state === 'approved')
      await sleep(30)
      expect(t.receiver.attached.length - t.receiver.detached.length).toBe(1)
    }
  })

  it('asking again immediately after a revoke is not cut off by the late pair removal', async () => {
    const t = await setup()
    const first = await t.owner.approve(t.identity.deviceId, { linkId: t.pending.linkId })
    await waitForStickState(t.stick, 'approved')
    const revoking = t.owner.revoke(first.grantId)
    await waitForStickState(t.stick, 'revoked')
    t.stick.requestAgain()
    await revoking
    await waitFor(() => t.owner.listPending()[0])
    await sleep(300)
    expect(t.stick.status().state).toBe('waiting')
  })

  it('a revoke while the PC reconnects never ends in access', async () => {
    for (let i = 0; i < 8; i++) {
      const t = await setup()
      const grant = await t.owner.approve(t.identity.deviceId, { linkId: t.pending.linkId })
      await waitForStickState(t.stick, 'approved')
      t.stick.link?.close('test')
      await sleep(i * 6)
      expect(await t.owner.revoke(grant.grantId)).toBe(true)
      await sleep(250)
      expect(t.stick.status().state).not.toBe('approved')
      expect(t.receiver.attached.length).toBe(t.receiver.detached.length)
      expect(t.owner.listGrants()).toHaveLength(0)
      t.stick.stop()
      t.owner.stop()
    }
  })

  it('a PC without a readable id must ask again after a reconnect', async () => {
    const t = await setup(null)
    await t.owner.approve(t.identity.deviceId, { linkId: t.pending.linkId })
    await waitForStickState(t.stick, 'approved')
    t.stick.link?.close('test')
    await waitFor(() => t.owner.listPending()[0])
    await sleep(200)
    expect(t.stick.status().state).toBe('waiting')
    expect(t.owner.listGrants()).toHaveLength(0)
  })
})
