/**
 * Direct model-free tool calls (doc 113 §2): tools.list filtering, in-job and
 * jobless automation-runner execution, fence checks, policy re-check,
 * idempotency, timeout cap, truncation, image references, audit and disposal.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { ToolCallGateway, DEFAULT_TOOL_CALL_SETTINGS, type AgentLike, type ToolCallSettings } from '../src/tool-call.ts'
import { validateToolResult, validateToolsListResult } from '../src/protocol/validate.ts'
import type { PluginEventInput, ToolResultReply } from '../src/protocol/types.ts'
import type { StoredJob } from '../src/state.ts'
import { jid } from './ids.ts'

const roots: string[] = []
const gateways: ToolCallGateway[] = []

afterEach(async () => {
  for (const gateway of gateways.splice(0)) await gateway.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface ExecuteInput {
  calls: readonly { id: string; name: string; arguments: string }[]
  agent?: unknown
  signal: AbortSignal
}

interface FakeOptions {
  root?: string
  schemas?: { name: string; description?: string; parameters?: Record<string, unknown> }[]
  execute?: (input: ExecuteInput) => Promise<{ results: { callId: string; result: Record<string, unknown> }[] }>
  settings?: Partial<ToolCallSettings>
  jobs?: StoredJob[]
  jobSessions?: Record<string, string>
  attachments?: { saveImages?: (inputs: readonly { data: Buffer; mediaType: string }[]) => Promise<unknown[]> }
  definitions?: Record<string, { annotations?: Record<string, unknown>; readOnly?: boolean }>
}

function makeAgent(id: string, withMaintenance = true): AgentLike & { appended: { type: string; data: unknown }[] } {
  const appended: { type: string; data: unknown }[] = []
  const agent: AgentLike & { appended: { type: string; data: unknown }[] } = {
    id,
    appended,
    session: { id, append(type, data) { appended.push({ type, data }) } },
    cancel() { /* noop */ },
  }
  if (withMaintenance) {
    agent.runMaintenance = async <T,>(task: (signal: AbortSignal) => Promise<T>): Promise<T> => await task(new AbortController().signal)
  }
  return agent
}

function harness(options: FakeOptions = {}) {
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'jarvis-toolcall-'))
  if (options.root === undefined) roots.push(root)
  const auditFile = join(root, 'jarvis', 'audit', 'tool-calls.jsonl')
  const schemas = options.schemas ?? [
    { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'jarvis_daily_digest', description: 'Digest', parameters: { type: 'object' } },
    { name: 'mcp__jarvis-hub__knowledge_search', description: 'Search', parameters: { type: 'object' } },
    { name: 'tool_groups', description: 'Meta', parameters: { type: 'object' } },
    { name: 'run_code', description: 'Program', parameters: { type: 'object' } },
    { name: 'cordis_inspect', description: 'Creator', parameters: { type: 'object' } },
    { name: 'settings_mutate', description: 'Settings', parameters: { type: 'object' } },
  ]
  const agents = new Map<string, AgentLike>()
  const sessions = new Map<string, { append(type: string, data: unknown): void }>()
  const executed: { input: ExecuteInput; startedAt: number }[] = []
  const created: { cwd: string; agentPreset?: string }[] = []
  const deleted: string[] = []
  const cancelled: string[] = []
  const models: { sessionId: string; provider: string; model: string }[] = []
  const events: PluginEventInput[] = []
  const activities: PluginEventInput[] = []
  const jobs = new Map<string, StoredJob>()
  for (const job of options.jobs ?? []) jobs.set(job.jobId, job)
  let seq = 0
  const services: Record<string, unknown> = {
    tools: {
      schemas: () => schemas,
      get: (name: string) => options.definitions?.[name],
      execute: async (input: ExecuteInput) => {
        executed.push({ input, startedAt: Date.now() })
        if (options.execute !== undefined) return await options.execute(input)
        return { results: [{ callId: input.calls[0]?.id ?? '', result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }] }
      },
    },
    agents: {
      get: (id: string) => agents.get(id),
      withInitiator: <T,>(_agent: AgentLike, operation: () => T): T => operation(),
    },
    sessionController: {
      create: async (request: { cwd: string; agentPreset?: string }) => {
        created.push(request)
        seq += 1
        const sessionId = `sess-runner-${String(seq)}`
        const agent = makeAgent(sessionId)
        agents.set(sessionId, agent)
        sessions.set(sessionId, agent.session as { append(type: string, data: unknown): void })
        return { sessionId }
      },
      delete: async (request: { sessionId: string }) => { deleted.push(request.sessionId) },
      cancel: (request: { sessionId: string }) => { cancelled.push(request.sessionId) },
      selectModel: async (request: { sessionId: string; provider: string; model: string }) => { models.push(request) },
    },
    sessions: { get: (id: string) => sessions.get(id) },
    attachments: options.attachments,
  }
  const settings: ToolCallSettings = {
    ...DEFAULT_TOOL_CALL_SETTINGS,
    defaultTimeoutMs: 2_000,
    maxTimeoutMs: 5_000,
    runnerIdleMs: 0,
    auditMaxBytes: 10 * 1024 * 1024,
    ...options.settings,
  }
  const gateway = new ToolCallGateway({
    ctx: { get: (name: string) => services[name] },
    state: { job: jobId => jobs.get(jobId) },
    sessionForJob: jobId => options.jobSessions?.[jobId] ?? jobs.get(jobId)?.sessionId,
    emitEvent: event => { events.push(event) },
    emitActivity: event => { activities.push(event) },
    presetId: 'jarvis',
    workdir: join(root, 'jarvis-work'),
    auditFile,
    settings: () => settings,
    route: () => null,
  })
  gateways.push(gateway)
  const auditRows = (): Record<string, unknown>[] => existsSync(auditFile)
    ? readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
    : []
  return { gateway, root, auditFile, agents, sessions, executed, created, deleted, cancelled, models, events, activities, auditRows, jobs }
}

function callRequest(requestId: string, tool: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'tool.call', requestId, tool, arguments: {}, automationId: 'automation:digest', ...extra }
}

it('lists the effective Jarvis seat surface with schemas and excludes meta/creator/settings tools', async () => {
  const h = harness()
  const listed = await h.gateway.list({ requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA' })
  expect(() => validateToolsListResult(listed)).not.toThrow()
  expect(listed.tools.map(tool => tool.name)).toEqual(['jarvis_daily_digest', 'mcp__jarvis-hub__knowledge_search', 'read'])
  expect(listed.tools.find(tool => tool.name === 'read')?.inputSchema).toEqual({ type: 'object', properties: { path: { type: 'string' } } })
  expect(h.created).toHaveLength(1)
  expect(h.created[0]).toMatchObject({ agentPreset: 'jarvis' })
})

it('runs an in-job tool.call with the job agent/session, checks the fence and emits job activity', async () => {
  const jobId = jid('jobcall')
  const job: StoredJob = { jobId, fence: 3, state: 'running', goal: 'x', context: { conversationTail: [] }, acceptedAt: 1, usage: 0, sessionId: 'sess-job' }
  const h = harness({ jobs: [job] })
  const jobAgent = makeAgent('sess-job')
  h.agents.set('sess-job', jobAgent)
  const result = await h.gateway.call({ type: 'tool.call', requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA', tool: 'read', arguments: { path: '/tmp/a' }, jobId, fence: 3 })
  expect(() => validateToolResult(result)).not.toThrow()
  expect(result).toMatchObject({ ok: true, isError: false, truncated: false, jobId, content: [{ type: 'text', text: 'ok' }] })
  expect(result.requestId).toBe('req_01ARZ3NDEKTSV4RRFFQ69G5FGA')
  expect(typeof result.durationMs).toBe('number')
  expect(h.executed).toHaveLength(1)
  expect(h.executed[0]?.input.agent).toBe(jobAgent)
  expect(h.executed[0]?.input.calls[0]).toMatchObject({ name: 'read', arguments: JSON.stringify({ path: '/tmp/a' }) })
  expect(h.activities).toEqual([expect.objectContaining({ type: 'job.activity', jobId, fence: 3, kind: 'tool', label: 'read', sessionId: 'sess-job' })])
  const rows = h.auditRows()
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA', tool: 'read', jobId, fence: 3, outcome: 'ok', truncated: false })

  await expect(h.gateway.call({ type: 'tool.call', requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGB', tool: 'read', arguments: {}, jobId, fence: 2 }))
    .rejects.toMatchObject({ code: 'protocol/stale-fence' })
  await expect(h.gateway.call({ type: 'tool.call', requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGC', tool: 'read', arguments: {}, jobId: jid('other'), fence: 1 }))
    .rejects.toMatchObject({ code: 'job/not-found' })
  expect(h.executed).toHaveLength(1)
})

it('runs jobless calls in one hidden persistent runner session per automation, reusing and disposing it', async () => {
  const h = harness({ settings: { runnerIdleMs: 30 } })
  const req = (id: string, automationId: string, runId: string): Record<string, unknown> => ({
    type: 'tool.call', requestId: id, tool: 'jarvis_daily_digest', arguments: {}, automationId, runId,
  })
  const first = await h.gateway.call(req('req_01ARZ3NDEKTSV4RRFFQ69G5FGA', 'automation:a', 'run-1') as never)
  expect(first).toMatchObject({ ok: true, automationId: 'automation:a', runId: 'run-1' })
  expect(h.created).toHaveLength(1)
  const runnerSession = 'sess-runner-1'
  expect(h.gateway.automationRunForSession(runnerSession)).toBe('run-1')
  expect(h.gateway.isRunnerSession(runnerSession)).toBe(true)
  // Seeded full access like a Jarvis job session.
  const appended = (h.agents.get(runnerSession) as { appended: { type: string; data: unknown }[] }).appended
  expect(appended.map(row => row.type)).toEqual(['permission/preset', 'sandbox/mode', 'approval/policy'])
  // The runner agent runs through runMaintenance and receives the tool call.
  expect(h.executed[0]?.input.agent).toBe(h.agents.get(runnerSession))

  const second = await h.gateway.call(req('req_01ARZ3NDEKTSV4RRFFQ69G5FGB', 'automation:a', 'run-2') as never)
  expect(second).toMatchObject({ ok: true, runId: 'run-2' })
  expect(h.created).toHaveLength(1)
  expect(h.gateway.automationRunForSession(runnerSession)).toBe('run-2')

  await h.gateway.call(req('req_01ARZ3NDEKTSV4RRFFQ69G5FGC', 'automation:b', 'run-9') as never)
  expect(h.created).toHaveLength(2)
  expect(h.deleted).toEqual([])
  await new Promise(resolve => setTimeout(resolve, 120))
  expect(h.deleted.sort()).toEqual(['sess-runner-1', 'sess-runner-2'])
  expect(h.gateway.isRunnerSession(runnerSession)).toBe(false)
})

it('runs different automations in parallel while serializing calls in one runner session', async () => {
  let releaseA: () => void = () => {}
  const gate = new Promise<void>(resolve => { releaseA = resolve })
  const active: string[] = []
  let maxActive = 0
  const h = harness({
    execute: async (input) => {
      active.push(input.agent === undefined ? '' : 'x')
      maxActive = Math.max(maxActive, active.length)
      await gate
      active.pop()
      return { results: [{ callId: input.calls[0]?.id ?? '', result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }] }
    },
  })
  const callA = h.gateway.call({ type: 'tool.call', requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA', tool: 'jarvis_daily_digest', arguments: {}, automationId: 'automation:a' })
  const callB = h.gateway.call({ type: 'tool.call', requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGB', tool: 'jarvis_daily_digest', arguments: {}, automationId: 'automation:b' })
  const deadline = Date.now() + 1000
  while (h.executed.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  expect(h.executed).toHaveLength(2)
  expect(maxActive).toBe(2)
  releaseA()
  await Promise.all([callA, callB])
  await expect(h.gateway.call({ type: 'tool.call', requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGC', tool: 'jarvis_daily_digest', arguments: {}, automationId: 'automation:c' })).resolves.toMatchObject({ ok: true })
})

it('is idempotent by requestId with a durable bounded cache and rejects a conflicting body', async () => {
  const h = harness()
  const request = { type: 'tool.call', requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA', tool: 'read', arguments: { path: '/a' }, automationId: 'automation:a' }
  const first = await h.gateway.call(request)
  const second = await h.gateway.call(request)
  expect(first.duplicate).toBeUndefined()
  expect(second.duplicate).toBe(true)
  expect(second.content).toEqual(first.content)
  expect(h.executed).toHaveLength(1)
  await expect(h.gateway.call({ ...request, arguments: { path: '/b' } })).rejects.toMatchObject({ code: 'protocol/request-conflict' })

  // Durable across gateway instances sharing the same data directory.
  const cachePath = join(h.root, 'jarvis', 'audit', 'tool-calls-cache.json')
  expect(existsSync(cachePath)).toBe(true)
  const h2 = harness({ root: h.root })
  const replayed = await h2.gateway.call(request)
  expect(replayed.duplicate).toBe(true)
  expect(replayed.content).toEqual(first.content)
  expect(h2.executed).toHaveLength(0)
  expect(h2.created).toHaveLength(0)
})

it('caps deadlines (never past max) and returns a typed timeout result', async () => {
  const h = harness({
    settings: { defaultTimeoutMs: 1_000, maxTimeoutMs: 60 },
    execute: async (input) => await new Promise((_, reject) => {
      input.signal.addEventListener('abort', () => { reject(new Error('aborted by deadline')) }, { once: true })
    }),
  })
  const start = Date.now()
  const result = await h.gateway.call({ type: 'tool.call', requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA', tool: 'read', arguments: {}, automationId: 'automation:a', timeoutMs: 5_000 })
  expect(result).toMatchObject({ ok: false, isError: true, error: { code: 'tool/timeout' } })
  expect(Date.now() - start).toBeLessThan(1_000)
  expect(h.auditRows()[0]).toMatchObject({ outcome: 'timeout', errorCode: 'tool/timeout' })
})

it('truncates oversized content with metadata', async () => {
  const big = 'x'.repeat(5_000)
  const h = harness({
    settings: { maxContentBytes: 512 },
    execute: async (input) => ({ results: [{ callId: input.calls[0]?.id ?? '', result: { isError: false, content: [{ type: 'text', text: big }] } }] }),
  })
  const result = await h.gateway.call({ type: 'tool.call', requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA', tool: 'read', arguments: {}, automationId: 'automation:a' })
  expect(result.truncated).toBe(true)
  expect(result.originalBytes).toBeGreaterThan(512)
  expect(Buffer.byteLength(JSON.stringify(result.content))).toBeLessThanOrEqual(512)
  expect(result.content[0]?.type).toBe('text')
  expect((result.content[0] as { text: string }).text.endsWith('…')).toBe(true)
  expect(() => validateToolResult(result)).not.toThrow()
})

it('returns images as references (attachment id + size), never base64', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]).toString('base64')
  const saved: unknown[] = []
  const h = harness({
    attachments: {
      saveImages: async (inputs) => {
        saved.push(...inputs)
        return [{ attachmentId: 'att_0123456789abcdef', mediaType: inputs[0]?.mediaType ?? 'image/png', bytes: inputs[0]?.data.length ?? 0, width: 2, height: 2 }]
      },
    },
    execute: async (input) => ({
      results: [{
        callId: input.calls[0]?.id ?? '',
        result: {
          isError: false,
          content: [{ type: 'text', text: '[image unavailable: image/png; model "text-only" does not declare image input]' }],
          value: { content: [{ type: 'image', data: png, mimeType: 'image/png' }] },
        },
      }],
    }),
  })
  const result = await h.gateway.call({ type: 'tool.call', requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA', tool: 'read', arguments: {}, automationId: 'automation:a' })
  expect(saved).toHaveLength(1)
  expect((saved[0] as { data: Buffer }).data.equals(Buffer.from(png, 'base64'))).toBe(true)
  expect(result.content).toEqual([{ type: 'image', attachmentId: 'att_0123456789abcdef', mediaType: 'image/png', bytes: 8, width: 2, height: 2 }])
  expect(JSON.stringify(result)).not.toContain(png)
  expect(() => validateToolResult(result)).not.toThrow()

  // Without an attachment store, still a reference with media type and size (no base64).
  const fallback = harness({
    execute: async (input) => ({
      results: [{ callId: input.calls[0]?.id ?? '', result: {
        isError: false, content: [],
        value: { content: [{ type: 'image', data: png, mimeType: 'image/png' }] },
      } }],
    }),
  })
  const noStore = await fallback.gateway.call({ type: 'tool.call', requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGB', tool: 'read', arguments: {}, automationId: 'automation:a' })
  expect(noStore.content).toEqual([{ type: 'image', mediaType: 'image/png', bytes: 8 }])
  expect(JSON.stringify(noStore)).not.toContain(png)
})

it('re-checks seat policy at call time and denies excluded/unlisted tools without executing', async () => {
  const h = harness()
  for (const [index, tool] of ['tool_groups', 'run_code', 'cordis_inspect', 'settings_mutate', 'session_search'].entries()) {
    const result: ToolResultReply = await h.gateway.call({ type: 'tool.call', requestId: `req_${String(index).padStart(8, '0')}AAAA`, tool, arguments: {}, automationId: 'automation:a' })
    expect(result, tool).toMatchObject({ ok: false, isError: true, error: { code: 'tool/not-allowed' } })
  }
  expect(h.executed).toHaveLength(0)
  expect(h.auditRows().every(row => row.outcome === 'denied')).toBe(true)
})

it('writes redacted audit rows and rotates the JSONL file', async () => {
  const h = harness({
    settings: { auditMaxBytes: 1024, auditRotations: 2 },
    execute: async (input) => ({
      results: [{ callId: input.calls[0]?.id ?? '', result: { isError: false, content: [{ type: 'text', text: 'Bearer abcdefghijklmnop token=supersecret12345' }] } }],
    }),
  })
  for (let index = 0; index < 8; index += 1) {
    await h.gateway.call({
      type: 'tool.call', requestId: `req_01ARZ3NDEKTSV4RRFFQ69G5F${String.fromCharCode(65 + index)}`,
      tool: 'read', arguments: { token: 'supersecret12345', path: '/tmp/x' }, automationId: 'automation:a',
    })
  }
  const rows = h.auditRows()
  expect(rows.length).toBeGreaterThan(0)
  for (const row of rows) {
    expect(JSON.stringify(row)).not.toContain('supersecret12345')
    expect(JSON.stringify(row)).not.toContain('abcdefghijklmnop')
    expect(String(row.arguments)).toContain('path:string')
  }
  expect(existsSync(`${h.auditFile}.1`)).toBe(true)
})

it('guarantees readOnly on every tools.list entry and forwards declared readOnlyHint (C5)', async () => {
  const h = harness({
    schemas: [
      { name: 'read', description: 'Read', parameters: { type: 'object' } },
      { name: 'jarvis_user_ro', description: 'Read-only script', parameters: { type: 'object' } },
      { name: 'jarvis_user_rw', description: 'Writable script', parameters: { type: 'object' } },
      { name: 'mcp__jarvis-hub__lookup', description: 'MCP read', parameters: { type: 'object' } },
      { name: 'mcp__jarvis-hub__mutate', description: 'MCP write', parameters: { type: 'object' } },
      { name: 'mystery_tool', description: 'Unknown', parameters: { type: 'object' } },
    ],
    definitions: {
      read: { annotations: { readOnlyHint: true } },
      jarvis_user_ro: { annotations: { readOnlyHint: true } },
      jarvis_user_rw: { readOnly: false },
      'mcp__jarvis-hub__lookup': { annotations: { readOnlyHint: true } },
      'mcp__jarvis-hub__mutate': { annotations: { readOnlyHint: false } },
    },
  })
  const listed = await h.gateway.list({ requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA' })
  expect(() => validateToolsListResult(listed)).not.toThrow()
  for (const entry of listed.tools) expect(typeof entry.readOnly).toBe('boolean')
  const byName = new Map(listed.tools.map(entry => [entry.name, entry]))
  expect(byName.get('read')).toMatchObject({ readOnly: true, readOnlyHint: true })
  expect(byName.get('jarvis_user_ro')).toMatchObject({ readOnly: true, readOnlyHint: true })
  expect(byName.get('jarvis_user_rw')).toMatchObject({ readOnly: false, readOnlyHint: false })
  expect(byName.get('mcp__jarvis-hub__lookup')).toMatchObject({ readOnly: true, readOnlyHint: true })
  expect(byName.get('mcp__jarvis-hub__mutate')).toMatchObject({ readOnly: false, readOnlyHint: false })
  expect(byName.get('mystery_tool')).toMatchObject({ readOnly: false })
  expect(byName.get('mystery_tool')?.readOnlyHint).toBeUndefined()
})
