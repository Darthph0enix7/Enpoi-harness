/** Independent picker clients against the settings controller's revision and merge contract. */
import { describe, expect, it, vi } from 'vitest'
import type { ClientRemote, SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  ModelPickerPreferences, PICKER_SETTINGS_NAMESPACE as NS, type PickerPreferences,
} from '../src/client/model-picker-preferences.ts'

const one = { provider: 'p', modelId: 'one' }
const two = { provider: 'p', modelId: 'two' }
const three = { provider: 'q', modelId: 'one' }
const empty: PickerPreferences = { favorites: [], providerOrder: [] }
const ok = <T>(value: T) => ({ ok: true as const, value })
const star = (ref: typeof one, starred = true) => ({ kind: 'favorite' as const, ref, starred })
type Settings = ClientRemote['settings']

function conflict(expected: number, actual: number) {
  return { ok: false as const, error: new RemoteError('settings/conflict', 'stale', { ns: NS, expected, actual }) }
}

function host(initial: Record<string, JsonValue> = {}, revision = 0) {
  let uiPreferences = initial
  const clients: ModelPickerPreferences[] = []
  const view = (): SettingsNamespaceView => ({
    ns: NS, autoGenerate: false, schema: {}, applies: 'live', secrets: [], revision,
    value: { uiPreferences, unchanged: true },
  })
  const publish = (next: Record<string, JsonValue>) => {
    uiPreferences = next
    revision += 1
    for (const client of clients) client.refresh(revision)
  }
  const update: Settings['update'] = async (ns, patch, expected) => {
    expect(ns).toBe(NS)
    if (expected === undefined) throw new Error('unfenced picker write')
    if (expected !== revision) return conflict(expected, revision)
    expect(Object.keys(patch)).toEqual(['uiPreferences'])
    const fields = patch.uiPreferences
    if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) throw new Error('invalid preference patch')
    expect(Object.keys(fields)).toHaveLength(1)
    publish({ ...uiPreferences, ...fields })
    return ok(view())
  }
  const client = (initialCache = empty) => {
    let cache = initialCache
    const describeNamespace = vi.fn<Settings['describeNamespace']>(async (ns) => {
      expect(ns).toBe(NS)
      return ok(view())
    })
    const write = vi.fn(update)
    const changed = vi.fn()
    const prefs = new ModelPickerPreferences({ describeNamespace, update: write }, {
      read: () => cache,
      write: (value) => { cache = value },
      changed,
    })
    clients.push(prefs)
    return { prefs, describeNamespace, update: write, changed, cache: () => cache }
  }
  return { client, publish, update, view }
}

describe('picker preference convergence', () => {
  it('rebases a star on a competing client’s unstar without replacing other preferences', async () => {
    const server = host({ favorites: [one], providerOrder: ['q', 'p'], hiddenModels: { p: ['hidden'] } })
    const tabA = server.client({ favorites: [one], providerOrder: ['q', 'p'] })
    const tabB = server.client({ favorites: [one], providerOrder: ['q', 'p'] })
    const firstWrite = Promise.withResolvers<undefined>()
    tabA.update.mockImplementationOnce(async (...args) => {
      await firstWrite.promise
      return server.update(...args)
    })

    tabA.prefs.edit(star(three))
    expect(tabA.prefs.getSnapshot().favorites).toEqual([one, three])
    expect(tabA.cache().favorites).toEqual([one])
    await vi.waitFor(() => expect(tabA.update).toHaveBeenCalledWith(NS, { uiPreferences: { favorites: [one, three] } }, 0))
    tabB.prefs.edit(star(one, false))
    await vi.waitFor(() => expect(tabB.cache().favorites).toEqual([]))
    expect(tabA.prefs.getSnapshot().favorites).toContainEqual(three)
    firstWrite.resolve(undefined)

    await vi.waitFor(() => {
      expect(tabA.cache().favorites).toEqual([three])
      expect(tabB.cache().favorites).toEqual([three])
    })
    expect(tabA.update).toHaveBeenLastCalledWith(NS, { uiPreferences: { favorites: [three] } }, 1)
    expect(server.view().value).toEqual({
      unchanged: true, uiPreferences: { favorites: [three], providerOrder: ['q', 'p'], hiddenModels: { p: ['hidden'] } },
    })
  })

  it('rebases independent provider moves by identity and preserves remote-only providers', async () => {
    const order = ['a', 'b', 'c', 'd', 'e', 'remote-only']
    const server = host({ providerOrder: order, favorites: [one] })
    const tabA = server.client({ favorites: [one], providerOrder: order })
    const tabB = server.client({ favorites: [one], providerOrder: order })
    const firstWrite = Promise.withResolvers<undefined>()
    tabA.update.mockImplementationOnce(async (...args) => {
      await firstWrite.promise
      return server.update(...args)
    })

    const catalogOrder = order.slice(0, -1)
    tabA.prefs.edit({ kind: 'provider-order', catalogOrder, move: { item: 'b', target: 'a', side: 'before' } })
    await vi.waitFor(() => expect(tabA.update).toHaveBeenCalledTimes(1))
    tabB.prefs.edit({ kind: 'provider-order', catalogOrder, move: { item: 'c', target: 'e', side: 'after' } })
    await vi.waitFor(() => expect(server.view().revision).toBe(1))
    firstWrite.resolve(undefined)

    const expected = { favorites: [one], providerOrder: ['b', 'a', 'd', 'e', 'c', 'remote-only'] }
    await vi.waitFor(() => {
      expect(tabA.prefs.getSnapshot()).toEqual(expected)
      expect(tabB.prefs.getSnapshot()).toEqual(expected)
    })
    expect(tabA.update).toHaveBeenLastCalledWith(NS, { uiPreferences: { providerOrder: expected.providerOrder } }, 1)
  })

  it('starts unsaved providers in catalog order and materializes that order on the first move', async () => {
    const server = host({ providerOrder: ['q'] })
    const tab = server.client({ ...empty, providerOrder: ['q'] })
    tab.prefs.edit({
      kind: 'provider-order', catalogOrder: ['p', 'q', 'r', 's'],
      move: { item: 's', target: 'p', side: 'before' },
    })

    expect(tab.prefs.getSnapshot().providerOrder).toEqual(['q', 's', 'p', 'r'])
    await vi.waitFor(() => expect(tab.cache().providerOrder).toEqual(['q', 's', 'p', 'r']))
    expect(tab.update).toHaveBeenCalledOnce()
  })

  it('drops a stale prime read and keeps queued local intents over the replacement view', async () => {
    const server = host({ favorites: [one] })
    const tab = server.client({ ...empty, favorites: [one] })
    const stale = server.view()
    const firstRead = Promise.withResolvers<undefined>()
    tab.describeNamespace.mockImplementationOnce(async () => { await firstRead.promise; return ok(stale) })

    tab.prefs.refresh()
    tab.prefs.edit(star(two))
    tab.prefs.edit(star(two, false))
    server.publish({ favorites: [three], providerOrder: ['q'] })
    expect(tab.prefs.getSnapshot().favorites).toEqual([one])
    firstRead.resolve(undefined)

    await vi.waitFor(() => expect(tab.cache()).toEqual({ favorites: [three], providerOrder: ['q'] }))
    expect(tab.prefs.getSnapshot()).toEqual(tab.cache())
    expect(tab.update.mock.calls).toEqual([
      [NS, { uiPreferences: { favorites: [three, two] } }, 1],
      [NS, { uiPreferences: { favorites: [three] } }, 2],
    ])
  })

  it('does not publish an old write answer over a newer queued invalidation', async () => {
    const server = host({ favorites: [one] })
    const tab = server.client({ ...empty, favorites: [one] })
    const returnWrite = Promise.withResolvers<undefined>()
    const pendingRead = Promise.withResolvers<undefined>()
    tab.update.mockImplementationOnce(async (...args) => {
      const committed = await server.update(...args)
      await returnWrite.promise
      return committed
    })

    tab.prefs.edit(star(two))
    await vi.waitFor(() => expect(server.view().revision).toBe(1))
    server.publish({ favorites: [two, three] })
    tab.describeNamespace.mockImplementationOnce(async () => {
      await pendingRead.promise
      return ok(server.view())
    })
    returnWrite.resolve(undefined)

    await vi.waitFor(() => expect(tab.describeNamespace).toHaveBeenCalledTimes(2))
    expect(tab.cache().favorites).toEqual([one])
    expect(tab.prefs.getSnapshot().favorites).toEqual([one, two])
    pendingRead.resolve(undefined)
    await vi.waitFor(() => expect(tab.cache().favorites).toEqual([two, three]))
    expect(tab.prefs.getSnapshot().favorites).toEqual([two, three])
  })

  it('does not recreate a remotely removed favorite or provider when a drag retries', async () => {
    const server = host({ favorites: [one, two], providerOrder: ['p', 'q'] })
    const tab = server.client({ favorites: [one, two], providerOrder: ['p', 'q'] })
    const firstWrite = Promise.withResolvers<undefined>()
    tab.update.mockImplementationOnce(async (...args) => {
      await firstWrite.promise
      return server.update(...args)
    })

    tab.prefs.edit({ kind: 'favorite-order', move: { item: one, target: two, side: 'after' } })
    tab.prefs.edit({ kind: 'provider-order', catalogOrder: ['p', 'q'], move: { item: 'p', target: 'q', side: 'after' } })
    await vi.waitFor(() => expect(tab.update).toHaveBeenCalledTimes(1))
    server.publish({ favorites: [two], providerOrder: ['q'] })
    firstWrite.resolve(undefined)

    await vi.waitFor(() => expect(tab.prefs.getSnapshot()).toEqual({ favorites: [two], providerOrder: ['q'] }))
    expect(tab.update).toHaveBeenCalledTimes(1)
    expect(server.view().value).toMatchObject({ uiPreferences: { favorites: [two], providerOrder: ['q'] } })
  })

  it('rolls back a terminal refusal and refreshes without blindly replaying it', async () => {
    const server = host({ favorites: [one] })
    const tab = server.client({ ...empty, favorites: [one] })
    tab.update.mockResolvedValueOnce({ ok: false, error: new RemoteError('settings/rejected', 'read-only', { ns: NS }) })

    tab.prefs.edit(star(two))
    expect(tab.prefs.getSnapshot().favorites).toEqual([one, two])
    await vi.waitFor(() => expect(tab.prefs.getSnapshot().favorites).toEqual([one]))
    expect(tab.cache().favorites).toEqual([one])
    expect(tab.update).toHaveBeenCalledTimes(1)
    expect(tab.describeNamespace).toHaveBeenCalledTimes(2)
  })

  it('bounds conflicts, then reconciles the latest Host view', async () => {
    const server = host({ favorites: [one] })
    const tab = server.client({ ...empty, favorites: [one] })
    tab.update.mockImplementation(async (_ns, _patch, expected) => {
      server.publish({ favorites: [one, three] })
      return conflict(expected!, server.view().revision)
    })

    tab.prefs.edit(star(two))
    await vi.waitFor(() => expect(tab.prefs.getSnapshot().favorites).toEqual([one, three]))
    expect(tab.update.mock.calls.map(([, , rev]) => rev)).toEqual([0, 1, 2, 3])
  })

  it('ignores a late old-generation response and accepts a restarted Host’s empty preferences', async () => {
    const server = host({}, 0)
    const tab = server.client({ favorites: [one], providerOrder: ['p'] })
    const old = { ...server.view(), revision: 12, value: { uiPreferences: { favorites: [one], providerOrder: ['p'] } } }
    const firstRead = Promise.withResolvers<undefined>()
    tab.describeNamespace.mockImplementationOnce(async () => { await firstRead.promise; return ok(old) })

    tab.prefs.edit(star(two))
    expect(tab.prefs.getSnapshot().favorites).toEqual([one, two])
    tab.prefs.reset()
    await vi.waitFor(() => expect(tab.cache()).toEqual(empty))
    firstRead.resolve(undefined)
    await Promise.resolve()
    expect(tab.prefs.getSnapshot()).toEqual(empty)
    expect(tab.update).not.toHaveBeenCalled()
  })

  it('keeps edits browser-local if no orchestration entry is installed', async () => {
    const tab = host().client()
    tab.describeNamespace.mockResolvedValue(ok(undefined))
    tab.prefs.edit(star(one))
    await vi.waitFor(() => expect(tab.cache().favorites).toEqual([one]))
    expect(tab.update).not.toHaveBeenCalled()
  })
})
