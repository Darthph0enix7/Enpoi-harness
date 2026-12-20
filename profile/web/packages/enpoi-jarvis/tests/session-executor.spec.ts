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
import { clearNotesReceipts, notesReceipts } from '../src/notes-injection.ts'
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

async function harness(route = 'test/provider-model', budgeted = false, allowedRoutes: readonly string[] = [], hubRouteOverride = true, options: { services?: Record<string, unknown>; guard?: { shellTimeoutMs: number; maxShellCallsPerJob: number }; resultOutcome?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-exec-'))
  roots.push(root)
  const calls: { create: unknown[]; prompts: unknown[]; cancels: unknown[]; models: unknown[]; queue: unknown[] } = { create: [], prompts: [], cancels: [], models: [], queue: [] }
  const injected: { sessionId: string; message: unknown }[] = []
  const agents = new Map<string, {
    session: { id: string }
    inbox: { nextTurn: { id: string; source: { rpcId: string } }[]; nextStep: { id: string; source: { rpcId: string } }[] }
    inject: (message: unknown) => void
  }>()
  let createdSessions = 0
  const controller = {
    create: async (request: unknown) => {
      calls.create.push(request)
      createdSessions += 1
      const sessionId = `sess-job-${String(createdSessions)}`
      agents.set(sessionId, {
        session: { id: sessionId }, inbox: { nextTurn: [], nextStep: [] },
        inject: (message: unknown) => { injected.push({ sessionId, message }) },
      })
      return { sessionId }
    },
    prompt: async (request: { requestId: string; sessionId: string; mode: string }) => {
      calls.prompts.push(request)
      const agent = agents.get(request.sessionId)
      if (agent === undefined) throw new Error(`no live agent for ${request.sessionId}`)
      const list = request.mode === 'steer' ? agent.inbox.nextStep : agent.inbox.nextTurn
      list.push({ id: `msg-${String(calls.prompts.length)}`, source: { rpcId: request.requestId } })
      return { accepted: true as const }
    },
    cancel: (request: unknown) => { calls.cancels.push(request); return { accepted: true as const } },
    selectModel: async (request: unknown) => { calls.models.push(request); return {} },
    updateQueue: async (request: { sessionId: string; itemId: string }) => {
      calls.queue.push(request)
      const agent = agents.get(request.sessionId)
      if (agent !== undefined) {
        for (const list of [agent.inbox.nextTurn, agent.inbox.nextStep]) {
          const index = list.findIndex(message => message.id === request.itemId)
          if (index >= 0) list.splice(index, 1)
        }
      }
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
  const fake = fakeContext({
    sessionController: controller, agents: { get: (id: string) => agents.get(id) },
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
      resultOutcome: options.resultOutcome === true,
    }),
  })
  executor.bind(core.hooks)
  const events: PluginEvent[] = []
  core.subscribe(event => { events.push(event) })
  await core.start()
  return { fake, state, memory, executor, core, calls, events, budgets, injected, agents }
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
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'budgeted') }] } })
  await waitFor(events, event => event.type === 'job.accepted')
  budgets[0]!.terminal = 'budget'
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook' } } } })
  const result = await waitFor(events, event => event.type === 'job.result')
  expect(result).toMatchObject({ status: 'budget' })
  await core.shutdown()
})

it('creates a fresh jarvis-preset session per job, queues the marker there and records the route', async () => {
  const { core, calls } = await harness('provider/model-x')
  const jobId = jid('1')
  await core.handle({ type: 'job.submit', requestId: rid('q1'), jobId, fence: 1, goal: 'Do the thing', context })
  expect(calls.create).toHaveLength(1)
  expect(calls.models).toContainEqual({ sessionId: 'sess-job-1', provider: 'provider', model: 'model-x', persistDefault: false })
  expect(calls.prompts[0]).toMatchObject({ sessionId: 'sess-job-1', mode: 'queue' })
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
  expect(text).not.toContain('Targets: harness')
  await core.shutdown()
})

it('applies the context.targets ["harness"] prompt rule only when declared (A3)', async () => {
  const { core, calls } = await harness('provider/model-x')
  const jobId = jid('targets')
  await core.handle({
    type: 'job.submit', requestId: rid('tg1'), jobId, fence: 1, goal: 'Edit the harness preset',
    context: { conversationTail: [], targets: ['harness'] },
  })
  const text = (calls.prompts[0] as { content: { text: string }[] }).content[0]!.text
  expect(text).toContain('Targets: harness')
  expect(text).toContain('editing harness source is permitted')
  await core.shutdown()
})

it('builds a provider failure summary from durable attempt failures on turn/end error (D1)', async () => {
  const { core, fake, events, executor } = await harness('provider/model-x')
  const jobId = jid('provider')
  await core.handle({ type: 'job.submit', requestId: rid('pv1'), jobId, fence: 1, goal: 'call the model', context })
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'call the model') }] } })
  await waitFor(events, event => event.type === 'job.accepted')
  await fake.emit('session/event', { id: 'sess-job-1' }, {
    type: 'llm/attempt-failed', seq: 2, time: 2,
    data: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', code: 'TIMEOUT', message: 'empty answer', chain: 'free', link: 0, next: { provider: 'opencode-go', model: 'backup' } },
  })
  await fake.emit('session/event', { id: 'sess-job-1' }, {
    type: 'turn/end', seq: 3, time: 3,
    data: { turn: 1, reason: { kind: 'error', error: { code: 'MODEL_CHAIN_EXHAUSTED', message: 'all route links failed' } } },
  })
  const result = await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId) as Record<string, unknown>
  expect(result).toMatchObject({ status: 'failed', stopReason: expect.stringContaining('provider_unavailable') })
  expect(String(result.summary)).toContain('opencode-go/deepseek-v4.1-flash: TIMEOUT')
  expect(String(result.summary)).toContain('MODEL_CHAIN_EXHAUSTED')
  expect(executor.providerFailure(jobId)?.everyRouteFailed).toBe(true)
  await core.shutdown()
})

it('uses the unified LlmFailure vocabulary and pool summary for provider_unavailable (D1)', async () => {
  const { core, fake, events, executor } = await harness('provider/model-x')
  const jobId = jid('providerpool')
  await core.handle({ type: 'job.submit', requestId: rid('pv2'), jobId, fence: 1, goal: 'call the model', context })
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'call the model') }] } })
  await waitFor(events, event => event.type === 'job.accepted')
  await fake.emit('session/event', { id: 'sess-job-1' }, {
    type: 'llm/attempt-failed', seq: 2, time: 2,
    data: { provider: 'kilo', model: 'free-a', code: 'TIMEOUT', message: 'first token timeout', identity: 'key-a', next: { identity: 'key-b' } },
  })
  await fake.emit('session/event', { id: 'sess-job-1' }, {
    type: 'turn/end', seq: 3, time: 3,
    data: {
      turn: 1,
      reason: {
        kind: 'error',
        error: {
          provider: 'kilo', model: 'free-a', code: 'PROVIDER_POOL_EXHAUSTED', message: 'all pool identities failed',
          pool: {
            category: 'timeout', scope: 'provider',
            attempts: [
              { identity: 'key-a', category: 'timeout', detail: 'first token timeout' },
              { identity: 'key-b', category: 'empty', detail: 'empty response' },
            ],
          },
        },
      },
    },
  })
  const result = await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId) as Record<string, unknown>
  expect(result).toMatchObject({ status: 'failed', stopReason: expect.stringContaining('provider_unavailable') })
  expect(String(result.summary)).toContain('kilo/free-a')
  expect(String(result.summary)).toContain('PROVIDER_POOL_EXHAUSTED')
  expect(String(result.summary)).toContain('pool timeout/provider')
  expect(String(result.summary)).toContain('key-a: timeout (first token timeout)')
  expect(executor.providerFailure(jobId)?.everyRouteFailed).toBe(true)
  await core.shutdown()
})

it('honors an allowed hub-requested route and refuses a disallowed one without fallback', async () => {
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
  const refused = await waitFor(denied.events, event => event.type === 'job.result') as Record<string, unknown>
  expect(refused).toMatchObject({ status: 'failed', stopReason: expect.stringContaining('route refused') })
  expect(String(refused.summary)).toContain('hub/model')
  // The configured/default route was never selected and no prompt was queued.
  expect(denied.calls.models).toHaveLength(0)
  expect(denied.calls.prompts).toHaveLength(0)
  await core.shutdown()
  await denied.core.shutdown()
})

it('refuses a hub route when hubRouteOverride is false instead of selecting the default route', async () => {
  const { core, calls, events } = await harness('config/model', false, [], false)
  const jobId = jid('route3')
  await core.handle({
    type: 'job.submit', requestId: rid('route3'), jobId, fence: 1, goal: 'route', context,
    route: 'hub/model',
  })
  const result = await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId) as Record<string, unknown>
  expect(result).toMatchObject({ status: 'failed', stopReason: expect.stringContaining('route refused') })
  expect(calls.models).toHaveLength(0)
  expect(calls.prompts).toHaveLength(0)
  await core.shutdown()
})

it('allows explicit submit fallback when a requested route is refused', async () => {
  const { core, calls, events, fake } = await harness('config/model', false, ['only/this'], true)
  const jobId = jid('fallback')
  await core.handle({
    type: 'job.submit', requestId: rid('fb1'), jobId, fence: 1, goal: 'route',
    context: { conversationTail: [], allowRouteFallback: true },
    route: 'hub/model',
  })
  expect(calls.models[0]).toMatchObject({ provider: 'config', model: 'model' })
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'route') }] } })
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === jobId)
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'completed' } } })
  const result = await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId) as Record<string, unknown>
  expect(result.status).toBe('done')
  expect(String(result.summary)).toContain('Route note:')
  expect(String(result.summary)).toContain('hub/model')
  await core.shutdown()
})

it('turns session events into accepted, activity, usage and a result with effects', async () => {
  const { core, fake, events } = await harness()
  const jobId = jid('events')
  await core.handle({ type: 'job.submit', requestId: rid('ev1'), jobId, fence: 1, goal: 'work', context })
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'work') }] } })
  expect((await waitFor(events, event => event.type === 'job.accepted')).type).toBe('job.accepted')
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'tool/call', seq: 2, time: 2, data: { turn: 1, step: 1, callId: 'c1', name: 'calendar_agenda', arguments: '{}' } })
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'assistant/message', seq: 3, time: 3, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Six events added.' }] }, stream: [], usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 } } })
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'turn/end', seq: 4, time: 4, data: { turn: 1, reason: { kind: 'completed' } } })
  const result = await waitFor(events, event => event.type === 'job.result')
  expect(result).toMatchObject({ status: 'done', summary: 'Six events added.', usage: { tokens: 18 }, effects: 'none' })
  expect(events.some(event => event.type === 'job.activity' && event.kind === 'tool')).toBe(true)
  await core.shutdown()
})

it('forwards an approval to the hub and returns allowed-once', async () => {
  const { core, fake, events } = await harness()
  const jobId = jid('ask')
  await core.handle({ type: 'job.submit', requestId: rid('ap1'), jobId, fence: 1, goal: 'ask', context })
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'ask') }] } })
  const [pending] = fake.emit('approval/request', {
    agent: { session: { id: 'sess-job-1' } }, toolName: 'calendar_write', reason: 'Create six events', callId: 'c1',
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
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'question') }] } })
  const [pending] = fake.emit('user-questions/request', {
    agent: { session: { id: 'sess-job-1' } },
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
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'running') }] } })
  await waitFor(events, event => event.type === 'job.accepted')
  await core.handle({ type: 'job.steer', requestId: rid('r2'), jobId, fence: 1, text: 'use the primary calendar' })
  expect(calls.prompts.at(-1)).toMatchObject({ mode: 'steer' })
  await core.handle({ type: 'job.cancel', requestId: rid('r3'), jobId, fence: 1, reason: 'stop' })
  expect(calls.cancels.at(-1)).toMatchObject({ sessionId: 'sess-job-1', intent: 'stop-all' })
  await waitFor(events, event => event.type === 'job.result' && event.status === 'cancelled')
  await core.shutdown()
})

it('maps a sub-agent session back to the parent job', async () => {
  const { core, fake, events } = await harness()
  const jobId = jid('child')
  await core.handle({ type: 'job.submit', requestId: rid('c1'), jobId, fence: 1, goal: 'delegate', context })
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'delegate') }] } })
  await fake.emit('subagent/start', { id: 'child-1', parentSessionId: 'sess-job-1', role: 'organizer' })
  await fake.emit('session/event', { id: 'child-1' }, { type: 'tool/call', seq: 1, time: 1, data: { turn: 1, step: 1, callId: 'c1', name: 'calendar_write', arguments: '{}' } })
  expect(events.some(event => event.type === 'job.activity' && event.kind === 'subagent' && event.jobId === jobId)).toBe(true)
  expect(events.some(event => event.type === 'job.activity' && event.kind === 'tool' && event.jobId === jobId)).toBe(true)
  await core.shutdown()
})


it('seeds full-access permission events on the created orchestrator session', async () => {
  const appended: { type: string; data: unknown }[] = []
  const session = { append: (type: string, data: unknown) => { appended.push({ type, data }) } }
  const { core } = await harness('test/model', false, [], true, {
    services: { sessions: { get: (id: string) => id === 'sess-job-1' ? session : undefined } },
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
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'shell') }] } })
  const exec = { name: 'bash', agent: { session: { id: 'sess-job-1' } } }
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
  const dispatch = { name: 'bash', agent: { session: { id: 'sess-job-1' } }, signal: upstream.signal }
  const hung = fake.emit('tools/execute', dispatch, async () => await new Promise((resolve) => {
    dispatch.signal.addEventListener('abort', () => { resolve({ isError: false }) })
  })) as [Promise<{ isError: boolean; error?: { info?: { code?: string } } }>]
  const result = await hung[0]
  expect(result.isError).toBe(true)
  expect(result.error?.info?.code).toBe('SHELL_TIMED_OUT')
  expect(dispatch.signal).toBe(upstream.signal)
  await core.shutdown()
})

it('emits steer.received when the job session admits the steer as a durable user/message', async () => {
  const { core, fake, calls, events } = await harness()
  const jobId = jid('steer')
  await core.handle({ type: 'job.submit', requestId: rid('st1'), jobId, fence: 1, goal: 'steer me', context })
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'steer me') }] } })
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === jobId)
  await core.handle({ type: 'job.steer', requestId: rid('st2'), jobId, fence: 1, text: 'use the primary calendar' })
  const steerPrompt = calls.prompts.at(-1) as { requestId: string; sessionId: string; mode: string }
  expect(steerPrompt).toMatchObject({ sessionId: 'sess-job-1', mode: 'steer' })
  // The steer is only confirmed once the durable user/message with its rpcId appears.
  expect(events.some(event => event.type === 'job.activity' && event.kind === 'steer.received')).toBe(false)
  await fake.emit('session/event', { id: 'sess-job-1' }, {
    type: 'user/message', seq: 2, time: 2,
    data: { content: [{ type: 'text', text: 'use the primary calendar' }], source: { kind: 'user', rpcId: steerPrompt.requestId } },
  })
  const received = await waitFor(events, event => event.type === 'job.activity' && event.kind === 'steer.received')
  expect(received).toMatchObject({ jobId, fence: 1, kind: 'steer.received', sessionId: 'sess-job-1', requestId: steerPrompt.requestId })
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'assistant/message', seq: 3, time: 3, data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Steered and finished.' }] }, stream: [] } })
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'turn/end', seq: 4, time: 4, data: { turn: 1, reason: { kind: 'completed' } } })
  const result = await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId)
  expect(result).toMatchObject({ status: 'done' })
  expect((received as { seq: number }).seq).toBeLessThan((result as { seq: number }).seq)
  await core.shutdown()
})

it('ignores a job marker emitted on a different job session (no cross-talk)', async () => {
  const { core, fake, events } = await harness()
  const one = jid('xt-a'), two = jid('xt-b')
  await core.handle({ type: 'job.submit', requestId: rid('x1'), jobId: one, fence: 1, goal: 'one', context })
  await core.handle({ type: 'job.submit', requestId: rid('x2'), jobId: two, fence: 1, goal: 'two', context })
  await new Promise(resolve => setTimeout(resolve, 20))
  // Job one's marker arriving on job two's session must not start either job.
  await fake.emit('session/event', { id: 'sess-job-2' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(one, 'one') }] } })
  expect(events.some(event => event.type === 'job.accepted' && event.jobId === one)).toBe(false)
  await fake.emit('session/event', { id: 'sess-job-2' }, { type: 'user/message', seq: 2, time: 2, data: { content: [{ type: 'text', text: marker(two, 'two') }] } })
  expect((await waitFor(events, event => event.type === 'job.accepted' && event.jobId === two)).type).toBe('job.accepted')
  expect(events.some(event => event.type === 'job.accepted' && event.jobId === one)).toBe(false)
  await core.shutdown()
})

it('inspects a job session from sessionQuery evidence with shape-only argument summaries', async () => {
  const sessionEvents = [
    { type: 'user/message', seq: 1, time: 900, data: { content: [{ type: 'text', text: 'start' }] } },
    { type: 'assistant/message', seq: 2, time: 950, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Working on it.' }] } } },
    { type: 'tool/call', seq: 3, time: 1000, data: { turn: 1, step: 1, callId: 'c1', name: 'mcp__jarvis-hub__calendar_event_upsert', arguments: JSON.stringify({ event: { title: 'SECRET_TITLE_VALUE' }, calendarId: 'secret-calendar-id', token: 'SUPER_SECRET_TOKEN' }) } },
    { type: 'tool/result', seq: 4, time: 1050, data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', isError: false } } },
    { type: 'tool/call', seq: 5, time: 1100, data: { turn: 1, step: 2, callId: 'c2', name: 'bash', arguments: JSON.stringify({ command: 'cat /etc/shadow', cwd: '/home/operator/private' }) } },
  ]
  const observed: string[] = []
  const services = {
    sessionQuery: { observeSession: async (id: string) => ({ events: sessionEvents, dispose: () => { observed.push(id) } }) },
    subagents: { listDescendants: async () => [{ id: 'child-1', label: 'errand' }] },
  }
  const { core, fake, events } = await harness('test/model', false, [], true, { services })
  const jobId = jid('inspectse')
  await core.handle({ type: 'job.submit', requestId: rid('is1'), jobId, fence: 1, goal: 'inspect', context })
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'inspect') }] } })
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === jobId)
  const inspection = await core.handle({ type: 'job.inspect', requestId: rid('is2'), jobId, fence: 1, depth: 10 }) as {
    type: string; state: string; currentStep: string | null; lastAssistantText: string | null
    recentTools: { name: string; summary: string; status: string; durationMs: number }[]
    subagents: { role: string; state: string; task: string }[]
    usage: { tokens: number; toolCalls: number }; lastError: string | null
  }
  expect(inspection).toMatchObject({
    type: 'job.inspection', jobId, fence: 1, state: 'running',
    currentStep: 'calling bash', lastAssistantText: 'Working on it.',
    usage: { toolCalls: 2 }, lastError: null,
  })
  expect(inspection.recentTools).toHaveLength(2)
  expect(inspection.recentTools[0]).toMatchObject({ name: 'mcp__jarvis-hub__calendar_event_upsert', status: 'ok', durationMs: 50 })
  expect(inspection.recentTools[0]!.summary).toContain('event')
  expect(inspection.recentTools[0]!.summary).toContain('calendarId')
  expect(inspection.recentTools[1]).toMatchObject({ name: 'bash', status: 'running', durationMs: 0 })
  const serialized = JSON.stringify(inspection)
  for (const secret of ['SECRET_TITLE_VALUE', 'secret-calendar-id', 'SUPER_SECRET_TOKEN', 'cat /etc/shadow', '/home/operator/private']) {
    expect(serialized).not.toContain(secret)
  }
  expect(inspection.subagents.some(row => row.role === 'errand' && row.state === 'ended')).toBe(true)
  expect(observed).toContain('sess-job-1')
  await expect(core.handle({ type: 'job.inspect', requestId: rid('is3'), jobId, fence: 2 })).rejects.toMatchObject({ code: 'protocol/stale-fence' })
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'turn/end', seq: 6, time: 1300, data: { turn: 1, reason: { kind: 'completed' } } })
  await new Promise(resolve => setTimeout(resolve, 10))
  const finished = await core.handle({ type: 'job.inspect', requestId: rid('is4'), jobId, fence: 1 }) as { state: string; currentStep: string | null }
  expect(finished).toMatchObject({ state: 'done', currentStep: null })
  await core.shutdown()
})

it('refuses job.question with a clear unsupported error', async () => {
  const { core } = await harness()
  const jobId = jid('q109')
  await core.handle({ type: 'job.submit', requestId: rid('q109a'), jobId, fence: 1, goal: 'question target', context })
  await expect(core.handle({ type: 'job.question', requestId: rid('q109b'), jobId, fence: 1, question: 'How far?' })).rejects.toMatchObject({ code: 'job/unsupported' })
  await core.shutdown()
})

it('resolves a per-job chain id to its first ready member and carries the chain id for failover', async () => {
  const services = {
    modelChains: {
      declared: (id: string) => id === 'free',
      resolveWhenReady: async () => ({
        id: 'free',
        links: [
          { provider: 'stale', model: 'gone' },
          { provider: 'kilo', model: 'free-a' },
        ],
      }),
    },
    catalogRules: {
      catalogue: () => [{ provider: 'stale', id: 'gone', deprecated: true }, { provider: 'kilo', id: 'free-a' }],
      decide: (p: string, m: string) => p === 'stale' && m === 'gone' ? { deprecated: true } : p === 'kilo' && m === 'free-a' ? {} : undefined,
    },
  }
  const { core, calls } = await harness('config/model', false, [], true, { services })
  const jobId = jid('chain')
  await core.handle({ type: 'job.submit', requestId: rid('ch1'), jobId, fence: 1, goal: 'run on chain', context, route: 'free' })
  expect(calls.models[0]).toMatchObject({ sessionId: 'sess-job-1', provider: 'kilo', model: 'free-a', chain: 'free', persistDefault: false })
  await core.shutdown()
})

it('refuses the job with a structured reason when a requested route is unavailable', async () => {
  const { core, calls, events } = await harness('config/model', false, ['only/this'], true, {
    services: { diagnostics: { report: () => {} } },
  })
  const jobId = jid('refuse')
  await core.handle({ type: 'job.submit', requestId: rid('rf1'), jobId, fence: 1, goal: 'run', context, route: 'unknown/route' })
  // No configured/default model selection and no prompt/model request occurs.
  expect(calls.models).toHaveLength(0)
  expect(calls.prompts).toHaveLength(0)
  const activity = events.find(event => event.type === 'job.activity' && event.kind === 'route.refused')
  expect(activity).toMatchObject({ kind: 'route.refused' })
  expect(String((activity as { label?: string }).label)).toContain('unknown/route')
  const result = await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId) as Record<string, unknown>
  expect(result).toMatchObject({ status: 'failed' })
  expect(String(result.stopReason)).toContain('route refused')
  expect(String(result.stopReason)).toContain('route refused')
  expect(String(result.summary)).toContain('Route note:')
  expect(String(result.summary)).toContain('unknown/route')
  expect(events.some(event => event.type === 'job.accepted' && event.jobId === jobId)).toBe(false)
  await core.shutdown()
})

it('queries known-context notes_for before the first prompt and injects the preflight notes', async () => {
  clearNotesReceipts()
  const order: string[] = []
  const noteCalls: { args: Record<string, unknown>; sessionId?: string }[] = []
  const tools = {
    get: (name: string) => name !== 'mcp__jarvis-hub__notes_for' ? undefined : {
      execute: async (args: Record<string, unknown>, execution: { agent?: { session?: { id?: string } } }) => {
        order.push('notes')
        noteCalls.push({ args, ...execution.agent?.session?.id === undefined ? {} : { sessionId: execution.agent.session.id } })
        return { structuredContent: { notes: [{ id: 'pre1', version: '1', title: 'Portal', item: 'PREFLIGHT_NOTE archive tab before filter.' }] } }
      },
    },
  }
  const { core, calls, events, injected, fake } = await harness('config/model', false, [], true, {
    services: { tools },
  })
  const jobId = jid('preflight')
  await core.handle({
    type: 'job.submit', requestId: rid('pf1'), jobId, fence: 1,
    goal: 'Read https://goal.example/start and inspect /tmp/demo/file.txt',
    context: {
      conversationTail: [], devices: ['macbook: Adam'], targets: ['harness'],
      knowledge: 'Known portal https://portal.example/archive',
      workspace: '/tmp/demo', automation: 'automation:daily', project: 'proj-portal',
    } as never,
  })
  const deadline = Date.now() + 1000
  while (injected.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  expect(noteCalls).toHaveLength(1)
  expect(noteCalls[0]!.args).toMatchObject({ tool: 'job.preflight', jobId })
  expect(noteCalls[0]!.sessionId).toBe('sess-job-1')
  const sent = noteCalls[0]!.args.context as { kind: string; value: string }[]
  expect(sent).toContainEqual({ kind: 'url', value: 'https://portal.example/archive' })
  expect(sent).toContainEqual({ kind: 'url', value: 'https://goal.example/start' })
  expect(sent).toContainEqual({ kind: 'domain', value: 'portal.example' })
  expect(sent).toContainEqual({ kind: 'path', value: '/tmp/demo/file.txt' })
  expect(sent).toContainEqual({ kind: 'device', value: 'macbook: Adam' })
  expect(sent).toContainEqual({ kind: 'target', value: 'harness' })
  expect(sent).toContainEqual({ kind: 'workspace', value: '/tmp/demo' })
  expect(sent).toContainEqual({ kind: 'automation', value: 'automation:daily' })
  expect(sent).toContainEqual({ kind: 'project', value: 'proj-portal' })
  // Notes were injected before the job prompt was queued.
  expect(injected).toHaveLength(1)
  expect(injected[0]!.sessionId).toBe('sess-job-1')
  const message = injected[0]!.message as { source?: { kind?: string }; content?: { text?: string }[] }
  expect(message.source).toMatchObject({ kind: 'enpoi-jarvis-notes' })
  expect(message.content?.[0]?.text).toContain('PREFLIGHT_NOTE archive tab before filter.')
  expect(calls.prompts.length).toBe(1)
  const receipt = notesReceipts('sess-job-1')[0]
  expect(receipt).toMatchObject({ tool: 'job.preflight', supported: true, matched: 1, delivered: 1, trimmed: 0 })
  expect(receipt?.context).toContainEqual({ kind: 'url', value: 'https://goal.example/start', source: 'job-goal' })
  expect(receipt?.context).toContainEqual({ kind: 'device', value: 'macbook: Adam', source: 'job-context' })
  // Finish the job cleanly.
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'x') }] } })
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'completed' } } })
  await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId)
  await core.shutdown()
})

it('falls through to the session default and reports a diagnostics row when the configured route is stale', async () => {
  const reports: { kind?: string; message?: string }[] = []
  const services = {
    llm: {
      resolveModelInfo: async (provider: string) => {
        if (provider === 'stale') throw new Error('model is not registered')
        return {}
      },
    },
    diagnostics: { report: (request: { kind?: string; message?: string }) => { reports.push(request) } },
  }
  const { core, calls } = await harness('stale/route', false, [], true, { services })
  const jobId = jid('stale')
  await core.handle({ type: 'job.submit', requestId: rid('st1'), jobId, fence: 1, goal: 'run', context })
  expect(calls.models).toHaveLength(0)
  expect(reports.some(row => row.kind === 'model-routes/stale-route' && String(row.message).includes('stale/route'))).toBe(true)
  await core.shutdown()
})


it('reports machine-readable outcome refused/route_unavailable behind resultOutcome (lane w120)', async () => {
  const { core, events } = await harness('config/model', false, ['only/this'], true, { resultOutcome: true })
  const jobId = jid('refuseout')
  await core.handle({ type: 'job.submit', requestId: rid('ro1'), jobId, fence: 1, goal: 'run', context, route: 'unknown/route' })
  const result = await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId) as Record<string, unknown>
  expect(result).toMatchObject({ status: 'failed', outcome: 'refused', reason: 'route_unavailable' })
  await core.shutdown()
})

it('forwards typed job context fields into the brief and honors context.routeFallback (lane w120)', async () => {
  const { core, calls, events, fake } = await harness('config/model', false, ['only/this'], true)
  const jobId = jid('ctxfwd')
  await core.handle({
    type: 'job.submit', requestId: rid('cf1'), jobId, fence: 1, goal: 'review portal',
    context: {
      conversationTail: [], urls: ['https://portal.example/archive'], paths: ['/tmp/portal-demo/file.txt'],
      project: 'proj-portal', automation: 'automation:daily', workspace: '/tmp/portal-demo', routeFallback: true,
    },
  })
  expect(calls.models[0]).toMatchObject({ provider: 'config', model: 'model' })
  const prompt = calls.prompts[0] as { content?: { text?: string }[] } | undefined
  const text = prompt?.content?.[0]?.text ?? ''
  expect(text).toContain('https://portal.example/archive')
  expect(text).toContain('/tmp/portal-demo/file.txt')
  expect(text).toContain('Project: proj-portal')
  expect(text).toContain('Automation: automation:daily')
  expect(text).toContain('Workspace: /tmp/portal-demo')
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: marker(jobId, 'review portal') }] } })
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === jobId)
  await fake.emit('session/event', { id: 'sess-job-1' }, { type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'completed' } } })
  await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId)
  await core.shutdown()
})
