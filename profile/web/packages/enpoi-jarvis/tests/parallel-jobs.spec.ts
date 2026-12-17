/**
 * Parallel jobs acceptance (doc 107): concurrency cap + serialKey, serial
 * behaviour at maxConcurrent 1, cancelling one job leaves the other, restart
 * reconciliation of two parallel jobs without cross-talk, and shared memory
 * across job sessions.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { WorkerCore, type Executor, type ExecutorHooks, type ExecutorStatus, type JobInspectionEvidence } from '../src/core.ts'
import { JarvisMemory } from '../src/memory.ts'
import type { PluginEvent } from '../src/protocol/types.ts'
import { StateStore, type StoredJob } from '../src/state.ts'
import { jid, rid } from './ids.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const context = { conversationTail: [] as string[] }

/** Executor that records starts and waits for the test to finish each job. */
class ControlledExecutor implements Executor {
  hooks: ExecutorHooks | undefined
  readonly started: StoredJob[] = []
  readonly steers: { jobId: string; text: string }[] = []
  readonly cancels: { jobId: string; reason: string }[] = []
  evidence = new Map<string, JobInspectionEvidence>()

  async start(job: StoredJob): Promise<void> {
    this.started.push(job)
    this.hooks?.started(job.jobId, `sess-${job.jobId}`)
  }
  async steer(job: StoredJob, text: string): Promise<void> { this.steers.push({ jobId: job.jobId, text }) }
  async cancel(job: StoredJob, reason: string): Promise<void> { this.cancels.push({ jobId: job.jobId, reason }) }
  status(): ExecutorStatus {
    const running = this.started.filter(job => !['done', 'failed', 'cancelled', 'budget', 'interrupted'].includes(job.state))
    return {
      sessionId: running[0] === undefined ? null : `sess-${running[0].jobId}`,
      state: running.length === 0 ? 'idle' : 'running',
      activeSubagents: 0,
    }
  }
  async dispose(): Promise<void> {}
  async inspect(job: StoredJob, depth: number): Promise<JobInspectionEvidence | undefined> {
    const evidence = this.evidence.get(job.jobId)
    if (evidence === undefined) return undefined
    return {
      ...evidence,
      recentTools: evidence.recentTools.slice(-depth),
      subagents: evidence.subagents.slice(0, depth),
    }
  }
}

function settings(overrides: { maxConcurrent?: number; resumeAfterRestart?: boolean } = {}) {
  return {
    defaultTokens: 0, defaultWallMs: 0, defaultToolCalls: 0, maxTokens: 0, maxWallMs: 0, maxToolCalls: 0,
    askTimeoutMs: 500, debug: true, orchestratorRoute: 'test/model', subagentsRoute: 'inherit',
    resumeAfterRestart: overrides.resumeAfterRestart ?? false,
    maxConcurrent: overrides.maxConcurrent ?? 3,
  }
}

function makeCore(options: { maxConcurrent?: number; resumeAfterRestart?: boolean; state?: StateStore; memory?: JarvisMemory } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-parallel-'))
  roots.push(root)
  const state = options.state ?? new StateStore(join(root, 'state.json'))
  const memory = options.memory ?? new JarvisMemory(join(root, 'memory.db'))
  const executor = new ControlledExecutor()
  const core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0',
    settings: () => settings({ maxConcurrent: options.maxConcurrent, resumeAfterRestart: options.resumeAfterRestart }),
  })
  executor.hooks = core.hooks
  const events: PluginEvent[] = []
  core.subscribe(event => { events.push(event) })
  return { root, state, memory, executor, core, events }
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

it('runs two parallel jobs at once, queues same-serialKey jobs, and lists every running job with its sessionId', async () => {
  const { core, executor, events } = makeCore()
  await core.start()
  const a = jid('par-a'), b = jid('par-b'), c = jid('par-c')
  await core.handle({ type: 'job.submit', requestId: rid('pa1'), jobId: a, fence: 1, goal: 'a', context: { conversationTail: [], serialKey: 'calendar' } })
  await core.handle({ type: 'job.submit', requestId: rid('pa2'), jobId: b, fence: 1, goal: 'b', context })
  await core.handle({ type: 'job.submit', requestId: rid('pa3'), jobId: c, fence: 1, goal: 'c', context: { conversationTail: [], serialKey: 'calendar' } })
  expect(executor.started.map(job => job.jobId)).toEqual([a, b])
  expect(core.status().queued.map(row => row.jobId)).toEqual([c])
  const running = core.status().running
  expect(running.map(row => row.jobId)).toEqual([a, b])
  expect(running.map(row => row.sessionId)).toEqual([`sess-${a}`, `sess-${b}`])
  // A's steer lands on its own job; finishing A frees the serial key for C.
  await core.handle({ type: 'job.steer', requestId: rid('pa4'), jobId: a, fence: 1, text: 'hurry' })
  expect(executor.steers).toEqual([{ jobId: a, text: 'hurry' }])
  executor.hooks?.turnEnd(a, 'done', 'A done.')
  await waitFor(events, event => event.type === 'job.result' && event.jobId === a)
  expect(executor.started.map(job => job.jobId)).toEqual([a, b, c])
  await core.shutdown()
})

it('keeps the old serial behaviour with maxConcurrent: 1', async () => {
  const { core, executor, events } = makeCore({ maxConcurrent: 1 })
  await core.start()
  const a = jid('one-a'), b = jid('one-b')
  await core.handle({ type: 'job.submit', requestId: rid('o1'), jobId: a, fence: 1, goal: 'a', context })
  await core.handle({ type: 'job.submit', requestId: rid('o2'), jobId: b, fence: 1, goal: 'b', context })
  expect(executor.started.map(job => job.jobId)).toEqual([a])
  expect(core.status().queued.map(row => row.jobId)).toEqual([b])
  executor.hooks?.turnEnd(a, 'done', 'A done.')
  await waitFor(events, event => event.type === 'job.result' && event.jobId === a)
  expect(executor.started.map(job => job.jobId)).toEqual([a, b])
  await core.shutdown()
})

it('cancelling one parallel job leaves the other running and finishing normally', async () => {
  const { core, executor, events } = makeCore()
  await core.start()
  const a = jid('cancel-a'), b = jid('cancel-b')
  await core.handle({ type: 'job.submit', requestId: rid('c1'), jobId: a, fence: 1, goal: 'slow a', context })
  await core.handle({ type: 'job.submit', requestId: rid('c2'), jobId: b, fence: 1, goal: 'slow b', context })
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === a)
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === b)
  await core.handle({ type: 'job.cancel', requestId: rid('c3'), jobId: a, fence: 1, reason: 'withdrawn' })
  expect(executor.cancels.map(row => row.jobId)).toEqual([a])
  await waitFor(events, event => event.type === 'job.result' && event.jobId === a && event.status === 'cancelled')
  expect(events.some(event => event.type === 'job.result' && event.jobId === b)).toBe(false)
  executor.hooks?.turnEnd(b, 'done', 'B finished.')
  await waitFor(events, event => event.type === 'job.result' && event.jobId === b && event.status === 'done')
  await core.shutdown()
})

it('reconciles two parallel jobs across a restart: both interrupted, queued survive, no cross-talk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-parallel-restart-'))
  roots.push(root)
  const state = new StateStore(join(root, 'state.json'))
  const a = jid('rs-a'), b = jid('rs-b'), c = jid('rs-c')
  state.putJob({ jobId: a, fence: 2, state: 'running', goal: 'a', acceptedAt: 1, startedAt: 2, sessionId: 'sess-a', usage: 10 })
  state.putJob({ jobId: b, fence: 3, state: 'running', goal: 'b', acceptedAt: 1, startedAt: 2, sessionId: 'sess-b', usage: 20 })
  state.putJob({ jobId: c, fence: 1, state: 'queued', goal: 'c', acceptedAt: 3, usage: 0 })
  await state.save()
  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new ControlledExecutor()
  const core = new WorkerCore({ state, memory, executor, pluginVersion: '0.1.0', settings: () => settings() })
  executor.hooks = core.hooks
  const events: PluginEvent[] = []
  core.subscribe(event => { events.push(event) })
  await core.start()
  const results = events.filter(event => event.type === 'job.result')
  expect(results).toHaveLength(2)
  expect(results.find(event => event.jobId === a)).toMatchObject({ status: 'interrupted', fence: 2, effects: 'unknown' })
  expect(results.find(event => event.jobId === b)).toMatchObject({ status: 'interrupted', fence: 3, effects: 'unknown' })
  expect(executor.started.map(job => job.jobId)).toEqual([c])
  expect(state.job(a)?.state).toBe('interrupted')
  expect(state.job(b)?.state).toBe('interrupted')
  await core.shutdown()
})

it('re-queues both parallel jobs on restart when resume.afterRestart is enabled', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-parallel-resume-'))
  roots.push(root)
  const state = new StateStore(join(root, 'state.json'))
  const a = jid('rr-a'), b = jid('rr-b')
  state.putJob({ jobId: a, fence: 1, state: 'running', goal: 'a', acceptedAt: 1, startedAt: 2, sessionId: 'old-a', usage: 0 })
  state.putJob({ jobId: b, fence: 1, state: 'waiting', goal: 'b', acceptedAt: 1, startedAt: 2, sessionId: 'old-b', usage: 0 })
  await state.save()
  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new ControlledExecutor()
  const core = new WorkerCore({ state, memory, executor, pluginVersion: '0.1.0', settings: () => settings({ resumeAfterRestart: true }) })
  executor.hooks = core.hooks
  const events: PluginEvent[] = []
  core.subscribe(event => { events.push(event) })
  await core.start()
  expect(executor.started.map(job => job.jobId).sort()).toEqual([a, b].sort())
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === a)
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === b)
  expect(state.job(a)?.sessionId).toBe(`sess-${a}`)
  expect(state.job(b)?.sessionId).toBe(`sess-${b}`)
  expect(state.job(a)?.sessionId).not.toBe(state.job(b)?.sessionId)
  await core.shutdown()
})

it('answers job.inspect with evidence, finished state and a stale-fence refusal', async () => {
  const { core, executor, events } = makeCore()
  await core.start()
  const jobId = jid('inspect')
  await core.handle({ type: 'job.submit', requestId: rid('i1'), jobId, fence: 2, goal: 'inspect me', context })
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === jobId)
  executor.evidence.set(jobId, {
    currentStep: 'calling calendar_event_upsert',
    lastAssistantText: 'Adding events.',
    recentTools: [
      { name: 'unical_events', summary: '{courseIds:[3 items]}', status: 'ok', durationMs: 12 },
      { name: 'calendar_event_upsert', summary: '{event:{…}}', status: 'running', durationMs: 0 },
    ],
    subagents: [{ role: 'errand', state: 'running', task: 'Check rooms' }],
    toolCalls: 2,
    lastError: null,
  })
  const first = await core.handle({ type: 'job.inspect', requestId: rid('i2'), jobId, fence: 2, depth: 1 })
  expect(first).toMatchObject({
    type: 'job.inspection', jobId, fence: 2, state: 'running',
    currentStep: 'calling calendar_event_upsert', lastAssistantText: 'Adding events.',
    usage: { toolCalls: 2 }, lastError: null,
  })
  expect((first as { recentTools: unknown[] }).recentTools).toHaveLength(1)
  expect((first as { subagents: unknown[] }).subagents).toHaveLength(1)
  await expect(core.handle({ type: 'job.inspect', requestId: rid('i3'), jobId, fence: 1 })).rejects.toMatchObject({ code: 'protocol/stale-fence' })
  await expect(core.handle({ type: 'job.inspect', requestId: rid('i4'), jobId: jid('missing'), fence: 1 })).rejects.toMatchObject({ code: 'job/not-found' })
  executor.hooks?.turnEnd(jobId, 'done', 'Final answer.', 'Final answer.')
  await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId)
  const finished = await core.handle({ type: 'job.inspect', requestId: rid('i5'), jobId, fence: 2 }) as { state: string; elapsedMs: number }
  expect(finished).toMatchObject({ type: 'job.inspection', state: 'done' })
  expect(finished.elapsedMs).toBeGreaterThanOrEqual(0)
  await core.shutdown()
})

it('shares Jarvis memory across job sessions started one after another', async () => {
  const { core, executor, memory, events } = makeCore()
  await core.start()
  const a = jid('mem-a'), b = jid('mem-b')
  await core.handle({ type: 'job.submit', requestId: rid('m1'), jobId: a, fence: 1, goal: 'save a fact', context })
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === a)
  await core.handle({ type: 'memory.add', requestId: rid('m2'), fact: { text: 'Job A learned the primary calendar id.', subject: 'calendar' }, reason: 'job a' })
  executor.hooks?.turnEnd(a, 'done', 'Saved.')
  await waitFor(events, event => event.type === 'job.result' && event.jobId === a)
  await core.handle({ type: 'job.submit', requestId: rid('m3'), jobId: b, fence: 1, goal: 'recall', context })
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === b)
  expect(memory.search('primary calendar').map(row => row.fact)).toEqual(['Job A learned the primary calendar id.'])
  await core.shutdown()
})
