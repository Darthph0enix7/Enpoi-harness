// @vitest-environment jsdom
/**
 * Settings → Jarvis: the status overview, every Jarvis setting edit through
 * `enpoiJarvis.mutate` with the revision fence, prompt reset, and the MCP /
 * skills / tools / memory CRUD lists, all calling the `enpoiJarvis.*` Remote.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { en as jarvisEn } from '../src/client/jarvis-locales.ts'
import { JarvisSettingsStore, type JarvisMcpServer, type JarvisSettingsView } from '../src/client/jarvis-api.ts'

const t = (key: string, params?: Record<string, unknown>): string => {
  const template = (jarvisEn as Record<string, string>)[key] ?? key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

function settingsValue(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    workdir: '~/jarvis-work',
    hub: { url: 'http://127.0.0.1:7700', credential: 'DSH_JARVIS_HUB_BEARER', mcpUrl: '' },
    listen: { port: 3291 },
    browser: { url: 'http://127.0.0.1:17746/mcp' },
    orchestrator: { route: 'opencode-go/deepseek-v4.1-flash' },
    subagents: { route: 'inherit', roles: {} },
    hubRouteOverride: true,
    allowedRoutes: [],
    prompt: 'You are Jarvis.',
    visibility: { hideSessions: false },
    debug: true,
    memory: { path: '', searchOtherStores: false, keepOnRemove: true },
    limits: {
      defaultTokens: 0, defaultWallMs: 0, defaultToolCalls: 0,
      maxTokens: 0, maxWallMs: 0, maxToolCalls: 0, maxConcurrentSubagents: 4,
    },
    asks: { timeoutMs: 1_800_000 },
    fullAccess: true,
    roles: { errand: 'errand persona', organizer: 'organizer persona' },
    effects: { readOnlyTools: ['read'] },
    guard: { shellTimeoutMs: 120_000, maxShellCallsPerJob: 16 },
    resume: { afterRestart: false },
    mcpServers: [],
    skills: { dir: '', include: [] },
    tools: { dir: '' },
    ...overrides,
  }
}

function view(revision: number, value = settingsValue()): JarvisSettingsView {
  return {
    ns: 'enpoi-jarvis',
    revision,
    writable: true,
    value,
    defaults: { prompt: 'Shipped prompt', roles: { errand: 'shipped errand', organizer: 'shipped organizer' } },
  }
}

const STATUS = {
  enabled: true,
  pluginVersion: '0.1.0',
  port: 3291,
  preset: { ok: true },
  orchestrator: { sessionId: 'sess-1', state: 'idle' },
  queue: { queued: [{ jobId: 'job_q', fence: 1, goal: 'later' }], running: [] },
  openAsks: [{ askId: 'ask_1', jobId: 'job_1', kind: 'approval', expiresAt: '2026-12-15T10:00:00Z' }],
  lastError: null,
  routes: { orchestrator: 'opencode-go/deepseek-v4.1-flash', subagents: 'inherit' },
  hub: { url: 'http://127.0.0.1:7700', mcpUrl: 'http://127.0.0.1:7700/v1/worker-tools', credentialRef: 'DSH_JARVIS_HUB_BEARER', configured: true, state: 'connected', toolCount: 25, lastError: null },
  mcp: { servers: [], sessions: [] },
  memory: null,
  skills: [],
  tools: [],
  toolManifestErrors: [],
  skillsDir: '/tmp/skills',
  toolsDir: '/tmp/tools',
}

function server(name: string, overrides: Partial<JarvisMcpServer> = {}): JarvisMcpServer {
  return { name, url: 'http://127.0.0.1:9000/mcp', command: '', args: [], headers: { authorization: 'MY_TOKEN' }, enabled: true, status: { state: 'connected', toolCount: 2 }, ...overrides }
}

interface RpcCall {
  method: string
  args: Record<string, unknown>
}

function installFetch(overrides: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  const calls: RpcCall[] = []
  const handlers: Record<string, (args: Record<string, unknown>) => unknown> = {
    status: () => STATUS,
    describe: () => ({ ok: true, view: view(4) }),
    mutate: (args) => {
      const request = args as { ops?: unknown }
      void request
      return { ok: true, view: view(5) }
    },
    resetPrompt: () => ({ ok: true, view: view(6) }),
    credentialRefs: () => ({ ok: true, refs: [{ ref: 'DSH_JARVIS_HUB_BEARER', configured: true }, { ref: 'MY_TOKEN' }] }),
    mcpServersList: () => ({ ok: true, servers: [server('testmcp')] }),
    mcpServersSetEnabled: args => ({ ok: true, servers: [server('testmcp', { enabled: (args as { request: { enabled: boolean } }).request.enabled })] }),
    mcpServersRemove: () => ({ ok: true, servers: [] }),
    mcpServersSave: () => ({ ok: true, servers: [server('added', { url: 'http://127.0.0.1:9001/mcp' })] }),
    skillsList: () => ({ ok: true, dir: '/tmp/skills', skills: [{ name: 'weekly-summary', description: 'Weekly summary', path: '/tmp/skills/weekly-summary/SKILL.md' }] }),
    skillsRead: () => ({ ok: true, skill: { name: 'weekly-summary', description: 'Weekly summary', path: '/tmp/skills/weekly-summary/SKILL.md', content: '---\nname: weekly-summary\n---\nBODY' } }),
    skillsCreate: () => ({ ok: true, skill: { name: 'new-skill', description: 'New', path: '/tmp/skills/new-skill/SKILL.md', content: 'body' } }),
    skillsDelete: () => ({ ok: true, name: 'weekly-summary' }),
    toolsList: () => ({ ok: true, dir: '/tmp/tools', tools: [{ id: 'days_until', name: 'jarvis_days_until', description: 'Days until', command: 'bash', args: ['days_until.sh'], params: {}, timeoutMs: 60000 }], errors: [] }),
    toolsRead: () => ({ ok: true, detail: { tool: { id: 'days_until', name: 'jarvis_days_until', description: 'Days until', command: 'bash', args: ['days_until.sh'], params: {}, timeoutMs: 60000 }, files: [{ name: 'days_until.sh', path: '/tmp/tools/days_until.sh', sizeBytes: 8, content: 'echo hi\n', truncated: false }] } }),
    toolsCreate: () => ({ ok: true, tool: { id: 'added', name: 'jarvis_added', description: 'Added', command: 'true', args: [], params: {}, timeoutMs: 60000 } }),
    toolsRemove: () => ({ ok: true, id: 'days_until' }),
    memoryStatus: () => ({ path: '/tmp/jarvis/memory.db', sizeBytes: 4096, facts: 2, codingStore: '/tmp/memory.db', searchOtherStores: false }),
    memorySearch: () => ({ ok: true, facts: [{ id: 'fact-abc123', fact: 'Kyoto trip in April', category: 'PROJECT', tags: '', state: 'committed', trust: 'jarvis-hub', origin: 'operator', createdAt: 1, committedAt: 1 }] }),
    memoryRescind: () => ({ ok: true, factId: 'fact-abc123' }),
    ...overrides,
  }
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    const method = url.split('/api/enpoiJarvis.')[1] ?? ''
    const body = JSON.parse(String(init.body)) as { payload?: { args?: Record<string, unknown> } }
    const args = body.payload?.args ?? {}
    calls.push({ method, args })
    const handler = handlers[method]
    if (handler === undefined) return jsonResponse({ result: { ok: false, error: { code: 'gateway/bad-request', message: `unknown ${method}` } } })
    return jsonResponse({ result: { ok: true, value: handler(args) } })
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, calls }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('JarvisSettings', () => {
  it('renders the status overview and edits settings with the revision fence', async () => {
    const { calls } = installFetch()
    const { JarvisSettings } = await import('../src/client/JarvisSettings.tsx')
    const store = new JarvisSettingsStore(undefined, 5)
    render(<JarvisSettings t={t as never} store={store} />)

    expect(await screen.findByText(/idle · sess-1/)).toBeTruthy()
    expect(screen.getByText('0 running · 1 queued')).toBeTruthy()
    expect(screen.getByText('Hub connection')).toBeTruthy()
    expect(screen.getByText(/Connected · 25 tools/)).toBeTruthy()
    expect(await screen.findByDisplayValue('~/jarvis-work')).toBeTruthy()

    // Toggle debug off: optimistic and debounced into one fenced mutate.
    const debug = screen.getByLabelText('Debug activity') as HTMLInputElement
    expect(debug.checked).toBe(true)
    fireEvent.click(debug)
    expect(debug.checked).toBe(false)
    await waitFor(() => {
      expect(calls.filter(call => call.method === 'mutate')).toHaveLength(1)
    })
    const mutate = calls.find(call => call.method === 'mutate')!
    expect(mutate.args.expectedRevision).toBe(4)
    expect(mutate.args.ops).toEqual([{ op: 'set', path: ['debug'], value: false }])

    // Prompt reset calls enpoiJarvis.resetPrompt.
    fireEvent.click(screen.getByRole('button', { name: 'Reset prompt' }))
    await waitFor(() => { expect(calls.some(call => call.method === 'resetPrompt')).toBe(true) })
  }, 20_000)

  it('shows the hub connection state in the overview and the MCP CRUD list', async () => {
    const { calls } = installFetch()
    const { JarvisSettings } = await import('../src/client/JarvisSettings.tsx')
    const store = new JarvisSettingsStore(undefined, 5)
    render(<JarvisSettings t={t as never} store={store} />)
    expect(await screen.findByText(/Connected · 25 tools/)).toBeTruthy()
    expect(screen.getByText(/Bearer configured/)).toBeTruthy()

    fireEvent.click(await screen.findByRole('button', { name: 'MCP servers' }))
    expect(await screen.findByText('testmcp')).toBeTruthy()
    expect(await screen.findByText(/2 tools/)).toBeTruthy()

    // Toggle enabled off.
    const enabled = screen.getAllByLabelText('Enabled').find(el => (el as HTMLInputElement).type === 'checkbox') as HTMLInputElement
    fireEvent.click(enabled)
    await waitFor(() => { expect(calls.some(call => call.method === 'mcpServersSetEnabled')).toBe(true) })
    expect(calls.find(call => call.method === 'mcpServersSetEnabled')!.args).toEqual({ request: { name: 'testmcp', enabled: false } })
  }, 20_000)

  it('removes an MCP server through the Remote', async () => {
    const { calls } = installFetch()
    const { JarvisSettings } = await import('../src/client/JarvisSettings.tsx')
    const store = new JarvisSettingsStore(undefined, 5)
    render(<JarvisSettings t={t as never} store={store} />)
    fireEvent.click(await screen.findByRole('button', { name: 'MCP servers' }))
    expect(await screen.findByText('testmcp')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await waitFor(() => { expect(calls.some(call => call.method === 'mcpServersRemove')).toBe(true) })
    expect(calls.find(call => call.method === 'mcpServersRemove')!.args).toEqual({ request: { name: 'testmcp' } })
  }, 20_000)

  it('CRUDs skills with view and delete', async () => {
    const { calls } = installFetch()
    const { JarvisSettings } = await import('../src/client/JarvisSettings.tsx')
    const store = new JarvisSettingsStore(undefined, 5)
    render(<JarvisSettings t={t as never} store={store} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Skills' }))
    expect(await screen.findByText('weekly-summary')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'View' }))
    expect(await screen.findByText(/BODY/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => { expect(calls.some(call => call.method === 'skillsDelete')).toBe(true) })
    expect(calls.find(call => call.method === 'skillsDelete')!.args).toEqual({ name: 'weekly-summary' })
    // Create form.
    fireEvent.change(screen.getByLabelText('Name (kebab-case)'), { target: { value: 'new-skill' } })
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'New' } })
    fireEvent.change(screen.getByLabelText('Markdown body'), { target: { value: 'body' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Create skill' }).at(-1)!)
    await waitFor(() => { expect(calls.some(call => call.method === 'skillsCreate')).toBe(true) })
    expect(calls.find(call => call.method === 'skillsCreate')!.args).toEqual({ request: { name: 'new-skill', description: 'New', content: 'body' } })
  }, 20_000)

  it('lists, views and removes assistant tools from the manifest', async () => {
    const { calls } = installFetch()
    const { JarvisSettings } = await import('../src/client/JarvisSettings.tsx')
    const store = new JarvisSettingsStore(undefined, 5)
    render(<JarvisSettings t={t as never} store={store} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Tools' }))
    expect(await screen.findByText('jarvis_days_until')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'View' }))
    expect(await screen.findByText(/echo hi/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await waitFor(() => { expect(calls.some(call => call.method === 'toolsRemove')).toBe(true) })
    expect(calls.find(call => call.method === 'toolsRemove')!.args).toEqual({ id: 'days_until' })
    fireEvent.change(screen.getByLabelText('Id (a-z0-9_)'), { target: { value: 'added' } })
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Added' } })
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'true' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Create tool' }).at(-1)!)
    await waitFor(() => { expect(calls.some(call => call.method === 'toolsCreate')).toBe(true) })
    expect(calls.find(call => call.method === 'toolsCreate')!.args).toMatchObject({ request: { id: 'added', description: 'Added', command: 'true' } })
  }, 20_000)

  it('shows memory status, searches and rescinds facts', async () => {
    const { calls } = installFetch()
    const { JarvisSettings } = await import('../src/client/JarvisSettings.tsx')
    const store = new JarvisSettingsStore(undefined, 5)
    render(<JarvisSettings t={t as never} store={store} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Memory' }))
    expect(await screen.findByText('/tmp/jarvis/memory.db')).toBeTruthy()
    expect(screen.getByText('4096 B')).toBeTruthy()
    expect(await screen.findByText('Kyoto trip in April')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'kyoto' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' }).at(-1)!)
    await waitFor(() => { expect(calls.some(call => call.method === 'memorySearch' && JSON.stringify(call.args.request) === JSON.stringify({ query: 'kyoto', limit: 25 }))).toBe(true) })
    fireEvent.click(screen.getByRole('button', { name: 'Rescind' }))
    await waitFor(() => { expect(calls.some(call => call.method === 'memoryRescind')).toBe(true) })
    expect(calls.find(call => call.method === 'memoryRescind')!.args).toEqual({ request: { factId: 'fact-abc123' } })
  }, 20_000)
})
