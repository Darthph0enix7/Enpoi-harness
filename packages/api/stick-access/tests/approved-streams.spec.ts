import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LinkStream, SecureLink } from '@deepseek-ai/dsh-api-relay/link'
import type { SignedGrant } from '../src/grant.ts'
import { StickAccessOpenError } from '../src/stick.ts'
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
  type StickHarness,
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

interface ApprovedSetup {
  readonly relay: TestRelay
  readonly owner: OwnerHarness
  readonly stick: StickHarness
  readonly stickId: string
  readonly grant: SignedGrant
}

async function approvedSetup(
  s: TestScope,
  options: { readonly expiresAt?: number; readonly remoteEnabled?: () => boolean } = {},
): Promise<ApprovedSetup> {
  const relay = await startRelay(join(s.dir, 'relay.json'))
  s.onCleanup(() => relay.close())
  const owner = makeOwner(s, relay.url, {
    ...options.remoteEnabled === undefined ? {} : { remoteEnabled: options.remoteEnabled },
  })
  const ownerIdentity = owner.pairStore.identity()
  relay.server.addOwner({
    deviceId: ownerIdentity.deviceId,
    name: ownerIdentity.name,
    ed25519Public: ownerIdentity.keys.ed25519Public,
  })
  owner.owner.start()
  await waitForRelayReady(owner.owner)
  const stickIdentity = makeIdentity('stick')
  const registered = await owner.owner.registerStick(stickCardOf(stickIdentity))
  if (registered.invite === undefined) throw new Error('registration did not return an invite')
  const stick = makeStick(s, stickIdentity, registered.invite)
  stick.stick.start()
  await waitForStickState(stick.stick, 'waiting')
  const pending = await waitFor(() => owner.owner.listPending().find(request => request.stickId === stickIdentity.deviceId), 5000, 'pending request')
  const grant = await owner.owner.approve(stickIdentity.deviceId, {
    linkId: pending.linkId,
    ...options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt },
  })
  await waitForStickState(stick.stick, 'approved')
  return { relay, owner, stick, stickId: stickIdentity.deviceId, grant }
}

function makeHandler(): {
  readonly handler: (stream: LinkStream, grant: SignedGrant) => Promise<void>
  readonly opened: Array<{ readonly stream: LinkStream; readonly grant: SignedGrant }>
} {
  const opened: Array<{ readonly stream: LinkStream; readonly grant: SignedGrant }> = []
  return {
    opened,
    handler: async (stream, grant) => {
      opened.push({ stream, grant })
      await new Promise<void>((resolve) => {
        if (stream.signal.aborted) {
          resolve()
          return
        }
        stream.signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    },
  }
}

const header = { v: 1, requestId: 'req-1', op: 'list' } as const

interface OwnerInternals {
  readonly sessions: Map<string, { readonly stream: LinkStream; readonly link: SecureLink }>
}

function sessionOf(owner: OwnerHarness['owner'], stickId: string): { readonly stream: LinkStream; readonly link: SecureLink } | undefined {
  return (owner as unknown as OwnerInternals).sessions.get(stickId)
}

describe('approved stream kinds', () => {
  it('refuses to serve the access kind and refuses openApproved before approval', async () => {
    const s = scope()
    const relay = await startRelay(join(s.dir, 'relay.json'))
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
    expect(() => owner.owner.serveApproved('access', async () => { /* reserved */ })).toThrow(/access/)
    const stickIdentity = makeIdentity('stick')
    const registered = await owner.owner.registerStick(stickCardOf(stickIdentity))
    const stick = makeStick(s, stickIdentity, registered.invite ?? '')
    stick.stick.start()
    await waitForStickState(stick.stick, 'waiting')
    expect(() => stick.stick.openApproved('model', header)).toThrow(StickAccessOpenError)
    try {
      stick.stick.openApproved('model', header)
    } catch (error) {
      expect(error).toBeInstanceOf(StickAccessOpenError)
      expect((error as StickAccessOpenError).code).toBe('not-approved')
    }
  })

  it('refuses a stream before approval and serves one after approval with the verified grant', async () => {
    const s = scope()
    const relay = await startRelay(join(s.dir, 'relay.json'))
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
    const { handler, opened } = makeHandler()
    const dispose = owner.owner.serveApproved('model', handler)
    s.onCleanup(dispose)
    const stickIdentity = makeIdentity('stick')
    const registered = await owner.owner.registerStick(stickCardOf(stickIdentity))
    const stick = makeStick(s, stickIdentity, registered.invite ?? '')
    stick.stick.start()
    await waitForStickState(stick.stick, 'waiting')
    const link = stick.stick.link
    expect(link).toBeDefined()
    const early = link!.open('model', header)
    await expect((async () => {
      for await (const _chunk of early) { /* refused */ }
    })()).rejects.toThrow(/not-approved/)
    const pending = await waitFor(() => owner.owner.listPending().find(request => request.stickId === stickIdentity.deviceId), 5000, 'pending request')
    const grant = await owner.owner.approve(stickIdentity.deviceId, { linkId: pending.linkId })
    await waitForStickState(stick.stick, 'approved')
    const stream = stick.stick.openApproved('model', header)
    await waitFor(() => opened.length === 1, 5000, 'handler called')
    expect(opened[0]?.grant.grantId).toBe(grant.grantId)
    expect(opened[0]?.grant.stickId).toBe(stickIdentity.deviceId)
    expect(opened[0]?.stream.header).toEqual(header)
    dispose()
    await waitFor(() => stream.signal.aborted, 5000, 'stream cancelled by disposer')
  })

  it('cancels running streams on revoke, block, pair removal, link close, relay stop, service stop, and expiry', async () => {
    const cases: Array<{
      readonly name: string
      readonly run: (setup: ApprovedSetup, s: TestScope) => Promise<void>
    }> = [
      {
        name: 'revoke',
        run: async (setup) => { await setup.owner.owner.revoke(setup.grant.grantId) },
      },
      {
        name: 'block',
        run: async (setup) => { await setup.owner.owner.blockStick(setup.stickId) },
      },
      {
        name: 'pair removal',
        run: async (setup) => { await setup.owner.pairStore.removePair(setup.stickId) },
      },
      {
        name: 'link close',
        run: async (setup) => { setup.stick.stick.link?.close('test') },
      },
      {
        name: 'relay stop',
        run: async (setup) => { setup.owner.owner.stop() },
      },
      {
        name: 'service stop',
        run: async (setup) => { setup.owner.owner.stop() },
      },
    ]
    for (const entry of cases) {
      const s = scope()
      const setup = await approvedSetup(s)
      const { handler, opened } = makeHandler()
      const dispose = setup.owner.owner.serveApproved('model', handler)
      s.onCleanup(dispose)
      const stream = setup.stick.stick.openApproved('model', header)
      await waitFor(() => opened.length === 1, 5000, `${entry.name}: handler called`)
      await entry.run(setup, s)
      await waitFor(() => stream.signal.aborted, 5000, `${entry.name}: stream cancelled`)
      await waitFor(() => opened[0]?.stream.signal.aborted === true, 5000, `${entry.name}: owner stream cancelled`)
    }
  })

  it('cancels running streams when the grant expires', async () => {
    const s = scope()
    const setup = await approvedSetup(s, { expiresAt: Date.now() + 150 })
    const { handler, opened } = makeHandler()
    const dispose = setup.owner.owner.serveApproved('model', handler)
    s.onCleanup(dispose)
    const stream = setup.stick.stick.openApproved('model', header)
    await waitFor(() => opened.length === 1, 5000, 'handler called')
    await waitFor(() => stream.signal.aborted, 5000, 'stream cancelled by expiry')
    await waitFor(() => opened[0]?.stream.signal.aborted === true, 5000, 'owner stream cancelled by expiry')
  })

  it('refuses a second handler for the same stream kind', async () => {
    const s = scope()
    const setup = await approvedSetup(s)
    const first = setup.owner.owner.serveApproved('model', async () => { /* first */ })
    s.onCleanup(first)
    expect(() => setup.owner.owner.serveApproved('model', async () => { /* second */ })).toThrow(/already served/)
    first()
    const second = setup.owner.owner.serveApproved('model', async () => { /* second */ })
    s.onCleanup(second)
  })

  it('cancels approved streams and closes the link even when the revoked send stalls', async () => {
    const s = scope()
    const setup = await approvedSetup(s)
    const { handler, opened } = makeHandler()
    const dispose = setup.owner.owner.serveApproved('model', handler)
    s.onCleanup(dispose)
    const stream = setup.stick.stick.openApproved('model', header)
    await waitFor(() => opened.length === 1, 5000, 'handler called')
    const session = sessionOf(setup.owner.owner, setup.stickId)
    expect(session).toBeDefined()
    const originalSend = session!.stream.send.bind(session!.stream)
    session!.stream.send = () => new Promise<void>(() => { /* stalled */ })
    const linkClosed = session!.link.closed
    const revoking = setup.owner.owner.revoke(setup.grant.grantId)
    await waitFor(() => stream.signal.aborted, 1000, 'stream cancelled promptly')
    await withTimeout(linkClosed, 1000, 'link closed promptly')
    await withTimeout(revoking, 1000, 'revoke resolved promptly')
    expect(opened[0]?.stream.signal.aborted).toBe(true)
    session!.stream.send = originalSend
  })

  it('cancels running streams when the relay stops through the remote switch', async () => {
    const s = scope()
    let enabled = true
    const setup = await approvedSetup(s, { remoteEnabled: () => enabled })
    const { handler, opened } = makeHandler()
    const dispose = setup.owner.owner.serveApproved('model', handler)
    s.onCleanup(dispose)
    const stream = setup.stick.stick.openApproved('model', header)
    await waitFor(() => opened.length === 1, 5000, 'handler called')
    enabled = false
    setup.owner.owner.refresh()
    await waitFor(() => stream.signal.aborted, 5000, 'stream cancelled by relay stop')
    await waitFor(() => opened[0]?.stream.signal.aborted === true, 5000, 'owner stream cancelled by relay stop')
  })
})
