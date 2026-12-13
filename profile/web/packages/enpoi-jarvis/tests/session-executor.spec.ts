/**
 * The harness adapter: a job prompt reaches the long-lived orchestrator, its
 * session events become accepted/activity/usage/result, approvals and questions
 * go to the hub (local answers still win), and cancel stops the turn plus its
 * sub-agents.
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

async function harness(route = 'test/provider-model', budgeted = false) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-exec-'))
  roots.push(root)
  const calls: { create: unknown[]; prompts: unknown[]; cancels: unknown[]; models: unknown[] } = { create: [], prompts: [], cancels: [], models: [] }
  const controller = {
    create: async (request: unknown) => { calls.create.push(request); return { sessionId: 'sess-orchestrator' } },
    prompt: async (request: unknown) => { calls.prompts.push(request); return { accepted: true as const } },
    cancel: (request: unknown) => { calls.cancels.push(request); return { accepted: true as const } },
    selectModel: async (request: unknown) => { calls.models.push(request); return {} },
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
  const fake = fakeContext(budgeted
    ? { sessionController: controller, agents: { get: () => ({ session: { id: 'sess-orchestrator' } }) }, sessionBudgets }
    : { sessionController: controller, agents: { get: () => undefined } })
  const state = new StateStore(join(root, 'state.json'))
  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new SessionExecutor(fake.ctx as never, {
    cwd: root, presetId: 'jarvis', route: () => route, stateOf: jobId => state.job(jobId),
    limitsFor: () => ({ tokens: 0, wallMs: 0, toolCalls: 0 }),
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

it('attaches the harness session budget and reports a budget terminal', async () => {
  const { core, fake, events, budgets } = await harness('test/model', true)
  await core.handle({ type: 'job.submit', protocolVersion: '1', requestId: 'r1', jobId: 'job-b', fence: 0, goal: 'budgeted' })
  expect(budgets).toHaveLength(1)
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '[JARVIS-JOB job-b 0]\nbudgeted' }] } })
  await waitFor(events, event => event.type === 'job.accepted')
  budgets[0]!.terminal = 'budget'
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook' } } } })
  const result = await waitFor(events, event => event.type === 'job.result')
  expect(result).toMatchObject({ status: 'budget' })
  await core.shutdown()
})

it('queues the job marker into the long-lived orchestrator and records the route', async () => {
  const { core, calls } = await harness('provider/model-x')
  await core.handle({ type: 'job.submit', protocolVersion: '1', requestId: 'r1', jobId: 'job-1', fence: 0, goal: 'Do the thing' })
  expect(calls.create).toHaveLength(1)
  expect(calls.models).toContainEqual({ sessionId: 'sess-orchestrator', provider: 'provider', model: 'model-x', persistDefault: false })
  expect(calls.prompts[0]).toMatchObject({ sessionId: 'sess-orchestrator', mode: 'queue' })
  const text = (calls.prompts[0] as { content: { text: string }[] }).content[0]!.text
  expect(text).toContain('[JARVIS-JOB job-1 0]')
  expect(text).toContain('Do the thing')
  await core.shutdown()
})

it('turns session events into accepted, activity, usage and a result', async () => {
  const { core, fake, events } = await harness()
  await core.handle({ type: 'job.submit', protocolVersion: '1', requestId: 'r1', jobId: 'job-events', fence: 0, goal: 'work' })
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '[JARVIS-JOB job-events 0]\nwork' }] } })
  expect((await waitFor(events, event => event.type === 'job.accepted')).type).toBe('job.accepted')
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'tool/call', seq: 2, time: 2, data: { turn: 1, step: 1, callId: 'c1', name: 'calendar_agenda', arguments: '{}' } })
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'assistant/message', seq: 3, time: 3, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Six events added.' }] }, stream: [], usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 } } })
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'turn/end', seq: 4, time: 4, data: { turn: 1, reason: { kind: 'completed' } } })
  const result = await waitFor(events, event => event.type === 'job.result')
  expect(result).toMatchObject({ status: 'done', summary: 'Six events added.', usage: { tokens: 18 } })
  expect(events.some(event => event.type === 'job.activity' && event.kind === 'tool')).toBe(true)
  await core.shutdown()
})

it('forwards an approval to the hub and returns allowed-once', async () => {
  const { core, fake, events } = await harness()
  await core.handle({ type: 'job.submit', protocolVersion: '1', requestId: 'r1', jobId: 'job-ask', fence: 0, goal: 'ask' })
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '[JARVIS-JOB job-ask 0]\nask' }] } })
  const [pending] = fake.emit('approval/request', {
    agent: { session: { id: 'sess-orchestrator' } }, toolName: 'calendar_write', reason: 'Create six events', callId: 'c1',
  }, () => new Promise<string>(() => {})) as [Promise<string>]
  const open = await waitFor(events, event => event.type === 'ask.open')
  if (open.type !== 'ask.open') throw new Error('wrong event')
  await core.handle({ type: 'ask.answer', protocolVersion: '1', requestId: 'r2', askId: open.askId, jobId: 'job-ask', fence: 0, answer: 'allow-once', answeredBy: 'fast-agent' })
  expect(await pending).toBe('allowed-once')
  await core.shutdown()
})

it('answers a question through the hub with structured answers', async () => {
  const { core, fake, events } = await harness()
  await core.handle({ type: 'job.submit', protocolVersion: '1', requestId: 'r1', jobId: 'job-q', fence: 0, goal: 'question' })
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '[JARVIS-JOB job-q 0]\nquestion' }] } })
  const [pending] = fake.emit('user-questions/request', {
    agent: { session: { id: 'sess-orchestrator' } },
    questions: [{ id: 'courses', question: 'Which courses?', options: [{ label: 'Analysis 1' }, { label: 'Algorithms' }] }],
  }, () => new Promise(() => {})) as [Promise<{ answers: { id: string; selected: string[] }[] }>]
  const open = await waitFor(events, event => event.type === 'ask.open')
  if (open.type !== 'ask.open') throw new Error('wrong event')
  await core.handle({
    type: 'ask.answer', protocolVersion: '1', requestId: 'r2', askId: open.askId, jobId: 'job-q', fence: 0,
    answer: { answers: [{ id: 'courses', selected: ['Algorithms'] }] }, answeredBy: 'operator',
  })
  expect(await pending).toEqual({ answers: [{ id: 'courses', selected: ['Algorithms'] }] })
  await core.shutdown()
})

it('steers a running job and cancels the turn with stop-all', async () => {
  const { core, fake, calls, events } = await harness()
  await core.handle({ type: 'job.submit', protocolVersion: '1', requestId: 'r1', jobId: 'job-run', fence: 0, goal: 'running' })
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '[JARVIS-JOB job-run 0]\nrunning' }] } })
  await waitFor(events, event => event.type === 'job.accepted')
  await core.handle({ type: 'job.steer', protocolVersion: '1', requestId: 'r2', jobId: 'job-run', fence: 0, text: 'use the primary calendar' })
  expect(calls.prompts.at(-1)).toMatchObject({ mode: 'steer' })
  await core.handle({ type: 'job.cancel', protocolVersion: '1', requestId: 'r3', jobId: 'job-run', fence: 0, reason: 'stop' })
  expect(calls.cancels.at(-1)).toMatchObject({ sessionId: 'sess-orchestrator', intent: 'stop-all' })
  await waitFor(events, event => event.type === 'job.result' && event.status === 'cancelled')
  await core.shutdown()
})

it('maps a sub-agent session back to the parent job', async () => {
  const { core, fake, events } = await harness()
  await core.handle({ type: 'job.submit', protocolVersion: '1', requestId: 'r1', jobId: 'job-child', fence: 0, goal: 'delegate' })
  await fake.emit('session/event', { id: 'sess-orchestrator' }, { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '[JARVIS-JOB job-child 0]\ndelegate' }] } })
  await fake.emit('subagent/start', { id: 'child-1', parentSessionId: 'sess-orchestrator', role: 'organizer' })
  await fake.emit('session/event', { id: 'child-1' }, { type: 'tool/call', seq: 1, time: 1, data: { turn: 1, step: 1, callId: 'c1', name: 'calendar_write', arguments: '{}' } })
  expect(events.some(event => event.type === 'job.activity' && event.kind === 'subagent' && event.jobId === 'job-child')).toBe(true)
  expect(events.some(event => event.type === 'job.activity' && event.kind === 'tool' && event.jobId === 'job-child')).toBe(true)
  await core.shutdown()
})
