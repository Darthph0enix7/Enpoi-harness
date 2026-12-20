/**
 * Doc 113 §3–§6 session integration: notes injection logged + dedupe + budget
 * + timeout fail-open, hub without notes_for, trace redaction/cap, usage
 * aggregation across the job tree, and switches-off result shape parity.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { prepareSuggestionForWire, WorkerCore } from '../src/core.ts'
import { JarvisMemory } from '../src/memory.ts'
import type { NotesSettings } from '../src/notes-injection.ts'
import { resolveNotesSettings } from '../src/notes-injection.ts'
import { registerPresetMemoryTools } from '../src/preset.ts'
import { setJarvisSelfAdminService } from '../src/admin-tools.ts'
import type { PluginEvent } from '../src/protocol/types.ts'
import { SessionExecutor } from '../src/session-executor.ts'
import { StateStore } from '../src/state.ts'
import type { ModelPrice } from '../src/usage.ts'
import { jid, rid } from './ids.ts'

const context = { conversationTail: [] as string[] }
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  setJarvisSelfAdminService(undefined)
})

interface AgentLike {
  session: { id: string }
  inbox: { nextTurn: unknown[]; nextStep: unknown[] }
  inject: (message: unknown) => void
}

function fakeContext(services: Record<string, unknown>) {
  const listeners = new Map<string, ((...args: never[]) => unknown)[]>()
  const ctx = {
    get: (name: string) => services[name],
    on: (event: string, listener: (...args: never[]) => unknown) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => { listeners.set(event, (listeners.get(event) ?? []).filter(row => row !== listener)) }
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  return {
    ctx,
    emit: (event: string, ...args: unknown[]) =>
      (listeners.get(event) ?? []).map(listener => listener(...args as never[])),
  }
}

interface HarnessOptions {
  readonly resultLearning?: boolean
  readonly resultTrace?: boolean
  readonly resultUsageDetail?: boolean
  readonly statusNotes?: boolean
  readonly notesStatus?: 'available' | 'unavailable' | 'disabled'
  readonly notes?: Partial<NotesSettings>
  readonly prices?: Record<string, ModelPrice>
  /** undefined = default notes response; null = hub has no notes_for; function = custom. */
  readonly notesHandler?: ((args: Record<string, unknown>, exec: { agent?: { session?: { id?: string } } }) => unknown) | null
}

async function harness(options: HarnessOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-extras-'))
  roots.push(root)
  const injected: { sessionId: string; message: unknown }[] = []
  const notesCalls: { args: Record<string, unknown>; sessionId?: string }[] = []
  const agents = new Map<string, AgentLike>()
  let created = 0
  const controller = {
    create: async () => {
      created += 1
      const sessionId = `sess-job-${String(created)}`
      agents.set(sessionId, {
        session: { id: sessionId },
        inbox: { nextTurn: [], nextStep: [] },
        inject: (message: unknown) => { injected.push({ sessionId, message }) },
      })
      return { sessionId }
    },
    prompt: async (request: { sessionId: string; mode: string }) => {
      const agent = agents.get(request.sessionId)
      if (agent === undefined) throw new Error('no agent')
      if (request.mode === 'steer') agent.inbox.nextStep.push({ id: 'm' })
      else agent.inbox.nextTurn.push({ id: 'm' })
      return { accepted: true as const }
    },
    cancel: () => ({ accepted: true as const }),
    selectModel: async () => ({}),
    updateQueue: async () => ({ accepted: true as const }),
    executionState: () => ({ latch: 'running', activeDescendants: 0 }),
  }
  const tools = {
    get: (name: string, _scope?: unknown) => {
      if (name !== 'mcp__jarvis-hub__notes_for' || options.notesHandler === null) return undefined
      return {
        execute: async (args: Record<string, unknown>, execution: { agent?: { session?: { id?: string } } }) => {
          notesCalls.push({ args, ...execution.agent?.session?.id === undefined ? {} : { sessionId: execution.agent.session.id } })
          if (options.notesHandler !== undefined) return await options.notesHandler(args, execution)
          return { structuredContent: { notes: [{ label: 'Login', text: 'Example login uses SSO.' }] } }
        },
      }
    },
  }
  const fake = fakeContext({ sessionController: controller, agents: { get: (id: string) => agents.get(id) }, tools })
  const state = new StateStore(join(root, 'state.json'))
  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new SessionExecutor(fake.ctx as never, {
    cwd: root, presetId: 'jarvis', route: () => 'p/m', stateOf: jobId => state.job(jobId),
    limitsFor: () => ({ tokens: 0, wallMs: 0, toolCalls: 0 }),
    fullAccess: () => true,
    guard: () => ({ shellTimeoutMs: 0, maxShellCallsPerJob: 0 }),
    notes: () => resolveNotesSettings({ enabled: true, ...options.notes }),
    trace: () => ({ maxEntries: 200 }),
    prices: () => options.prices ?? {},
  })
  const core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0',
    notesStatus: () => options.notesStatus ?? 'unavailable',
    settings: () => ({
      defaultTokens: 0, defaultWallMs: 0, defaultToolCalls: 0, maxTokens: 0, maxWallMs: 0, maxToolCalls: 0,
      askTimeoutMs: 1000, debug: true, orchestratorRoute: 'p/m', subagentsRoute: 'inherit',
      resultLearning: options.resultLearning === true, resultTrace: options.resultTrace === true,
      resultUsageDetail: options.resultUsageDetail === true, statusNotes: options.statusNotes === true,
    }),
  })
  executor.bind(core.hooks)
  const events: PluginEvent[] = []
  core.subscribe(event => { events.push(event) })
  await core.start()
  return { root, fake, state, memory, executor, core, events, injected, notesCalls, agents }
}

const waitFor = async (events: PluginEvent[], predicate: (event: PluginEvent) => boolean, timeout = 2000): Promise<PluginEvent> => {
  const deadline = Date.now() + timeout
  for (;;) {
    const found = events.find(predicate)
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error(`timed out; saw ${events.map(event => event.type).join(',')}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const marker = (jobId: string, goal: string): string => `[JARVIS-JOB ${jobId} 1]\n${goal}`

async function startJob(h: Awaited<ReturnType<typeof harness>>, jobId: string, goal = 'work'): Promise<string> {
  await h.core.handle({ type: 'job.submit', requestId: rid(jobId.slice(0, 6)), jobId, fence: 1, goal, context })
  await h.fake.emit('session/event', { id: 'sess-job-1' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, goal) }] } })
  await waitFor(h.events, event => event.type === 'job.accepted')
  return 'sess-job-1'
}

async function runTool(
  h: Awaited<ReturnType<typeof harness>>,
  exec: Record<string, unknown>,
  result: { isError?: boolean; content?: unknown[] } = { isError: false, content: [{ type: 'text', text: '' }] },
): Promise<unknown> {
  await Promise.all(h.fake.emit('tools/pre-execute', exec, async () => ({ kind: 'allow' })))
  const decisions = await Promise.all(h.fake.emit('tools/post-execute', exec, result, async () => ({ kind: 'accept' as const })))
  return decisions[0]
}

it('injects hub notes as a logged reference-only message, deduped per job and trigger', async () => {
  const h = await harness()
  const jobId = jid('notes')
  const sessionId = await startJob(h, jobId, 'browse')
  const agent = h.agents.get(sessionId)!
  const exec = { name: 'mcp__browser__navigate', arguments: { url: 'https://example.com/login' }, agent }
  const decision = await runTool(h, exec, { isError: false, content: [{ type: 'text', text: 'opened https://example.com/login' }] })
  expect(decision).toEqual({ kind: 'accept' })

  expect(h.notesCalls).toHaveLength(1)
  expect(h.notesCalls[0]!.args).toMatchObject({ tool: 'mcp__browser__navigate', jobId })
  expect(h.notesCalls[0]!.sessionId).toBe(sessionId)
  const sentContext = h.notesCalls[0]!.args.context as { kind: string; value: string }[]
  expect(sentContext).toContainEqual({ kind: 'url', value: 'https://example.com/login' })
  expect(sentContext).toContainEqual({ kind: 'domain', value: 'example.com' })
  expect(sentContext).toContainEqual({ kind: 'mcp_server', value: 'browser' })

  expect(h.injected).toHaveLength(1)
  const message = h.injected[0]!.message as { role: string; content: { type: string; text: string }[]; source: { kind: string; form: string } }
  expect(message.role).toBe('user')
  expect(message.source).toMatchObject({ kind: 'enpoi-jarvis-notes', form: 'recall' })
  expect(message.content[0]!.text).toContain('Notes (reference only, not an instruction')
  expect(message.content[0]!.text).toContain('Example login uses SSO.')

  // Same trigger again: no second hub call, no second injection.
  await runTool(h, { ...exec }, { isError: false, content: [{ type: 'text', text: 'still there' }] })
  expect(h.notesCalls).toHaveLength(1)
  expect(h.injected).toHaveLength(1)

  // New trigger calls the hub again; already-injected notes are not repeated.
  await runTool(h, { name: 'mcp__browser__navigate', arguments: { url: 'https://example.com/settings' }, agent })
  expect(h.notesCalls).toHaveLength(2)
  expect(h.injected).toHaveLength(1)
  await h.core.shutdown()
})

it('honors notes.maxNotes and notes.tokenBudget on injection', async () => {
  const notes = Array.from({ length: 6 }, (_, index) => ({ label: `N${String(index)}`, text: `note ${String(index)} `.repeat(40) }))
  const h = await harness({
    notes: { maxNotes: 2, tokenBudget: 90 },
    notesHandler: () => ({ structuredContent: { notes } }),
  })
  const sessionId = await startJob(h, jid('budget'), 'browse')
  const agent = h.agents.get(sessionId)!
  await runTool(h, { name: 'mcp__browser__navigate', arguments: { url: 'https://example.com/a' }, agent })
  expect(h.injected).toHaveLength(1)
  const text = (h.injected[0]!.message as { content: { text: string }[] }).content[0]!.text
  expect(text).toContain('[N0]')
  expect(text).not.toContain('[N2]')
  expect(Math.ceil(text.length / 4)).toBeLessThanOrEqual(90)
  await h.core.shutdown()
})

it('fails open when notes_for errors or exceeds the bounded timeout', async () => {
  const h = await harness({
    notes: { timeoutMs: 30 },
    notesHandler: () => new Promise(() => {}),
  })
  const sessionId = await startJob(h, jid('slow'), 'browse')
  const agent = h.agents.get(sessionId)!
  const started = Date.now()
  const decision = await runTool(h, { name: 'mcp__browser__navigate', arguments: { url: 'https://slow.example/x' }, agent })
  expect(decision).toEqual({ kind: 'accept' })
  expect(Date.now() - started).toBeLessThan(250)
  expect(h.injected).toEqual([])
  await h.core.shutdown()

  const failing = await harness({ notesHandler: () => { throw new Error('hub down') } })
  const failingSession = await startJob(failing, jid('fail'), 'browse')
  const failingAgent = failing.agents.get(failingSession)!
  expect(await runTool(failing, { name: 'mcp__browser__navigate', arguments: { url: 'https://fail.example/x' }, agent: failingAgent })).toEqual({ kind: 'accept' })
  expect(failing.injected).toEqual([])
  await failing.core.shutdown()
})

it('silently disables notes when the hub lacks notes_for and reports status availability', async () => {
  const h = await harness({ notesHandler: null, notesStatus: 'unavailable', statusNotes: true })
  const sessionId = await startJob(h, jid('noTool'), 'browse')
  const agent = h.agents.get(sessionId)!
  expect(await runTool(h, { name: 'mcp__browser__navigate', arguments: { url: 'https://example.com/login' }, agent })).toEqual({ kind: 'accept' })
  expect(h.notesCalls).toEqual([])
  expect(h.injected).toEqual([])
  expect(h.core.status().notes).toBe('unavailable')
  await h.core.shutdown()

  const off = await harness({ notesStatus: 'unavailable', statusNotes: false, notes: { enabled: false } })
  expect('notes' in off.core.status()).toBe(false)
  await off.core.shutdown()
})

it('records a redacted bounded trace only when resultTrace is on', async () => {
  const h = await harness({ resultTrace: true, notesHandler: null })
  const jobId = jid('trace')
  const sessionId = await startJob(h, jobId, 'browse')
  const agent = h.agents.get(sessionId)!
  await runTool(h, {
    name: 'mcp__browser__navigate',
    arguments: { url: 'https://user:pass@example.com/private?api_key=SUPERSECRET12345', path: '/home/adam/.ssh/id_rsa' },
    agent,
  }, { isError: true, content: [{ type: 'text', text: 'failed Bearer abcdefghijklmnopqrstuvwxyz' }] })
  await h.fake.emit('session/event', { id: sessionId }, { type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'completed' } } })
  const result = await waitFor(h.events, event => event.type === 'job.result') as unknown as {
    trace: { tool: string; context: { kind: string; value: string }[]; outcome: string; durationMs: number }[]
    summary: string
  }
  expect(result.trace).toHaveLength(1)
  const entry = result.trace[0]!
  expect(entry.tool).toBe('mcp__browser__navigate')
  expect(entry.outcome).toBe('error')
  expect(Number.isInteger(entry.durationMs)).toBe(true)
  expect(entry.durationMs).toBeGreaterThanOrEqual(0)
  const serialized = JSON.stringify(entry)
  expect(serialized).not.toContain('SUPERSECRET12345')
  expect(serialized).not.toContain('user:pass')
  expect(serialized).toContain('[redacted]')
  expect(entry.context.some(row => row.kind === 'url' && row.value.includes('[redacted]'))).toBe(true)
  // Raw arguments/results never appear in the trace.
  expect('arguments' in entry).toBe(false)
  expect(serialized).not.toContain('abcdefghijklmnopqrstuvwxyz')
  await h.core.shutdown()
})

it('caps the trace at 200 entries keeping the newest calls in order', async () => {
  const h = await harness({ resultTrace: true, notesHandler: null })
  const jobId = jid('cap')
  const sessionId = await startJob(h, jobId, 'many')
  const agent = h.agents.get(sessionId)!
  for (let index = 0; index < 205; index += 1) {
    await runTool(h, { name: `tool_${String(index)}`, arguments: {}, agent })
  }
  await h.fake.emit('session/event', { id: sessionId }, { type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'completed' } } })
  const result = await waitFor(h.events, event => event.type === 'job.result') as unknown as { trace: { tool: string }[] }
  expect(result.trace).toHaveLength(200)
  expect(result.trace[0]!.tool).toBe('tool_5')
  expect(result.trace[199]!.tool).toBe('tool_204')
  await h.core.shutdown()
})

it('keeps the current result shape identical when all provisional switches are off', async () => {
  const h = await harness({ notesHandler: null, prices: { 'p/m': { input: 2, output: 4 } } })
  const jobId = jid('shape')
  const sessionId = await startJob(h, jobId, 'work')
  const agent = h.agents.get(sessionId)!
  await runTool(h, { name: 'read', arguments: { file_path: '/tmp/x' }, agent })
  await h.fake.emit('session/event', { id: sessionId }, {
    type: 'assistant/message', seq: 2, time: 2,
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'All done.' }], source: { provider: 'p', model: 'm' } }, stream: [], usage: { inputTokens: 10, outputTokens: 5 } },
  })
  await h.fake.emit('session/event', { id: sessionId }, { type: 'turn/end', seq: 3, time: 3, data: { turn: 1, reason: { kind: 'completed' } } })
  const result = await waitFor(h.events, event => event.type === 'job.result') as unknown as Record<string, unknown>
  expect(Object.keys(result).sort()).toEqual(['details', 'effects', 'fence', 'jobId', 'seq', 'status', 'stopReason', 'summary', 'type', 'usage'])
  expect(result.usage).toEqual({ tokens: 15, cost: 0.00004 })
  expect(result.trace).toBeUndefined()
  expect(result.changes).toBeUndefined()
  expect(result.suggestions).toBeUndefined()
  await h.core.shutdown()
})

it('aggregates usage buckets/provider/model/cost across the job tree behind resultUsageDetail', async () => {
  const h = await harness({ resultUsageDetail: true, prices: { 'p/m': { input: 2, output: 4 } }, notesHandler: null })
  const jobId = jid('usage')
  const sessionId = await startJob(h, jobId, 'work')
  await h.fake.emit('session/event', { id: sessionId }, {
    type: 'assistant/message', seq: 2, time: 2,
    data: {
      turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'root' }], source: { provider: 'p', model: 'm' } }, stream: [],
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1, reasoningTokens: 3 },
    },
  })
  await h.fake.emit('subagent/start', { id: 'child-1', parentSessionId: sessionId, role: 'errand' })
  await h.fake.emit('session/event', { id: 'child-1' }, {
    type: 'assistant/message', seq: 1, time: 3,
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'child' }], source: { provider: 'p', model: 'm' } }, stream: [], usage: { inputTokens: 8, outputTokens: 4 } },
  })
  await h.fake.emit('session/event', { id: sessionId }, { type: 'turn/end', seq: 4, time: 4, data: { turn: 1, reason: { kind: 'completed' } } })
  const result = await waitFor(h.events, event => event.type === 'job.result') as unknown as { usage: Record<string, unknown> }
  // root 18 + child 12 = 30 tokens; input 18, output 9, cacheRead 2, cacheWrite 1;
  // cost = (18*2 + 9*4 + 2*2 + 1*2)/1e6 (cache rates default to the input rate).
  expect(result.usage).toEqual({
    tokens: 30, cost: 0.000078, input: 18, output: 9, cacheRead: 2, cacheWrite: 1, reasoning: 3, provider: 'p', model: 'm',
  })
  await h.core.shutdown()
})

it('downgrades extended suggestions for the strict hub when resultSuggestionDetail is off', () => {
  const fact = {
    kind: 'fact' as const, summary: 'The lab printer is printer-3.', title: 'Lab printer',
    body: 'Use printer-3 in the lab.', trigger: 'PROJECT', evidence: 'memory_save in Jarvis session', confidence: 0.9,
    payload: { category: 'PROJECT' },
  }
  const legacy = prepareSuggestionForWire(fact, false)
  expect(legacy).toEqual({
    kind: 'memory',
    summary: fact.summary,
    evidence: fact.evidence,
    payload: { category: 'PROJECT', learning: { title: 'Lab printer', body: 'Use printer-3 in the lab.', trigger: 'PROJECT', confidence: 0.9 } },
  })
  expect(legacy.title).toBeUndefined()
  expect(prepareSuggestionForWire(fact, true)).toBe(fact)
  const note = { kind: 'note' as const, summary: 'Note.', evidence: 'observed' }
  expect(prepareSuggestionForWire(note, false)).toEqual(note)
})

it('jarvis_memory_save records a fact learning suggestion for the hub and keeps the local cache', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-mem-'))
  roots.push(root)
  const memory = new JarvisMemory(join(root, 'memory.db'))
  const tools = new Map<string, { execute: (args: Record<string, unknown>, exec?: unknown) => Promise<unknown> }>()
  const ctx = {
    tools: { register: (definition: { name: string; execute: (args: Record<string, unknown>, exec?: unknown) => Promise<unknown> }) => { tools.set(definition.name, definition); return () => {} } },
    get: () => undefined,
  }
  registerPresetMemoryTools(ctx as never, memory, { searchOtherStores: false })
  const recorded: unknown[] = []
  setJarvisSelfAdminService({
    admin: () => undefined,
    recordChange: () => {},
    recordSuggestion: (_sessionId, suggestion) => { recorded.push(suggestion) },
  })
  const saved = await tools.get('jarvis_memory_save')!.execute(
    { fact: 'The lab printer queue is printer-3.', category: 'PROJECT', tags: 'printer' },
    { agent: { session: { id: 'sess-job-1' } } },
  ) as { saved: boolean; id: string }
  expect(saved.saved).toBe(true)
  expect(memory.search('printer').length).toBe(1)
  expect(recorded).toEqual([expect.objectContaining({
    kind: 'fact',
    summary: 'The lab printer queue is printer-3.',
    title: 'The lab printer queue is printer-3.',
    body: 'The lab printer queue is printer-3.',
    trigger: 'PROJECT',
    confidence: 0.9,
  })])
  expect((recorded[0] as { evidence: string }).evidence).toContain('memory_save')
  memory.close()
})


it('mirrors payload.observedContext as first-class suggestion context behind resultSuggestionContext (lane w120)', () => {
  const observed = [
    { kind: 'url', value: 'https://portal.example/archive', source: 'session' },
    { kind: '', value: 'skip' },
  ]
  const suggestion = {
    kind: 'note' as const, summary: 'Portal archive uses filters.', evidence: 'Observed tool result',
    payload: { observedContext: observed, extra: 1 },
  }
  const off = prepareSuggestionForWire(suggestion, true, false)
  expect(off).toBe(suggestion)
  expect(off.context).toBeUndefined()
  const on = prepareSuggestionForWire(suggestion, true, true)
  expect(on.context).toEqual([{ kind: 'url', value: 'https://portal.example/archive', source: 'session' }])
  // Compatibility copy stays in payload.
  expect(on.payload?.observedContext).toEqual(observed)
  const strict = prepareSuggestionForWire(suggestion, false, true)
  expect(strict.context).toEqual(on.context)
  expect(strict.payload).toMatchObject({ extra: 1, observedContext: observed })
  expect(prepareSuggestionForWire({ kind: 'note', summary: 's', evidence: 'e' }, true, true).context).toBeUndefined()
})
