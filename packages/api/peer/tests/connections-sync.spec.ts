import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PairStore } from '../src/connections/store.ts'
import { ConnectionsSyncEngine, type SyncCredentials, type SyncPathOp, type SyncSettings } from '../src/connections/sync/engine.ts'
import {
  compareVectors,
  hashValue,
  mergeVectors,
} from '../src/connections/sync/vector.ts'

const roots: string[] = []

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

class FakeSettings implements SyncSettings {
  readonly namespaces = new Map<string, { value: Record<string, unknown>; revision: number }>()

  constructor(initial: Record<string, Record<string, unknown>> = {}) {
    for (const [ns, value] of Object.entries(initial)) this.namespaces.set(ns, { value: structuredClone(value), revision: 0 })
  }

  describeNamespace(ns: string): { value: unknown; revision: number } | undefined {
    const entry = this.namespaces.get(ns)
    return entry === undefined ? undefined : { value: structuredClone(entry.value), revision: entry.revision }
  }

  async mutate(ns: string, ops: readonly SyncPathOp[], expectedRevision?: number): Promise<void> {
    const entry = this.namespaces.get(ns) ?? { value: {}, revision: 0 }
    if (expectedRevision !== undefined && expectedRevision !== entry.revision) {
      const error = new Error('settings conflict') as Error & { code: string }
      error.code = 'SETTINGS_CONFLICT'
      throw error
    }
    const value = structuredClone(entry.value)
    for (const op of ops) {
      if (op.op === 'set') setPath(value, [...op.path], structuredClone(op.value))
      else unsetPath(value, [...op.path])
    }
    this.namespaces.set(ns, { value, revision: entry.revision + 1 })
  }

  value(ns: string): Record<string, unknown> | undefined {
    const entry = this.namespaces.get(ns)
    return entry === undefined ? undefined : structuredClone(entry.value)
  }
}

class FakeCredentials implements SyncCredentials {
  readonly records = new Map<string, unknown>()

  async listRecords(): Promise<readonly { key: string; kind: string }[]> {
    return [...this.records.keys()].map(key => ({ key, kind: 'api-key' }))
  }

  async readRecord(key: never): Promise<unknown> {
    return this.records.get(key)
  }

  async modifyRecord(key: never, mutate: (current: unknown) => Promise<unknown>): Promise<unknown> {
    const value = await mutate(this.records.get(key))
    if (value !== undefined) this.records.set(key, value)
    return value
  }

  async deleteRecord(key: never): Promise<void> {
    this.records.delete(key)
  }
}

function setPath(root: Record<string, unknown>, path: string[], value: unknown): void {
  let node = root
  for (let index = 0; index < path.length - 1; index += 1) {
    const key = path[index] as string
    const next = node[key]
    if (next === null || typeof next !== 'object' || Array.isArray(next)) node[key] = {}
    node = node[key] as Record<string, unknown>
  }
  node[path[path.length - 1] as string] = value
}

function unsetPath(root: Record<string, unknown>, path: string[]): void {
  let node = root
  for (let index = 0; index < path.length - 1; index += 1) {
    const next = node[path[index] as string]
    if (next === null || typeof next !== 'object' || Array.isArray(next)) return
    node = next as Record<string, unknown>
  }
  Reflect.deleteProperty(node, path[path.length - 1] as string)
}

interface Host {
  readonly store: PairStore
  readonly settings: FakeSettings
  readonly credentials: FakeCredentials
  engine: ConnectionsSyncEngine
}

function hostAt(root: string, name: string, now: () => number): Host {
  const store = new PairStore({
    connectionsDir: join(root, name, 'connections'),
    identityPath: join(root, name, 'connections', 'identity.json'),
    pairsDir: join(root, name, 'connections', 'pairs'),
    now,
  })
  const settings = new FakeSettings({
    'llm-pi-ai': { providers: {} },
    'enpoi-orchestration': { chains: {}, catalogRules: {}, uiPreferences: {} },
    web: { searchProvider: '', fetchProvider: '' },
    'agent-default-model': { provider: 'kilo', model: 'free/default' },
  })
  const credentials = new FakeCredentials()
  return { store, settings, credentials, engine: undefined as never }
}

function engineFor(host: Host, invoke?: (pair: unknown, method: string, args: unknown) => Promise<unknown>): ConnectionsSyncEngine {
  return new ConnectionsSyncEngine({
    connectionsDir: host.store.connectionsDir,
    store: host.store,
    settings: () => host.settings,
    credentials: () => host.credentials,
    autoStart: false,
    now: () => nowClock,
    pushDebounceMs: 1,
    ...(invoke === undefined ? {} : { invoke: invoke as never }),
  })
}

const nowClock = 1_000

async function pair(a: Host, b: Host): Promise<void> {
  const ai = a.store.identity()
  const bi = b.store.identity()
  await a.store.commitPair({
    deviceId: bi.deviceId,
    name: 'B',
    peerPublicKeys: { x25519: bi.keys.x25519Public, ed25519: bi.keys.ed25519Public },
    nonce: 'nonce',
    endpoints: [{ url: 'http://127.0.0.2:3198', kind: 'lan' }],
    fingerprint: 'bbbb',
  })
  await b.store.commitPair({
    deviceId: ai.deviceId,
    name: 'A',
    peerPublicKeys: { x25519: ai.keys.x25519Public, ed25519: ai.keys.ed25519Public },
    nonce: 'nonce',
    endpoints: [{ url: 'http://127.0.0.1:3197', kind: 'loopback' }],
    fingerprint: 'aaaa',
  })
}

function pairUp(a: Host, b: Host): void {
  a.engine = engineFor(a, async (_pair, method, args) => await dispatch(b, a.store.identity().deviceId, method, args))
  b.engine = engineFor(b, async (_pair, method, args) => await dispatch(a, b.store.identity().deviceId, method, args))
}

async function dispatch(host: Host, caller: string, method: string, args: unknown): Promise<unknown> {
  if (method === 'syncManifest') return await host.engine.serveManifest(caller)
  if (method === 'syncPull') return await host.engine.servePull(caller, args as never)
  if (method === 'syncPush') return await host.engine.servePush(caller, args as never)
  throw new Error(`unknown method ${method}`)
}

async function enable(host: Host, peer: string, categories: Array<'providers' | 'groups' | 'default-model' | 'provider-keys' | 'search' | 'catalog'>, withKeys = false): Promise<void> {
  for (const category of categories) await host.engine.setMode(peer, category, 'both')
  if (withKeys) await host.engine.setKeys(peer, true)
}

describe('version vectors', () => {
  it('orders, merges, and hashes deterministically', () => {
    expect(compareVectors({ a: 1 }, { a: 1 })).toBe('equal')
    expect(compareVectors({ a: 1 }, { a: 2 })).toBe('before')
    expect(compareVectors({ a: 2 }, { a: 1 })).toBe('after')
    expect(compareVectors({ a: 2 }, { b: 1 })).toBe('concurrent')
    expect(mergeVectors({ a: 2, b: 1 }, { b: 3, c: 1 })).toEqual({ a: 2, b: 3, c: 1 })
    expect(hashValue({ b: 1, a: 2 })).toBe(hashValue({ a: 2, b: 1 }))
    expect(hashValue({ a: 2 })).not.toBe(hashValue({ a: 3 }))
  })
})

describe('selective sync engine', () => {
  it('pairs, syncs providers without keys, then transfers an encrypted key', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    const wire: unknown[] = []
    a.engine = engineFor(a, async (_p, method, args) => {
      if (method === 'syncPush') wire.push(args)
      return await dispatch(b, aid, method, args)
    })

    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { kilo: { apiKeyEnv: 'KILO_KEY' } } }

    await a.engine.syncNow()
    expect(b.settings.value('llm-pi-ai')).toEqual({ providers: { kilo: { apiKeyEnv: 'KILO_KEY' } } })
    expect(b.credentials.records.size).toBe(0)

    a.credentials.records.set('llm-pi-ai/kilo', { kind: 'api-key', key: 'sk-secret' })
    await enable(a, bid, ['provider-keys'], true)
    await enable(b, aid, ['provider-keys'], true)

    await enable(a, bid, ['providers', 'provider-keys'], true)
    await enable(b, aid, ['providers', 'provider-keys'], true)
    await a.engine.syncNow()

    expect(b.credentials.records.get('llm-pi-ai/kilo')).toEqual({ kind: 'api-key', key: 'sk-secret' })
    const push = wire.find(entry => (entry as { category?: string }).category === 'provider-keys') as { items: Array<{ sealed?: unknown; value?: unknown }> } | undefined
    expect(push).toBeDefined()
    expect(push!.items[0]?.sealed).toBeDefined()
    expect(push!.items[0]?.value).toBeUndefined()
    expect(JSON.stringify(push)).not.toContain('sk-secret')
  })

  it('does not echo applied changes back to the sender', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { alpha: { displayName: 'Alpha' } } }
    await a.engine.syncNow()
    const bVector = b.engine.status().pairs[0]?.lastSyncAt
    expect(bVector).toBeDefined()

    // B now pushing its identical view must send nothing and change no vector.
    const before = JSON.stringify(a.engine.listLog())
    await b.engine.syncNow()
    expect(JSON.stringify(a.engine.listLog())).toBe(before)
    const bState = b.engine.status()
    expect(bState.pairs.find(pair => pair.deviceId === aid)?.conflicts).toBe(0)
  })

  it('records a conflict for concurrent edits and resolves it', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Base' } } }
    await a.engine.syncNow()
    expect(b.settings.value('llm-pi-ai')?.providers).toEqual({ shared: { displayName: 'Base' } })

    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Mine' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Theirs' } } }
    await a.engine.syncNow()

    const conflict = a.engine.listConflicts().find(entry => entry.itemId === 'shared')
    expect(conflict).toBeDefined()
    expect(conflict!.mine).toEqual({ displayName: 'Mine' })
    expect((b.settings.value('llm-pi-ai')?.providers as Record<string, unknown>).shared).toEqual({ displayName: 'Theirs' })

    await a.engine.resolveConflict(bid, conflict!.id, 'theirs')
    expect((a.settings.value('llm-pi-ai')?.providers as Record<string, unknown>).shared).toEqual({ displayName: 'Theirs' })
    expect(a.engine.listConflicts()).toHaveLength(0)
  })

  it('never auto-applies deletions; Keep pins the item', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { doomed: { displayName: 'Doomed' } } }
    await a.engine.syncNow()
    expect((b.settings.value('llm-pi-ai')?.providers as Record<string, unknown>).doomed).toBeDefined()

    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: {} }
    await a.engine.syncNow()
    const pending = b.engine.listPending()
    expect(pending).toHaveLength(1)
    expect((b.settings.value('llm-pi-ai')?.providers as Record<string, unknown>).doomed).toBeDefined()

    await b.engine.keepDeletion(aid, pending[0]!.id)
    expect(b.engine.listPending()).toHaveLength(0)
    expect(b.engine.status().pins.map(pin => pin.itemId)).toContain('doomed')
    expect((b.settings.value('llm-pi-ai')?.providers as Record<string, unknown>).doomed).toBeDefined()
  })

  it('applies a pending deletion when the user chooses Apply', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { doomed: { displayName: 'Doomed' } } }
    await a.engine.syncNow()
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: {} }
    await a.engine.syncNow()
    const pending = b.engine.listPending()[0]!
    await b.engine.applyDeletion(aid, pending.id)
    expect((b.settings.value('llm-pi-ai')?.providers as Record<string, unknown>).doomed).toBeUndefined()
  })

  it('pins block both directions', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    await b.engine.pin('providers', 'local')
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { local: { displayName: 'Local' } } }
    await a.engine.syncNow()
    expect((a.settings.value('llm-pi-ai')?.providers as Record<string, unknown>).local).toBeUndefined()
  })

  it('syncs model groups and the default model', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['groups', 'default-model'])
    await enable(b, aid, ['groups', 'default-model'])
    // Both devices start on the shipped default; converge that baseline first.
    await a.engine.syncNow()
    a.settings.namespaces.get('enpoi-orchestration')!.value = {
      chains: { stable: { links: [{ provider: 'kilo', model: 'free/default' }] } },
      catalogRules: {},
      uiPreferences: {},
    }
    a.settings.namespaces.get('agent-default-model')!.value = { provider: 'kilo', model: 'free/other', chain: 'stable' }
    await a.engine.syncNow()

    expect((b.settings.value('enpoi-orchestration')?.chains as Record<string, unknown>).stable).toBeDefined()
    expect(b.settings.value('agent-default-model')).toMatchObject({ provider: 'kilo', model: 'free/other', chain: 'stable' })
  })

  it('survives a restart mid-sync without duplicating items', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { one: { displayName: 'One' }, two: { displayName: 'Two' } } }
    await a.engine.syncNow()

    // Recreate B's engine from the persisted state and sync again.
    b.engine.dispose()
    b.engine = engineFor(b, async (_pair, method, args) => await dispatch(a, bid, method, args))
    await b.engine.syncNow()
    const providers = b.settings.value('llm-pi-ai')?.providers as Record<string, unknown>
    expect(Object.keys(providers).sort()).toEqual(['one', 'two'])
    expect(b.engine.listConflicts()).toHaveLength(0)
  })
})
