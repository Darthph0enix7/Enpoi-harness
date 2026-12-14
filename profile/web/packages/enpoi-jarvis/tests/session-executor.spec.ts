/**
 * The harness adapter: a job prompt reaches the long-lived orchestrator, its
 * session events become accepted/activity/usage/result, approvals and questions
 * go to the hub (local answers still win), and cancel stops the turn plus its
 * sub-agents. Requests use the canonical v1 shapes.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { WorkerCore } from '../src/core.ts'
import { JarvisMemory } from '../src/memory.ts'
import type { PluginEvent } from '../src/protocol/types.ts'
import { SessionExecutor } from '../src/session-executor.ts'
import { StateStore } from '../src/state.ts'
import { jid, rid } from './ids.ts'

const context = { conversationTail: [] as string[] }
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fakeContext(services: Record<string, unknown>) {
  const listeners = new Map<string, ((...args: never[]) => unknown)[]>()
  const emitted: { event: string; args: unknown[] }[] = []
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
    emit: (event: string, ...args: unknown[]) => {
      emitted.push({ event, args })
      return (listeners.get(event) ?? []).map(listener => listener(...args as never[]))
    },
    emitted,
  }
}

async function harness(route = 'test/provider-model', budgeted = false, allowedRoutes: readonly string[] = [], hubRouteOverride = true, options: { services?: Record<string, unknown>; guard?: { shellTimeoutMs: number; maxShellCallsPerJob: number } } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-exec-'))
  roots.push(root)
  const calls: { create: unknown[]; prompts: unknown[]; cancels: unknown[]; models: unknown[]; queue: unknown[] } = { create: [], prompts: [], cancels: [], models: [], queue: [] }
  const inbox = {
    nextTurn: [] as { id: string; source: { rpcId: string } }[],
    nextStep: [] as { id: string; source: { rpcId: string } }[],
  }
  const controller = {
    create: async (request: unknown) => { calls.create.push(request); return { sessionId: 'sess-orchestrator' } },
    prompt: async (request: { requestId: string }) => {
      calls.prompts.push(request)
      inbox.nextTurn.push({ id: `msg-${calls.prompts.length}`, source: { rpcId: request.requestId } })
      return { accepted: true as const }
    },
    cancel: (request: unknown) => { calls.cancels.push(request); return { accepted: true as const } },
    selectModel: async (request: unknown) => { calls.models.push(request); return {} },
    updateQueue: async (request: { itemId: string }) => {
      calls.queue.push(request)
      const index = inbox.nextTurn.findIndex(message => message.id === request.itemId)
      if (index >= 0) inbox.nextTurn.splice(index, 1)
      return { accepted: true as const }
    },
    executionState: () => ({ latch: 'running', activeDescendants: 1 }),
  }
  const budgets: { terminal: 'budget' | null }[] = []
  const sessionBudgets = {
    attach: (_session: unknown, limits: Record<string, number>) => {
      const state: { terminal: 'budget' | null } = { terminal: null }
      budgets.push(state)
      void limits
      return { read: () => ({ terminal: state.terminal, usage: { tokens: 0 } }), dispose: () => {} }
    },
  }
  const agent = { session: { id: 'sess-orchestrator' }, inbox }
  const fake = fakeContext({
    sessionController: controller, agents: { get: () => agent },
    ...(budgeted ? { sessionBudgets } : {}),
    ...(options.services ?? {}),
  })
  const state = new StateStore(join(root, 'state.json'))
  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new SessionExecutor(fake.ctx as never, {
    cwd: root, presetId: 'jarvis', route: () => route, stateOf: jobId => state.job(jobId),
    limitsFor: () => ({ tokens: 0, wallMs: 0, toolCalls: 0 }),
    allowedRoutes,
    hubRouteOverride,
    fullAccess: () => true,
    guard: () => options.guard ?? { shellTimeoutMs: 0, maxShellCallsPerJob: 0 },
  })
  const core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0',
    settings: () => ({
      defaultTokens: 0, defaultWallMs: 0, defaultToolCalls: 0, maxTokens: 0, maxWallMs: 0, maxToolCalls: 0,
      askTimeoutMs: 1000, debug: true, orchestratorRoute: route, subagentsRoute: 'inherit',
    }),
  })
  executor.bind(core.hooks)
  const events: PluginEvent[] = []
  core.subscribe(event => { events.push(event) })
  await core.start()
  return { fake, state, memory, executor, core, calls, events, budgets }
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

function marker(jobId: string, goal: string): string {
  return `[JARVIS-JOB ${jobId} 1]\n${goal}`
}

it('attaches the harness session budget and reports a budget terminal', async () => {
  const { core, fake, events, budgets } = await harness('test/model', true)
  const jobId = jid('b')
  await core.handle({ type: 'job.submit', requestId: rid('be1'), jobId, fence: 1, goal: 'budgeted', context })
  expect(budgets).toHaveLength(1)
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'budgeted') }] } })
  await waitFor(events, event => event.type === 'job.accepted')
  budgets[0]!.terminal = 'budget'
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook' } } } })
  const result = await waitFor(events, event => event.type === 'job.result')
  expect(result).toMatchObject({ status: 'budget' })
  await core.shutdown()
})

it('queues the job marker into the long-lived orchestrator and records the route', async () => {
  const { core, calls } = await harness('provider/model-x')
  const jobId = jid('1')
  await core.handle({ type: 'job.submit', requestId: rid('q1'), jobId, fence: 1, goal: 'Do the thing', context })
  expect(calls.create).toHaveLength(1)
  expect(calls.models).toContainEqual({ sessionId: 'sess-orchestrator', provider: 'provider', model: 'model-x', persistDefault: false })
  expect(calls.prompts[0]).toMatchObject({ sessionId: 'sess-orchestrator', mode: 'queue' })
  const text = (calls.prompts[0] as { content: { text: string }[] }).content[0]!.text
  expect(text).toContain(`[JARVIS-JOB ${jobId} 1]`)
  expect(text).toContain('Do the thing')
  await core.shutdown()
})

it('flattens the canonical context object into labelled prompt text', async () => {
  const { core, calls } = await harness('provider/model-x')
  const jobId = jid('ctx')
  await core.handle({
    type: 'job.submit', requestId: rid('ctx1'), jobId, fence: 1, goal: 'Use the brief',
    context: { conversationTail: ['operator: hi'], operatorFacts: ['prefers short summaries'], devices: ['pc: online'], rules: ['ask before writing'], knowledge: 'RWTH feed' },
  })
  const text = (calls.prompts[0] as { content: { text: string }[] }).content[0]!.text
  expect(text).toContain('Conversation tail:\n- operator: hi')
  expect(text).toContain('Operator facts:\n- prefers short summaries')
  expect(text).toContain('Devices:\n- pc: online')
  expect(text).toContain('Rules:\n- ask before writing')
  expect(text).toContain('Knowledge:\nRWTH feed')
  await core.shutdown()
})

it('honors an allowed hub-requested route and refuses a disallowed one', async () => {
  const { core, calls } = await harness('config/model')
  await core.handle({
    type: 'job.submit', requestId: rid('route1'), jobId: jid('route'), fence: 1, goal: 'route', context,
    route: 'hub/model',
  })
  expect(calls.models[0]).toMatchObject({ provider: 'hub', model: 'model', persistDefault: false })
  const denied = await harness('config/model', false, ['only/this'])
  await denied.core.handle({
    type: 'job.submit', requestId: rid('route2'), jobId: jid('route2'), fence: 1, goal: 'route', context,
    route: 'hub/model',
  })
  expect(denied.calls.models[0]).toMatchObject({ provider: 'config', model: 'model' })
  await core.shutdown()
  await denied.core.shutdown()
})

it('ignores a hub route when hubRouteOverride is false', async () => {
  const { core, calls } = await harness('config/model', false, [], false)
  await core.handle({
    type: 'job.submit', requestId: rid('route3'), jobId: jid('route3'), fence: 1, goal: 'route', context,
    route: 'hub/model',
  })
  expect(calls.models[0]).toMatchObject({ provider: 'config', model: 'model' })
  await core.shutdown()
})

it('turns session events into accepted, activity, usage and a result with effects', async () => {
  const { core, fake, events } = await harness()
  const jobId = jid('events')
  await core.handle({ type: 'job.submit', requestId: rid('ev1'), jobId, fence: 1, goal: 'work', context })
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'work') }] } })
  expect((await waitFor(events, event => event.type === 'job.accepted')).type).toBe('job.accepted')
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'tool/call', seq: 2, time: 2, data: { turn: 1, step: 1, callId: 'c1', name: 'calendar_agenda', arguments: '{}' } })
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'assistant/message', seq: 3, time: 3, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Six events added.' }] }, stream: [], usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 } } })
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'turn/end', seq: 4, time: 4, data: { turn: 1, reason: { kind: 'completed' } } })
  const result = await waitFor(events, event => event.type === 'job.result')
  expect(result).toMatchObject({ status: 'done', summary: 'Six events added.', usage: { tokens: 18 }, effects: 'none' })
  expect(events.some(event => event.type === 'job.activity' && event.kind === 'tool')).toBe(true)
  await core.shutdown()
})

it('forwards an approval to the hub and returns allowed-once', async () => {
  const { core, fake, events } = await harness()
  const jobId = jid('ask')
  await core.handle({ type: 'job.submit', requestId: rid('ap1'), jobId, fence: 1, goal: 'ask', context })
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'ask') }] } })
  const [pending] = fake.emit('approval/request', {
    agent: { session: { id: 'sess-orchestrator' } }, toolName: 'calendar_write', reason: 'Create six events', callId: 'c1',
  }, () => new Promise<string>(() => {})) as [Promise<string>]
  const open = await waitFor(events, event => event.type === 'ask.open')
  if (open.type !== 'ask.open') throw new Error('wrong event')
  await core.handle({ type: 'ask.answer', requestId: rid('ap2'), askId: open.askId, jobId, fence: 1, answer: 'allow-once', answeredBy: 'fast-agent' })
  expect(await pending).toBe('allowed-once')
  await core.shutdown()
})

it('answers a question through the hub with structured selections', async () => {
  const { core, fake, events } = await harness()
  const jobId = jid('q')
  await core.handle({ type: 'job.submit', requestId: rid('q1'), jobId, fence: 1, goal: 'question', context })
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'question') }] } })
  const [pending] = fake.emit('user-questions/request', {
    agent: { session: { id: 'sess-orchestrator' } },
    questions: [{ id: 'courses', question: 'Which courses?', options: [{ label: 'Analysis 1' }, { label: 'Algorithms' }] }],
  }, () => new Promise(() => {})) as [Promise<{ answers: { id: string; selected: string[] }[] }>]
  const open = await waitFor(events, event => event.type === 'ask.open')
  if (open.type !== 'ask.open') throw new Error('wrong event')
  expect(open.options.map(option => option.label)).toEqual(['Analysis 1', 'Algorithms'])
  await core.handle({
    type: 'ask.answer', requestId: rid('q2'), askId: open.askId, jobId, fence: 1,
    answer: { selections: [{ id: 'q1', selected: ['Algorithms'] }] }, answeredBy: 'operator',
  })
  expect(await pending).toEqual({ answers: [{ id: 'courses', selected: ['Algorithms'] }] })
  await core.shutdown()
})

it('removes a cancelled queued job from the orchestrator inbox so it never starts', async () => {
  const { core, calls, events } = await harness()
  const jobId = jid('queued')
  await core.handle({ type: 'job.submit', requestId: rid('u1'), jobId, fence: 1, goal: 'never run', context })
  for (let i = 0; i < 100 && calls.prompts.length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  expect(calls.prompts).toHaveLength(1)
  await core.handle({ type: 'job.cancel', requestId: rid('u2'), jobId, fence: 1, reason: 'withdrawn' })
  expect(calls.queue).toHaveLength(1)
  expect(calls.cancels).toHaveLength(0)
  const result = await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId)
  expect(result).toMatchObject({ status: 'cancelled' })
  await core.shutdown()
})

it('steers a running job and cancels the turn with stop-all', async () => {
  const { core, fake, calls, events } = await harness()
  const jobId = jid('run')
  await core.handle({ type: 'job.submit', requestId: rid('r1'), jobId, fence: 1, goal: 'running', context })
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'running') }] } })
  await waitFor(events, event => event.type === 'job.accepted')
  await core.handle({ type: 'job.steer', requestId: rid('r2'), jobId, fence: 1, text: 'use the primary calendar' })
  expect(calls.prompts.at(-1)).toMatchObject({ mode: 'steer' })
  await core.handle({ type: 'job.cancel', requestId: rid('r3'), jobId, fence: 1, reason: 'stop' })
  expect(calls.cancels.at(-1)).toMatchObject({ sessionId: 'sess-orchestrator', intent: 'stop-all' })
  await waitFor(events, event => event.type === 'job.result' && event.status === 'cancelled')
  await core.shutdown()
})

it('maps a sub-agent session back to the parent job', async () => {
  const { core, fake, events } = await harness()
  const jobId = jid('child')
  await core.handle({ type: 'job.submit', requestId: rid('c1'), jobId, fence: 1, goal: 'delegate', context })
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'delegate') }] } })
  await fake.emit('subagent/start', { id: 'child-1', parentSessionId: 'sess-orchestrator', role: 'organizer' })
  await fake.emit('session/event', { id: 'child-1' }, { type: 'tool/call', seq: 1, time: 1, data: { turn: 1, step: 1, callId: 'c1', name: 'calendar_write', arguments: '{}' } })
  expect(events.some(event => event.type === 'job.activity' && event.kind === 'subagent' && event.jobId === jobId)).toBe(true)
  expect(events.some(event => event.type === 'job.activity' && event.kind === 'tool' && event.jobId === jobId)).toBe(true)
  await core.shutdown()
})


it('seeds full-access permission events on the created orchestrator session', async () => {
  const appended: { type: string; data: unknown }[] = []
  const session = { append: (type: string, data: unknown) => { appended.push({ type, data }) } }
  const { core } = await harness('test/model', false, [], true, {
    services: { sessions: { get: (id: string) => id === 'sess-orchestrator' ? session : undefined } },
  })
  const jobId = jid('full')
  await core.handle({ type: 'job.submit', requestId: rid('fa1'), jobId, fence: 1, goal: 'run', context })
  expect(appended).toEqual([
    { type: 'permission/preset', data: { preset: 'danger-full-access' } },
    { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
    { type: 'approval/policy', data: { policy: 'never' } },
  ])
  await core.shutdown()
})

it('guard denies repeated shell calls per job and times out a hung shell', async () => {
  const { core, fake, events } = await harness('test/model', false, [], true, {
    guard: { shellTimeoutMs: 60, maxShellCallsPerJob: 2 },
  })
  const jobId = jid('guard')
  await core.handle({ type: 'job.submit', requestId: rid('g1'), jobId, fence: 1, goal: 'shell', context })
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'shell') }] } })
  const exec = { name: 'bash', agent: { session: { id: 'sess-orchestrator' } } }
  const next = async () => ({ kind: 'allow' as const })
  for (let index = 0; index < 2; index += 1) {
    const [decision] = fake.emit('tools/pre-execute', exec, next) as [Promise<unknown>]
    expect(await decision).toEqual({ kind: 'allow' })
  }
  const [third] = fake.emit('tools/pre-execute', exec, next) as [Promise<{ kind: string; info?: { code?: string } }>]
  const denied = await third
  expect(denied.kind).toBe('deny')
  expect(denied.info?.code).toBe('SHELL_CALL_LIMIT')

  const upstream = new AbortController()
  const dispatch = { name: 'bash', agent: { session: { id: 'sess-orchestrator' } }, signal: upstream.signal }
  const hung = fake.emit('tools/execute', dispatch, async () => await new Promise((resolve) => {
    dispatch.signal.addEventListener('abort', () => { resolve({ isError: false }) })
  })) as [Promise<{ isError: boolean; error?: { info?: { code?: string } } }>]
  const result = await hung[0]
  expect(result.isError).toBe(true)
  expect(result.error?.info?.code).toBe('SHELL_TIMED_OUT')
  expect(dispatch.signal).toBe(upstream.signal)
  await core.shutdown()
})
