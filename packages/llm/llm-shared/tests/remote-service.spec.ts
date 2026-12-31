/**
 * Owner-only Remote namespace for model sharing: owner gate, grant checks,
 * offerable-model checks, limit validation, revoke race, damaged file, and
 * safe results/events.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import type { SignedGrant } from '@deepseek-ai/dsh-api-stick-access'
import { SharedModelBroker } from '../src/owner.ts'
import type { StoreWrite } from '../src/permissions.ts'
import { SharedModelRemoteService } from '../src/remote-service.ts'
import type { SharedModelEventView } from '../src/remote-types.ts'
import { makeLlmContext, ScriptedLlm, TestScope, type ScriptedModel } from './helpers.ts'

const scopes: TestScope[] = []
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.close()
})

function invocation(principal: { readonly kind: string }, namespace: string, method: string): RemoteInvocation {
  const signal = new AbortController().signal
  return {
    service: namespace,
    request: { namespace, method, args: {} },
    signal,
    peer: { principal, signal },
    uplink: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true, value: undefined }) }) }),
  } as never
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

interface SetupOptions {
  readonly grants?: SignedGrant[]
  readonly damaged?: boolean
  readonly now?: () => number
  readonly permissionWrite?: StoreWrite
  readonly models?: readonly ScriptedModel[]
}

interface Harness {
  readonly scope: TestScope
  readonly ctx: Context
  readonly broker: SharedModelBroker
  readonly service: SharedModelRemoteService
  readonly grants: SignedGrant[]
  readonly events: SharedModelEventView[]
  readonly owner: Context
  readonly guest: Context
  readonly storePath: string
  readonly scripted: ScriptedLlm
}

async function setup(options: SetupOptions = {}): Promise<Harness> {
  const scope = new TestScope()
  scopes.push(scope)
  const ctx = await makeLlmContext(scope)
  const scripted = new ScriptedLlm(ctx, 'scripted', options.models ?? [
    { id: 'model-a', name: 'Model A', contextWindow: 128000, maxOutputTokens: 4096, images: true, tools: true },
    { id: 'model-b', name: 'Model B', contextWindow: 64000, maxOutputTokens: 2048, images: false, tools: true },
  ])
  const grants = options.grants ?? [grant()]
  const storePath = join(scope.dir, 'model-permissions.json')
  if (options.damaged === true) {
    writeFileSync(storePath, '{"version":1,"permissions":[{"id":"x","unknown":true}]}\n', { mode: 0o600 })
  }
  const ownerHost = {
    serveApproved: () => () => {},
    listGrants: () => grants,
  }
  const broker = new SharedModelBroker(ctx, {
    storePath,
    owner: ownerHost,
    ...options.now === undefined ? {} : { now: options.now },
    ...options.permissionWrite === undefined ? {} : { permissionWrite: options.permissionWrite },
  })
  ctx.provide('stickAccess', { owner: ownerHost } as never)
  const service = new SharedModelRemoteService(ctx, broker, options.now === undefined ? {} : { now: options.now })
  const events: SharedModelEventView[] = []
  ctx.on('llm-shared/changed', (event) => { events.push(event) })
  const owner = ctx.extend({ invocation: invocation({ kind: 'owner' }, 'llmShared', 'listPermissions') })
  const guest = ctx.extend({ invocation: invocation({ kind: 'guest' }, 'llmShared', 'listPermissions') })
  return { scope, ctx, broker, service, grants, events, owner, guest, storePath, scripted }
}

describe('llmShared Remote namespace', () => {
  it('refuses a session without owner access', async () => {
    const h = await setup()
    await expect(h.guest.llmSharedRemote.listPermissions()).rejects.toMatchObject({ code: 'llm-shared/owner-required' })
    await expect(h.guest.llmSharedRemote.listOfferableModels()).rejects.toMatchObject({ code: 'llm-shared/owner-required' })
    await expect(h.guest.llmSharedRemote.setPermission({ grantId: 'grant-1', provider: 'scripted', model: 'model-a' }))
      .rejects.toMatchObject({ code: 'llm-shared/owner-required' })
    await expect(h.guest.llmSharedRemote.removePermission('perm-1')).rejects.toMatchObject({ code: 'llm-shared/owner-required' })
  })

  it('returns no provider keys or addresses in results or events', async () => {
    const h = await setup()
    const permission = await h.owner.llmSharedRemote.setPermission({
      grantId: 'grant-1', provider: 'scripted', model: 'model-a', dailyTokenLimit: 1000,
    })
    const permissions = await h.owner.llmSharedRemote.listPermissions()
    const offerable = await h.owner.llmSharedRemote.listOfferableModels()
    expect(permissions).toEqual([permission])
    expect(offerable.map(model => model.model)).toEqual(['model-a', 'model-b'])
    for (const value of [permission, permissions, offerable, h.events]) {
      const text = JSON.stringify(value)
      for (const forbidden of ['apiKey', 'baseUrl', 'http://', 'https://', 'sk-', 'signature']) {
        expect(text).not.toContain(forbidden)
      }
    }
    expect(h.events).toEqual([{ type: 'permissions-changed' }])
  })

  it('refuses unknown, expired, and revoked grants', async () => {
    const grants = [grant()]
    const h = await setup({ grants, now: () => 1000 })
    await expect(h.owner.llmSharedRemote.setPermission({ grantId: 'missing', provider: 'scripted', model: 'model-a' }))
      .rejects.toMatchObject({ code: 'llm-shared/grant-not-found' })
    grants[0] = grant({ expiresAt: 1000 })
    await expect(h.owner.llmSharedRemote.setPermission({ grantId: 'grant-1', provider: 'scripted', model: 'model-a' }))
      .rejects.toMatchObject({ code: 'llm-shared/grant-not-found' })
    grants.length = 0
    await expect(h.owner.llmSharedRemote.setPermission({ grantId: 'grant-1', provider: 'scripted', model: 'model-a' }))
      .rejects.toMatchObject({ code: 'llm-shared/grant-not-found' })
    expect(h.broker.listPermissions()).toEqual([])
  })

  it('takes stickId and machineId from the stored grant, not from the browser', async () => {
    const h = await setup({ grants: [grant({ stickId: 'stick-real', machineId: 'machine-real' })] })
    await h.owner.llmSharedRemote.setPermission({
      grantId: 'grant-1',
      provider: 'scripted',
      model: 'model-a',
      stickId: 'stick-evil',
      machineId: 'machine-evil',
    } as never)
    const stored = h.broker.listPermissions()
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ stickId: 'stick-real', machineId: 'machine-real' })
  })

  it('stores a null machine id when the grant has none', async () => {
    const h = await setup({ grants: [grant({ machineId: null })] })
    await h.owner.llmSharedRemote.setPermission({ grantId: 'grant-1', provider: 'scripted', model: 'model-a' })
    expect(h.broker.listPermissions()[0]).toMatchObject({ machineId: null })
  })

  it('refuses a model that is not currently offerable', async () => {
    const h = await setup({ models: [{ id: 'model-b', name: 'Model B' }] })
    await expect(h.owner.llmSharedRemote.setPermission({ grantId: 'grant-1', provider: 'scripted', model: 'model-a' }))
      .rejects.toMatchObject({ code: 'llm-shared/model-not-offerable' })
    await expect(h.owner.llmSharedRemote.setPermission({ grantId: 'grant-1', provider: 'shared-other', model: 'model-b' }))
      .rejects.toMatchObject({ code: 'llm-shared/model-not-offerable' })
    expect(h.broker.listPermissions()).toEqual([])
  })

  it('refuses bad daily token limits and accepts null, absent, and positive safe integers', async () => {
    const h = await setup()
    for (const dailyTokenLimit of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY, '100']) {
      await expect(h.owner.llmSharedRemote.setPermission({
        grantId: 'grant-1', provider: 'scripted', model: 'model-a', dailyTokenLimit: dailyTokenLimit as never,
      })).rejects.toMatchObject({ code: 'llm-shared/invalid-limit' })
    }
    expect(h.broker.listPermissions()).toEqual([])
    const unlimited = await h.owner.llmSharedRemote.setPermission({
      grantId: 'grant-1', provider: 'scripted', model: 'model-a', dailyTokenLimit: null,
    })
    expect(unlimited.dailyTokenLimit).toBeNull()
    const limited = await h.owner.llmSharedRemote.setPermission({
      grantId: 'grant-1', provider: 'scripted', model: 'model-a', dailyTokenLimit: 500,
    })
    expect(limited.dailyTokenLimit).toBe(500)
    const absent = await h.owner.llmSharedRemote.setPermission({
      grantId: 'grant-1', provider: 'scripted', model: 'model-b',
    })
    expect(absent.dailyTokenLimit).toBeNull()
  })

  it('leaves no usable permission when the grant disappears while saving', async () => {
    const grants = [grant()]
    let revoked = false
    const h = await setup({
      grants,
      permissionWrite: async (path, content) => {
        writeFileSync(path, content, { mode: 0o600 })
        if (!revoked) {
          revoked = true
          grants.length = 0
        }
      },
    })
    await expect(h.owner.llmSharedRemote.setPermission({ grantId: 'grant-1', provider: 'scripted', model: 'model-a' }))
      .rejects.toMatchObject({ code: 'llm-shared/grant-not-found' })
    expect(h.broker.listPermissions()).toEqual([])
  })

  it('withdraws the permission in memory when the cleanup write fails after a revoke race', async () => {
    const grants = [grant()]
    let writes = 0
    const h = await setup({
      grants,
      permissionWrite: async (path, content) => {
        writes += 1
        if (writes === 1) {
          writeFileSync(path, content, { mode: 0o600 })
          grants.length = 0
          return
        }
        throw new Error('disk full')
      },
    })
    await expect(h.owner.llmSharedRemote.setPermission({ grantId: 'grant-1', provider: 'scripted', model: 'model-a' }))
      .rejects.toMatchObject({ code: 'llm-shared/grant-not-found' })
    expect(h.broker.listPermissions()).toEqual([])
  })

  it('reports a damaged permission file as a typed error while offerable models still load', async () => {
    const h = await setup({ damaged: true })
    await expect(h.owner.llmSharedRemote.listPermissions()).rejects.toMatchObject({ code: 'llm-shared/permissions-damaged' })
    await expect(h.owner.llmSharedRemote.setPermission({ grantId: 'grant-1', provider: 'scripted', model: 'model-a' }))
      .rejects.toMatchObject({ code: 'llm-shared/permissions-damaged' })
    await expect(h.owner.llmSharedRemote.removePermission('perm-1')).rejects.toMatchObject({ code: 'llm-shared/permissions-damaged' })
    const offerable = await h.owner.llmSharedRemote.listOfferableModels()
    expect(offerable.map(model => model.model)).toEqual(['model-a', 'model-b'])
  })

  it('refuses sharing methods without owner access', async () => {
    const h = await setup()
    await expect(h.guest.llmSharedRemote.getSharingStatus()).rejects.toMatchObject({ code: 'llm-shared/owner-required' })
    await expect(h.guest.llmSharedRemote.setSharingPassword('correct horse battery'))
      .rejects.toMatchObject({ code: 'llm-shared/owner-required' })
    await expect(h.guest.llmSharedRemote.removeSharingPassword()).rejects.toMatchObject({ code: 'llm-shared/owner-required' })
    await expect(h.guest.llmSharedRemote.setSharingDefault({ kind: 'none' }))
      .rejects.toMatchObject({ code: 'llm-shared/owner-required' })
    await expect(h.guest.llmSharedRemote.setSharedModels([])).rejects.toMatchObject({ code: 'llm-shared/owner-required' })
    await expect(h.guest.llmSharedRemote.unlockStickSharing('stick-1'))
      .rejects.toMatchObject({ code: 'llm-shared/owner-required' })
  })

  it('sets, changes, and removes the sharing password without returning it or its hash', async () => {
    const h = await setup()
    await expect(h.owner.llmSharedRemote.setSharingPassword('short'))
      .rejects.toMatchObject({ code: 'llm-shared/password-too-short' })
    const set = await h.owner.llmSharedRemote.setSharingPassword('correct horse battery')
    expect(set.passwordSet).toBe(true)
    expect(set.defaultSelector).toEqual({ kind: 'family', family: 'deepseek' })
    const changed = await h.owner.llmSharedRemote.setSharingPassword('another password')
    expect(changed.passwordSet).toBe(true)
    const removed = await h.owner.llmSharedRemote.removeSharingPassword()
    expect(removed.passwordSet).toBe(false)
    const text = JSON.stringify([set, changed, removed, h.events])
    expect(text).not.toContain('correct horse battery')
    expect(text).not.toContain('another password')
    expect(text).not.toContain('salt')
    expect(text).not.toContain('hash')
  })

  it('validates the sharing default and shared models', async () => {
    const h = await setup()
    await expect(h.owner.llmSharedRemote.setSharingDefault({ kind: 'family', family: '' } as never))
      .rejects.toMatchObject({ code: 'llm-shared/invalid-selector' })
    await expect(h.owner.llmSharedRemote.setSharedModels([{ provider: 'p', model: 'm', extra: true }] as never))
      .rejects.toMatchObject({ code: 'llm-shared/invalid-models' })
    const status = await h.owner.llmSharedRemote.setSharingDefault({ kind: 'model', provider: 'scripted', model: 'model-a' })
    expect(status.defaultSelector).toEqual({ kind: 'model', provider: 'scripted', model: 'model-a' })
    const models = await h.owner.llmSharedRemote.setSharedModels([{ provider: 'scripted', model: 'model-b' }])
    expect(models.sharedModels).toEqual([{ provider: 'scripted', model: 'model-b' }])
  })

  it('emits a change event on set and remove', async () => {
    const h = await setup()
    const permission = await h.owner.llmSharedRemote.setPermission({
      grantId: 'grant-1', provider: 'scripted', model: 'model-a',
    })
    expect(h.events).toEqual([{ type: 'permissions-changed' }])
    expect(await h.owner.llmSharedRemote.removePermission(permission.id)).toBe(true)
    expect(h.events).toEqual([{ type: 'permissions-changed' }, { type: 'permissions-changed' }])
    expect(await h.owner.llmSharedRemote.removePermission(permission.id)).toBe(false)
  })
})
