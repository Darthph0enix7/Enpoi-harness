import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ReplayWindow, open as openSealed, requestAad } from '../src/connections/crypto.ts'
import { ConnectionsService } from '../src/connections/service.ts'
import { ensureIdentity } from '../src/connections/identity.ts'
import { PairStore } from '../src/connections/store.ts'
import { ConnectionsSyncEngine, type SyncBundles } from '../src/connections/sync/engine.ts'
import type { SyncCategoryId } from '../src/connections/sync/types.ts'
import { SYNC_FORMAT_VERSIONS, type SyncCompatDescriptor } from '../src/connections/sync/formats.ts'
import { isSealedRequest, prepareSealedRequest } from '../src/connections/transport.ts'
import { verifyPairingToken } from '../src/pairings.ts'

const roots: string[] = []
const servers: Server[] = []
const contexts: Context[] = []

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sync-int-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

class FakeSettings {
  readonly namespaces = new Map<string, { value: Record<string, unknown>; revision: number }>()
  constructor(initial: Record<string, Record<string, unknown>>) {
    for (const [ns, value] of Object.entries(initial)) this.namespaces.set(ns, { value: structuredClone(value), revision: 0 })
  }
  describeNamespace(ns: string): { value: unknown; revision: number } | undefined {
    const entry = this.namespaces.get(ns)
    return entry === undefined ? undefined : { value: structuredClone(entry.value), revision: entry.revision }
  }
  async mutate(ns: string, ops: readonly ({ op: 'set'; path: readonly string[]; value: unknown } | { op: 'unset'; path: readonly string[] })[], expected?: number): Promise<void> {
    const entry = this.namespaces.get(ns) ?? { value: {}, revision: 0 }
    if (expected !== undefined && expected !== entry.revision) {
      const error = new Error('conflict') as Error & { code: string }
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
  get(ns: string): Record<string, unknown> | undefined {
    const entry = this.namespaces.get(ns)
    return entry === undefined ? undefined : structuredClone(entry.value)
  }
}

class FakeCredentials {
  readonly records = new Map<string, unknown>()
  async listRecords(): Promise<readonly { key: string; kind: string }[]> {
    return [...this.records.keys()].map(key => ({ key, kind: 'api-key' }))
  }
  async readRecord(key: never): Promise<unknown> { return this.records.get(key) }
  async modifyRecord(key: never, mutate: (current: unknown) => Promise<unknown>): Promise<unknown> {
    const value = await mutate(this.records.get(key))
    if (value !== undefined) this.records.set(key, value)
    return value
  }
  async deleteRecord(key: never): Promise<void> { this.records.delete(key) }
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
  server?: Server
  url: string
  sawSealed: boolean
  readonly pushes: Array<{ category: string; items: Array<Record<string, unknown>> }>
  skillsRoot: string
  commandExists?: (command: string) => boolean
  bundles?: SyncBundles
  /** Test-only: advertise this descriptor instead of the build's own. */
  compatOverride?: SyncCompatDescriptor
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
  return {
    store,
    settings,
    credentials: new FakeCredentials(),
    engine: undefined as never,
    url: '',
    sawSealed: false,
    pushes: [],
    skillsRoot: join(root, name, 'skills'),
  }
}

const nowClock = 5_000

function engineFor(host: Host): ConnectionsSyncEngine {
  return new ConnectionsSyncEngine({
    connectionsDir: host.store.connectionsDir,
    store: host.store,
    settings: () => host.settings as never,
    credentials: () => host.credentials as never,
    autoStart: false,
    now: () => nowClock,
    pushDebounceMs: 1,
    skillsRoot: host.skillsRoot,
    skills: { userRoot: host.skillsRoot },
    ...host.commandExists === undefined ? {} : { commandExists: host.commandExists },
    ...host.bundles === undefined ? {} : { bundles: () => host.bundles },
  })
}

async function startHost(host: Host, bind: string, port: number): Promise<void> {
  const replay = new ReplayWindow()
  host.url = `http://${bind}:${String(port)}`
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const path = new URL(req.url ?? '/', 'http://dsh.invalid').pathname
        // Sealed setup control: negotiate the shared first-sync decision and
        // echo the winner, so both devices converge on one source.
        if (path === '/api/connections/pair/sync-setup') {
          const pairId = req.headers['x-enpoi-pair-id']
          const secret = typeof pairId === 'string' ? host.store.secretFor(pairId) : undefined
          if (typeof pairId !== 'string' || secret === undefined) { respond(res, 400, {}); return }
          const envelope = JSON.parse(await readAll(req)) as Parameters<typeof openSealed>[1]
          const value = JSON.parse(openSealed(secret.sealKey, envelope, requestAad('POST', path, pairId)).toString('utf8')) as Record<string, unknown>
          const categories = Array.isArray(value.categories)
            ? value.categories.filter((entry): entry is SyncCategoryId => typeof entry === 'string')
            : []
          const strategy = value.strategy === 'adopt-theirs' || value.strategy === 'send-mine' || value.strategy === 'merge'
            ? value.strategy
            : 'merge'
          const setup = await host.engine.applyPeerSetup(pairId, categories, strategy, {
            ...typeof value.decidedAt === 'number' ? { decidedAt: value.decidedAt } : {},
            ...typeof value.decidedBy === 'string' ? { decidedBy: value.decidedBy } : {},
            ...value.source === null || typeof value.source === 'string' ? { source: value.source } : {},
          })
          respond(res, 200, { ok: true, setup })
          return
        }
        // Sealed policy mirror: apply the peer's direction change locally.
        if (path === '/api/connections/pair/sync-policy') {
          const pairId = req.headers['x-enpoi-pair-id']
          const secret = typeof pairId === 'string' ? host.store.secretFor(pairId) : undefined
          if (typeof pairId !== 'string' || secret === undefined) { respond(res, 400, {}); return }
          const envelope = JSON.parse(await readAll(req)) as Parameters<typeof openSealed>[1]
          const value = JSON.parse(openSealed(secret.sealKey, envelope, requestAad('POST', path, pairId)).toString('utf8')) as Record<string, unknown>
          const category = typeof value.category === 'string' ? value.category : ''
          const mode = value.mode
          if (mode !== 'off' && mode !== 'send' && mode !== 'receive' && mode !== 'both') { respond(res, 400, {}); return }
          const policy = await host.engine.applyPeerPolicy(pairId, {
            category: category as SyncCategoryId,
            mode,
            ...typeof value.withKeys === 'boolean' ? { withKeys: value.withKeys } : {},
            ...typeof value.withGrants === 'boolean' ? { withGrants: value.withGrants } : {},
          })
          respond(res, 200, { ok: true, policy })
          return
        }
        const method = path.startsWith('/api/peer/') ? path.slice('/api/peer/'.length) : ''
        const sealed = isSealedRequest(req)
        if (sealed) host.sawSealed = true
        let authorization: string | undefined
        let envelope: { rpcId?: string; payload?: { args?: { request?: unknown } } } | undefined
        if (sealed) {
          const accepted = await prepareSealedRequest(req, res, host.store, replay)
          if (!accepted) return
          authorization = req.headers.authorization
          envelope = JSON.parse(await readAll(req)) as { rpcId?: string; payload?: { args?: { request?: unknown } } }
        } else {
          authorization = req.headers.authorization
          envelope = JSON.parse(await readAll(req)) as typeof envelope
        }
        const bearer = /^Bearer (.+)$/u.exec(authorization ?? '')?.[1]
        const caller = callerOf(host.store, bearer)
        if (caller === undefined) { respond(res, 401, {}); return }
        const args = envelope?.payload?.args?.request
        let value: unknown
        if (method === 'syncManifest') value = await host.engine.serveManifest(caller)
        else if (method === 'syncPull') value = await host.engine.servePull(caller, args as never)
        else if (method === 'syncPush') {
          const request = args as { category: string; items: Array<Record<string, unknown>> }
          host.pushes.push(request)
          value = await host.engine.servePush(caller, request as never)
        } else if (method === 'syncResolve') value = await host.engine.serveResolve(caller, args as never)
        else { respond(res, 404, {}); return }
        if (method === 'syncManifest' && host.compatOverride !== undefined) {
          value = { ...(value as Record<string, unknown>), compat: host.compatOverride }
        }
        respond(res, 200, { type: 'server-response', rpcId: envelope?.rpcId ?? 'x', result: { ok: true, value } })
      } catch (error) {
        respond(res, 200, {
          type: 'server-response', rpcId: 'x',
          result: { ok: false, error: { code: 'gateway/internal', message: error instanceof Error ? error.message : String(error) } },
        })
      }
    })()
  })
  host.server = server
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, bind, () => { resolve() })
  })
}

async function readAll(req: AsyncIterable<unknown>): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  return Buffer.concat(chunks).toString('utf8')
}

function respond(res: import('node:http').ServerResponse, status: number, value: object): void {
  if (res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

function callerOf(store: PairStore, bearer: string | undefined): string | undefined {
  if (bearer === undefined) return undefined
  for (const pair of store.listPairs()) {
    const secret = store.secretFor(pair.deviceId)
    if (secret !== undefined && verifyPairingToken(bearer, secret.tokenHash)) return pair.deviceId
  }
  return undefined
}

async function pair(a: Host, b: Host): Promise<void> {
  const ai = a.store.identity()
  const bi = b.store.identity()
  await a.store.commitPair({
    deviceId: bi.deviceId, name: 'B',
    peerPublicKeys: { x25519: bi.keys.x25519Public, ed25519: bi.keys.ed25519Public },
    nonce: 'integration', endpoints: [{ url: b.url, kind: 'lan' }], fingerprint: 'bbbb',
  })
  await b.store.commitPair({
    deviceId: ai.deviceId, name: 'A',
    peerPublicKeys: { x25519: ai.keys.x25519Public, ed25519: ai.keys.ed25519Public },
    nonce: 'integration', endpoints: [{ url: a.url, kind: 'loopback' }], fingerprint: 'aaaa',
  })
}

async function enable(host: Host, peer: string, categories: readonly SyncCategoryId[], withKeys = false): Promise<void> {
  for (const category of categories) await host.engine.setMode(peer, category, 'both')
  if (withKeys) await host.engine.setKeys(peer, true)
  await host.engine.setAskOnSimultaneousEdits(peer, true)
}

function keyOf(host: Host): string | undefined {
  const record = host.credentials.records.get('llm-pi-ai/kilo') as { key?: string } | undefined
  return record?.key
}

describe('two-host selective sync over sealed plain HTTP', () => {
  it('pairs, syncs providers, encrypts keys, resolves conflicts, asks before deleting, and syncs groups/default', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await startHost(a, '127.0.0.1', 3197)
    await startHost(b, '127.0.0.2', 3198)
    await pair(a, b)
    a.engine = engineFor(a)
    b.engine = engineFor(b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId

    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    await a.engine.syncNow()

    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { kilo: { apiKeyEnv: 'KILO_KEY' } } }
    await a.engine.syncNow()
    expect((b.settings.get('llm-pi-ai')?.providers as Record<string, unknown>).kilo).toEqual({ apiKeyEnv: 'KILO_KEY' })
    expect(keyOf(b)).toBeUndefined()

    a.credentials.records.set('llm-pi-ai/kilo', { kind: 'api-key', key: 'sk-live-test' })
    // Enable the receiver first and let its scheduled mode run settle, so the
    // key provably travels as A's push (B pulling it on its own run is valid
    // behaviour but not what this step asserts).
    await enable(b, aid, ['provider-keys'], true)
    await new Promise(resolve => setTimeout(resolve, 100))
    await enable(a, bid, ['provider-keys'], true)
    await a.engine.syncNow()
    expect(keyOf(b)).toBe('sk-live-test')
    // Mock provider call: the transferred key is usable as a bearer credential.
    const call = (key: string): Record<string, string> => ({ authorization: `Bearer ${key}` })
    expect(call(keyOf(b)!)).toEqual({ authorization: 'Bearer sk-live-test' })
    const keyPush = b.pushes.find(push => push.category === 'provider-keys')
    expect(keyPush).toBeDefined()
    expect(keyPush!.items[0]?.sealed).toBeDefined()
    expect(keyPush!.items[0]?.value).toBeUndefined()
    expect(JSON.stringify(keyPush)).not.toContain('sk-live-test')
    // B received A's key push over a sealed request body.
    expect(b.sawSealed).toBe(true)

    // Concurrent edit of the same provider on both devices.
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { kilo: { apiKeyEnv: 'KILO_KEY', displayName: 'Mine' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { kilo: { apiKeyEnv: 'KILO_KEY', displayName: 'Theirs' } } }
    await a.engine.syncNow()
    const conflict = a.engine.listConflicts().find(entry => entry.itemId === 'kilo')
    expect(conflict).toBeDefined()
    await a.engine.resolveConflict(bid, conflict!.id, 'theirs')
    expect((a.settings.get('llm-pi-ai')?.providers as Record<string, { displayName?: string }>).kilo?.displayName).toBe('Theirs')
    await a.engine.syncNow()
    expect(b.engine.listConflicts()).toHaveLength(0)

    // Delete on A; B asks, and Keep pins it.
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: {} }
    await a.engine.syncNow()
    const pending = b.engine.listPending()
    expect(pending).toHaveLength(1)
    expect((b.settings.get('llm-pi-ai')?.providers as Record<string, unknown>).kilo).toBeDefined()
    await b.engine.keepDeletion(aid, pending[0]!.id)
    expect(b.engine.status().pins.map(pin => pin.itemId)).toContain('kilo')

    // Model group + default model.
    await enable(a, bid, ['groups', 'default-model'])
    await enable(b, aid, ['groups', 'default-model'])
    await a.engine.syncNow()
    a.settings.namespaces.get('enpoi-orchestration')!.value = {
      chains: { stable: { links: [{ provider: 'kilo', model: 'free/default' }] } },
      catalogRules: {}, uiPreferences: {},
    }
    a.settings.namespaces.get('agent-default-model')!.value = { provider: 'kilo', model: 'free/other', chain: 'stable' }
    await a.engine.syncNow()
    expect((b.settings.get('enpoi-orchestration')?.chains as Record<string, unknown>).stable).toBeDefined()
    // The group is the user's choice; the peer's materialized head is not applied.
    expect(b.settings.get('agent-default-model')).toEqual({ chain: 'stable' })

    // Restart B's engine from disk and sync again: no duplication, no conflicts.
    b.engine.dispose()
    b.engine = engineFor(b)
    await b.engine.syncNow()
    const providers = b.settings.get('llm-pi-ai')?.providers as Record<string, unknown>
    expect(Object.keys(providers).sort()).toEqual(['kilo'])
    expect(b.engine.listConflicts()).toHaveLength(0)
  }, 30_000)
  it('syncs skills, MCP, plugin manifests, roles/councils/presets/tool groups, rules and settings over sealed HTTP', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    a.commandExists = command => command === 'node'
    b.commandExists = () => false
    const enabledBundles = new Map<string, boolean>([['alpha-bundle', false]])
    let aBundleEnabled = false
    a.bundles = {
      async listBundles() { return [{ name: 'alpha-bundle', version: '1.0.0', source: 'alpha-bundle@1.0.0', enabled: aBundleEnabled, installed: true }] },
      async installBundle() { return {} },
      async setBundleEnabled() { return {} },
    }
    b.bundles = {
      async listBundles() { return [{ name: 'alpha-bundle', version: '1.0.0', source: 'alpha-bundle@1.0.0', enabled: enabledBundles.get('alpha-bundle') === true, installed: true }] },
      async installBundle() { return {} },
      async setBundleEnabled(name, enabled) { enabledBundles.set(name, enabled); return {} },
    }
    await startHost(a, '127.0.0.1', 3197)
    await startHost(b, '127.0.0.2', 3198)
    await pair(a, b)
    a.engine = engineFor(a)
    b.engine = engineFor(b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId

    const categories: SyncCategoryId[] = ['skills', 'plugins', 'mcp', 'roles', 'councils', 'presets', 'tool-groups', 'permissions', 'settings']
    await enable(a, bid, categories)
    await enable(b, aid, categories)

    await a.engine.syncNow()
    aBundleEnabled = true
    mkdirSync(join(a.skillsRoot, 'remote-skill'), { recursive: true })
    writeFileSync(join(a.skillsRoot, 'remote-skill', 'SKILL.md'), '---\nname: remote-skill\ndescription: Remote\n---\nHello\n')
    writeFileSync(join(a.skillsRoot, 'remote-skill', 'blob.bin'), Buffer.from([0, 9, 8, 7]))
    a.settings.namespaces.get('enpoi-orchestration')!.value = {
      chains: {}, catalogRules: {}, uiPreferences: {},
      mcpServers: {
        remote: { serverName: 'remote', transport: 'streamable-http', url: 'https://example/mcp', headers: { Authorization: 'Bearer hidden', 'X-Plain': 'yes' } },
        local: { serverName: 'local', transport: 'stdio', command: 'node', args: ['server.js'], cwd: '/tmp', env: { HOME: '/home/x' } },
      },
      capabilities: { mcp: { remote: true, local: true } },
      roles: { designer: { label: 'Designer', model: { provider: 'kilo', model: 'free/design' } } },
      personas: { keeper: { provider: 'kilo', model: 'free/keeper' } },
      councils: { review: { maxRounds: 3 } },
      toolGroups: { groups: { debug: { enabled: false } }, seats: { creator: { preAttach: ['debug'] } } },
      permissions: { tools: { bash: 'allow' }, grants: { grant1: { id: 'grant1', tool: 'bash' } } },
      parameters: { council: { maxRounds: 7 } },
    }
    a.settings.namespaces.set('agent-presets', { value: { default: 'orchestrator', selectedDefault: 'creator' }, revision: 0 })
    a.settings.namespaces.set('ui-theme', { value: { preference: 'light', remote: { enabled: true } }, revision: 0 })
    await a.engine.syncNow()
    await new Promise(resolve => setTimeout(resolve, 100))

    expect(readFileSync(join(b.skillsRoot, 'remote-skill', 'SKILL.md'), 'utf8')).toContain('Hello')
    expect([...readFileSync(join(b.skillsRoot, 'remote-skill', 'blob.bin'))]).toEqual([0, 9, 8, 7])
    expect(enabledBundles.get('alpha-bundle')).toBe(true)
    const bOrch = b.settings.get('enpoi-orchestration')!
    const bServers = bOrch.mcpServers as Record<string, Record<string, unknown>>
    const bHeaders = bServers.remote?.headers as Record<string, string>
    expect(bServers.remote?.url).toBe('https://example/mcp')
    expect(bHeaders.Authorization).toBeUndefined()
    expect(bServers.local?.command).toBe('')
    expect(bServers.local?.enabled).toBe(false)
    expect((bOrch.roles as Record<string, unknown>).designer).toMatchObject({ label: 'Designer' })
    expect((bOrch.personas as Record<string, unknown>).keeper).toMatchObject({ model: 'free/keeper' })
    expect((bOrch.councils as Record<string, unknown>).review).toEqual({ maxRounds: 3 })
    expect((bOrch.toolGroups as { groups: Record<string, unknown> }).groups.debug).toEqual({ enabled: false })
    expect((bOrch.permissions as { tools: Record<string, string> }).tools.bash).toBe('allow')
    expect((bOrch.permissions as { grants?: unknown }).grants).toBeUndefined()
    expect((bOrch.parameters as { council: { maxRounds: number } }).council.maxRounds).toBe(7)
    expect(b.settings.get('agent-presets')?.selectedDefault).toBe('creator')
    expect(b.settings.get('ui-theme')).toEqual({ preference: 'light' })

    await enable(a, bid, ['permissions'])
    await enable(b, aid, ['permissions'])
    await a.engine.setGrants(bid, true)
    await b.engine.setGrants(aid, true)
    await a.engine.syncNow()
    expect((b.settings.get('enpoi-orchestration')!.permissions as { grants?: Record<string, unknown> }).grants).toEqual({ grant1: { id: 'grant1', tool: 'bash' } })

    rmSync(join(a.skillsRoot, 'remote-skill'), { recursive: true, force: true })
    // One round can hit its network time limit on a busy machine; the next one delivers it.
    await expect.poll(async () => {
      await a.engine.syncNow()
      return b.engine.listPending().some(entry => entry.category === 'skills')
    }, { timeout: 15_000, interval: 250 }).toBe(true)
    const pending = b.engine.listPending()
    await b.engine.applyDeletion(aid, pending.find(entry => entry.category === 'skills')!.id)
    expect(() => readFileSync(join(b.skillsRoot, 'remote-skill', 'SKILL.md'))).toThrow()
  }, 30_000)

})


describe('compat negotiation over sealed HTTP', () => {
  it('continues syncing while one peer advertises a higher category version and an extra unknown category', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await startHost(a, '127.0.0.1', 3207)
    await startHost(b, '127.0.0.2', 3208)
    await pair(a, b)
    a.engine = engineFor(a)
    b.engine = engineFor(b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    a.compatOverride = {
      wire: 1,
      minWire: 1,
      formats: { ...SYNC_FORMAT_VERSIONS, skills: { v: 2, min: 1 }, future: { v: 1, min: 1 } },
      release: '0.2.3-enpoi.2.9',
    }
    await enable(a, bid, ['providers'])
    await enable(b, aid, ['providers'])
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { kilo: { apiKeyEnv: 'KILO_KEY' } } }
    await a.engine.syncNow()
    expect((b.settings.get('llm-pi-ai')?.providers as Record<string, unknown>).kilo).toEqual({ apiKeyEnv: 'KILO_KEY' })
    await vi.waitFor(() => {
      const view = b.engine.status().pairs.find(pair => pair.deviceId === aid)
      expect(view?.peerRelease).toBe('0.2.3-enpoi.2.9')
      expect(view?.compat).toBe('degraded')
    }, { timeout: 20_000 })
    // A newer peer is negotiable: both use v1, so skills keeps syncing rather
    // than pausing. The extra unknown category is simply ignored.
    const view = b.engine.status().pairs.find(pair => pair.deviceId === aid)
    expect(view?.categoryPause?.skills).toBeUndefined()
    expect(a.pushes.every(push => push.category in SYNC_FORMAT_VERSIONS)).toBe(true)
  }, 30_000)
})

describe('replicated setting over sealed HTTP', () => {
  const ORCH = 'enpoi-orchestration'
  const OPENCODE = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }
  const FREE = { chain: 'free' }
  function setCompaction(host: Host, value: unknown): void {
    const root = host.settings.namespaces.get(ORCH)!.value
    root['personas'] = { ...(root['personas'] as Record<string, unknown> | undefined ?? {}), compaction: value }
  }
  function compaction(host: Host): unknown {
    const root = host.settings.namespaces.get(ORCH)!.value
    return (root['personas'] as Record<string, unknown> | undefined)?.['compaction']
  }

  it('toggles a persona between two devices 5 times with zero conflicts and one push per edit', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await startHost(a, '127.0.0.1', 3211)
    await startHost(b, '127.0.0.2', 3212)
    await pair(a, b)
    a.engine = engineFor(a)
    b.engine = engineFor(b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    await enable(a, bid, ['roles'])
    await enable(b, aid, ['roles'])
    setCompaction(a, FREE)
    setCompaction(b, FREE)
    await a.engine.syncNow()
    await b.engine.syncNow()

    for (let round = 0; round < 5; round += 1) {
      setCompaction(a, OPENCODE)
      b.pushes.length = 0
      await a.engine.pushTo(bid)
      expect(compaction(b)).toEqual(OPENCODE)
      expect(b.pushes.filter(push => push.category === 'roles')).toHaveLength(1)
      expect(a.engine.listConflicts(bid)).toHaveLength(0)
      expect(b.engine.listConflicts(aid)).toHaveLength(0)

      setCompaction(b, FREE)
      a.pushes.length = 0
      await b.engine.pushTo(aid)
      expect(compaction(a)).toEqual(FREE)
      expect(a.pushes.filter(push => push.category === 'roles')).toHaveLength(1)
      expect(a.engine.listConflicts(bid)).toHaveLength(0)
      expect(b.engine.listConflicts(aid)).toHaveLength(0)
    }
  }, 40_000)
})

describe('first-sync setup convergence', () => {
  function displayName(host: Host): string | undefined {
    const providers = host.settings.get('llm-pi-ai')?.providers as Record<string, { displayName?: string }> | undefined
    return providers?.['kilo']?.displayName
  }

  it('two devices choosing the same source converge with zero conflicts and settle', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await startHost(a, '127.0.0.1', 3197)
    await startHost(b, '127.0.0.2', 3198)
    await pair(a, b)
    a.engine = engineFor(a)
    b.engine = engineFor(b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    // Same provider id, different value: the shared source decides which wins.
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { kilo: { apiKeyEnv: 'KILO', displayName: 'A' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { kilo: { apiKeyEnv: 'KILO', displayName: 'B' } } }

    // Both point at the same source: A sends its settings, B adopts A.
    await Promise.all([a.engine.setup(bid, 'send-mine'), b.engine.setup(aid, 'adopt-theirs')])
    await Promise.all([a.engine.syncNow(), b.engine.syncNow()])

    expect(displayName(a)).toBe('A')
    expect(displayName(b)).toBe('A')
    expect(a.engine.listConflicts(bid)).toHaveLength(0)
    expect(b.engine.listConflicts(aid)).toHaveLength(0)
    expect(a.engine.status().pairs.find(pair => pair.deviceId === bid)?.runState?.phase).toBe('done')
    expect(b.engine.status().pairs.find(pair => pair.deviceId === aid)?.runState?.phase).toBe('done')
  }, 40_000)

  it('opposite choices converge deterministically on the greater device id and settle', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await startHost(a, '127.0.0.1', 3197)
    await startHost(b, '127.0.0.2', 3198)
    await pair(a, b)
    a.engine = engineFor(a)
    b.engine = engineFor(b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { kilo: { apiKeyEnv: 'KILO', displayName: 'A' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { kilo: { apiKeyEnv: 'KILO', displayName: 'B' } } }

    // Opposite directions: each asks to adopt the other. With equal clocks the
    // greater device id wins, so the winner adopts the other side's settings.
    await Promise.all([a.engine.setup(bid, 'adopt-theirs'), b.engine.setup(aid, 'adopt-theirs')])
    await Promise.all([a.engine.syncNow(), b.engine.syncNow()])

    // If A's decision wins it adopts B's value; if B's wins it adopts A's. The
    // baseline gate keeps the source from adopting the winner's pre-baseline
    // value, so the result is deterministic on the greater device id.
    const expected = aid > bid ? 'B' : 'A'
    expect(displayName(a)).toBe(expected)
    expect(displayName(b)).toBe(expected)
    expect(a.engine.listConflicts(bid)).toHaveLength(0)
    expect(b.engine.listConflicts(aid)).toHaveLength(0)
    expect(a.engine.status().pairs.find(pair => pair.deviceId === bid)?.runState?.phase).toBe('done')
    expect(b.engine.status().pairs.find(pair => pair.deviceId === aid)?.runState?.phase).toBe('done')
  }, 40_000)
})

describe('absolute synchronization over sealed HTTP', () => {
  it('one-way is conflict-free both ways and both/both converges on the last edit', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await startHost(a, '127.0.0.1', 3197)
    await startHost(b, '127.0.0.2', 3198)
    await pair(a, b)
    a.engine = engineFor(a)
    b.engine = engineFor(b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId

    // One-way: A authored providers, B only receives.
    await a.engine.setMode(bid, 'providers', 'send')
    await b.engine.setMode(aid, 'providers', 'receive')
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'From A' } } }
    await a.engine.syncNow()
    expect((b.settings.get('llm-pi-ai')?.providers as Record<string, { displayName?: string }>).shared?.displayName).toBe('From A')
    // A receiver-local edit is overwritten by the next sender push, never a row.
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'Local B' } } }
    b.engine.onSettingsUpdated('llm-pi-ai')
    await new Promise(resolve => setTimeout(resolve, 20))
    await b.engine.syncNow()
    await a.engine.syncNow()
    expect((b.settings.get('llm-pi-ai')?.providers as Record<string, { displayName?: string }>).shared?.displayName).toBe('From A')
    expect(a.engine.listConflicts(bid)).toHaveLength(0)
    expect(b.engine.listConflicts(aid)).toHaveLength(0)

    // Both/both: truly concurrent edits auto-pick the last writer, no rows.
    await a.engine.setMode(bid, 'providers', 'both')
    await b.engine.setMode(aid, 'providers', 'both')
    await a.engine.setAskOnSimultaneousEdits(bid, false)
    await b.engine.setAskOnSimultaneousEdits(aid, false)
    await a.engine.syncNow()
    await b.engine.syncNow()
    a.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'A edit' } } }
    b.settings.namespaces.get('llm-pi-ai')!.value = { providers: { shared: { displayName: 'B edit' } } }
    a.engine.onSettingsUpdated('llm-pi-ai')
    b.engine.onSettingsUpdated('llm-pi-ai')
    await new Promise(resolve => setTimeout(resolve, 20))
    await a.engine.syncNow()
    await b.engine.syncNow()
    const nameA = (a.settings.get('llm-pi-ai')?.providers as Record<string, { displayName?: string }>).shared?.displayName
    const nameB = (b.settings.get('llm-pi-ai')?.providers as Record<string, { displayName?: string }>).shared?.displayName
    expect(nameA).toBe(nameB)
    expect(a.engine.listConflicts(bid)).toHaveLength(0)
    expect(b.engine.listConflicts(aid)).toHaveLength(0)
  }, 40_000)
})

describe('mirrored sync policy over sealed HTTP', () => {
  it('mirrors a direction change to the paired device and keeps provider keys together', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await startHost(a, '127.0.0.1', 3221)
    await startHost(b, '127.0.0.2', 3222)
    await pair(a, b)
    a.engine = engineFor(a)
    b.engine = engineFor(b)
    const aid = a.store.identity().deviceId
    const bid = b.store.identity().deviceId
    const pairOf = (host: Host, peer: string) => host.engine.status().pairs.find(pair => pair.deviceId === peer)!

    await a.engine.setMode(bid, 'providers', 'send')
    expect(pairOf(a, bid).modes.providers).toBe('send')
    expect(pairOf(b, aid).modes.providers).toBe('receive')

    await a.engine.setMode(bid, 'provider-keys', 'both')
    expect(pairOf(a, bid).withKeys).toBe(true)
    expect(pairOf(b, aid).withKeys).toBe(true)
    expect(pairOf(b, aid).modes['provider-keys']).toBe('both')

    await a.engine.setMode(bid, 'provider-keys', 'off')
    expect(pairOf(a, bid).withKeys).toBe(false)
    expect(pairOf(b, aid).withKeys).toBe(false)
    expect(pairOf(b, aid).modes['provider-keys']).toBe('off')
  }, 30_000)

  it('keeps the local change and reports an older peer that answers 404', async () => {
    const root = scratch()
    const a = hostAt(root, 'a', () => nowClock)
    const b = hostAt(root, 'b', () => nowClock)
    await startHost(a, '127.0.0.1', 3223)
    await startHost(b, '127.0.0.2', 3224)
    await pair(a, b)
    a.engine = engineFor(a)
    b.engine = engineFor(b)
    const bid = b.store.identity().deviceId
    // Simulate an older peer: its server answers 404 for the policy route.
    const original = b.server
    await new Promise<void>((resolve) => { original?.close(() => { resolve() }) })
    const old = createServer((_req, res) => { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}') })
    servers.push(old)
    await new Promise<void>((resolve) => { old.listen(3224, '127.0.0.2', () => { resolve() }) })

    await a.engine.setMode(bid, 'providers', 'send')
    const pairA = a.engine.status().pairs.find(pair => pair.deviceId === bid)!
    expect(pairA.modes.providers).toBe('send')
    expect(pairA.peerPolicyIssue).toBe('unsupported')
    expect(pairA.peerPending).toBeUndefined()
  }, 30_000)
})

describe('sync-policy control route security', () => {
  async function bootReceiver(root: string): Promise<{ service: ConnectionsService; url: string; ctx: Context }> {
    const ctx = new Context()
    contexts.push(ctx)
    ctx.provide('connection', {
      createPeer: () => ({ dispose: async () => undefined, principal: { kind: 'owner' } }),
      fetch: { register: () => async () => undefined },
    } as never)
    ctx.provide('connection.authentication', { register: () => async () => undefined } as never)
    const connectionsDir = join(root, 'receiver', 'connections')
    const identityPath = join(connectionsDir, 'identity.json')
    ensureIdentity(identityPath, 'receiver')
    const service = new ConnectionsService(ctx, {
      connectionsDir,
      identityPath,
      pairsDir: join(connectionsDir, 'pairs'),
      endpoints: [],
    })
    // Stop the periodic timers; the route is exercised directly.
    service.sync.dispose()
    const server = createServer((req, res) => {
      void (service as unknown as { route: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void> })
        .route(req, res)
    })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    return { service, url: `http://127.0.0.1:${String(port)}`, ctx }
  }

  it('accepts a full-access paired peer and refuses an answer-only pairing with 403 peer/forbidden', async () => {
    const root = scratch()
    const { service, url } = await bootReceiver(root)
    const sender = new PairStore({
      connectionsDir: join(root, 'sender', 'connections'),
      identityPath: join(root, 'sender', 'connections', 'identity.json'),
      pairsDir: join(root, 'sender', 'connections', 'pairs'),
    })
    const senderId = sender.identity().deviceId
    const receiverId = service.store.identity().deviceId
    const senderIdentity = sender.identity()
    const receiverIdentity = service.store.identity()
    await service.store.commitPair({
      deviceId: senderId, name: 'sender',
      peerPublicKeys: { x25519: senderIdentity.keys.x25519Public, ed25519: senderIdentity.keys.ed25519Public },
      nonce: 'policy', endpoints: [{ url, kind: 'loopback' }], fingerprint: 'ssss',
    })
    await sender.commitPair({
      deviceId: receiverId, name: 'receiver',
      peerPublicKeys: { x25519: receiverIdentity.keys.x25519Public, ed25519: receiverIdentity.keys.ed25519Public },
      nonce: 'policy', endpoints: [{ url, kind: 'loopback' }], fingerprint: 'rrrr',
    })
    const view = sender.listPairs().find(pair => pair.deviceId === receiverId)
    const secret = sender.secretFor(receiverId)
    expect(view).toBeDefined()
    expect(secret).toBeDefined()

    // An answer-only pairing is refused with the structured 403.
    await service.store.setPairExposure(senderId, 'answer-only')
    const refused = await sender.postSealedResult(
      view, '/api/connections/pair/sync-policy', senderId, secret!.sealKey,
      { category: 'providers', mode: 'receive' },
    )
    expect(refused.ok).toBe(false)
    expect(refused.status).toBe(403)
    expect(refused.code).toBe('peer/forbidden')
    expect(service.sync.status().pairs.find(pair => pair.deviceId === senderId)?.modes.providers).toBe('off')

    // Full access (debug) admits the mirrored change.
    await service.store.setPairExposure(senderId, 'debug')
    const accepted = await sender.postSealedResult(
      view, '/api/connections/pair/sync-policy', senderId, secret!.sealKey,
      { category: 'providers', mode: 'receive' },
    )
    expect(accepted.ok).toBe(true)
    expect(service.sync.status().pairs.find(pair => pair.deviceId === senderId)?.modes.providers).toBe('receive')

    // Sensitive changes are logged as warn naming the caller.
    const sensitive = await sender.postSealedResult(
      view, '/api/connections/pair/sync-policy', senderId, secret!.sealKey,
      { category: 'provider-keys', mode: 'receive', withKeys: true },
    )
    expect(sensitive.ok).toBe(true)
    const pair = service.sync.status().pairs.find(entry => entry.deviceId === senderId)!
    expect(pair.withKeys).toBe(true)
    expect(pair.modes['provider-keys']).toBe('receive')
    expect(service.sync.listLog().some(entry => entry.level === 'warn' && entry.category === 'provider-keys'
      && entry.message.includes('sender'))).toBe(true)
  }, 30_000)
})
