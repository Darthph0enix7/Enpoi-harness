import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PairStore } from '../src/connections/store.ts'
import { ConnectionsSyncEngine, type SyncBundles, type SyncCredentials, type SyncPathOp, type SyncSettings } from '../src/connections/sync/engine.ts'
import type { SyncCategoryId, SyncPolicyUpdate } from '../src/connections/sync/types.ts'
import { normalizeValue } from '../src/connections/sync/normalize.ts'
import { assessCompat, localCompatDescriptor, SYNC_FORMAT_VERSIONS } from '../src/connections/sync/formats.ts'
import {
  compareVectors,
  hashValue,
  mergeVectors,
} from '../src/connections/sync/vector.ts'

const roots: string[] = []
/** Every peer call the two in-memory engines exchanged, for sealed-wire checks. */
const wireAll: Array<{ method: string; args: unknown; result: unknown }> = []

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
  readonly refs = new Map<string, string>()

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

  async resolve(ref: string): Promise<{ value: string; source?: string } | undefined> {
    const value = this.refs.get(ref)
    return value === undefined ? undefined : { value, source: 'file' }
  }

  async set(ref: string, value: string): Promise<void> {
    this.refs.set(ref, value)
  }

  async unset(ref: string): Promise<void> {
    this.refs.delete(ref)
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
  skillsRoot: string
  profileRoot?: string
  commandExists?: (command: string) => boolean
  bundles?: SyncBundles
  /** Routes the engine asked the provider runtime to refresh after an apply. */
  readonly providersApplied: string[]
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
  return { store, settings, credentials, skillsRoot: join(root, name, 'skills'), providersApplied: [], engine: undefined as never }
}

type PolicyControl = (pair: unknown, update: SyncPolicyUpdate) => Promise<{ ok: boolean; status?: number; code?: string }>

function engineFor(
  host: Host,
  invoke?: (pair: unknown, method: string, args: unknown) => Promise<unknown>,
  now: () => number = () => nowClock,
  policyControl?: PolicyControl,
): ConnectionsSyncEngine {
  return new ConnectionsSyncEngine({
    connectionsDir: host.store.connectionsDir,
    store: host.store,
    settings: () => host.settings,
    credentials: () => host.credentials,
    autoStart: false,
    now,
    pushDebounceMs: 1,
    skillsRoot: host.skillsRoot,
    skills: { userRoot: host.skillsRoot, ...host.profileRoot === undefined ? {} : { profileRoot: host.profileRoot } },
    ...host.commandExists === undefined ? {} : { commandExists: host.commandExists },
    ...host.bundles === undefined ? {} : { bundles: () => host.bundles },
    onProvidersApplied: (providers) => { host.providersApplied.push(...providers) },
    ...(invoke === undefined ? {} : { invoke: invoke as never }),
    // Default: a policy mirror is accepted without a peer (tests that do not
    // exercise mirroring stay fast and never queue pending policy).
    policyControl: policyControl ?? (async () => ({ ok: true })),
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
  const aid = a.store.identity().deviceId
  const bid = b.store.identity().deviceId
  a.engine = engineFor(
    a,
    async (_pair, method, args) => await dispatch(b, aid, method, args),
    () => nowClock,
    async (_pair, update) => await b.engine.applyPeerPolicy(aid, update),
  )
  b.engine = engineFor(
    b,
    async (_pair, method, args) => await dispatch(a, bid, method, args),
    () => nowClock,
    async (_pair, update) => await a.engine.applyPeerPolicy(bid, update),
  )
}

/** Wire every host in a mesh to the host that owns the addressed pair's device id. */
function pairUpMesh(hosts: readonly Host[]): void {
  const byDevice = new Map(hosts.map(host => [host.store.identity().deviceId, host]))
  for (const host of hosts) {
    host.engine = engineFor(
      host,
      async (pair, method, args) => {
        const target = byDevice.get((pair as { deviceId: string }).deviceId)
        if (target === undefined) throw new Error('unknown mesh peer')
        return await dispatch(target, host.store.identity().deviceId, method, args)
      },
      () => nowClock,
      async (pair, update) => {
        const target = byDevice.get((pair as { deviceId: string }).deviceId)
        if (target === undefined) throw new Error('unknown mesh peer')
        return await target.engine.applyPeerPolicy(host.store.identity().deviceId, update)
      },
    )
  }
}

/** Pair with a mutable reachability switch, to simulate an offline peer. */
function pairUpReach(a: Host, b: Host, reach: { aToB: boolean; bToA: boolean }): void {
  const aid = a.store.identity().deviceId
  const bid = b.store.identity().deviceId
  a.engine = engineFor(
    a,
    async (_pair, method, args) => {
      if (!reach.aToB) throw new Error('peer offline')
      return await dispatch(b, aid, method, args)
    },
    () => nowClock,
    async (_pair, update) => {
      if (!reach.aToB) return { ok: false }
      return await b.engine.applyPeerPolicy(aid, update)
    },
  )
  b.engine = engineFor(
    b,
    async (_pair, method, args) => {
      if (!reach.bToA) throw new Error('peer offline')
      return await dispatch(a, bid, method, args)
    },
    () => nowClock,
    async (_pair, update) => {
      if (!reach.bToA) return { ok: false }
      return await a.engine.applyPeerPolicy(bid, update)
    },
  )
}

async function dispatch(host: Host, caller: string, method: string, args: unknown): Promise<unknown> {
  let result: unknown
  if (method === 'syncManifest') result = await host.engine.serveManifest(caller)
  else if (method === 'syncPull') result = await host.engine.servePull(caller, args as never)
  else if (method === 'syncPush') result = await host.engine.servePush(caller, args as never)
  else if (method === 'syncResolve') result = await host.engine.serveResolve(caller, args as never)
  else throw new Error(`unknown method ${method}`)
  wireAll.push({ method, args, result })
  return result
}

async function enable(host: Host, peer: string, categories: readonly SyncCategoryId[], withKeys = false): Promise<void> {
  for (const category of categories) await host.engine.setMode(peer, category, 'both')
  if (withKeys) await host.engine.setKeys(peer, true)
  // Legacy conflict-machinery tests opt in to reviewing simultaneous edits; the
  // product default is off and is covered by the dedicated new tests below.
  await host.engine.setAskOnSimultaneousEdits(peer, true)
  // Let the coalesced setMode run settle before a test edits settings, so a
  // background reconcile cannot race the data the test is about to install.
  // Wait for the actual run to finish rather than a fixed guess: the run can
  // outlast any sleep under CI load.
  await new Promise(resolve => setTimeout(resolve, 30))
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const run = host.engine.status().pairs.find(entry => entry.deviceId === peer)?.runState
    if (run === undefined || ['idle', 'done', 'error', 'cancelled'].includes(run.phase)) break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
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
    wireAll.length = 0
    await enable(a, bid, ['provider-keys'], true)
    await enable(b, aid, ['provider-keys'], true)

    await enable(a, bid, ['providers', 'provider-keys'], true)
    await enable(b, aid, ['providers', 'provider-keys'], true)
    await a.engine.syncNow()

    expect(b.credentials.records.get('llm-pi-ai/kilo')).toEqual({ kind: 'api-key', key: 'sk-secret' })
    // Whichever direction moved the key (an immediate pull or a push), the
    // value crossed sealed and never in plaintext.
    const keyWire = wireAll.filter((entry) => {
      const payload = entry.method === 'syncPull' ? entry.result : entry.args
      return payload !== null && typeof payload === 'object' && (payload as { category?: string }).category === 'provider-keys'
    })
    expect(keyWire.length).toBeGreaterThan(0)
    const sealedItem = JSON.stringify(keyWire).includes('"sealed"')
    expect(sealedItem).toBe(true)
    expect(JSON.stringify(wireAll)).not.toContain('sk-secret')
  })

  it('merges a synced provider without erasing local catalog and pool, then asks the runtime to refresh', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])

    // Converge a baseline first, as a real pair does.
    a.settings.namespaces.get('llm-pi-ai')!.value = {
      providers: { opencode: { displayName: 'OpenCode Zen', apiKeyEnv: 'SYNCED_KEY' } },
    }
    await a.engine.syncNow()

    // The receiver then fetches its own catalog and binds a local credential
    // pool. Those fields are device-local and must survive later applies.
    const localPool = { strategy: 'priority-sticky', identities: [{ id: 'primary', credentialRef: 'LOCAL_KEY', priority: 1 }] }
    b.settings.namespaces.get('llm-pi-ai')!.value = {
      providers: {
        opencode: {
          displayName: 'OpenCode Zen',
          apiKeyEnv: 'SYNCED_KEY',
          pool: localPool,
          models: [{ id: 'local-only-model' }],
        },
      },
    }
    b.providersApplied.length = 0

    // A later portable edit from the sender.
    a.settings.namespaces.get('llm-pi-ai')!.value = {
      providers: { opencode: { displayName: 'OpenCode Zen (Free & Paid)', apiKeyEnv: 'SYNCED_KEY' } },
    }
    await a.engine.syncNow()

    const profile = (b.settings.value('llm-pi-ai')?.providers as Record<string, Record<string, unknown>>).opencode!
    expect(profile.displayName).toBe('OpenCode Zen (Free & Paid)')
    expect(profile.apiKeyEnv).toBe('SYNCED_KEY')
    // Device-local runtime state survives the apply.
    expect(profile.pool).toEqual(localPool)
    expect(profile.models).toEqual([{ id: 'local-only-model' }])
    expect(b.providersApplied).toContain('opencode')
  })

  it('re-merges a provider apply against a pool write that landed during the conflict retry', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])

    const baselinePool = { strategy: 'priority-sticky', identities: [{ id: 'primary', credentialRef: 'LOCAL_KEY', priority: 1 }] }
    a.settings.namespaces.get('llm-pi-ai')!.value = {
      providers: { opencode: { displayName: 'OpenCode', apiKeyEnv: 'SYNCED_KEY' } },
    }
    b.settings.namespaces.get('llm-pi-ai')!.value = {
      providers: { opencode: { displayName: 'OpenCode', apiKeyEnv: 'SYNCED_KEY', pool: baselinePool } },
    }
    await a.engine.syncNow()

    // A local key-pool edit commits on the receiver between the apply's read
    // and its write, moving the revision. The apply must re-read and merge
    // against THIS pool instead of replaying the snapshot it read first.
    const concurrentPool = { strategy: 'balanced', identities: [{ id: 'backup', credentialRef: 'BACKUP_KEY', priority: 1 }] }
    let raced = false
    const originalMutate = b.settings.mutate.bind(b.settings)
    b.settings.mutate = async (ns, ops, expectedRevision) => {
      if (!raced && ns === 'llm-pi-ai') {
        raced = true
        const entry = b.settings.namespaces.get('llm-pi-ai')!
        entry.value = { providers: { opencode: { displayName: 'OpenCode', apiKeyEnv: 'SYNCED_KEY', pool: concurrentPool } } }
        entry.revision += 1
        const error = new Error('settings conflict') as Error & { code: string }
        error.code = 'SETTINGS_CONFLICT'
        throw error
      }
      return originalMutate(ns, ops, expectedRevision)
    }

    a.settings.namespaces.get('llm-pi-ai')!.value = {
      providers: { opencode: { displayName: 'OpenCode Zen', apiKeyEnv: 'SYNCED_KEY' } },
    }
    await a.engine.syncNow()

    const profile = (b.settings.value('llm-pi-ai')?.providers as Record<string, Record<string, unknown>>).opencode!
    expect(profile.displayName).toBe('OpenCode Zen')
    // The concurrent pool write is not reverted by the retried provider apply.
    expect(profile.pool).toEqual(concurrentPool)
  })

  it('creates a brand-new synced provider and triggers its catalog refresh', async () => {    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = {
      providers: { fresh: { displayName: 'Fresh Route', apiKeyEnv: 'FRESH_KEY', models: [{ id: 'seed-model' }] } },
    }

    await a.engine.syncNow()

    expect((b.settings.value('llm-pi-ai')?.providers as Record<string, unknown>).fresh).toEqual({
      displayName: 'Fresh Route', apiKeyEnv: 'FRESH_KEY', models: [{ id: 'seed-model' }],
    })
    expect(b.providersApplied).toContain('fresh')
  })

  it('carries a referenced API-key ref with its provider and refreshes the route', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers', 'provider-keys'], true)
    await enable(b, aid, ['providers', 'provider-keys'], true)

    a.settings.namespaces.get('llm-pi-ai')!.value = {
      providers: { opencode: { displayName: 'OpenCode', apiKeyEnv: 'OPENCODE_ZEN_KEY' } },
    }
    a.credentials.refs.set('OPENCODE_ZEN_KEY', 'sk-ref-secret')

    await a.engine.syncNow()

    expect((b.settings.value('llm-pi-ai')?.providers as Record<string, unknown>).opencode).toEqual({
      displayName: 'OpenCode', apiKeyEnv: 'OPENCODE_ZEN_KEY',
    })
    // The reference the synced row names resolves on the receiver.
    expect(b.credentials.refs.get('OPENCODE_ZEN_KEY')).toBe('sk-ref-secret')
    expect(b.providersApplied).toContain('opencode')
  })

  it('sends no refs while the pair keys toggle is off', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])

    a.settings.namespaces.get('llm-pi-ai')!.value = {
      providers: { opencode: { displayName: 'OpenCode', apiKeyEnv: 'OPENCODE_ZEN_KEY' } },
    }
    a.credentials.refs.set('OPENCODE_ZEN_KEY', 'sk-ref-secret')

    await a.engine.syncNow()

    expect((b.settings.value('llm-pi-ai')?.providers as Record<string, unknown>).opencode).toBeDefined()
    expect(b.credentials.refs.has('OPENCODE_ZEN_KEY')).toBe(false)
  })

  it('binds the sender pool ref as apiKeyEnv when the receiver has no pool', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers', 'provider-keys'], true)
    await enable(b, aid, ['providers', 'provider-keys'], true)

    a.settings.namespaces.get('llm-pi-ai')!.value = {
      providers: { pooled: { displayName: 'Pooled' } },
    }
    await a.engine.syncNow()
    expect((b.settings.value('llm-pi-ai')?.providers as Record<string, unknown>).pooled).toEqual({ displayName: 'Pooled' })

    a.credentials.refs.set('POOL_KEY', 'sk-pool')
    a.settings.namespaces.get('llm-pi-ai')!.value = {
      providers: {
        pooled: {
          displayName: 'Pooled (updated)',
          pool: { strategy: 'priority-sticky', identities: [{ id: 'primary', credentialRef: 'POOL_KEY', priority: 1 }] },
        },
      },
    }
    await a.engine.syncNow()

    const profile = (b.settings.value('llm-pi-ai')?.providers as Record<string, Record<string, unknown>>).pooled!
    expect(profile.displayName).toBe('Pooled (updated)')
    // The pool itself stays device-local, but its first portable ref becomes
    // the receiver's single-key address so the synced ref makes it usable.
    expect(profile.pool).toBeUndefined()
    expect(profile.apiKeyEnv).toBe('POOL_KEY')
    expect(b.credentials.refs.get('POOL_KEY')).toBe('sk-pool')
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

  it('relays a three-device mesh edit with its origin vector and no echo or conflict', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    const c = hostAt(root, 'c', () => nowClock)
    await pair(a, b)
    await pair(a, c)
    await pair(b, c)
    pairUpMesh([a, b, c])
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    const cid = c.store.identity().deviceId
    for (const [host, peers] of [[a, [bid, cid]], [b, [aid, cid]], [c, [aid, bid]]] as const) {
      for (const peer of peers) await enable(host, peer, ['providers'])
    }

    // Each device authors one distinct provider (a distinct item id), so the
    // three edits are independent and must never open a conflict.
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { alpha: { displayName: 'Alpha' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { beta: { displayName: 'Beta' } } }
    c.settings.namespaces.get('llm-pi-ai')!.value = { providers: { gamma: { displayName: 'Gamma' } } }
    await a.engine.syncNow()
    await b.engine.syncNow()
    await c.engine.syncNow()
    // A second round lets A→B→C relay reach every pair regardless of order.
    await a.engine.syncNow()
    await b.engine.syncNow()

    const providersOf = (host: Host): Record<string, unknown> =>
      (host.settings.value('llm-pi-ai')?.providers ?? {}) as Record<string, unknown>
    const expected = ['alpha', 'beta', 'gamma']
    for (const host of [a, b, c]) {
      expect(Object.keys(providersOf(host)).sort()).toEqual(expected)
      for (const peer of host.engine.status().pairs) expect(peer.conflicts).toBe(0)
    }

    // The relayed item keeps its origin version vector on every device; no hop
    // re-versions it, so it is not re-advertised as a fresh edit.
    const vectorsOf = (host: Host, item: string): Record<string, number>[] => {
      const document = JSON.parse(readFileSync(join(host.store.connectionsDir, 'sync-state.json'), 'utf8')) as {
        pairs: Record<string, { items: Record<string, { vector: Record<string, number> }> }>
      }
      const key = `providers:${item}`
      return Object.values(document.pairs)
        .map(pair => pair.items[key]?.vector)
        .filter((vector): vector is Record<string, number> => vector !== undefined)
    }
    // The item keeps its origin device at version 1 on every device and every
    // pair state: no relay hop mints a second edit for the same author.
    const expectOriginOnce = (host: Host, item: string, origin: string): void => {
      const vectors = vectorsOf(host, item)
      expect(vectors.length).toBeGreaterThan(0)
      for (const vector of vectors) expect(vector[origin]).toBe(1)
    }
    for (const host of [a, b, c]) {
      expectOriginOnce(host, 'alpha', aid)
      expectOriginOnce(host, 'beta', bid)
      expectOriginOnce(host, 'gamma', cid)
    }

    // A converged mesh must be quiescent: another round sends nothing new.
    const before = JSON.stringify([a.engine.listLog(), b.engine.listLog(), c.engine.listLog()])
    await a.engine.syncNow()
    await b.engine.syncNow()
    await c.engine.syncNow()
    expect(JSON.stringify([a.engine.listLog(), b.engine.listLog(), c.engine.listLog()])).toBe(before)
  })

  it('records a conflict for concurrent edits and resolves it', async () => {    const root = scratch()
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
    // The group is the choice; the peer's materialized head is not applied.
    expect(b.settings.value('agent-default-model')).toEqual({ chain: 'stable' })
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
  it('syncs a skill file tree with binary files and applies a pending deletion', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['skills'])
    await enable(b, aid, ['skills'])
    mkdirSync(join(a.skillsRoot, 'demo'), { recursive: true })
    writeFileSync(join(a.skillsRoot, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Demo\n---\nBody\n')
    writeFileSync(join(a.skillsRoot, 'demo', 'icon.bin'), Buffer.from([0, 1, 2, 255]))
    await a.engine.syncNow()
    expect(readFileSync(join(b.skillsRoot, 'demo', 'SKILL.md'), 'utf8')).toContain('Body')
    expect([...readFileSync(join(b.skillsRoot, 'demo', 'icon.bin'))]).toEqual([0, 1, 2, 255])

    rmSync(join(a.skillsRoot, 'demo'), { recursive: true, force: true })
    await a.engine.syncNow()
    const pending = b.engine.listPending()
    expect(pending).toHaveLength(1)
    expect(pending[0]?.category).toBe('skills')
    await b.engine.applyDeletion(aid, pending[0]!.id)
    expect(() => readFileSync(join(b.skillsRoot, 'demo', 'SKILL.md'))).toThrow()
  })

  it('syncs an MCP URL server, strips secret headers without keys, and leaves a command server local', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    a.commandExists = command => command === 'node'
    b.commandExists = command => command === 'node-but-not-here'
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['mcp'])
    await enable(b, aid, ['mcp'])
    a.settings.namespaces.get('enpoi-orchestration')!.value = {
      mcpServers: {
        remote: { serverName: 'remote', transport: 'streamable-http', url: 'https://example/mcp', headers: { Authorization: 'Bearer secret', 'X-Plain': 'yes' } },
        local: { serverName: 'local', transport: 'stdio', command: 'node', args: ['server.js'], cwd: '/tmp', env: { HOME: '/home/x', PLAIN: 'ok' } },
      },
      capabilities: { mcp: { remote: true, local: true } },
    }
    await a.engine.syncNow()
    const servers = b.settings.value('enpoi-orchestration')?.mcpServers as Record<string, Record<string, unknown>>
    expect(servers.remote?.url).toBe('https://example/mcp')
    expect((servers.remote?.headers as Record<string, string>).Authorization).toBeUndefined()
    expect((servers.remote?.headers as Record<string, string>)['X-Plain']).toBe('yes')
    expect(servers.local?.command).toBe('')
    expect(servers.local?.enabled).toBe(false)
    expect(servers.local?.note).toBe('configure on this device')
    expect((b.settings.value('enpoi-orchestration')?.capabilities as { mcp: Record<string, boolean> }).mcp.local).toBe(false)

    await a.engine.setKeys(bid, true)
    await b.engine.setKeys(aid, true)
    a.settings.namespaces.get('enpoi-orchestration')!.value = {
      ...a.settings.namespaces.get('enpoi-orchestration')!.value,
      mcpServers: {
        ...(a.settings.namespaces.get('enpoi-orchestration')!.value.mcpServers as object),
        remote: { serverName: 'remote', transport: 'streamable-http', url: 'https://example/mcp', headers: { Authorization: 'Bearer secret', 'X-Plain': 'yes' }, toolCallTimeoutMs: 2000 },
      },
    }
    await a.engine.syncNow()
    const after = b.settings.value('enpoi-orchestration')?.mcpServers as Record<string, Record<string, unknown>>
    expect((after.remote?.headers as Record<string, string>).Authorization).toBe('Bearer secret')
  })

  it('installs a bundle manifest asynchronously without blocking and flags local paths', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    const installed = new Map<string, { enabled: boolean }>()
    const calls: string[] = []
    a.bundles = {
      async listBundles() { return [{ name: 'alpha-bundle', version: '1.2.3', source: 'alpha-bundle@1.2.3', enabled: true, installed: true }] },
      async installBundle() { return {} },
      async setBundleEnabled() { return {} },
    }
    b.bundles = {
      async listBundles() { return [...installed.entries()].map(([name, value]) => ({ name, enabled: value.enabled, installed: true })) },
      async installBundle(spec) { calls.push(spec); installed.set('alpha-bundle', { enabled: true }); return {} },
      async setBundleEnabled(name, enabled) { calls.push(`enable:${name}:${String(enabled)}`); installed.set(name, { enabled }); return {} },
    }
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['plugins'])
    await enable(b, aid, ['plugins'])
    const started = Date.now()
    await a.engine.syncNow()
    // The install is deferred; under a loaded CI worker the call may take
    // longer, but it must still return before the async bundle install runs.
    expect(Date.now() - started).toBeLessThan(5_000)
    // The install is deferred; poll instead of a fixed sleep so a loaded CI
    // worker does not race the assertion.
    for (let waited = 0; calls.length === 0 && waited < 2_000; waited += 25) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    expect(calls).toEqual(['alpha-bundle@1.2.3'])
    expect(installed.get('alpha-bundle')?.enabled).toBe(true)
    // The log entry is written after installBundle resolves; poll for it the
    // same way the call above is polled instead of racing a microtask.
    for (let waited = 0; !b.engine.listLog().some(entry => entry.message.includes('installed from the sync manifest')) && waited < 2_000; waited += 25) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    expect(b.engine.listLog().some(entry => entry.message.includes('installed from the sync manifest'))).toBe(true)
  })

  it('syncs roles, councils, presets, tool groups, rules and general settings; grants need their toggle', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    const categories: SyncCategoryId[] = ['roles', 'councils', 'presets', 'tool-groups', 'permissions', 'settings']
    await enable(a, bid, categories)
    await enable(b, aid, categories)
    a.settings.namespaces.set('agent-presets', { value: { default: 'orchestrator', selectedDefault: 'creator', hideSystem: true }, revision: 0 })
    a.settings.namespaces.set('ui-theme', { value: { preference: 'light', remote: { enabled: true } }, revision: 0 })
    a.settings.namespaces.set('ui-settings-general', { value: { welcomeNoticeEnabled: false }, revision: 0 })
    a.settings.namespaces.get('enpoi-orchestration')!.value = {
      roles: { designer: { label: 'Designer' } },
      personas: { keeper: { provider: 'kilo', model: 'free/keeper' } },
      councils: { review: { debaters: [] } },
      toolGroups: { groups: { debug: { enabled: false } }, seats: { creator: { preAttach: ['debug'] } } },
      permissions: { tools: { bash: 'allow' }, grants: { g1: { id: 'g1', tool: 'bash' } } },
      parameters: { council: { maxRounds: 7 } },
    }
    await a.engine.syncNow()
    const bOrch = b.settings.value('enpoi-orchestration')!
    expect((bOrch.roles as Record<string, unknown>).designer).toEqual({ label: 'Designer' })
    expect((bOrch.personas as Record<string, unknown>).keeper).toEqual({ provider: 'kilo', model: 'free/keeper' })
    expect((bOrch.councils as Record<string, unknown>).review).toEqual({ debaters: [] })
    expect((bOrch.toolGroups as { groups: Record<string, unknown> }).groups.debug).toEqual({ enabled: false })
    expect((bOrch.permissions as { tools: Record<string, string> }).tools.bash).toBe('allow')
    expect((bOrch.permissions as { grants?: unknown }).grants).toBeUndefined()
    expect(b.settings.value('agent-presets')).toMatchObject({ selectedDefault: 'creator', hideSystem: true })
    expect(b.settings.value('ui-theme')).toEqual({ preference: 'light' })
    expect(b.settings.value('ui-settings-general')).toEqual({ welcomeNoticeEnabled: false })
    expect((bOrch.parameters as { council: { maxRounds: number } }).council.maxRounds).toBe(7)

    await a.engine.setGrants(bid, true)
    await b.engine.setGrants(aid, true)
    await a.engine.syncNow()
    expect((b.settings.value('enpoi-orchestration')!.permissions as { grants?: Record<string, unknown> }).grants).toEqual({ g1: { id: 'g1', tool: 'bash' } })
  })

  it('replays the 17:06/17:10 incident: a stale peer re-publish keeps the server curve', async () => {
    const root = scratch()
    let aClock = 1_000
    let bClock = 1_000
    const a = hostAt(root, 'serverlocal', () => aClock)
    const b = hostAt(root, 'macbook', () => bClock)
    await pair(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    const reach = { aToB: true, bToA: true }
    a.engine = engineFor(a, async (_pair, method, args) => {
      if (!reach.aToB) throw new Error('peer offline')
      return await dispatch(b, aid, method, args)
    }, () => aClock)
    b.engine = engineFor(b, async (_pair, method, args) => {
      if (!reach.bToA) throw new Error('peer offline')
      return await dispatch(a, bid, method, args)
    }, () => bClock)
    await enable(a, bid, ['settings'])
    await enable(b, aid, ['settings'])
    // Both devices agree on the old curve.
    a.settings.namespaces.get('enpoi-orchestration')!.value = {
      parameters: { council: { maxRounds: 7 }, context: { budget: { rMin: 0.52, rMax: 0.6 } } },
    }
    await a.engine.syncNow()
    expect(((b.settings.value('enpoi-orchestration')!.parameters as { context: { budget: { rMin: number } } }).context.budget.rMin)).toBe(0.52)

    // 17:06: the owner sets 0.25 on the server. The macBook is offline.
    reach.aToB = false
    reach.bToA = false
    // 17:06 on the server, 17:10 on the macBook (relative clock, same order).
    aClock = 2_000
    bClock = 3_000
    ;(a.settings.namespaces.get('enpoi-orchestration')!.value.parameters as { context: { budget: { rMin: number } } })
      .context.budget.rMin = 0.25
    await a.engine.syncNow()

    // 17:10: the old harness re-stamps its *untouched* 0.52 document and its
    // counter advances, exactly as the incident's `macbook:155 -> 156` did.
    const statePath = join(b.store.connectionsDir, 'sync-state.json')
    const document = JSON.parse(readFileSync(statePath, 'utf8')) as {
      counter: number
      pairs: Record<string, { items: Record<string, { vector: Record<string, number> }> }>
    }
    document.counter += 50
    document.pairs[aid]!.items['settings:parameters']!.vector[bid] = document.counter
    writeFileSync(statePath, JSON.stringify(document))
    reach.bToA = true
    await b.engine.pushTo(aid)

    // The server keeps its own edit: unchanged content never wins causality.
    const serverCurve = (a.settings.value('enpoi-orchestration')!.parameters as {
      context: { budget: { rMin: number } }
    }).context.budget.rMin
    expect(serverCurve).toBe(0.25)

    // The server's correct value reaches the macBook on the next ordinary push.
    reach.aToB = true
    await a.engine.pushTo(bid)
    expect(((b.settings.value('enpoi-orchestration')!.parameters as {
      context: { budget: { rMin: number } }
    }).context.budget.rMin)).toBe(0.25)
  })

  it('merges real concurrent edits to different leaves instead of replacing the item', async () => {
    const root = scratch()
    let aClock = 1_000
    let bClock = 1_000
    const a = hostAt(root, 'a', () => aClock)
    const b = hostAt(root, 'b', () => bClock)
    await pair(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    a.engine = engineFor(a, async (_pair, method, args) => await dispatch(b, aid, method, args), () => aClock)
    b.engine = engineFor(b, async (_pair, method, args) => await dispatch(a, bid, method, args), () => bClock)
    await enable(a, bid, ['settings'])
    await enable(b, aid, ['settings'])
    a.settings.namespaces.get('enpoi-orchestration')!.value = {
      parameters: { council: { maxRounds: 7 }, context: { budget: { rMin: 0.52 } } },
    }
    await a.engine.syncNow()

    // Both devices edit a *different* leaf without seeing each other.
    aClock = 2_000
    bClock = 2_500
    ;(a.settings.namespaces.get('enpoi-orchestration')!.value.parameters as { council: { maxRounds: number } })
      .council.maxRounds = 9
    ;(b.settings.namespaces.get('enpoi-orchestration')!.value.parameters as { context: { budget: { rMin: number } } })
      .context.budget.rMin = 0.25
    await a.engine.pushTo(bid)

    const mergedOnB = b.settings.value('enpoi-orchestration')!.parameters as {
      council: { maxRounds: number }
      context: { budget: { rMin: number } }
    }
    expect(mergedOnB.council.maxRounds).toBe(9)
    expect(mergedOnB.context.budget.rMin).toBe(0.25)
    expect(b.engine.status().pairs.find(pair => pair.deviceId === aid)?.conflicts).toBe(0)

    await b.engine.pushTo(aid)
    const mergedOnA = a.settings.value('enpoi-orchestration')!.parameters as {
      council: { maxRounds: number }
      context: { budget: { rMin: number } }
    }
    expect(mergedOnA.council.maxRounds).toBe(9)
    expect(mergedOnA.context.budget.rMin).toBe(0.25)
  })

  it('lets the newest real edit win when both sides change the same leaf', async () => {
    const root = scratch()
    let aClock = 1_000
    let bClock = 1_000
    const a = hostAt(root, 'a', () => aClock)
    const b = hostAt(root, 'b', () => bClock)
    await pair(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    a.engine = engineFor(a, async (_pair, method, args) => await dispatch(b, aid, method, args), () => aClock)
    b.engine = engineFor(b, async (_pair, method, args) => await dispatch(a, bid, method, args), () => bClock)
    await enable(a, bid, ['settings'])
    await enable(b, aid, ['settings'])
    a.settings.namespaces.get('enpoi-orchestration')!.value = {
      parameters: { context: { budget: { rMin: 0.52 } } },
    }
    await a.engine.syncNow()

    aClock = 2_000
    bClock = 3_000 // B's edit is later in real time and must win on both devices.
    ;(a.settings.namespaces.get('enpoi-orchestration')!.value.parameters as { context: { budget: { rMin: number } } })
      .context.budget.rMin = 0.3
    ;(b.settings.namespaces.get('enpoi-orchestration')!.value.parameters as { context: { budget: { rMin: number } } })
      .context.budget.rMin = 0.25
    await a.engine.pushTo(bid)
    const curveOf = (host: Host): number =>
      (host.settings.value('enpoi-orchestration')!.parameters as { context: { budget: { rMin: number } } }).context.budget.rMin
    expect(curveOf(b)).toBe(0.25)
    await b.engine.pushTo(aid)
    expect(curveOf(a)).toBe(0.25)
  })

  it('preserves keys an older peer never published instead of deleting them', async () => {
    const root = scratch()
    let aClock = 1_000
    let bClock = 1_000
    const a = hostAt(root, 'a', () => aClock)
    const b = hostAt(root, 'b', () => bClock)
    await pair(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    a.engine = engineFor(a, async (_pair, method, args) => await dispatch(b, aid, method, args), () => aClock)
    b.engine = engineFor(b, async (_pair, method, args) => await dispatch(a, bid, method, args), () => bClock)
    await enable(a, bid, ['settings'])
    await enable(b, aid, ['settings'])
    a.settings.namespaces.get('enpoi-orchestration')!.value = { parameters: { known: 1 } }
    await a.engine.syncNow()

    // A newer release introduces a key. The peer's document never carried it.
    aClock = 2_000
    bClock = 3_000
    ;(a.settings.namespaces.get('enpoi-orchestration')!.value.parameters as Record<string, unknown>).futureKey = { enabled: true }
    ;(b.settings.namespaces.get('enpoi-orchestration')!.value.parameters as Record<string, unknown>).known = 2
    await a.engine.pushTo(bid)
    const bParameters = b.settings.value('enpoi-orchestration')!.parameters as Record<string, unknown>
    expect(bParameters.known).toBe(2)
    expect(bParameters.futureKey).toEqual({ enabled: true })
    await b.engine.pushTo(aid)
    const aParameters = a.settings.value('enpoi-orchestration')!.parameters as Record<string, unknown>
    expect(aParameters.known).toBe(2)
    expect(aParameters.futureKey).toEqual({ enabled: true })
  })

})

describe('sync rework — normalization, first contact, convergence, direction, run state', () => {
  it('normalization is idempotent, order-stable, and strips device fields recursively', async () => {
    const { normalizeValue } = await import('../src/connections/sync/normalize.ts')
    const { SYNC_CATEGORIES } = await import('../src/connections/sync/types.ts')
    for (const category of SYNC_CATEGORIES) {
      const value = { a: [3, 1, 2], nested: { port: 3000, keep: true }, devices: ['x'], list: [{ id: 'b' }, { id: 'a' }] }
      const once = normalizeValue(category, value)
      const twice = normalizeValue(category, once)
      expect(twice).toEqual(once)
    }
    const provider = { displayName: 'Kilo', pool: { identities: [{ credentialRef: 'SECRET' }] }, models: [{ id: 'b' }, { id: 'a' }] }
    const reordered = { displayName: 'Kilo', models: [{ id: 'a' }, { id: 'b' }], pool: { identities: [{ credentialRef: 'OTHER' }] } }
    expect(normalizeValue('providers', provider)).toEqual(normalizeValue('providers', reordered))
    expect(hashValue(normalizeValue('providers', provider))).toBe(hashValue(normalizeValue('providers', reordered)))
    // Nested device fields are stripped, not just top-level ones.
    const nested = normalizeValue('settings', { a: { b: { deviceId: 'x', keep: 1 } } }) as { a: { b: Record<string, unknown> } }
    expect(nested.a.b).toEqual({ keep: 1 })
  })

  it('treats a provider that differs only by pool and model order as equal', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = {
      providers: { kilo: { displayName: 'Kilo', pool: { identities: [{ credentialRef: 'A_SECRET' }] }, models: [{ id: 'b' }, { id: 'a' }] } },
    }
    b.settings.namespaces.get('llm-pi-ai')!.value = {
      providers: { kilo: { displayName: 'Kilo', pool: { identities: [{ credentialRef: 'B_SECRET' }] }, models: [{ id: 'a' }, { id: 'b' }] } },
    }
    await a.engine.syncNow()
    await b.engine.syncNow()
    expect(a.engine.listConflicts()).toHaveLength(0)
    expect(b.engine.listConflicts()).toHaveLength(0)
  })

  it('treats the chain as the choice and ignores the materialized head', async () => {
    const { normalizeValue } = await import('../src/connections/sync/normalize.ts')
    // Same group, different device catalog head: equal.
    const left = normalizeValue('roles', { chain: 'free', provider: 'kilo', model: 'head-a' })
    const right = normalizeValue('roles', { chain: 'free', provider: 'opencode', model: 'head-b' })
    expect(left).toEqual({ chain: 'free' })
    expect(hashValue(left)).toBe(hashValue(right))
    // A chain choice and a concrete choice are different user intents.
    expect(hashValue(normalizeValue('roles', { chain: 'free' })))
      .not.toBe(hashValue(normalizeValue('roles', { provider: 'kilo', model: 'head-a' })))
  })

  it('syncs a chain persona by group even when each device resolves a different head', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    const orch = (): Record<string, unknown> => a.settings.namespaces.get('enpoi-orchestration')!.value
    orch().chains = { free: { links: [{ provider: 'kilo', model: 'kilo-auto/free' }] } }
    b.settings.namespaces.get('enpoi-orchestration')!.value.chains = { free: { links: [{ provider: 'opencode', model: 'other-head' }] } }
    await enable(a, bid, ['roles'])
    await enable(b, aid, ['roles'])
    orch().personas = { keeper: { chain: 'free', provider: 'kilo', model: 'kilo-auto/free' } }
    b.settings.namespaces.get('enpoi-orchestration')!.value.personas = { keeper: { chain: 'free', provider: 'opencode', model: 'other-head' } }
    await a.engine.syncNow()
    await b.engine.syncNow()
    expect(a.engine.listConflicts()).toHaveLength(0)
    expect(b.engine.listConflicts()).toHaveLength(0)
    // The group id is the choice; each device keeps its own materialized head.
    expect((b.settings.value('enpoi-orchestration')!.personas as Record<string, unknown>).keeper)
      .toMatchObject({ chain: 'free' })
  })

  it('adopts the peer on first contact when this side is the receiver', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'From A' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'From B' } } }
    await a.engine.setMode(bid, 'providers', 'send')
    await b.engine.setMode(aid, 'providers', 'receive')
    await a.engine.syncNow()
    expect(b.settings.value('llm-pi-ai')?.providers).toEqual({ shared: { displayName: 'From A' } })
    expect(a.engine.listConflicts()).toHaveLength(0)
    expect(b.engine.listConflicts()).toHaveLength(0)
  })

  it('tags a genuine first-contact difference under both as first-contact with a diff', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Mine' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Theirs' } } }
    await a.engine.syncNow()
    const conflict = a.engine.listConflicts().find(entry => entry.itemId === 'shared')
    expect(conflict).toBeDefined()
    expect(conflict!.reason).toBe('first-contact')
    expect(conflict!.diff?.some(entry => entry.path === 'displayName')).toBe(true)
  })

  it('a first-contact resolution on one device clears the mirror conflict on the other', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Mine' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Theirs' } } }
    await a.engine.syncNow()
    await b.engine.syncNow()
    expect(b.engine.listConflicts().some(entry => entry.itemId === 'shared')).toBe(true)
    const conflict = a.engine.listConflicts().find(entry => entry.itemId === 'shared')!
    await a.engine.resolveConflict(bid, conflict.id, 'mine')
    await a.engine.syncNow()
    await b.engine.syncNow()
    expect(a.engine.listConflicts()).toHaveLength(0)
    expect(b.engine.listConflicts()).toHaveLength(0)
    expect((b.settings.value('llm-pi-ai')?.providers as Record<string, { displayName: string }>).shared?.displayName).toBe('Mine')
  })

  it('resolve(mine) merges both vectors so neither side re-conflicts', async () => {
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
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Mine' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Theirs' } } }
    await a.engine.syncNow()
    const conflict = a.engine.listConflicts().find(entry => entry.itemId === 'shared')!
    await a.engine.resolveConflict(bid, conflict.id, 'mine')
    await a.engine.syncNow()
    await b.engine.syncNow()
    expect(a.engine.listConflicts()).toHaveLength(0)
    expect(b.engine.listConflicts()).toHaveLength(0)
    expect((b.settings.value('llm-pi-ai')?.providers as Record<string, { displayName: string }>).shared?.displayName).toBe('Mine')
  })

  it('resolve(theirs) clears the peer mirror row', async () => {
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
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Mine' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Theirs' } } }
    await a.engine.syncNow()
    const conflict = a.engine.listConflicts().find(entry => entry.itemId === 'shared')!
    await a.engine.resolveConflict(bid, conflict.id, 'theirs')
    await a.engine.syncNow()
    await b.engine.syncNow()
    expect(a.engine.listConflicts()).toHaveLength(0)
    expect(b.engine.listConflicts()).toHaveLength(0)
    expect((a.settings.value('llm-pi-ai')?.providers as Record<string, { displayName: string }>).shared?.displayName).toBe('Theirs')
  })

  it('a decision on A clears B\'s mirror conflict in one exchange and B takes A\'s value', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Mine' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Theirs' } } }
    await a.engine.syncNow()
    expect(a.engine.listConflicts().some(entry => entry.itemId === 'shared')).toBe(true)
    expect(b.engine.listConflicts().some(entry => entry.itemId === 'shared')).toBe(true)
    const conflict = a.engine.listConflicts().find(entry => entry.itemId === 'shared')!
    await a.engine.resolveConflict(bid, conflict.id, 'mine')
    // One exchange: A flushes the shared decision and B applies it.
    await a.engine.syncNow()
    await b.engine.syncNow()
    expect(a.engine.listConflicts()).toHaveLength(0)
    expect(b.engine.listConflicts()).toHaveLength(0)
    expect((b.settings.value('llm-pi-ai')?.providers as Record<string, { displayName: string }>).shared?.displayName).toBe('Mine')
  })

  it('two different decisions made before exchanging converge with zero conflicts', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    const reach = { aToB: true, bToA: true }
    pairUpReach(a, b, reach)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'From A' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'From B' } } }
    await a.engine.syncNow()
    const aConflict = a.engine.listConflicts().find(entry => entry.itemId === 'shared')!
    const bConflict = b.engine.listConflicts().find(entry => entry.itemId === 'shared')!
    // Both devices decide independently while the link is down.
    reach.aToB = false
    reach.bToA = false
    await a.engine.resolveConflict(bid, aConflict.id, 'mine')
    await b.engine.resolveConflict(aid, bConflict.id, 'mine')
    reach.aToB = true
    reach.bToA = true
    await a.engine.syncNow()
    await b.engine.syncNow()
    const aValue = (a.settings.value('llm-pi-ai')?.providers as Record<string, { displayName: string }>).shared?.displayName
    const bValue = (b.settings.value('llm-pi-ai')?.providers as Record<string, { displayName: string }>).shared?.displayName
    expect(aValue).toBe(bValue)
    expect(a.engine.listConflicts()).toHaveLength(0)
    expect(b.engine.listConflicts()).toHaveLength(0)
    expect(a.engine.listLog().concat(b.engine.listLog()).some(entry => entry.message.includes('decided on'))).toBe(true)
  })

  it('after a resolution an edit on B syncs to A as a plain change', async () => {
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
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Mine' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Theirs' } } }
    await a.engine.syncNow()
    const conflict = a.engine.listConflicts().find(entry => entry.itemId === 'shared')!
    await a.engine.resolveConflict(bid, conflict.id, 'mine')
    await a.engine.syncNow()
    await b.engine.syncNow()
    // A later ordinary edit on the losing side is not concurrent any more.
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'After' } } }
    await b.engine.syncNow()
    await a.engine.syncNow()
    expect((a.settings.value('llm-pi-ai')?.providers as Record<string, { displayName: string }>).shared?.displayName).toBe('After')
    expect(a.engine.listConflicts()).toHaveLength(0)
    expect(b.engine.listConflicts()).toHaveLength(0)
  })

  it('converges from a resolution queued while the peer was offline', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    const reach = { aToB: true, bToA: true }
    pairUpReach(a, b, reach)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Mine' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Theirs' } } }
    await a.engine.syncNow()
    const conflict = a.engine.listConflicts().find(entry => entry.itemId === 'shared')!
    reach.aToB = false
    await a.engine.resolveConflict(bid, conflict.id, 'mine')
    // The failed delivery must not lose the decision.
    await a.engine.syncNow().catch(() => undefined)
    expect(b.engine.listConflicts().some(entry => entry.itemId === 'shared')).toBe(true)
    reach.aToB = true
    await a.engine.syncNow()
    await b.engine.syncNow()
    expect(b.engine.listConflicts()).toHaveLength(0)
    expect((b.settings.value('llm-pi-ai')?.providers as Record<string, { displayName: string }>).shared?.displayName).toBe('Mine')
  })

  it('surfaces a real difference for both-edited conflicts after a baseline', async () => {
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
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Mine', api: 'x' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Theirs', api: 'y' } } }
    await a.engine.syncNow()
    const conflict = a.engine.listConflicts().find(entry => entry.itemId === 'shared')
    expect(conflict?.reason).toBe('both-edited')
    expect(conflict?.diff?.some(entry => entry.path === 'api')).toBe(true)
  })

  it('setMode(receive) pulls immediately and reports peer modes + effective flow', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { pushed: { displayName: 'Pushed' } } }
    await a.engine.setMode(bid, 'providers', 'send')
    await b.engine.setMode(aid, 'providers', 'receive')
    await vi.waitFor(() => {
      expect((b.settings.value('llm-pi-ai')?.providers as Record<string, unknown>).pushed).toBeDefined()
      const pairStatus = b.engine.status().pairs.find(pair => pair.deviceId === aid)!
      expect(pairStatus.peerModes.providers).toBe('send')
      expect(pairStatus.effective.providers).toBe('receive')
    }, { timeout: 20_000 })
  })

  it('reports progress and cancels, and a slow settings write does not block setMode', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    // A receives a large batch from B; each apply is slowed to prove no lock is
    // held across settings.mutate.
    const original = b.settings.mutate.bind(b.settings)
    b.settings.mutate = async (ns, ops, rev) => { await new Promise(resolve => setTimeout(resolve, 120)); await original(ns, ops, rev) }
    const originalA = a.settings.mutate.bind(a.settings)
    a.settings.mutate = async (ns, ops, rev) => { await new Promise(resolve => setTimeout(resolve, 120)); await originalA(ns, ops, rev) }
    const providers: Record<string, unknown> = {}
    for (let index = 0; index < 5; index += 1) providers[`p${String(index)}`] = { displayName: `P${String(index)}` }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers }
    await b.engine.setMode(aid, 'providers', 'send')
    await a.engine.setMode(bid, 'providers', 'receive')
    const running = a.engine.syncNow()
    await new Promise(resolve => setTimeout(resolve, 120))
    const started = Date.now()
    await a.engine.setMode(bid, 'providers', 'both')
    const status = a.engine.status()
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(status.pairs.find(pair => pair.deviceId === bid)?.modes.providers).toBe('both')
    await running
    const received = a.settings.value('llm-pi-ai')?.providers as Record<string, unknown>
    expect(Object.keys(received)).toEqual(expect.arrayContaining(['p0', 'p4']))
    expect(a.engine.report(bid)?.phase).toBe('done')
  })

  it('blocks a default-model that references a missing chain instead of breaking selection', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['default-model'])
    await enable(b, aid, ['default-model'])
    // B has no default-model at all: A's value is an addition, so it is
    // validated rather than opened as a first-contact conflict.
    b.settings.namespaces.delete('agent-default-model')
    a.settings.namespaces.get('agent-default-model')!.value = { provider: 'kilo', model: 'free/other', chain: 'missing-chain' }
    await a.engine.syncNow()
    expect(b.settings.value('agent-default-model')).toBeUndefined()
    expect(b.engine.listLog().some(entry => entry.action === 'blocked' && entry.reason === 'missing-route')).toBe(true)
  })

  it('deletes skills across operator roots and keeps a non-owned profile skill pinned', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    const profile = join(root, 'b-profile')
    mkdirSync(join(profile, 'skills', 'shippedish'), { recursive: true })
    mkdirSync(join(b.skillsRoot), { recursive: true })
    writeFileSync(join(profile, 'skills', 'shippedish', 'SKILL.md'), '---\nname: shippedish\ndescription: P\n---\nP\n')
    b.profileRoot = profile
    b.engine = engineFor(b) // rebuild with profile root
    await pair(a, b)
    a.engine = engineFor(a, async (_pair, method, args) => await dispatch(b, a.store.identity().deviceId, method, args))
    b.engine = engineFor(b, async (_pair, method, args) => await dispatch(a, b.store.identity().deviceId, method, args))
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    // Operator-owned skill in ~/.agents on A.
    const agents = join(root, 'a-agents')
    mkdirSync(join(agents, 'mine'), { recursive: true })
    writeFileSync(join(agents, 'mine', 'SKILL.md'), '---\nname: mine\ndescription: M\n---\nM\n')
    a.engine.dispose()
    a.engine = new ConnectionsSyncEngine({
      connectionsDir: a.store.connectionsDir, store: a.store,
      settings: () => a.settings, credentials: () => a.credentials, autoStart: false,
      now: () => nowClock, pushDebounceMs: 1,
      skillsRoot: a.skillsRoot,
      skills: { userRoot: a.skillsRoot, agentsRoot: agents },
      invoke: async (_pair, method, args) => await dispatch(b, aid, method, args),
    })
    await enable(a, bid, ['skills'])
    await enable(b, aid, ['skills'])
    await a.engine.syncNow()
    // Both written into B's user root (the receiver target).
    expect(() => readFileSync(join(b.skillsRoot, 'mine', 'SKILL.md'))).not.toThrow()
    // Delete the agent skill on A: tombstone, pending on B, Apply removes it.
    rmSync(join(agents, 'mine'), { recursive: true, force: true })
    await a.engine.syncNow()
    const pending = b.engine.listPending().filter(entry => entry.category === 'skills')
    expect(pending.some(entry => entry.itemId === 'mine')).toBe(true)
    await b.engine.applyDeletion(aid, pending.find(entry => entry.itemId === 'mine')!.id)
    expect(() => readFileSync(join(b.skillsRoot, 'mine', 'SKILL.md'))).toThrow()
  })

  it('migrates a version-1 state, dropping normalize-equal conflicts and retagging real ones', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    // Materialize a state file, then rewrite it as a 2.5 document.
    await a.engine.setMode(bid, 'providers', 'off')
    const statePath = join(a.store.connectionsDir, 'sync-state.json')
    const legacy = {
      version: 1,
      deviceId: aid,
      counter: 5,
      pins: {},
      log: [],
      pairs: {
        [bid]: {
          modes: { providers: 'both' }, withKeys: false, withGrants: false,
          items: {
            'providers:kilo': { hash: 'old', vector: { [aid]: 1, [bid]: 1 }, updatedAt: 1 },
            'providers:real': { hash: 'old2', vector: { [aid]: 2, [bid]: 2 }, updatedAt: 2 },
          },
          conflicts: [
            {
              id: `${bid}:providers:kilo`, category: 'providers', itemId: 'kilo', deviceId: bid,
              mine: { displayName: 'Kilo', pool: { identities: [{ credentialRef: 'A' }] }, models: [{ id: 'b' }, { id: 'a' }] },
              theirs: { displayName: 'Kilo', pool: { identities: [{ credentialRef: 'B' }] }, models: [{ id: 'a' }, { id: 'b' }] },
              mineVector: { [aid]: 1 }, theirsVector: { [bid]: 1 }, at: 1,
            },
            {
              id: `${bid}:providers:real`, category: 'providers', itemId: 'real', deviceId: bid,
              mine: { displayName: 'Mine' }, theirs: { displayName: 'Theirs' },
              mineVector: { [aid]: 2 }, theirsVector: { [bid]: 2 }, at: 2,
            },
          ],
          pending: [],
        },
      },
    }
    writeFileSync(statePath, JSON.stringify(legacy))
    const conflicts = a.engine.listConflicts(bid)
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0]?.itemId).toBe('real')
    expect(conflicts[0]?.reason).toBe('first-contact')
    expect(conflicts[0]?.diff?.some(entry => entry.path === 'displayName')).toBe(true)
  })
})

describe('device-local settings, personas, user-truth, and bulk mode', () => {
  it('never syncs device-local settings bookkeeping and never reverts the peer copy', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['settings'])
    await enable(b, aid, ['settings'])
    a.settings.namespaces.set('ui-settings-general', {
      value: { welcomeNoticeVersion: 'A-1', welcomeNoticeEnabled: true, onboardingCompletedAt: 'A-DONE' }, revision: 0,
    })
    b.settings.namespaces.set('ui-settings-general', {
      value: { welcomeNoticeVersion: 'B-1', welcomeNoticeEnabled: true }, revision: 0,
    })
    await a.engine.syncNow()
    await b.engine.syncNow()
    // Both keep their own notice/onboarding bookkeeping; the shared preference
    // is equal so this is not a conflict.
    expect(a.settings.value('ui-settings-general')).toMatchObject({ welcomeNoticeVersion: 'A-1', welcomeNoticeEnabled: true })
    expect(b.settings.value('ui-settings-general')).toMatchObject({ welcomeNoticeVersion: 'B-1', welcomeNoticeEnabled: true })
    expect(a.engine.listConflicts()).toHaveLength(0)
    expect(b.engine.listConflicts()).toHaveLength(0)
  })

  it('syncs every persona assignment, including explicit inherit and unknown providers', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    const orchA = (): Record<string, unknown> => a.settings.namespaces.get('enpoi-orchestration')!.value
    const orchB = (): Record<string, unknown> => b.settings.namespaces.get('enpoi-orchestration')!.value
    // Both devices first agree that these personas are explicit "inherit".
    orchA().personas = { oracle: null, fixer: null, explorer: null }
    orchB().personas = { oracle: null, fixer: null, explorer: null }
    await enable(a, bid, ['roles'])
    await enable(b, aid, ['roles'])
    await a.engine.syncNow()
    await b.engine.syncNow()
    // The server now assigns five style routes; cliproxyapi is not present on B.
    orchA().personas = {
      oracle: { provider: 'cliproxyapi', model: 'claude-fable' },
      fixer: { provider: 'kilo', model: 'kilo-fast' },
      explorer: { provider: 'kilo', model: 'kilo-fast' },
      librarian: { provider: 'cliproxyapi', model: 'claude-fable' },
      designer: { provider: 'kilo', model: 'kilo-fast' },
      visionary: null,
    }
    await a.engine.syncNow()
    await b.engine.syncNow()
    const assigned = orchB().personas as Record<string, unknown>
    expect(assigned.oracle).toEqual({ provider: 'cliproxyapi', model: 'claude-fable' })
    expect(assigned.fixer).toEqual({ provider: 'kilo', model: 'kilo-fast' })
    expect(assigned.explorer).toEqual({ provider: 'kilo', model: 'kilo-fast' })
    expect(assigned.librarian).toEqual({ provider: 'cliproxyapi', model: 'claude-fable' })
    expect(assigned.designer).toEqual({ provider: 'kilo', model: 'kilo-fast' })
    expect(assigned.visionary).toBeNull()
    expect(a.engine.listConflicts()).toHaveLength(0)
    expect(b.engine.listConflicts()).toHaveLength(0)
    // Clearing a concrete persona back to inherit is itself a value that travels.
    orchA().personas = { ...(orchA().personas as Record<string, unknown>), oracle: null }
    await a.engine.syncNow()
    await b.engine.syncNow()
    expect((orchB().personas as Record<string, unknown>).oracle).toBeNull()
  })

  it('keeps a local edit when an older value from the peer is still in flight', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { k: { displayName: 'v1' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { k: { displayName: 'v1' } } }
    await a.engine.syncNow()
    await b.engine.syncNow()
    // A edits and the Host stamps the vector immediately.
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { k: { displayName: 'v2' } } }
    a.engine.onSettingsUpdated('llm-pi-ai')
    await new Promise(resolve => setTimeout(resolve, 10))
    // B's older write arrives before A's push has left.
    const pushed = await a.engine.servePush(bid, {
      category: 'providers',
      items: [{ id: 'k', hash: hashValue({ displayName: 'v1' }), vector: { [bid]: 1 }, value: { displayName: 'v1' } }],
    })
    expect(pushed.results[0]?.outcome).toBe('ignored')
    expect((a.settings.value('llm-pi-ai')!.providers as Record<string, { displayName: string }>).k!.displayName).toBe('v2')
    await a.engine.pushTo(bid)
    expect((b.settings.value('llm-pi-ai')!.providers as Record<string, { displayName: string }>).k!.displayName).toBe('v2')
    expect(a.engine.listConflicts()).toHaveLength(0)
    expect(b.engine.listConflicts()).toHaveLength(0)
  })

  it('opens one shared conflict when both devices edit', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { k: { displayName: 'v1' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { k: { displayName: 'v1' } } }
    await a.engine.syncNow()
    await b.engine.syncNow()
    // Concurrent edits.
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { k: { displayName: 'A' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { k: { displayName: 'B' } } }
    a.engine.onSettingsUpdated('llm-pi-ai')
    b.engine.onSettingsUpdated('llm-pi-ai')
    await new Promise(resolve => setTimeout(resolve, 10))
    await a.engine.syncNow()
    await b.engine.syncNow()
    const ca = a.engine.listConflicts(bid)
    const cb = b.engine.listConflicts(aid)
    expect(ca).toHaveLength(1)
    expect(cb).toHaveLength(1)
    expect(ca[0]?.id).toBe(cb[0]?.id)
  })

  it('undoes the last applied incoming change and restores the previous value', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { k: { displayName: 'v1' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { k: { displayName: 'v1' } } }
    await a.engine.syncNow()
    await b.engine.syncNow()
    // B changes; A has no local edit and applies it, keeping v1 as previous.
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { k: { displayName: 'v2' } } }
    await b.engine.syncNow()
    expect((a.settings.value('llm-pi-ai')!.providers as Record<string, { displayName: string }>).k!.displayName).toBe('v2')
    await a.engine.undoApplied(bid, 'providers', 'k')
    expect((a.settings.value('llm-pi-ai')!.providers as Record<string, { displayName: string }>).k!.displayName).toBe('v1')
  })

  it('sets every non-sensitive category at once without enabling keys or grants, and off clears them', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await a.engine.setModes(bid, 'send')
    const sent = a.engine.status().pairs.find(pair => pair.deviceId === bid)!
    for (const category of Object.keys(sent.modes) as SyncCategoryId[]) {
      expect(sent.modes[category]).toBe(category === 'provider-keys' ? 'off' : 'send')
    }
    // Bulk never silently turns on provider keys or standing grants.
    expect(sent.withKeys).toBe(false)
    expect(sent.withGrants).toBe(false)
    // The peer mirrors the non-sensitive categories and stays safe too.
    const peer = b.engine.status().pairs.find(pair => pair.deviceId === aid)!
    expect(peer.modes.providers).toBe('receive')
    expect(peer.modes['provider-keys']).toBe('off')
    expect(peer.withKeys).toBe(false)
    expect(peer.withGrants).toBe(false)

    await a.engine.setKeys(bid, true)
    await a.engine.setGrants(bid, true)
    expect(b.engine.status().pairs.find(pair => pair.deviceId === aid)!.withKeys).toBe(true)
    expect(b.engine.status().pairs.find(pair => pair.deviceId === aid)!.withGrants).toBe(true)

    await a.engine.setModes(bid, 'off')
    const off = a.engine.status().pairs.find(pair => pair.deviceId === bid)!
    for (const category of Object.keys(off.modes) as SyncCategoryId[]) expect(off.modes[category]).toBe('off')
    // Off is the safe direction: it clears keys and grants on both sides.
    expect(off.withKeys).toBe(false)
    expect(off.withGrants).toBe(false)
    const peerOff = b.engine.status().pairs.find(pair => pair.deviceId === aid)!
    expect(peerOff.withKeys).toBe(false)
    expect(peerOff.withGrants).toBe(false)
    expect(peerOff.modes['provider-keys']).toBe('off')
  })
})

describe('effective flow', () => {
  it('computes send/receive/both and blocked reasons', async () => {
    const { effectiveFlow } = await import('../src/connections/sync/types.ts')
    expect(effectiveFlow('send', 'receive', 'providers')).toBe('send')
    expect(effectiveFlow('receive', 'send', 'providers')).toBe('receive')
    expect(effectiveFlow('both', 'both', 'providers')).toBe('both')
    expect(effectiveFlow('send', 'off', 'providers')).toBe('blocked:peer-off')
    expect(effectiveFlow('receive', 'send', 'provider-keys', false)).toBe('blocked:keys-off')
    // `permissions` without grants still syncs the non-grant rules: the real
    // flow is reported and the UI shows `(rules only)`.
    expect(effectiveFlow('receive', 'send', 'permissions', true, false)).toBe('receive')
    expect(effectiveFlow('both', 'both', 'permissions', true, false)).toBe('both')
    expect(effectiveFlow('send', 'receive', 'permissions', true, false)).toBe('send')
  })
})

describe('mirrored sync policy', () => {
  it('mirrors send↔receive, receive↔send, both↔both, and off↔off to the paired device', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    const modeOf = (host: Host, peer: string, category: SyncCategoryId): string =>
      host.engine.status().pairs.find(pair => pair.deviceId === peer)!.modes[category]

    await a.engine.setMode(bid, 'providers', 'send')
    expect(modeOf(a, bid, 'providers')).toBe('send')
    expect(modeOf(b, aid, 'providers')).toBe('receive')

    await a.engine.setMode(bid, 'providers', 'receive')
    expect(modeOf(a, bid, 'providers')).toBe('receive')
    expect(modeOf(b, aid, 'providers')).toBe('send')

    await a.engine.setMode(bid, 'providers', 'both')
    expect(modeOf(a, bid, 'providers')).toBe('both')
    expect(modeOf(b, aid, 'providers')).toBe('both')

    await a.engine.setMode(bid, 'providers', 'off')
    expect(modeOf(a, bid, 'providers')).toBe('off')
    expect(modeOf(b, aid, 'providers')).toBe('off')

    // The mirror works from either side.
    await b.engine.setMode(aid, 'skills', 'send')
    expect(modeOf(a, bid, 'skills')).toBe('receive')
    expect(modeOf(b, aid, 'skills')).toBe('send')
  })

  it('provider-keys sets withKeys together on both sides and off clears both', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    const pairOf = (host: Host, peer: string) => host.engine.status().pairs.find(pair => pair.deviceId === peer)!

    await a.engine.setMode(bid, 'provider-keys', 'send')
    expect(pairOf(a, bid).modes['provider-keys']).toBe('send')
    expect(pairOf(a, bid).withKeys).toBe(true)
    expect(pairOf(b, aid).modes['provider-keys']).toBe('receive')
    expect(pairOf(b, aid).withKeys).toBe(true)

    await a.engine.setMode(bid, 'provider-keys', 'off')
    expect(pairOf(a, bid).modes['provider-keys']).toBe('off')
    expect(pairOf(a, bid).withKeys).toBe(false)
    expect(pairOf(b, aid).modes['provider-keys']).toBe('off')
    expect(pairOf(b, aid).withKeys).toBe(false)
  })

  it('permissions without grants reports the real flow and mirrors withGrants', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    const pairOf = (host: Host, peer: string) => host.engine.status().pairs.find(pair => pair.deviceId === peer)!

    await a.engine.setMode(bid, 'permissions', 'both')
    expect(pairOf(a, bid).modes.permissions).toBe('both')
    expect(pairOf(b, aid).modes.permissions).toBe('both')
    expect(pairOf(a, bid).withGrants).toBe(false)
    expect(pairOf(b, aid).withGrants).toBe(false)
    // Rules still sync: after a manifest exchange the effective flow is real,
    // never blocked:grants-off.
    await a.engine.syncNow(bid)
    await b.engine.syncNow(aid)
    expect(pairOf(a, bid).effective.permissions).toBe('both')
    expect(pairOf(b, aid).effective.permissions).toBe('both')

    await a.engine.setGrants(bid, true)
    expect(pairOf(a, bid).withGrants).toBe(true)
    expect(pairOf(b, aid).withGrants).toBe(true)
    expect(pairOf(b, aid).modes.permissions).toBe('both')

    await a.engine.setGrants(bid, false)
    expect(pairOf(a, bid).withGrants).toBe(false)
    expect(pairOf(b, aid).withGrants).toBe(false)

    // Turning permissions off clears grants on both sides.
    await a.engine.setGrants(bid, true)
    await a.engine.setMode(bid, 'permissions', 'off')
    expect(pairOf(a, bid).modes.permissions).toBe('off')
    expect(pairOf(a, bid).withGrants).toBe(false)
    expect(pairOf(b, aid).modes.permissions).toBe('off')
    expect(pairOf(b, aid).withGrants).toBe(false)
  })

  it('queues pendingPolicy for an offline peer and delivers it on the next sync', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    const reach = { aToB: false, bToA: true }
    pairUpReach(a, b, reach)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    const pairOf = (host: Host, peer: string) => host.engine.status().pairs.find(pair => pair.deviceId === peer)!

    await a.engine.setMode(bid, 'providers', 'send')
    // Local change is kept; the peer has not seen it yet.
    expect(pairOf(a, bid).modes.providers).toBe('send')
    expect(pairOf(a, bid).peerPending).toBe(true)
    expect(pairOf(a, bid).policyPending).toContain('providers')
    expect(pairOf(b, aid).modes.providers).toBe('off')

    // Latest-per-category wins while still offline.
    await a.engine.setMode(bid, 'providers', 'both')
    expect(pairOf(a, bid).policyPending).toEqual(['providers'])

    // Peer comes back: the next run delivers the queued policy.
    reach.aToB = true
    await a.engine.syncNow(bid)
    expect(pairOf(a, bid).peerPending).toBeUndefined()
    expect(pairOf(a, bid).policyPending).toBeUndefined()
    expect(pairOf(b, aid).modes.providers).toBe('both')
  })

  it('keeps the local change when the peer is an older build (404) and reports it', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    a.engine = engineFor(
      a,
      async (_pair, method, args) => await dispatch(b, aid, method, args),
      () => nowClock,
      async () => ({ ok: false, status: 404 }),
    )
    b.engine = engineFor(b, async (_pair, method, args) => await dispatch(a, bid, method, args))
    const pairOf = (host: Host, peer: string) => host.engine.status().pairs.find(pair => pair.deviceId === peer)!

    await a.engine.setMode(bid, 'providers', 'send')
    expect(pairOf(a, bid).modes.providers).toBe('send')
    expect(pairOf(a, bid).peerPolicyIssue).toBe('unsupported')
    // Not queued forever: an older peer will never accept the route.
    expect(pairOf(a, bid).peerPending).toBeUndefined()
    expect(pairOf(b, aid).modes.providers).toBe('off')
  })

  it('stops a bulk mirror after the first 404 and records the mirrored peer mode immediately on success', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    let calls = 0
    a.engine = engineFor(
      a,
      async (_pair, method, args) => await dispatch(b, aid, method, args),
      () => nowClock,
      async () => {
        calls += 1
        return { ok: false, status: 404 }
      },
    )
    b.engine = engineFor(b, async (_pair, method, args) => await dispatch(a, bid, method, args))
    const pairOf = (host: Host, peer: string) => host.engine.status().pairs.find(pair => pair.deviceId === peer)!

    await a.engine.setModes(bid, 'send')
    expect(calls).toBe(1)
    expect(pairOf(a, bid).peerPolicyIssue).toBe('unsupported')
    expect(pairOf(a, bid).peerPending).toBeUndefined()

    // On a reachable peer, `peerModes` updates immediately so the row does not flash `peer off`.
    pairUp(a, b)
    await a.engine.setMode(bid, 'providers', 'send')
    expect(pairOf(a, bid).peerModes.providers).toBe('receive')
    expect(pairOf(a, bid).peerPolicyIssue).toBeUndefined()

    // Scoped flags: `withKeys` / `withGrants` on unrelated categories are ignored.
    await b.engine.applyPeerPolicy(aid, { category: 'providers', mode: 'both', withKeys: true, withGrants: true })
    expect(pairOf(b, aid).withKeys).toBe(false)
    expect(pairOf(b, aid).withGrants).toBe(false)
  })

  it('reports a forbidden pairing (403) without reverting the local change', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    a.engine = engineFor(
      a,
      async (_pair, method, args) => await dispatch(b, aid, method, args),
      () => nowClock,
      async () => ({ ok: false, status: 403, code: 'peer/forbidden' }),
    )
    b.engine = engineFor(b, async (_pair, method, args) => await dispatch(a, bid, method, args))
    const pairOf = (host: Host, peer: string) => host.engine.status().pairs.find(pair => pair.deviceId === peer)!

    await a.engine.setMode(bid, 'providers', 'send')
    expect(pairOf(a, bid).modes.providers).toBe('send')
    expect(pairOf(a, bid).peerPolicyIssue).toBe('forbidden')
    expect(pairOf(a, bid).peerPending).toBeUndefined()
  })

  it('logs a warn entry naming the caller on both sides for sensitive changes', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    // A's own log names this device; B's log names the caller by the pair name
    // B assigned to A.
    const aSelf = a.store.identity().name
    const aPairNameOnB = b.store.listPairs().find(pair => pair.deviceId === aid)!.name

    await a.engine.setMode(bid, 'provider-keys', 'send')
    const aLog = a.engine.listLog().filter(entry => entry.level === 'warn' && entry.category === 'provider-keys')
    const bLog = b.engine.listLog().filter(entry => entry.level === 'warn' && entry.category === 'provider-keys')
    expect(aLog.some(entry => entry.message.includes(aSelf))).toBe(true)
    expect(bLog.some(entry => entry.message.includes(aPairNameOnB))).toBe(true)

    await a.engine.setGrants(bid, true)
    const aGrants = a.engine.listLog().filter(entry => entry.level === 'warn' && entry.category === 'permissions')
    const bGrants = b.engine.listLog().filter(entry => entry.level === 'warn' && entry.category === 'permissions')
    expect(aGrants.some(entry => entry.message.includes(aSelf))).toBe(true)
    expect(bGrants.some(entry => entry.message.includes(aPairNameOnB))).toBe(true)
  })
})

describe('pair removal resets sync state', () => {
  function seedPairState(host: Host, peerId: string, generation: string | undefined): void {
    const path = join(host.store.connectionsDir, 'sync-state.json')
    const document = JSON.parse(readFileSync(path, 'utf8')) as {
      pairs: Record<string, Record<string, unknown>>
      log: Array<Record<string, unknown>>
    }
    const state = document.pairs[peerId]
    if (state === undefined) throw new Error('seed needs existing pair state')
    state.items = {
      'providers:kilo': { hash: 'old-hash', vector: { [host.store.identity().deviceId]: 1 }, updatedAt: 1 },
    }
    state.conflicts = [{
      id: `${peerId}:providers:kilo`, category: 'providers', itemId: 'kilo', deviceId: peerId,
      mine: { a: 1 }, theirs: { a: 2 }, mineVector: {}, theirsVector: {}, at: 1,
    }]
    state.pending = [{
      id: `${peerId}:providers:old`, category: 'providers', itemId: 'old', deviceId: peerId, vector: {}, at: 1,
    }]
    state.setupComplete = true
    if (generation !== undefined) state.pairGeneration = generation
    document.log.push({ at: 2, level: 'info', message: 'old pair row', pairId: peerId })
    document.log.push({ at: 3, level: 'info', message: 'other row', pairId: 'someone-else' })
    writeFileSync(path, JSON.stringify(document))
  }

  it('remove then re-pair starts all categories Off with no conflicts, pending, items, or log rows', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    a.engine = engineFor(a)
    const bid = b.store.identity().deviceId
    const before = a.store.listPairs().find(view => view.deviceId === bid)
    expect(before).toBeDefined()
    await a.engine.setMode(bid, 'providers', 'both')
    await a.engine.setKeys(bid, true)
    seedPairState(a, bid, before?.generation)

    // Local remove (service calls forgetPair; the store emit path covers CLI).
    const removed = await a.store.removePair(bid)
    await a.engine.forgetPair(bid)
    expect(removed).toBe(true)
    const afterRemove = a.engine.status()
    expect(afterRemove.pairs).toHaveLength(0)
    const document = JSON.parse(readFileSync(join(a.store.connectionsDir, 'sync-state.json'), 'utf8')) as {
      pairs: Record<string, unknown>
      log: Array<{ pairId?: string }>
    }
    expect(document.pairs[bid]).toBeUndefined()
    expect(document.log.some(entry => entry.pairId === bid)).toBe(false)
    expect(document.log.some(entry => entry.pairId === 'someone-else')).toBe(true)

    // Re-pair: the new pair view has a new generation and starts empty.
    const bi = b.store.identity()
    const fresh = await a.store.commitPair({
      deviceId: bid, name: 'B',
      peerPublicKeys: { x25519: bi.keys.x25519Public, ed25519: bi.keys.ed25519Public },
      nonce: 'nonce-2', endpoints: [{ url: 'http://127.0.0.2:3198', kind: 'lan' }], fingerprint: 'bbbb',
    })
    expect(fresh.generation).toBeDefined()
    expect(fresh.generation).not.toBe(before?.generation)
    await a.engine.onPairCreated(bid, fresh.generation)
    const freshStatus = a.engine.status().pairs.find(view => view.deviceId === bid)
    expect(freshStatus).toBeDefined()
    expect(Object.values(freshStatus!.modes).every(mode => mode === 'off')).toBe(true)
    expect(freshStatus!.withKeys).toBe(false)
    expect(freshStatus!.conflicts).toBe(0)
    expect(freshStatus!.pending).toBe(0)
    expect(freshStatus!.setupNeeded).toBe(true)
  })

  it('a remote revoke clears the pair state as well', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    a.engine = engineFor(a)
    const bid = b.store.identity().deviceId
    await a.engine.setMode(bid, 'skills', 'both')
    seedPairState(a, bid, a.store.listPairs().find(view => view.deviceId === bid)?.generation)
    // Remote revoke path: the peer entry is gone locally and the engine forgets it.
    await a.store.removePair(bid)
    await a.engine.forgetPair(bid)
    const document = JSON.parse(readFileSync(join(a.store.connectionsDir, 'sync-state.json'), 'utf8')) as {
      pairs: Record<string, unknown>
      log: Array<{ pairId?: string }>
    }
    expect(document.pairs[bid]).toBeUndefined()
    expect(document.log.some(entry => entry.pairId === bid)).toBe(false)
  })

  it('the generation guard resets leftover state that predates the current pair', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    a.engine = engineFor(a)
    const bid = b.store.identity().deviceId
    const old = a.store.listPairs().find(view => view.deviceId === bid)
    await a.engine.setMode(bid, 'providers', 'both')
    seedPairState(a, bid, 'stale-generation')

    // Simulate a crash between removing and re-pairing: the old sync state is
    // still on disk when a new pair generation is written.
    const bi = b.store.identity()
    const fresh = await a.store.commitPair({
      deviceId: bid, name: 'B',
      peerPublicKeys: { x25519: bi.keys.x25519Public, ed25519: bi.keys.ed25519Public },
      nonce: 'nonce-3', endpoints: [{ url: 'http://127.0.0.2:3198', kind: 'lan' }], fingerprint: 'bbbb',
    })
    expect(fresh.generation).not.toBe(old?.generation)
    await a.engine.onPairCreated(bid, fresh.generation)
    const state = a.engine.status().pairs.find(view => view.deviceId === bid)
    expect(state?.conflicts).toBe(0)
    expect(state?.pending).toBe(0)
    expect(state?.setupNeeded).toBe(true)
  })
})


describe('version compatibility', () => {
  it('negotiates equal, newer, older-below-min, unknown, and legacy peers', () => {
    const mine = localCompatDescriptor()
    const equal = assessCompat(mine)
    expect(equal.compat).toBe('ok')
    expect(equal.wireIncompatible).toBe(false)
    expect(equal.categories.providers).toMatchObject({ state: 'ok', effective: 1 })

    const newer = assessCompat({
      ...mine,
      release: '9.9.9',
      formats: { ...SYNC_FORMAT_VERSIONS, skills: { v: 2, min: 1 } },
    })
    expect(newer.compat).toBe('degraded')
    expect(newer.categories.skills).toMatchObject({ state: 'degraded', effective: 1 })

    const older = assessCompat({
      ...mine,
      release: '0.0.1',
      formats: { ...SYNC_FORMAT_VERSIONS, providers: { v: 1, min: 2 } },
    })
    expect(older.compat).toBe('degraded')
    expect(older.categories.providers).toMatchObject({ state: 'incompatible', reason: 'peer-below-min' })
    expect(older.categories.skills.state).toBe('ok')

    const unknown = assessCompat({
      ...mine,
      formats: Object.fromEntries(Object.entries(SYNC_FORMAT_VERSIONS).filter(([category]) => category !== 'skills')),
    })
    expect(unknown.categories.skills).toMatchObject({ state: 'incompatible', reason: 'peer-unknown-category' })
    expect(unknown.categories.providers.state).toBe('ok')

    const legacy = assessCompat(undefined)
    // A legacy peer speaks provider-keys v1, so reference items are skipped:
    // the pair still syncs, but that category is degraded rather than full.
    expect(legacy.compat).toBe('degraded')
    expect(legacy.peerRelease).toBe('legacy')
    expect(legacy.categories['provider-keys']).toMatchObject({ state: 'degraded', effective: 1 })
    for (const category of Object.keys(SYNC_FORMAT_VERSIONS) as SyncCategoryId[]) {
      expect(legacy.categories[category].effective).toBe(1)
    }

    const incompatible = assessCompat({ ...mine, wire: 2, minWire: 2 })
    expect(incompatible.compat).toBe('incompatible')
    expect(incompatible.wireIncompatible).toBe(true)
    expect(incompatible.categories.providers.reason).toBe('wire-incompatible')
  })

  it('refuses peer sync calls when the wire protocol cannot be negotiated', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    b.engine = engineFor(b)
    const aid = a.store.identity().deviceId
    // First call records the peer's incompatible descriptor; the next call
    // refuses with the stable code and a human message.
    await b.engine.servePull(aid, {
      category: 'providers', ids: [], compat: { ...localCompatDescriptor(), wire: 2, minWire: 2, release: 'future' },
    })
    await expect(b.engine.serveManifest(aid)).rejects.toMatchObject({ code: 'peer/version-incompatible' })
    const view = b.engine.status().pairs.find(pair => pair.deviceId === aid)
    expect(view?.compat).toBe('incompatible')
    expect(view?.categoryPause?.providers).toContain('incompatible')
  })

  it('quarantines an invalid item and keeps the engine running', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    b.engine = engineFor(b)
    const aid = a.store.identity().deviceId
    await b.engine.setMode(aid, 'providers', 'receive')
    const invalid = await b.engine.servePush(aid, {
      category: 'providers',
      items: [{ id: 'bad', hash: 'h', vector: { x: 1 }, value: 42 }],
      compat: localCompatDescriptor(),
    })
    expect(invalid.results[0]).toMatchObject({ id: 'bad', outcome: 'blocked', reason: 'error' })
    const afterInvalid = b.engine.status().pairs.find(view => view.deviceId === aid)
    expect(afterInvalid?.quarantine).toBe(1)
    expect(b.settings.value('llm-pi-ai')?.providers).toEqual({})

    const valid = await b.engine.servePush(aid, {
      category: 'providers',
      items: [{ id: 'good', hash: 'h2', vector: { x: 2 }, value: { apiKeyEnv: 'GOOD_KEY' } }],
      compat: localCompatDescriptor(),
    })
    expect(valid.results[0]).toMatchObject({ id: 'good', outcome: 'applied' })
    expect((b.settings.value('llm-pi-ai')?.providers as Record<string, unknown>).good).toEqual({ apiKeyEnv: 'GOOD_KEY' })
    expect(b.engine.status().pairs.find(view => view.deviceId === aid)?.quarantine).toBe(1)
  })

  it('round-trips unknown fields without reopening a conflict', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = {
      providers: { kilo: { apiKeyEnv: 'K', futureField: { nested: [1, 2] } } },
    }
    await a.engine.syncNow()
    const onB = (b.settings.value('llm-pi-ai')?.providers as Record<string, Record<string, unknown>>).kilo
    expect(onB?.futureField).toEqual({ nested: [1, 2] })

    const providersB = b.settings.namespaces.get('llm-pi-ai')!.value.providers as Record<string, Record<string, unknown>>
    providersB.kilo = { ...providersB.kilo, displayName: 'On B' }
    await b.engine.syncNow()
    const onA = (a.settings.value('llm-pi-ai')?.providers as Record<string, Record<string, unknown>>).kilo
    expect(onA?.displayName).toBe('On B')
    expect(onA?.futureField).toEqual({ nested: [1, 2] })
    await a.engine.syncNow()
    expect(a.engine.listConflicts()).toHaveLength(0)
    expect(b.engine.listConflicts()).toHaveLength(0)
  })
})

describe('replicated-setting convergence and sync-state healing', () => {
  const ORCH = 'enpoi-orchestration'
  const OPENCODE = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }
  const FREE = { chain: 'free' }

  function orch(host: Host): Record<string, unknown> {
    return host.settings.namespaces.get(ORCH)!.value
  }

  function compaction(host: Host): unknown {
    return (orch(host)['personas'] as Record<string, unknown> | undefined)?.['compaction']
  }

  function setCompaction(host: Host, value: unknown): void {
    const valueRoot = orch(host)
    valueRoot['personas'] = { ...(valueRoot['personas'] as Record<string, unknown> | undefined ?? {}), compaction: value }
  }

  it('applies an ordinary edit in both directions with zero conflicts, repeated 5 times', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['roles'])
    await enable(b, aid, ['roles'])
    setCompaction(a, FREE)
    setCompaction(b, FREE)
    await a.engine.syncNow()
    await b.engine.syncNow()
    expect(a.engine.listConflicts(bid)).toHaveLength(0)
    expect(b.engine.listConflicts(aid)).toHaveLength(0)

    for (let round = 0; round < 5; round += 1) {
      // Device A changes; B adopts without a conflict.
      setCompaction(a, OPENCODE)
      await a.engine.syncNow()
      expect(compaction(b)).toEqual(OPENCODE)
      expect(a.engine.listConflicts(bid)).toHaveLength(0)
      expect(b.engine.listConflicts(aid)).toHaveLength(0)

      // Device B changes it back; A adopts without a conflict.
      setCompaction(b, FREE)
      await b.engine.syncNow()
      expect(compaction(a)).toEqual(FREE)
      expect(a.engine.listConflicts(bid)).toHaveLength(0)
      expect(b.engine.listConflicts(aid)).toHaveLength(0)
    }
  })

  it('adopts a pull-only change and then applies the peer revert (no divergent-base ping-pong)', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['roles'])
    await enable(b, aid, ['roles'])
    setCompaction(a, FREE)
    setCompaction(b, FREE)
    await a.engine.syncNow()
    await b.engine.syncNow()

    // B changes; A adopts it by pulling, so B never receives a push ack and its
    // base stays at FREE (the divergent-base situation from the live state).
    setCompaction(b, OPENCODE)
    await a.engine.syncNow()
    expect(compaction(a)).toEqual(OPENCODE)

    // A changes back to FREE; B must adopt it (it is causally later, even
    // though the content equals B's old base).
    setCompaction(a, FREE)
    await a.engine.syncNow()
    expect(compaction(b)).toEqual(FREE)
    expect(a.engine.listConflicts(bid)).toHaveLength(0)
    expect(b.engine.listConflicts(aid)).toHaveLength(0)
  })

  it('still opens one shared conflict for a genuine concurrent edit', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['roles'])
    await enable(b, aid, ['roles'])
    setCompaction(a, FREE)
    setCompaction(b, FREE)
    await a.engine.syncNow()
    await b.engine.syncNow()

    setCompaction(a, OPENCODE)
    setCompaction(b, { chain: 'other' })
    a.engine.onSettingsUpdated(ORCH)
    b.engine.onSettingsUpdated(ORCH)
    await new Promise(resolve => setTimeout(resolve, 10))
    await a.engine.syncNow()
    await b.engine.syncNow()
    const ca = a.engine.listConflicts(bid)
    const cb = b.engine.listConflicts(aid)
    expect(ca).toHaveLength(1)
    expect(cb).toHaveLength(1)
    expect(ca[0]?.id).toBe(cb[0]?.id)
    expect(ca[0]?.reason).toBe('both-edited')
  })

  it('heals the live-evidence conflict on load when the local side equals the base', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    const freeHash = hashValue(normalizeValue('roles', FREE))
    const statePath = join(a.store.connectionsDir, 'sync-state.json')
    mkdirSync(a.store.connectionsDir, { recursive: true, mode: 0o700 })
    writeFileSync(statePath, JSON.stringify({
      version: 2,
      deviceId: aid,
      counter: 1465,
      revision: 3,
      pins: {},
      log: [],
      pairs: {
        [bid]: {
          modes: { roles: 'both' }, withKeys: false, withGrants: false,
          items: {
            'roles:personas.compaction': {
              hash: freeHash,
              vector: { [aid]: 1465, [bid]: 94 },
              baseHash: freeHash,
              baseVector: { [aid]: 1366, [bid]: 94 },
              updatedAt: 1,
            },
          },
          conflicts: [{
            id: `${[aid, bid].sort().join('|')}|roles|personas.compaction|${[freeHash, hashValue(normalizeValue('roles', OPENCODE))].sort().join('|')}`,
            category: 'roles', itemId: 'personas.compaction', deviceId: bid,
            mine: FREE, theirs: OPENCODE,
            mineVector: { [aid]: 1465, [bid]: 94 },
            theirsVector: { [bid]: 127, [aid]: 1366 },
            reason: 'both-edited', baseHash: freeHash, at: 1,
          }],
          pending: [],
        },
      },
    }))
    pairUp(a, b)
    // Loading the state heals the conflict: the local side still equals the
    // common base, so the peer's value is simply the latest edit.
    expect(a.engine.listConflicts(bid)).toHaveLength(0)
  })

  it('never bumps a vector on an unchanged scan or an idle sync run', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['roles'])
    await enable(b, aid, ['roles'])
    setCompaction(a, FREE)
    await a.engine.syncNow()
    await b.engine.syncNow()
    await a.engine.syncNow()

    const statePath = join(a.store.connectionsDir, 'sync-state.json')
    const before = JSON.parse(readFileSync(statePath, 'utf8')) as {
      counter: number
      revision: number
      pairs: Record<string, { items: Record<string, { vector: Record<string, number> }> }>
    }
    const vectorBefore = before.pairs[bid]!.items['roles:personas.compaction']!.vector
    const counterBefore = before.counter
    const revisionBefore = before.revision

    // Repeated scans and idle runs with no local change.
    await a.engine.serveManifest(bid)
    await a.engine.serveManifest(bid)
    await a.engine.syncNow()
    await a.engine.syncNow()

    const after = JSON.parse(readFileSync(statePath, 'utf8')) as typeof before
    expect(after.counter).toBe(counterBefore)
    expect(after.revision).toBe(revisionBefore)
    expect(after.pairs[bid]!.items['roles:personas.compaction']!.vector).toEqual(vectorBefore)
  })

  it('a single pushed edit is one manifest + one push and at most two state writes', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['roles'])
    await enable(b, a.store.identity().deviceId, ['roles'])
    setCompaction(a, FREE)
    await a.engine.syncNow()
    await b.engine.syncNow()

    const statePath = join(a.store.connectionsDir, 'sync-state.json')
    const revisionBefore = (JSON.parse(readFileSync(statePath, 'utf8')) as { revision: number }).revision
    setCompaction(a, OPENCODE)
    wireAll.length = 0
    await a.engine.pushTo(bid)
    const methods = wireAll.map(entry => entry.method)
    expect(methods.filter(method => method === 'syncManifest')).toHaveLength(1)
    expect(methods.filter(method => method === 'syncPush')).toHaveLength(1)
    const revisionAfter = (JSON.parse(readFileSync(statePath, 'utf8')) as { revision: number }).revision
    expect(revisionAfter - revisionBefore).toBeLessThanOrEqual(2)
    expect(compaction(b)).toEqual(OPENCODE)
  })
})

describe('conflict list repair on load', () => {
  it('keeps one row per item, migrates legacy ids, and drops superseded first-contact rows', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    const h = (category: SyncCategoryId, value: unknown): string => hashValue(normalizeValue(category, value))
    const shared = (category: SyncCategoryId, itemId: string, left: string, right: string): string =>
      `${[aid, bid].sort().join('|')}|${category}|${itemId}|${[left, right].sort().join('|')}`
    const mine = { displayName: 'Mine' }
    const theirs = { displayName: 'Theirs', pool: { identities: [{ credentialRef: 'B' }] } }
    const base = { displayName: 'Base' }
    const mineHash = h('providers', mine)
    const theirsHash = h('providers', theirs)
    const baseHash = h('providers', base)
    const uiMine = { layout: 'wide' }
    const uiOld = { layout: 'narrow' }
    const uiNew = { layout: 'compact' }
    const uiMineHash = h('catalog', uiMine)
    const compaction = { chain: 'free' }
    const compactionHash = h('roles', compaction)
    const otherRoute = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }
    const statePath = join(a.store.connectionsDir, 'sync-state.json')
    mkdirSync(a.store.connectionsDir, { recursive: true, mode: 0o700 })
    writeFileSync(statePath, JSON.stringify({
      version: 2,
      deviceId: aid,
      counter: 2000,
      revision: 8,
      pins: {},
      log: [],
      pairs: {
        [bid]: {
          modes: { providers: 'both', catalog: 'both', roles: 'both' }, withKeys: false, withGrants: false,
          items: {
            'providers:openrouter': { hash: mineHash, vector: { [aid]: 10, [bid]: 5 }, baseHash, baseVector: { [aid]: 9, [bid]: 5 }, updatedAt: 1 },
            'providers:opencode': { hash: mineHash, vector: { [aid]: 11, [bid]: 5 }, baseHash, baseVector: { [aid]: 9, [bid]: 5 }, updatedAt: 1 },
            'catalog:uiPreferences': { hash: uiMineHash, vector: { [aid]: 12, [bid]: 5 }, baseHash: h('catalog', uiOld), baseVector: { [aid]: 9, [bid]: 5 }, updatedAt: 1 },
            'roles:personas.compaction': { hash: compactionHash, vector: { [aid]: 13, [bid]: 5 }, baseHash: compactionHash, baseVector: { [aid]: 9, [bid]: 5 }, updatedAt: 1 },
            'providers:converged': { hash: mineHash, vector: { [aid]: 14, [bid]: 5 }, updatedAt: 1 },
          },
          conflicts: [
            // Legacy + shared duplicate for the same provider item.
            { id: `${bid}:providers:openrouter`, category: 'providers', itemId: 'openrouter', deviceId: bid, mine, theirs, mineVector: { [aid]: 10 }, theirsVector: { [bid]: 5 }, reason: 'first-contact', baseHash, at: 1 },
            { id: shared('providers', 'openrouter', mineHash, theirsHash), category: 'providers', itemId: 'openrouter', deviceId: bid, mine, theirs, mineVector: { [aid]: 10 }, theirsVector: { [bid]: 5 }, reason: 'first-contact', baseHash, at: 2 },
            { id: `${bid}:providers:opencode`, category: 'providers', itemId: 'opencode', deviceId: bid, mine, theirs, mineVector: { [aid]: 11 }, theirsVector: { [bid]: 5 }, reason: 'first-contact', baseHash, at: 1 },
            { id: shared('providers', 'opencode', mineHash, theirsHash), category: 'providers', itemId: 'opencode', deviceId: bid, mine, theirs, mineVector: { [aid]: 11 }, theirsVector: { [bid]: 5 }, reason: 'first-contact', baseHash, at: 2 },
            // Two shared rows for one item; the newest is the live value.
            { id: shared('catalog', 'uiPreferences', uiMineHash, h('catalog', uiOld)), category: 'catalog', itemId: 'uiPreferences', deviceId: bid, mine: uiMine, theirs: uiOld, mineVector: { [aid]: 12 }, theirsVector: { [bid]: 4 }, reason: 'first-contact', at: 1 },
            { id: shared('catalog', 'uiPreferences', uiMineHash, h('catalog', uiNew)), category: 'catalog', itemId: 'uiPreferences', deviceId: bid, mine: uiMine, theirs: uiNew, mineVector: { [aid]: 12 }, theirsVector: { [bid]: 5 }, reason: 'first-contact', at: 2 },
            // A first-contact row that is still a real difference stays.
            { id: shared('roles', 'personas.compaction', compactionHash, h('roles', otherRoute)), category: 'roles', itemId: 'personas.compaction', deviceId: bid, mine: compaction, theirs: otherRoute, mineVector: { [aid]: 13 }, theirsVector: { [bid]: 5 }, reason: 'first-contact', baseHash: compactionHash, at: 1 },
            // Values that normalize equal are dropped.
            { id: `${bid}:providers:converged`, category: 'providers', itemId: 'converged', deviceId: bid, mine, theirs: { displayName: 'Mine', extra: undefined }, mineVector: { [aid]: 14 }, theirsVector: { [bid]: 5 }, reason: 'first-contact', at: 1 },
          ],
          pending: [],
        },
      },
    }))
    pairUp(a, b)
    const conflicts = a.engine.listConflicts(bid)
    expect(conflicts.map(entry => entry.itemId).sort()).toEqual(['opencode', 'openrouter', 'personas.compaction', 'uiPreferences'])
    // Every id is the shared form, not the legacy `<device>:<category>:<item>`.
    expect(conflicts.every(entry => entry.id.startsWith(`${[aid, bid].sort().join('|')}|`))).toBe(true)
    const ui = conflicts.find(entry => entry.itemId === 'uiPreferences')
    expect(ui?.theirs).toEqual(uiNew)
  })

  it('replaces an existing conflict row for an item instead of appending', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { k: { displayName: 'v1' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { k: { displayName: 'v1' } } }
    await a.engine.syncNow()
    await b.engine.syncNow()

    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { k: { displayName: 'A' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { k: { displayName: 'B1' } } }
    await a.engine.syncNow()
    expect(a.engine.listConflicts(bid).filter(entry => entry.itemId === 'k')).toHaveLength(1)

    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { k: { displayName: 'B2' } } }
    b.engine.onSettingsUpdated('llm-pi-ai')
    await new Promise(resolve => setTimeout(resolve, 10))
    await a.engine.syncNow()
    const rows = a.engine.listConflicts(bid).filter(entry => entry.itemId === 'k')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.theirs).toEqual({ displayName: 'B2' })
  })
})

describe('absolute synchronization — least decisions', () => {
  /** Read a provider's display name from a host's settings. */
  function providerName(host: Host, id = 'shared'): string | undefined {
    const providers = host.settings.value('llm-pi-ai')?.providers as Record<string, { displayName?: string }> | undefined
    return providers?.[id]?.displayName
  }

  it('one-way send→receive never conflicts and the receiver always ends at the sender value', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    // A is the sole author; B only receives.
    await a.engine.setMode(bid, 'providers', 'send')
    await b.engine.setMode(aid, 'providers', 'receive')
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'From A' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Local B' } } }
    await a.engine.syncNow()
    expect(providerName(b)).toBe('From A')

    // B edits its receive-only copy; the next sender push overwrites it.
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'B edited' } } }
    b.engine.onSettingsUpdated('llm-pi-ai')
    await new Promise(resolve => setTimeout(resolve, 10))
    await b.engine.syncNow()
    expect(providerName(b)).toBe('From A')
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'From A v2' } } }
    await a.engine.syncNow()
    expect(providerName(b)).toBe('From A v2')
    // A is authoritative, so B's local edits never become rows on either side.
    expect(a.engine.listConflicts(bid)).toHaveLength(0)
    expect(b.engine.listConflicts(aid)).toHaveLength(0)
  })

  it('one-way deletion on the sender deletes on the receiver without a pending decision', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await a.engine.setMode(bid, 'providers', 'send')
    await b.engine.setMode(aid, 'providers', 'receive')
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Gone' } } }
    await a.engine.syncNow()
    expect(providerName(b)).toBe('Gone')
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: {} }
    await a.engine.syncNow()
    // The receiving engine applies a delivered bundle on its own microtask.
    await vi.waitFor(() => { expect(providerName(b)).toBeUndefined() }, { timeout: 5_000 })
    expect(b.engine.listPending()).toHaveLength(0)
    expect(a.engine.listConflicts(bid)).toHaveLength(0)
    expect(b.engine.listConflicts(aid)).toHaveLength(0)
  })

  it('both/both sequential alternating edits 10 times leave zero rows', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    await a.engine.setAskOnSimultaneousEdits(bid, false)
    await b.engine.setAskOnSimultaneousEdits(aid, false)
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'start' } } }
    await a.engine.syncNow()
    for (let round = 0; round < 10; round += 1) {
      const editor = round % 2 === 0 ? a : b
      const viewer = round % 2 === 0 ? b : a
      editor.settings.namespaces.get('llm-pi-ai')!.value = {
        providers: { shared: { displayName: `v${String(round)}` } },
      }
      await editor.engine.syncNow()
      expect(providerName(viewer)).toBe(`v${String(round)}`)
    }
    expect(a.engine.listConflicts(bid)).toHaveLength(0)
    expect(b.engine.listConflicts(aid)).toHaveLength(0)
  })

  it('truly concurrent edits auto-pick the last writer, log an undoable row, and open no blocking row', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    await a.engine.setAskOnSimultaneousEdits(bid, false)
    await b.engine.setAskOnSimultaneousEdits(aid, false)
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'base' } } }
    await a.engine.syncNow()
    await b.engine.syncNow()
    // Both devices must hold the common base before the edits are concurrent;
    // under load a socket round may not have landed yet, and a first-contact
    // observation carries no previous value to undo.
    await vi.waitFor(() => {
      expect(providerName(a)).toBe('base')
      expect(providerName(b)).toBe('base')
    }, { timeout: 20_000 })

    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'A value' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'B value' } } }
    a.engine.onSettingsUpdated('llm-pi-ai')
    b.engine.onSettingsUpdated('llm-pi-ai')
    await new Promise(resolve => setTimeout(resolve, 10))
    await a.engine.syncNow()
    await b.engine.syncNow()

    // Equal edit clocks → the greater device id is the last writer.
    const winnerName = aid > bid ? 'A value' : 'B value'
    const loser = aid > bid ? b : a
    const loserName = aid > bid ? 'B value' : 'A value'
    await vi.waitFor(() => {
      expect(providerName(a)).toBe(winnerName)
      expect(providerName(b)).toBe(winnerName)
    }, { timeout: 20_000 })
    expect(providerName(a)).toBe(winnerName)
    expect(providerName(b)).toBe(winnerName)
    expect(a.engine.listConflicts(bid)).toHaveLength(0)
    expect(b.engine.listConflicts(aid)).toHaveLength(0)
    // The loser recorded the replaced value as an undoable activity row.
    const applied = loser.engine.listLog().filter(entry =>
      entry.action === 'applied' && entry.category === 'providers' && entry.itemId === 'shared')
    expect(applied.length).toBeGreaterThan(0)

    const peer = loser === a ? bid : aid
    await loser.engine.undoApplied(peer, 'providers', 'shared')
    expect(providerName(loser)).toBe(loserName)
  })

  it('a truly simultaneous edit opens one shared row only when the pair opted in', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    pairUp(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    // enable() opts the legacy machinery in; this pair wants the review row.
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'base' } } }
    await a.engine.syncNow()
    await b.engine.syncNow()
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'A editor' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'B editor' } } }
    a.engine.onSettingsUpdated('llm-pi-ai')
    b.engine.onSettingsUpdated('llm-pi-ai')
    await new Promise(resolve => setTimeout(resolve, 10))
    await a.engine.syncNow()
    await b.engine.syncNow()
    expect(a.engine.listConflicts(bid).some(entry => entry.itemId === 'shared')).toBe(true)
    expect(b.engine.listConflicts(aid).some(entry => entry.itemId === 'shared')).toBe(true)
  })

  it('auto-resolves legacy first-contact and both-edited rows on run, symmetrically', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await pair(a, b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    const h = (value: unknown): string => hashValue(normalizeValue('providers', value))
    const mine = { displayName: 'Mine' }
    const theirs = { displayName: 'Theirs' }
    const statePath = join(a.store.connectionsDir, 'sync-state.json')
    mkdirSync(a.store.connectionsDir, { recursive: true, mode: 0o700 })
    writeFileSync(statePath, JSON.stringify({
      version: 2,
      deviceId: aid,
      counter: 50,
      revision: 2,
      pins: {},
      log: [],
      pairs: {
        [bid]: {
          modes: { providers: 'both' }, withKeys: false, withGrants: false,
          items: {
            'providers:first': { hash: h(mine), vector: { [aid]: 5 }, baseHash: h(mine), baseVector: { [aid]: 4 }, updatedAt: 1 },
            'providers:edited': { hash: h(mine), vector: { [aid]: 6 }, baseHash: h({ displayName: 'Base' }), baseVector: { [aid]: 4 }, updatedAt: 1 },
          },
          conflicts: [
            { id: `${bid}:providers:first`, category: 'providers', itemId: 'first', deviceId: bid, mine, theirs, mineVector: { [aid]: 5 }, theirsVector: { [bid]: 5 }, reason: 'first-contact', at: 1 },
            { id: `${bid}:providers:edited`, category: 'providers', itemId: 'edited', deviceId: bid, mine, theirs, mineVector: { [aid]: 6 }, theirsVector: { [bid]: 6 }, reason: 'both-edited', baseHash: h({ displayName: 'Base' }), at: 2 },
          ],
          pending: [],
        },
      },
    }))
    pairUp(a, b)
    // Give B a pair state so its pull is not skipped for an unknown pair.
    await b.engine.setMode(aid, 'providers', 'both')
    await a.engine.syncNow()
    expect(a.engine.listConflicts(bid)).toHaveLength(0)
    // The peer converges on the same value after its own run.
    await b.engine.syncNow()
    expect(b.engine.listConflicts(aid)).toHaveLength(0)
    expect(providerName(a, 'first')).toBe(providerName(b, 'first'))
    expect(providerName(a, 'edited')).toBe(providerName(b, 'edited'))
  })
})
