/**
 * Sharing password, try counter, configuration, lease manager, and broker
 * sign-in races. No network: stores, monotonic lease timers, and direct broker
 * calls with a fake link.
 */
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SecureLink } from '@deepseek-ai/dsh-api-relay/link'
import type { SignedGrant } from '@deepseek-ai/dsh-api-stick-access'
import { LeaseManager, LEASE_HARD_IDLE_LIMIT_MS, LEASE_IDLE_TIMEOUT_MS, LEASE_LINK_LOSS_GRACE_MS } from '../src/lease.ts'
import { SharedModelBroker } from '../src/owner.ts'
import { SharedModelStickRemoteService } from '../src/stick-remote-service.ts'
import type { SharedModelStick } from '../src/stick.ts'
import {
  DEFAULT_SHARING_SELECTOR,
  MAX_SHARING_TRIES,
  resolveLeaseModels,
  SharingConfigStore,
  SharingPasswordStore,
  SharingTriesStore,
  validateSharedModels,
  validateSharingSelector,
  type SharingConfig,
} from '../src/sharing.ts'
import type { OfferableModel } from '../src/protocol.ts'
import { makeLlmContext, ScriptedLlm, TestScope } from './helpers.ts'
import type { RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'

const scopes: TestScope[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const scope of scopes.splice(0)) await scope.close()
})

function scope(): TestScope {
  const created = new TestScope()
  scopes.push(created)
  return created
}

function fakeLink(): SecureLink {
  let resolveClosed: (reason: string) => void = () => {}
  const closed = new Promise<string>((resolve) => { resolveClosed = resolve })
  return {
    peer: { deviceId: 'stick-1', name: 'Stick' },
    open: () => { throw new Error('not used') },
    onStream: () => () => {},
    close: (reason: string) => { resolveClosed(reason) },
    closed,
  }
}

function grant(overrides: Partial<SignedGrant> = {}): SignedGrant {
  return {
    version: 1,
    grantId: 'grant-1',
    stickId: 'stick-1',
    machineId: 'machine-1',
    ownerDeviceId: 'owner-1',
    scope: 'access',
    devices: ['owner-1'],
    models: [],
    issuedAt: 1000,
    expiresAt: null,
    signature: 'signature',
    ...overrides,
  }
}

const offerable: readonly OfferableModel[] = [
  { provider: 'p1', model: 'deepseek-chat', name: 'DeepSeek Chat' },
  { provider: 'p1', model: 'other-model', name: 'Other' },
  { provider: 'p2', model: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
]

describe('sharing password store', () => {
  it('stores a scrypt hash with a random salt in a 0600 file and verifies in constant time', async () => {
    const s = scope()
    const path = join(s.dir, 'sharing-password.json')
    const store = new SharingPasswordStore({ path })
    expect(store.configured).toBe(false)
    await expect(store.set('short')).rejects.toThrow(/at least 8/)
    await store.set('correct horse battery')
    expect(store.configured).toBe(true)
    const raw = readFileSync(path, 'utf8')
    expect(raw).not.toContain('correct horse battery')
    const parsed = JSON.parse(raw) as { salt: string; hash: string; n: number; r: number; p: number; keylen: number }
    expect(parsed.salt.length).toBeGreaterThan(10)
    expect(parsed.hash.length).toBeGreaterThan(10)
    expect(parsed.n).toBeGreaterThanOrEqual(16384)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(await store.verify('correct horse battery')).toBe(true)
    expect(await store.verify('wrong password')).toBe(false)
    const firstSalt = parsed.salt
    await store.set('another password')
    const second = JSON.parse(readFileSync(path, 'utf8')) as { salt: string }
    expect(second.salt).not.toBe(firstSalt)
    expect(await store.verify('correct horse battery')).toBe(false)
    expect(await store.verify('another password')).toBe(true)
    await store.remove()
    expect(store.configured).toBe(false)
    expect(await store.verify('another password')).toBe(false)
  })

  it('treats a damaged file as not configured and never returns the hash', async () => {
    const s = scope()
    const path = join(s.dir, 'sharing-password.json')
    writeFileSync(path, '{"version":1,"salt":"x","hash":"y","n":1,"r":1,"p":1,"keylen":1,"extra":true}\n', { mode: 0o600 })
    const store = new SharingPasswordStore({ path })
    expect(store.configured).toBe(false)
    expect(store.isDamaged).toBe(true)
    expect(JSON.stringify(store)).not.toContain('hash')
  })
})

describe('sharing try counter', () => {
  it('is per stick, survives a restart, locks at five, and unlocks', async () => {
    const s = scope()
    const path = join(s.dir, 'sharing-tries.json')
    const store = new SharingTriesStore({ path })
    expect(store.get('stick-a')).toEqual({ tries: 0, locked: false, triesLeft: MAX_SHARING_TRIES })
    for (let i = 1; i <= MAX_SHARING_TRIES; i += 1) {
      const state = await store.recordFailure('stick-a')
      expect(state.tries).toBe(i)
      expect(state.locked).toBe(i === MAX_SHARING_TRIES)
      expect(state.triesLeft).toBe(MAX_SHARING_TRIES - i)
    }
    expect(store.get('stick-b').locked).toBe(false)
    const restarted = new SharingTriesStore({ path })
    expect(restarted.get('stick-a')).toEqual({ tries: MAX_SHARING_TRIES, locked: true, triesLeft: 0 })
    await restarted.reset('stick-a')
    expect(restarted.get('stick-a')).toEqual({ tries: 0, locked: false, triesLeft: MAX_SHARING_TRIES })
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('locks every stick when the counter file is damaged', () => {
    const s = scope()
    const path = join(s.dir, 'sharing-tries.json')
    writeFileSync(path, 'not json', { mode: 0o600 })
    const store = new SharingTriesStore({ path })
    expect(store.isDamaged).toBe(true)
    expect(store.get('stick-a').locked).toBe(true)
  })
})

describe('sharing configuration and default resolution', () => {
  it('ships a family default, never a provider or model id, and resolves from the catalogue', () => {
    expect(DEFAULT_SHARING_SELECTOR).toEqual({ kind: 'family', family: 'deepseek' })
    const config: SharingConfig = { default: DEFAULT_SHARING_SELECTOR, models: [] }
    const resolved = resolveLeaseModels(config, offerable)
    expect(resolved.map(model => model.model)).toEqual(['deepseek-chat'])
    expect(resolved[0]?.provider).toBe('p1')
    const exact = resolveLeaseModels({ default: { kind: 'model', provider: 'p2', model: 'deepseek-reasoner' }, models: [] }, offerable)
    expect(exact.map(model => model.model)).toEqual(['deepseek-reasoner'])
    const none = resolveLeaseModels({ default: { kind: 'none' }, models: [] }, offerable)
    expect(none).toEqual([])
    const explicit = resolveLeaseModels({
      default: { kind: 'none' },
      models: [{ provider: 'p1', model: 'other-model' }, { provider: 'missing', model: 'x' }],
    }, offerable)
    expect(explicit.map(model => model.model)).toEqual(['other-model'])
  })

  it('persists the owner-editable default and explicit models in a 0600 file', async () => {
    const s = scope()
    const path = join(s.dir, 'sharing-config.json')
    const store = new SharingConfigStore({ path })
    expect(store.get().default).toEqual(DEFAULT_SHARING_SELECTOR)
    await store.setDefault({ kind: 'model', provider: 'p1', model: 'other-model' })
    await store.setModels([{ provider: 'p1', model: 'other-model' }])
    const restarted = new SharingConfigStore({ path })
    expect(restarted.get()).toEqual({
      default: { kind: 'model', provider: 'p1', model: 'other-model' },
      models: [{ provider: 'p1', model: 'other-model' }],
    })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(() => validateSharingSelector({ kind: 'family', family: '' })).toThrow()
    expect(() => validateSharedModels([{ provider: 'p', model: 'm', extra: true }])).toThrow()
  })
})

describe('lease manager', () => {
  it('binds a lease to stick, machine, grant, and run, rotates the resume key, and enforces the 60 s rule', async () => {
    let mono = 1000
    const keys = ['key-1', 'key-2', 'key-3']
    const ended: string[] = []
    const manager = new LeaseManager({
      monoNow: () => mono,
      tickMs: 0,
      resumeKeyFactory: () => keys.shift() ?? 'key-x',
      onEnded: (_lease, reason) => { ended.push(reason) },
    })
    const link = fakeLink()
    const lease = manager.create({
      stickId: 'stick-1', machineId: 'machine-1', grantId: 'grant-1', runId: 'run-1', link,
      models: [{ provider: 'p1', model: 'm1', info: { id: 'm1', name: 'M1' } }],
    })
    expect(lease.resumeKey).toBe('key-1')
    expect(manager.findForGrant(grant(), link)?.leaseId).toBe(lease.leaseId)
    expect(manager.findForGrant(grant({ machineId: 'other' }), link)).toBeUndefined()
    expect(manager.findForGrant(grant({ grantId: 'other' }), link)).toBeUndefined()
    // Link lost: resumable within 60 s with the same run and key.
    link.close('lost')
    await Promise.resolve()
    expect(manager.findForGrant(grant(), link)).toBeUndefined()
    mono += LEASE_LINK_LOSS_GRACE_MS - 1
    expect(manager.resume({ stickId: 'stick-1', machineId: 'machine-1', grantId: 'grant-1', runId: 'run-1', resumeKey: 'key-1', link: fakeLink() }).ok).toBe(true)
    expect(manager.get('stick-1')?.resumeKey).toBe('key-2')
    // The old key is no longer accepted.
    expect(manager.resume({ stickId: 'stick-1', machineId: 'machine-1', grantId: 'grant-1', runId: 'run-1', resumeKey: 'key-1', link: fakeLink() }).ok).toBe(false)
    // Wrong run, machine, or grant is refused.
    expect(manager.resume({ stickId: 'stick-1', machineId: 'machine-1', grantId: 'grant-1', runId: 'run-2', resumeKey: 'key-2', link: fakeLink() }).ok).toBe(false)
    expect(manager.resume({ stickId: 'stick-1', machineId: 'machine-2', grantId: 'grant-1', runId: 'run-1', resumeKey: 'key-2', link: fakeLink() }).ok).toBe(false)
    expect(manager.resume({ stickId: 'stick-1', machineId: 'machine-1', grantId: 'grant-2', runId: 'run-1', resumeKey: 'key-2', link: fakeLink() }).ok).toBe(false)
    // Lost again and past 60 s: resume fails and the tick ends the lease.
    const link2 = manager.get('stick-1')?.link
    link2?.close('lost-again')
    await Promise.resolve()
    mono += LEASE_LINK_LOSS_GRACE_MS + 1
    expect(manager.resume({ stickId: 'stick-1', machineId: 'machine-1', grantId: 'grant-1', runId: 'run-1', resumeKey: 'key-2', link: fakeLink() }).ok).toBe(false)
    manager.tick()
    expect(manager.get('stick-1')).toBeUndefined()
    expect(ended).toContain('link-lost')
    manager.dispose()
  })

  it('replaces the link on resume and ignores the old link closing', async () => {
    const mono = 0
    const manager = new LeaseManager({ monoNow: () => mono, tickMs: 0, resumeKeyFactory: () => 'key-1' })
    const oldLink = fakeLink()
    const lease = manager.create({
      stickId: 'stick-1', machineId: 'm', grantId: 'g', runId: 'r', link: oldLink,
      models: [{ provider: 'p', model: 'm', info: { id: 'm', name: 'M' } }],
    })
    const newLink = fakeLink()
    const resumed = manager.resume({
      stickId: 'stick-1', machineId: 'm', grantId: 'g', runId: 'r', resumeKey: lease.resumeKey, link: newLink,
    })
    expect(resumed.ok).toBe(true)
    oldLink.close('replaced')
    await Promise.resolve()
    expect(manager.get('stick-1')?.linkLostAt).toBeUndefined()
    expect(manager.findForGrant(grant({ machineId: 'm', grantId: 'g' }), newLink)?.leaseId).toBe(lease.leaseId)
    expect(manager.findForGrant(grant({ machineId: 'm', grantId: 'g' }), oldLink)).toBeUndefined()
    manager.dispose()
  })

  it('ends after 30 min idle without a task, but a running task only extends to the 2 h hard limit', () => {
    let mono = 0
    const ended: string[] = []
    const manager = new LeaseManager({
      monoNow: () => mono,
      tickMs: 0,
      onEnded: (_lease, reason) => { ended.push(reason) },
    })
    manager.create({
      stickId: 'stick-1', machineId: 'm', grantId: 'g', runId: 'r', link: fakeLink(),
      models: [{ provider: 'p', model: 'm', info: { id: 'm', name: 'M' } }],
    })
    mono += LEASE_IDLE_TIMEOUT_MS + 1
    manager.tick()
    expect(ended).toEqual(['idle'])
    manager.create({
      stickId: 'stick-2', machineId: 'm', grantId: 'g', runId: 'r', link: fakeLink(),
      models: [{ provider: 'p', model: 'm', info: { id: 'm', name: 'M' } }],
    })
    manager.setTaskRunning('stick-2', true)
    mono += LEASE_IDLE_TIMEOUT_MS + 1
    manager.tick()
    expect(manager.get('stick-2')).toBeDefined()
    mono += LEASE_HARD_IDLE_LIMIT_MS
    manager.tick()
    expect(manager.get('stick-2')).toBeUndefined()
    expect(ended).toEqual(['idle', 'idle'])
    manager.dispose()
  })

  it('counts a server-side running request as a task even when the stick reports none', () => {
    let mono = 0
    const ended: string[] = []
    const manager = new LeaseManager({ monoNow: () => mono, tickMs: 0, onEnded: (_lease, reason) => { ended.push(reason) } })
    const lease = manager.create({
      stickId: 'stick-1', machineId: 'm', grantId: 'g', runId: 'r', link: fakeLink(),
      models: [{ provider: 'p', model: 'm', info: { id: 'm', name: 'M' } }],
    })
    manager.beginRequest(lease.leaseId)
    mono += LEASE_IDLE_TIMEOUT_MS + 1
    manager.tick()
    expect(manager.get('stick-1')).toBeDefined()
    expect(manager.list()[0]?.taskRunning).toBe(true)
    // The answer counted as use until it ended, so the idle time starts now.
    manager.endRequest(lease.leaseId)
    manager.tick()
    expect(manager.get('stick-1')).toBeDefined()
    mono += LEASE_IDLE_TIMEOUT_MS + 1
    manager.tick()
    expect(manager.get('stick-1')).toBeUndefined()
    expect(ended).toEqual(['idle'])
    manager.dispose()
  })

  it('uses the monotonic clock, so a wall-clock change does not extend a lease', () => {
    let mono = 0
    const ended: string[] = []
    const manager = new LeaseManager({ monoNow: () => mono, tickMs: 0, onEnded: (_lease, reason) => { ended.push(reason) } })
    manager.create({
      stickId: 'stick-1', machineId: 'm', grantId: 'g', runId: 'r', link: fakeLink(),
      models: [{ provider: 'p', model: 'm', info: { id: 'm', name: 'M' } }],
    })
    const realNow = Date.now
    Date.now = () => realNow() - 10 * 60 * 60 * 1000
    try {
      mono += LEASE_IDLE_TIMEOUT_MS + 1
      manager.tick()
      expect(ended).toEqual(['idle'])
    } finally {
      Date.now = realNow
      manager.dispose()
    }
  })
})

describe('stick sharing Remote namespace', () => {
  function invocation(principal: { readonly kind: string }): RemoteInvocation {
    const signal = new AbortController().signal
    return {
      service: 'llmSharedStick',
      request: { namespace: 'llmSharedStick', method: 'state', args: {} },
      signal,
      peer: { principal, signal },
      uplink: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true, value: undefined }) }) }),
    } as never
  }

  it('is owner-only and exposes state, sign-in, refresh, and end without secrets', async () => {
    const s = scope()
    const ctx = await makeLlmContext(s)
    const calls: string[] = []
    const state = {
      configured: true, locked: false, triesLeft: 5, active: false, models: [], hasLink: true, busy: false,
    }
    const fake = {
      sharingState: state,
      refreshSharing: async () => { calls.push('refresh'); return state },
      signIn: async (password: string) => { calls.push(`signIn:${password}`); return state },
      endLease: (reason: string) => { calls.push(`endLease:${reason}`) },
      setTaskRunning: (running: boolean) => { calls.push(`task:${String(running)}`) },
    } as unknown as SharedModelStick
    const service = new SharedModelStickRemoteService(ctx, fake)
    const owner = ctx.extend({ invocation: invocation({ kind: 'owner' }) })
    const guest = ctx.extend({ invocation: invocation({ kind: 'guest' }) })
    await expect(guest.llmSharedStick.state()).rejects.toMatchObject({ code: 'llm-shared-stick/owner-required' })
    await expect(guest.llmSharedStick.signIn('secret')).rejects.toMatchObject({ code: 'llm-shared-stick/owner-required' })
    await expect(guest.llmSharedStick.endSharingLease()).rejects.toMatchObject({ code: 'llm-shared-stick/owner-required' })
    expect(await owner.llmSharedStick.state()).toEqual(state)
    expect(await owner.llmSharedStick.refresh()).toEqual(state)
    expect(await owner.llmSharedStick.signIn('secret')).toEqual(state)
    expect(await owner.llmSharedStick.endSharingLease()).toEqual(state)
    await expect(owner.llmSharedStick.signIn('')).rejects.toMatchObject({ code: 'llm-shared-stick/invalid-request' })
    service.endLease('finish')
    service.setTaskRunning(true)
    expect(calls).toEqual(['refresh', 'signIn:secret', 'endLease:ended', 'endLease:finish', 'task:true'])
    expect(JSON.stringify(await owner.llmSharedStick.state())).not.toContain('secret')
  })
})

describe('broker sign-in races', () => {
  async function setupBroker() {
    const s = scope()
    const ctx = await makeLlmContext(s)
    new ScriptedLlm(ctx, 'p1', [
      { id: 'deepseek-chat', name: 'DeepSeek Chat' },
      { id: 'other-model', name: 'Other' },
    ])
    const storePath = join(s.dir, 'model-permissions.json')
    const broker = new SharedModelBroker(ctx, {
      storePath,
      owner: { serveApproved: () => () => {}, listGrants: () => [grant()] },
      leaseTickMs: 0,
      resumeKeyFactory: () => 'resume-secret-key',
    })
    return { s, ctx, broker }
  }

  it('checks the lock before the expensive hash and never hashes twice at once for one stick', async () => {
    const { broker } = await setupBroker()
    await broker.setSharingPassword('correct horse battery')
    const original = Reflect.get(SharingPasswordStore.prototype, 'verify')
    const verify = vi.spyOn(SharingPasswordStore.prototype, 'verify')
    const link = fakeLink()
    const signIn = (password: string) => (broker as unknown as {
      signInLease: (g: SignedGrant, l: SecureLink, runId: string, password: string) => Promise<{ type: string; code?: string }>
    }).signInLease(grant(), link, 'run-1', password)
    // Two concurrent sign-ins are serialized: at most one hash at a time.
    let active = 0
    let maxActive = 0
    verify.mockImplementation(async function (this: SharingPasswordStore, password: string) {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise<void>((resolve) => { setTimeout(resolve, 20) })
      active -= 1
      return await original.call(this, password)
    })
    const [first, second] = await Promise.all([signIn('correct horse battery'), signIn('correct horse battery')])
    expect(first.type).toBe('lease-granted')
    expect(second.type).toBe('lease-granted')
    expect(maxActive).toBe(1)
    // Five wrong tries lock the stick; the sixth is refused before any hash.
    verify.mockRestore()
    for (let i = 0; i < MAX_SHARING_TRIES; i += 1) {
      const result = await signIn('wrong password')
      expect(result.type).toBe('lease-error')
    }
    const verifyAfterLock = vi.spyOn(SharingPasswordStore.prototype, 'verify')
    const locked = await signIn('correct horse battery')
    expect(locked).toMatchObject({ type: 'lease-error', code: 'locked' })
    expect(verifyAfterLock).not.toHaveBeenCalled()
    // Owner unlock resets the counter.
    await broker.unlockStickSharing('stick-1')
    const unlocked = await signIn('correct horse battery')
    expect(unlocked.type).toBe('lease-granted')
  })

  it('refuses a sign-in when the password is removed during the hash', async () => {
    const { broker } = await setupBroker()
    await broker.setSharingPassword('correct horse battery')
    const original = Reflect.get(SharingPasswordStore.prototype, 'verify')
    vi.spyOn(SharingPasswordStore.prototype, 'verify').mockImplementation(async function (this: SharingPasswordStore, password: string) {
      await new Promise<void>((resolve) => { setTimeout(resolve, 20) })
      return await original.call(this, password)
    })
    const link = fakeLink()
    const pending = (broker as unknown as {
      signInLease: (g: SignedGrant, l: SecureLink, runId: string, password: string) => Promise<{ type: string; code?: string }>
    }).signInLease(grant(), link, 'run-1', 'correct horse battery')
    await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
    await broker.removeSharingPassword()
    const result = await pending
    expect(result).toMatchObject({ type: 'lease-error', code: 'not-configured' })
    await expect(broker.sharingStatus()).resolves.toMatchObject({ passwordSet: false, leases: [] })
  })

  it('ends all leases when the password changes or is removed', async () => {
    const { broker } = await setupBroker()
    await broker.setSharingPassword('correct horse battery')
    const link = fakeLink()
    const signIn = () => (broker as unknown as {
      signInLease: (g: SignedGrant, l: SecureLink, runId: string, password: string) => Promise<{ type: string }>
    }).signInLease(grant(), link, 'run-1', 'correct horse battery')
    expect((await signIn()).type).toBe('lease-granted')
    expect((await broker.sharingStatus()).leases).toHaveLength(1)
    await broker.setSharingPassword('another password')
    expect((await broker.sharingStatus()).leases).toHaveLength(0)
    const signInNew = () => (broker as unknown as {
      signInLease: (g: SignedGrant, l: SecureLink, runId: string, password: string) => Promise<{ type: string }>
    }).signInLease(grant(), link, 'run-1', 'another password')
    expect((await signInNew()).type).toBe('lease-granted')
    await broker.removeSharingPassword()
    expect((await broker.sharingStatus()).leases).toHaveLength(0)
  })

  it('never returns the password hash or resume key in the safe status', async () => {
    const { broker } = await setupBroker()
    await broker.setSharingPassword('correct horse battery')
    const link = fakeLink()
    await (broker as unknown as {
      signInLease: (g: SignedGrant, l: SecureLink, runId: string, password: string) => Promise<{ type: string }>
    }).signInLease(grant(), link, 'run-1', 'correct horse battery')
    const status = await broker.sharingStatus()
    const text = JSON.stringify(status)
    expect(text).not.toContain('correct horse battery')
    expect(text).not.toContain('resume-secret-key')
    expect(text).not.toContain('hash')
    expect(text).not.toContain('salt')
  })
})
