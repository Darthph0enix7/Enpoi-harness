/**
 * Jarvis admin Remote logic: settings fencing, MCP CRUD + capability cleanup,
 * skills, assistant tools, memory and the status overview.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { JarvisAdmin, type JarvisAdminDeps, type JarvisPathOp } from '../src/admin.ts'
import { capabilityOwnershipFile, readOwnedCapabilityKeys, syncJarvisCapabilities, type CapabilityPathOp } from '../src/capabilities.ts'
import { JarvisMemory } from '../src/memory.ts'
import type { Config } from '../src/index.ts'

class FakeSettings {
  docs = new Map<string, Record<string, unknown>>()
  revisions = new Map<string, number>()
  conflictNext = 0
  writes: { ns: string; ops: readonly (JarvisPathOp | CapabilityPathOp)[]; revision: number | undefined }[] = []

  constructor(initial: Record<string, Record<string, unknown>> = {}) {
    for (const [ns, value] of Object.entries(initial)) {
      this.docs.set(ns, structuredClone(value))
      this.revisions.set(ns, 1)
    }
  }

  describe = (_options?: { redactSecrets?: boolean }) => [...this.docs].map(([ns, value]) => ({
    ns, revision: this.revisions.get(ns) ?? 0, value: structuredClone(value), base: {}, user: {},
  }))

  mutate = async (ns: string, ops: readonly (JarvisPathOp | CapabilityPathOp)[], expectedRevision?: number): Promise<void> => {
    if (this.conflictNext > 0) {
      this.conflictNext -= 1
      throw Object.assign(new Error(`settings namespace "${ns}" changed since it was read`), { code: 'settings/conflict' })
    }
    const current = this.revisions.get(ns) ?? 0
    if (expectedRevision !== undefined && expectedRevision !== current) {
      throw Object.assign(new Error(`settings namespace "${ns}" changed since it was read (expected revision ${String(expectedRevision)}, now ${String(current)})`), { code: 'settings/conflict' })
    }
    const doc = this.docs.get(ns) ?? {}
    for (const op of ops) {
      const parentPath = op.path.slice(0, -1)
      const leaf = op.path[op.path.length - 1]!
      let parent: Record<string, unknown> = doc
      for (const part of parentPath) {
        const next = parent[part]
        if (next === null || typeof next !== 'object' || Array.isArray(next)) {
          parent[part] = {}
        }
        parent = parent[part] as Record<string, unknown>
      }
      if (op.op === 'set') parent[leaf] = structuredClone(op.value)
      else delete parent[leaf]
    }
    this.docs.set(ns, doc)
    this.revisions.set(ns, current + 1)
    this.writes.push({ ns, ops: structuredClone(ops), revision: expectedRevision })
  }
}

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    enabled: true,
    workdir: '/tmp/jarvis-work',
    hub: { url: 'http://127.0.0.1:7700', credential: 'DSH_JARVIS_HUB_BEARER', mcpUrl: '' },
    listen: { port: 3291 },
    browser: { url: 'http://127.0.0.1:17746/mcp' },
    orchestrator: { route: 'opencode-go/deepseek-v4.1-flash' },
    subagents: { route: 'inherit', roles: {} },
    hubRouteOverride: true,
    allowedRoutes: [],
    prompt: 'prompt',
    visibility: { hideSessions: false },
    debug: true,
    memory: { path: '', searchOtherStores: false, keepOnRemove: true },
    jobs: { maxConcurrent: 3 },
    limits: { defaultTokens: 0, defaultWallMs: 0, defaultToolCalls: 0, maxTokens: 0, maxWallMs: 0, maxToolCalls: 0, maxConcurrentSubagents: 4 },
    asks: { timeoutMs: 1_800_000 },
    fullAccess: true,
    roles: [],
    effects: { readOnlyTools: [] },
    guard: { shellTimeoutMs: 120_000, maxShellCallsPerJob: 16 },
    resume: { afterRestart: false },
    mcpServers: [],
    skills: { dir: '', include: [] },
    tools: { dir: '' },
    ...overrides,
  }
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(options: { settings?: FakeSettings; core?: JarvisAdminDeps['core'] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-admin-'))
  roots.push(root)
  const skillsDir = join(root, 'skills')
  const toolsDir = join(root, 'tools')
  const ownershipFile = capabilityOwnershipFile(root)
  const memory = new JarvisMemory(join(root, 'jarvis', 'memory.db'))
  const settings = options.settings ?? new FakeSettings({
    jarvis: { prompt: 'custom prompt', mcpServers: [] },
    'enpoi-orchestration': { capabilities: { mcp: { 'jarvis-hub': true, 'jarvis-hub-mcp': true } } },
  })
  let published = 0
  let config = baseConfig({ skills: { dir: skillsDir, include: [] }, tools: { dir: toolsDir } })
  const base: Omit<JarvisAdminDeps, 'syncCapabilities'> = {
    ctx: { get: () => undefined, emit: () => undefined } as never,
    namespace: 'jarvis',
    settings: () => settings,
    config: () => config,
    workdir: root,
    skillsDir,
    toolsDir,
    ownershipFile,
    memory,
    core: options.core ?? (() => undefined),
    statusArtifact: () => ({
      mcp: { servers: [{ name: 'jarvis-hub', enabled: true, state: 'connected', toolCount: 25 }], sessions: [] },
      memory: { path: memory.filePath, sizeBytes: 123, facts: 2 },
      skills: [],
      tools: [],
      toolManifestErrors: [],
    }),
    pluginHealth: { preset: { ok: true } },
    port: () => 3291,
    hubConfigured: async () => true,
    publishStatus: () => { published += 1 },
    syncCapabilities: async (names) => { await syncJarvisCapabilities(settings, names ?? ['jarvis-hub'], ownershipFile) },
  }
  const admin = new JarvisAdmin(base)
  return { root, admin, settings, memory, ownershipFile, skillsDir, toolsDir, base, published: () => published, setConfig: (next: Config) => { config = next } }
}

it('reports the status overview from the core status and artifacts', async () => {
  const coreStatus = {
    type: 'status', pluginVersion: '0.1.0', protocolVersion: '1',
    orchestrator: { sessionId: 'sess-1', state: 'idle' },
    queued: [{ jobId: 'job_1', fence: 1, goal: 'later' }],
    running: [], openAsks: [{ askId: 'ask_1', jobId: 'job_1', kind: 'approval', expiresAt: '2026-12-15T10:00:00Z' }],
    subagents: [], routes: { orchestrator: 'opencode-go/deepseek-v4.1-flash', subagents: 'inherit' }, usage: [],
    lastError: { code: 'worker', message: 'boom' },
    mcp: { servers: [{ name: 'jarvis-hub', enabled: true, state: 'connected', toolCount: 25 }], sessions: [] },
  }
  const f = fixture({ core: (() => ({ status: () => coreStatus }) as never) })
  const status = await f.admin.status()
  expect(status.orchestrator).toEqual({ sessionId: 'sess-1', state: 'idle' })
  expect(status.queue.queued).toHaveLength(1)
  expect(status.openAsks).toHaveLength(1)
  expect(status.lastError).toBe('boom')
  expect(status.hub).toMatchObject({ configured: true, state: 'connected', toolCount: 25, credentialRef: 'DSH_JARVIS_HUB_BEARER' })
  expect(status.hub.mcpUrl).toBe('http://127.0.0.1:7700/v1/worker-tools')
})

it('describes settings with revision and defaults, and fences writes by revision', async () => {
  const f = fixture()
  const described = f.admin.describe()
  expect(described.ok).toBe(true)
  if (!described.ok) return
  expect(described.view.ns).toBe('jarvis')
  expect(described.view.revision).toBe(1)
  expect(described.view.defaults.prompt.length).toBeGreaterThan(20)
  const ok = await f.admin.mutate([{ op: 'set', path: ['debug'], value: false }], 1)
  expect(ok.ok).toBe(true)
  if (ok.ok) expect(ok.view.revision).toBe(2)
  const conflict = await f.admin.mutate([{ op: 'set', path: ['debug'], value: true }], 1)
  expect(conflict).toMatchObject({ ok: false, conflict: true })
  const reset = await f.admin.resetPrompt(2)
  expect(reset.ok).toBe(true)
  expect((f.settings.docs.get('jarvis') as { prompt?: string }).prompt).toBeUndefined()
})

it('CRUDs Jarvis MCP servers and cleans up only plugin-created capability keys', async () => {
  const f = fixture()
  const saved = await f.admin.mcpServersSave({
    server: { name: 'testmcp', url: 'http://127.0.0.1:9000/mcp', command: '', args: [], headers: { authorization: 'MY_TOKEN' }, enabled: true },
  })
  expect(saved.ok).toBe(true)
  if (saved.ok) {
    expect(saved.servers.map(row => row.name)).toEqual(['testmcp'])
    expect(saved.servers[0]?.status.state).toBe('connecting')
  }
  const mcp = (f.settings.docs.get('enpoi-orchestration') as { capabilities: { mcp: Record<string, boolean> } }).capabilities.mcp
  expect(mcp).toMatchObject({ testmcp: true, 'testmcp-mcp': true })
  expect(readOwnedCapabilityKeys(f.ownershipFile).sort()).toEqual(['testmcp', 'testmcp-mcp'])

  // Edit in place (rename) and toggle enabled.
  const renamed = await f.admin.mcpServersSave({
    originalName: 'testmcp',
    server: { name: 'renamed', url: '', command: 'node', args: ['server.js'], headers: {}, enabled: true },
  })
  expect(renamed.ok).toBe(true)
  if (renamed.ok) expect(renamed.servers.map(row => row.name)).toEqual(['renamed'])
  const afterRename = (f.settings.docs.get('enpoi-orchestration') as { capabilities: { mcp: Record<string, boolean> } }).capabilities.mcp
  expect(afterRename.testmcp).toBeUndefined()
  expect(afterRename['testmcp-mcp']).toBeUndefined()
  expect(afterRename.renamed).toBe(true)

  const disabled = await f.admin.mcpServersSetEnabled({ name: 'renamed', enabled: false })
  expect(disabled.ok).toBe(true)
  if (disabled.ok) expect(disabled.servers[0]?.status.state).toBe('disabled')
  const afterDisable = (f.settings.docs.get('enpoi-orchestration') as { capabilities: { mcp: Record<string, boolean> } }).capabilities.mcp
  expect(afterDisable.renamed).toBeUndefined()

  // Re-enable, then an operator explicitly sets one key false: that false must survive removal.
  await f.admin.mcpServersSetEnabled({ name: 'renamed', enabled: true })
  const doc = f.settings.docs.get('enpoi-orchestration') as { capabilities: { mcp: Record<string, boolean> } }
  doc.capabilities.mcp.renamed = false
  const removed = await f.admin.mcpServersRemove({ name: 'renamed' })
  expect(removed.ok).toBe(true)
  if (removed.ok) expect(removed.servers).toEqual([])
  const afterRemove = (f.settings.docs.get('enpoi-orchestration') as { capabilities: { mcp: Record<string, boolean> } }).capabilities.mcp
  expect(afterRemove.renamed).toBe(false)
  expect(afterRemove['renamed-mcp']).toBeUndefined()

  // Reserved names and bad configs are refused before any write.
  expect(await f.admin.mcpServersSave({ server: { name: 'browser', url: 'http://x/y', command: '', args: [], headers: {}, enabled: true } })).toMatchObject({ ok: false })
  expect(await f.admin.mcpServersSave({ server: { name: 'bad', url: '', command: '', args: [], headers: {}, enabled: true } })).toMatchObject({ ok: false })
})

it('retries a conflicting MCP list write when no revision was pinned', async () => {
  const f = fixture()
  f.settings.conflictNext = 1
  const saved = await f.admin.mcpServersSave({
    server: { name: 'retry', url: 'http://127.0.0.1:9100/mcp', command: '', args: [], headers: {}, enabled: true },
  })
  expect(saved.ok).toBe(true)
})

it('CRUDs Jarvis skills and rejects unsafe names', () => {
  const f = fixture()
  expect(f.admin.skillsList().skills).toEqual([])
  const created = f.admin.skillsCreate({ name: 'weekly-summary', description: 'Summarize the week', content: 'Body text.' })
  expect(created.ok).toBe(true)
  const listed = f.admin.skillsList()
  expect(listed.skills.map(skill => skill.name)).toEqual(['weekly-summary'])
  expect(listed.skills[0]?.description).toBe('Summarize the week')
  const read = f.admin.skillsRead('weekly-summary')
  expect(read.ok).toBe(true)
  if (read.ok) expect(read.skill.content).toContain('Body text.')
  expect(f.admin.skillsCreate({ name: '../escape', description: 'x', content: 'x' })).toMatchObject({ ok: false })
  expect(f.admin.skillsDelete('weekly-summary')).toMatchObject({ ok: true })
  expect(existsSync(join(f.skillsDir, 'weekly-summary'))).toBe(false)
  expect(f.admin.skillsDelete('weekly-summary')).toMatchObject({ ok: false })
})

it('CRUDs assistant tools from the manifest and reads directory files', () => {
  const f = fixture()
  expect(f.admin.toolsList().tools).toEqual([])
  const created = f.admin.toolsCreate({
    id: 'days_until',
    description: 'Days until a date',
    scriptName: 'days_until.sh',
    script: 'echo hi\n',
    params: { date: { type: 'string', required: true } },
  })
  expect(created.ok).toBe(true)
  if (created.ok) {
    expect(created.tool.name).toBe('jarvis_user_days_until')
    expect(created.tool.command).toBe('bash')
    expect(created.tool.args).toEqual([join(f.toolsDir, 'days_until.sh')])
  }
  const listed = f.admin.toolsList()
  expect(listed.tools.map(tool => tool.id)).toEqual(['days_until'])
  expect(listed.errors).toEqual([])
  const read = f.admin.toolsRead('days_until')
  expect(read.ok).toBe(true)
  if (read.ok) {
    expect(read.detail.files.map(file => file.name)).toContain('days_until.sh')
    expect(read.detail.files.find(file => file.name === 'days_until.sh')?.content).toBe('echo hi\n')
  }
  expect(f.admin.toolsCreate({ id: 'days_until', description: 'dup', command: 'true' })).toMatchObject({ ok: false })
  expect(f.admin.toolsCreate({ id: 'Bad-Id', description: 'x', command: 'true' })).toMatchObject({ ok: false })
  expect(f.admin.toolsRemove('days_until')).toMatchObject({ ok: true })
  expect(f.admin.toolsList().tools).toEqual([])
  expect(JSON.parse(readFileSync(join(f.toolsDir, 'manifest.json'), 'utf8'))).toEqual([])
})

it('reports memory status and searches/rescinds facts', () => {
  const f = fixture()
  const stored = f.memory.add({ fact: 'Kyoto trip in April', category: 'PROJECT' })
  f.memory.add({ fact: 'Second fact about trains', category: 'PROJECT' })
  const status = f.admin.memoryStatus()
  expect(status.path).toBe(f.memory.filePath)
  expect(status.facts).toBe(2)
  const search = f.admin.memorySearch({ query: 'Kyoto' })
  expect(search.ok).toBe(true)
  if (search.ok) expect(search.facts.map(fact => fact.id)).toEqual([stored.factId])
  expect(f.admin.memoryRescind({ factId: stored.factId, reason: 'operator' })).toMatchObject({ ok: true })
  expect(f.admin.memoryStatus().facts).toBe(1)
  expect(f.admin.memoryRescind({ factId: 'fact-missing' })).toMatchObject({ ok: false })
})

it('suggests credential references from settings without values', async () => {
  const settings = new FakeSettings({
    jarvis: { hub: { credential: 'DSH_JARVIS_HUB_BEARER' }, mcpServers: [{ name: 'x', headers: { authorization: '${credential:MY_REF}' } }] },
    'llm-pi-ai': { providers: { route: { apiKeyEnv: 'DEEPSEEK_API_KEY' } } },
  })
  const f = fixture({ settings })
  const refs = await f.admin.credentialRefs()
  expect(refs.ok).toBe(true)
  expect(refs.refs.map(row => row.ref).sort()).toEqual(['DEEPSEEK_API_KEY', 'DSH_JARVIS_HUB_BEARER', 'MY_REF'])
})

it('lists the Jarvis seat tool groups and toggles one through enpoi-orchestration', async () => {
  const f = fixture()
  const before = f.admin.seatGroups()
  expect(before.ok).toBe(true)
  if (!before.ok) return
  expect(before.view.seat).toBe('jarvis')
  expect(before.view.unlisted).toBe('deny')
  expect(before.view.groups.find(group => group.id === 'core')?.on).toBe(true)
  expect(before.view.groups.find(group => group.id === 'memory')?.on).toBe(true)
  expect(before.view.groups.find(group => group.id === 'mcp')?.on).toBe(true)
  expect(before.view.groups.find(group => group.id === 'jarvis')?.on).toBe(true)
  expect(before.view.groups.find(group => group.id === 'sessions')?.on).toBe(true)
  expect(before.view.groups.find(group => group.id === 'devices')?.on).toBe(true)
  expect(before.view.groups.find(group => group.id === 'mcp-browser')?.on).toBe(true)
  expect(before.view.groups.some(group => group.id === 'creator')).toBe(false)

  const toggled = await f.admin.seatGroupSet({ group: 'sessions', enabled: true })
  expect(toggled.ok).toBe(true)
  if (!toggled.ok) return
  expect(toggled.view.groups.find(group => group.id === 'sessions')?.on).toBe(true)
  const doc = f.settings.docs.get('enpoi-orchestration') as { toolGroups?: { seats?: { jarvis?: { groups?: Record<string, boolean> } } } }
  expect(doc.toolGroups?.seats?.jarvis?.groups?.sessions).toBe(true)
  const off = await f.admin.seatGroupSet({ group: 'core', enabled: false })
  expect(off.ok).toBe(true)
  if (off.ok) expect(off.view.groups.find(group => group.id === 'core')?.on).toBe(false)

  const unknown = await f.admin.seatGroupSet({ group: 'creator', enabled: true })
  expect(unknown.ok).toBe(false)
  if (!unknown.ok) expect(unknown.reason).toContain('not available')
})

it('defaults script-backed tools to the platform shell and rejects escaping paths', async () => {
  const { defaultJarvisToolCommand, isPathWithin } = await import('../src/preset.ts')
  expect(defaultJarvisToolCommand('win32')).toBe('pwsh')
  expect(defaultJarvisToolCommand('linux')).toBe('bash')
  expect(isPathWithin('C:\\tools', 'C:\\TOOLS\\x.cmd', 'win32')).toBe(true)
  expect(isPathWithin('C:\\tools', 'C:\\tools\\..\\escape.cmd', 'win32')).toBe(false)
})

it('always names the script by absolute path, whatever the command', () => {
  const f = fixture()
  const argsOf = (id: string, extra: { command?: string; args?: string[] }) => {
    const created = f.admin.toolsCreate({ id, description: id, scriptName: `${id}.py`, script: 'print(1)\n', ...extra })
    if (!created.ok) throw new Error(created.reason)
    return created.tool.args
  }
  const path = (id: string) => join(f.toolsDir, `${id}.py`)
  expect(argsOf('bare', { command: 'python3' })).toEqual([path('bare')])
  expect(argsOf('flags', { command: 'python3', args: ['--fast'] })).toEqual([path('flags'), '--fast'])
  expect(argsOf('named', { command: 'python3', args: ['-u', 'named.py'] })).toEqual(['-u', path('named')])
  expect(argsOf('placed', { command: 'python3', args: [path('placed'), '{q}'] })).toEqual([path('placed'), '{q}'])
  expect(argsOf('incommand', { command: `python3 ${path('incommand')}` })).toEqual([])
})

it('refuses unsafe parameter names before writing anything, and keeps integer', () => {
  const f = fixture()
  expect(f.admin.toolsCreate({
    id: 'evil', description: 'x', scriptName: 'evil.sh', script: 'true\n', params: { 'a b': { type: 'string' } },
  })).toMatchObject({ ok: false })
  expect(existsSync(join(f.toolsDir, 'evil.sh'))).toBe(false)
  const created = f.admin.toolsCreate({ id: 'n', description: 'n', command: 'true', params: { n: { type: 'integer' } } })
  expect(created).toMatchObject({ ok: true, tool: { params: { n: { type: 'integer' } } } })
})
