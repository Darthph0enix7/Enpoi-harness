/**
 * Model-facing jarvis-admin tools: settings scope guard, delete refusal,
 * change recording, role save validation and suggestion capture.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import { validateRegisteredToolOutputs } from '../../../tests/tool-output-schema.js'
import { JarvisAdmin, type JarvisAdminDeps, type JarvisPathOp } from '../src/admin.ts'
import { assertJarvisSettingsPath, deletionRefusal, redactJarvisSettings, registerJarvisAdminTools, type JarvisSelfAdminService } from '../src/admin-tools.ts'
import { clearNotesReceipts, recordNotesReceipt } from '../src/notes-injection.ts'
import { JarvisMemory } from '../src/memory.ts'
import type { Config } from '../src/index.ts'
import type { JobChange, JobSuggestion } from '../src/protocol/types.ts'

class FakeSettings {
  docs = new Map<string, Record<string, unknown>>()
  revisions = new Map<string, number>()
  constructor(initial: Record<string, Record<string, unknown>> = {}) {
    for (const [ns, value] of Object.entries(initial)) {
      this.docs.set(ns, structuredClone(value))
      this.revisions.set(ns, 1)
    }
  }
  describe = () => [...this.docs].map(([ns, value]) => ({ ns, revision: this.revisions.get(ns) ?? 0, value: structuredClone(value), base: {}, user: {} }))
  mutate = async (ns: string, ops: readonly JarvisPathOp[], expectedRevision?: number): Promise<void> => {
    const current = this.revisions.get(ns) ?? (ops.length > 0 ? 0 : 0)
    if (expectedRevision !== undefined && expectedRevision !== current) {
      throw Object.assign(new Error(`settings namespace "${ns}" changed since it was read`), { code: 'settings/conflict' })
    }
    const doc = this.docs.get(ns) ?? {}
    for (const op of ops) {
      const parentPath = op.path.slice(0, -1)
      const leaf = op.path[op.path.length - 1]!
      let parent: Record<string, unknown> = doc
      for (const part of parentPath) {
        const next = parent[part]
        if (next === null || typeof next !== 'object' || Array.isArray(next)) parent[part] = {}
        parent = parent[part] as Record<string, unknown>
      }
      if (op.op === 'set') parent[leaf] = structuredClone(op.value)
      else delete parent[leaf]
    }
    this.docs.set(ns, doc)
    this.revisions.set(ns, current + 1)
  }
}

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    enabled: true, workdir: '/tmp/jarvis-work',
    hub: { url: 'http://127.0.0.1:7700', credential: 'DSH_JARVIS_HUB_BEARER', mcpUrl: '' },
    listen: { port: 3291 }, browser: { url: 'http://127.0.0.1:17746/mcp' },
    orchestrator: { route: 'opencode-go/deepseek-v4.1-flash' }, subagents: { route: 'inherit', roles: {} },
    hubRouteOverride: true, allowedRoutes: [], prompt: 'prompt', visibility: { hideSessions: false },
    debug: true, memory: { path: '', searchOtherStores: false, keepOnRemove: true },
    jobs: { maxConcurrent: 3 },
    limits: { defaultTokens: 0, defaultWallMs: 0, defaultToolCalls: 0, maxTokens: 0, maxWallMs: 0, maxToolCalls: 0, maxConcurrentSubagents: 4 },
    asks: { timeoutMs: 1_800_000 }, fullAccess: true, roles: [], effects: { readOnlyTools: [] },
    guard: { shellTimeoutMs: 120_000, maxShellCallsPerJob: 16 }, resume: { afterRestart: false },
    mcpServers: [], skills: { dir: '', include: [] }, tools: { dir: '' },
    ...overrides,
  }
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-admin-tools-'))
  roots.push(root)
  const skillsDir = join(root, 'skills')
  const toolsDir = join(root, 'tools')
  const settings = new FakeSettings({
    jarvis: { prompt: 'p', mcpServers: [], roles: [], hub: { url: 'http://127.0.0.1:7700', credential: 'DSH_JARVIS_HUB_BEARER' } },
    'enpoi-orchestration': { capabilities: { mcp: { 'jarvis-hub': true, 'jarvis-hub-mcp': true } } },
  })
  let config = baseConfig({ skills: { dir: skillsDir, include: [] }, tools: { dir: toolsDir }, allowedRoutes: ['e2e/free-a'] })
  const memory = new JarvisMemory(join(root, 'jarvis', 'memory.db'))
  const changes: JobChange[] = []
  const suggestions: JobSuggestion[] = []
  let refreshed = 0
  const deps: JarvisAdminDeps = {
    ctx: { get: () => undefined, emit: () => undefined } as never,
    namespace: 'jarvis',
    settings: () => settings,
    config: () => config,
    workdir: root,
    skillsDir,
    toolsDir,
    ownershipFile: join(root, 'capability-keys.json'),
    memory,
    core: () => undefined,
    statusArtifact: () => ({ mcp: { servers: [], sessions: [] }, skills: [], tools: [], toolManifestErrors: [] }),
    pluginHealth: { preset: { ok: true } },
    port: () => 3291,
    hubConfigured: async () => true,
    publishStatus: () => {},
    syncCapabilities: async () => {},
    refreshRoles: async () => { refreshed += 1 },
  }
  const admin = new JarvisAdmin(deps)
  const service: JarvisSelfAdminService = {
    admin: () => admin,
    recordChange: (_session, change) => { changes.push(change) },
    recordSuggestion: (_session, suggestion) => { suggestions.push(suggestion) },
  }
  type CapturedTool = {
    name: string
    output: { schema: JsonSchemaNode; render: (args: unknown, value: unknown) => unknown }
    execute: (args: Record<string, unknown>, exec?: unknown) => Promise<unknown>
  }
  const tools = new Map<string, CapturedTool>()
  const ctx = {
    get: (name: string) => name === 'jarvisSelfAdmin' ? service : undefined,
    tools: {
      register: (definition: CapturedTool) => {
        tools.set(definition.name, definition)
        return () => { tools.delete(definition.name) }
      },
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  registerJarvisAdminTools(ctx as never)
  return {
    root, admin, settings, service, tools, changes, suggestions, skillsDir,
    setConfig: (next: Config) => { config = next },
    refreshed: () => refreshed,
    memory,
  }
}

describe('jarvis-admin scope guard', () => {
  it('allows only the Jarvis settings allowlist and hides the hub credential', async () => {
    expect(assertJarvisSettingsPath(['jobs', 'maxConcurrent'])).toEqual(['jobs', 'maxConcurrent'])
    expect(() => assertJarvisSettingsPath(['enpoi-orchestration', 'roles'])).toThrow(/allowlist/u)
    expect(() => assertJarvisSettingsPath(['hub', 'credential'])).toThrow(/credential/u)
    expect(() => assertJarvisSettingsPath(['__proto__'])).toThrow(/not allowed/u)
    expect(() => assertJarvisSettingsPath([])).toThrow(/non-empty/u)
    expect(redactJarvisSettings({ hub: { credential: 'SECRET', url: 'http://h' } })).toEqual({ hub: { url: 'http://h' } })

    const f = fixture()
    const get = f.tools.get('jarvis_settings_get')!
    const all = await get.execute({}) as { ok: boolean; value: Record<string, unknown> }
    expect(all.ok).toBe(true)
    expect(JSON.stringify(all.value)).not.toContain('DSH_JARVIS_HUB_BEARER')
    const direct = await get.execute({ path: ['hub', 'url'] }) as { value: unknown }
    expect(direct.value).toBe('http://127.0.0.1:7700')

    const set = f.tools.get('jarvis_settings_set')!
    await expect(set.execute({ path: ['enpoi-orchestration', 'roles', 'x'], value: 1 })).rejects.toThrow(/allowlist/u)
    await expect(set.execute({ path: ['hub', 'credential'], value: 'x' })).rejects.toThrow(/credential/u)
    const written = await set.execute({ path: ['debug'], value: false }, { agent: { session: { id: 'sess-1' } } }) as { ok: boolean }
    expect(written.ok).toBe(true)
    expect((f.settings.docs.get('jarvis') as { debug?: boolean }).debug).toBe(false)
    // Only the Jarvis namespace was touched.
    expect((f.settings.docs.get('enpoi-orchestration') as { roles?: unknown }).roles).toBeUndefined()
    expect(f.changes).toHaveLength(1)
    expect(f.changes[0]).toMatchObject({ kind: 'settings', action: 'update', target: 'debug' })
  })
})

describe('jarvis-admin delete guard and changes', () => {
  it('refuses deletion without operatorRequested and records allowed mutations', async () => {
    expect(deletionRefusal('a skill', undefined)).toMatch(/operator/iu)
    expect(deletionRefusal('a skill', false)).toMatch(/operator/iu)
    expect(deletionRefusal('a skill', true)).toBeUndefined()
    const f = fixture()
    const exec = { agent: { session: { id: 'sess-1' } } }
    const write = f.tools.get('jarvis_skill_write')!
    const written = await write.execute({ name: 'demo', description: 'Demo', content: 'Body.' }, exec) as { ok: boolean; path: string }
    expect(written.ok).toBe(true)
    expect(f.changes.at(-1)).toMatchObject({ kind: 'skill', action: 'create', target: 'demo' })
    // Replacing the existing skill through the same tool succeeds (write/replace).
    const replaced = await write.execute({ name: 'demo', description: 'Demo', content: 'Body 2.' }, exec) as { ok: boolean }
    expect(replaced.ok).toBe(true)

    const del = f.tools.get('jarvis_skill_delete')!
    await expect(del.execute({ name: 'demo' }, exec)).rejects.toThrow(/operator/iu)
    expect(f.changes.filter(change => change.action === 'delete')).toHaveLength(0)
    const deleted = await del.execute({ name: 'demo', operatorRequested: true }, exec) as { ok: boolean }
    expect(deleted.ok).toBe(true)
    expect(f.changes.at(-1)).toMatchObject({ kind: 'skill', action: 'delete', target: 'demo' })

    // Tool, MCP and role deletion follow the same guard.
    for (const [name, args] of [
      ['jarvis_tool_remove', { id: 'x' }],
      ['jarvis_mcp_remove', { name: 'x' }],
      ['jarvis_role_remove', { id: 'x' }],
    ] as const) {
      await expect(f.tools.get(name)!.execute({ ...args }, exec)).rejects.toThrow(/operator/iu)
    }
  })
})

describe('jarvis-admin owned roles and suggestions', () => {
  it('validates role routes/MCP ids, saves roles, refreshes and records changes', async () => {
    const f = fixture()
    const exec = { agent: { session: { id: 'sess-1' } } }
    const save = f.tools.get('jarvis_role_save')!
    expect(await save.execute({ role: { id: 'scout', persona: 'Scout.', route: 'bad' } }, exec)).toMatchObject({ ok: false, reason: expect.stringMatching(/route/iu) })
    expect(await save.execute({ role: { id: 'scout', persona: 'Scout.', route: 'not-allowed/model' } }, exec)).toMatchObject({ ok: false, reason: expect.stringMatching(/allowedRoutes/u) })
    expect(await save.execute({ role: { id: 'scout', persona: 'Scout.', mcp: ['not-owned'] } }, exec)).toMatchObject({ ok: false, reason: expect.stringMatching(/not a Jarvis-owned/u) })
    const saved = await save.execute({
      role: { id: 'scout', label: 'Scout', persona: 'Scout the page.', route: 'e2e/free-a', tools: ['read'], mcp: ['jarvis-hub'], skills: ['harness-authoring'], groups: ['specialists'] },
    }, exec) as { ok: boolean; role: { id: string; route: string } }
    expect(saved.ok).toBe(true)
    expect(saved.role).toMatchObject({ id: 'scout', route: 'e2e/free-a' })
    expect(f.refreshed()).toBe(1)
    const listed = await f.tools.get('jarvis_role_list')!.execute({}) as { roles: { id: string }[] }
    expect(listed.roles.map(role => role.id)).toContain('scout')
    expect(f.changes.at(-1)).toMatchObject({ kind: 'role', action: 'create', target: 'scout' })

    const suggest = f.tools.get('jarvis_learning_suggest')!
    const rec = await suggest.execute({ kind: 'note', summary: 'Cache the feed filter.', evidence: 'Job saw unrelated courses.' }, exec) as { ok: boolean }
    expect(rec.ok).toBe(true)
    expect(f.suggestions).toEqual([{ kind: 'note', summary: 'Cache the feed filter.', evidence: 'Job saw unrelated courses.' }])
    await expect(suggest.execute({ kind: 'plugin', summary: 'x', evidence: 'y' }, exec)).rejects.toThrow(/kind/u)
  })
})

describe('jarvis-admin learning suggestion trigger context', () => {
  it('keeps the original note kind/trigger and attaches observed context provenance', async () => {
    const f = fixture()
    const exec = { agent: { session: { id: 'sess-1' } } }
    recordNotesReceipt({
      sessionId: 'sess-1', jobId: 'job_1', tool: 'mcp__browser__navigate',
      context: [
        { kind: 'url', value: 'https://portal.example/archive', source: 'tool-arguments' },
        { kind: 'domain', value: 'portal.example', source: 'tool-arguments' },
      ],
      supported: true, matched: 1, matchedIds: ['n1'], delivered: 1, deliveredIds: ['n1'], trimmed: 0,
    })
    const suggest = f.tools.get('jarvis_learning_suggest')!
    const recorded = await suggest.execute({
      kind: 'note', title: 'Archive before filtering', body: 'Select the archive tab before filtering.',
      trigger: 'https://portal.example/archive', evidence: 'Observed portal navigation.',
    }, exec) as { ok: boolean }
    expect(recorded.ok).toBe(true)
    expect(f.suggestions.at(-1)).toMatchObject({
      kind: 'note',
      trigger: 'https://portal.example/archive',
      title: 'Archive before filtering',
      payload: {
        observedContext: [
          { kind: 'url', value: 'https://portal.example/archive', source: 'tool-arguments' },
          { kind: 'domain', value: 'portal.example', source: 'tool-arguments' },
        ],
      },
    })
    // An omitted trigger is derived from observed context; the note kind stays.
    await suggest.execute({ kind: 'note', title: 'Portal convention', evidence: 'Observed.' }, exec)
    expect(f.suggestions.at(-1)).toMatchObject({ kind: 'note', trigger: 'https://portal.example/archive' })
    // Caller-supplied context is kept and redacted; an explicit trigger wins.
    await suggest.execute({
      kind: 'note', title: 'Custom note', trigger: 'domain:custom.example', evidence: 'Observed.',
      observedContext: [{ kind: 'url', value: 'https://user:pass@custom.example/x?token=SECRET12345', source: 'tool-result' }],
    }, exec)
    const last = f.suggestions.at(-1) as { kind?: string; trigger?: string; payload?: { observedContext?: { value: string; source?: string }[] } }
    expect(last.kind).toBe('note')
    expect(last.trigger).toBe('domain:custom.example')
    expect(JSON.stringify(last.payload)).not.toContain('user:pass')
    expect(JSON.stringify(last.payload)).not.toContain('SECRET12345')
    expect(last.payload?.observedContext?.some(entry => entry.source === 'tool-result')).toBe(true)
  })
})

describe('jarvis-admin tool output schema conformance', () => {
  it('validates every registered jarvis-admin result through the shipped output gate', async () => {
    const f = fixture()
    await validateRegisteredToolOutputs([...f.tools.values()], {
      jarvis_settings_get: [{ args: {} }, { args: { path: ['debug'] } }],
      jarvis_settings_set: [{ args: { path: ['debug'], value: false } }],
      jarvis_mcp_list: [{ args: {} }],
      jarvis_mcp_save: [{ args: { server: { name: 'out-srv', url: 'http://127.0.0.1:9/mcp' } } }],
      jarvis_mcp_enable: [{ args: { name: 'out-srv', enabled: true } }],
      jarvis_mcp_remove: [{ args: { name: 'out-srv', operatorRequested: true } }],
      jarvis_skill_list: [{ args: {} }],
      jarvis_skill_read: [{ args: { name: 'out-missing' } }],
      jarvis_skill_write: [{ args: { name: 'out-skill', description: 'output test skill', content: '# Skill\nBody' } }],
      jarvis_skill_delete: [{ args: { name: 'out-skill', operatorRequested: true } }],
      jarvis_tool_list: [{ args: {} }],
      jarvis_tool_read: [{ args: { id: 'out-missing' } }],
      jarvis_tool_create: [{ args: { id: 'out_tool', description: 'output test tool' } }],
      jarvis_tool_remove: [{ args: { id: 'out_tool', operatorRequested: true } }],
      jarvis_role_list: [{ args: {} }],
      jarvis_role_save: [{ args: { role: { id: 'out-role', label: 'Out role', persona: 'p', route: 'inherit' } } }],
      jarvis_role_remove: [{ args: { id: 'out-role', operatorRequested: true } }],
      jarvis_seat_groups_get: [{ args: {} }],
      jarvis_seat_groups_set: [{ args: { group: 'peer', enabled: true } }],
      jarvis_learning_suggest: [{ args: { kind: 'note', title: 't', evidence: 'observed' } }],
    })
  })
})
