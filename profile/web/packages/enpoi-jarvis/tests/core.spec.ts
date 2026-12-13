/**
 * Core semantics without a harness: fences, idempotent request replay,
 * restart reconciliation, asks, budgets and the memory authority.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { WorkerCore, requestHash } from '../src/core.ts'
import { factContentHash, JarvisMemory } from '../src/memory.ts'
import type { PluginEvent } from '../src/protocol/types.ts'
import { StateStore } from '../src/state.ts'
import { FakeExecutor } from './fake-executor.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function settings(overrides: Partial<{ tokens: number; wallMs: number; toolCalls: number; maxTokens: number; askTimeoutMs: number }> = {}) {
  return {
    defaultTokens: overrides.tokens ?? 0,
    defaultWallMs: 0,
    defaultToolCalls: 0,
    maxTokens: overrides.maxTokens ?? 0,
    maxWallMs: 0,
    maxToolCalls: 0,
    askTimeoutMs: overrides.askTimeoutMs ?? 500,
    debug: true,
    orchestratorRoute: 'test/model',
    subagentsRoute: 'inherit',
  }
}

function makeCore(options: { memory?: JarvisMemory; state?: StateStore; settings?: ReturnType<typeof settings> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-core-'))
  roots.push(root)
  const state = options.state ?? new StateStore(join(root, 'state.json'))
  const memory = options.memory ?? new JarvisMemory(join(root, 'memory.db'))
  const executor = new FakeExecutor()
  const core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0', settings: () => options.settings ?? settings(),
  })
  executor.hooks = core.hooks
  const events: PluginEvent[] = []
  core.subscribe(event => { events.push(event) })
  return { root, state, memory, executor, core, events }
}

const waitFor = async (events: PluginEvent[], predicate: (event: PluginEvent) => boolean, timeout = 3000): Promise<PluginEvent> => {
  const deadline = Date.now() + timeout
  for (;;) {
    const found = events.find(predicate)
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error(`timed out; saw ${events.map(event => event.type).join(',')}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

it('accepts a job durably and replays an identical request', async () => {
  const { core, state } = makeCore()
  await core.start()
  const request = { type: 'job.submit' as const, protocolVersion: '1' as const, requestId: 'r1', jobId: 'job-a', fence: 0, goal: 'hello' }
  expect(await core.handle(request)).toMatchObject({ accepted: true, jobId: 'job-a' })
  expect(['queued', 'running']).toContain(state.job('job-a')?.state)
  const first = await core.handle(request)
  expect(await core.handle(request)).toEqual(first)
  await expect(core.handle({ ...request, goal: 'other' })).rejects.toMatchObject({ code: 'protocol/request-conflict' })
  await core.shutdown()
  expect(requestHash(request)).toBe(requestHash({ ...request }))
})

it('rejects a stale fence and supersedes a running job with a higher one', async () => {
  const { core, executor, events } = makeCore()
  await core.start()
  await core.handle({ type: 'job.submit', protocolVersion: '1', requestId: 'r1', jobId: 'job-a', fence: 2, goal: 'slow work' })
  await waitFor(events, event => event.type === 'job.accepted')
  await expect(core.handle({ type: 'job.cancel', protocolVersion: '1', requestId: 'r2', jobId: 'job-a', fence: 1 })).rejects.toMatchObject({ code: 'protocol/stale-fence' })
  await core.handle({ type: 'job.submit', protocolVersion: '1', requestId: 'r3', jobId: 'job-a', fence: 3, goal: 'slow work again' })
  await waitFor(events, event => event.type === 'job.result' && event.status === 'interrupted')
  expect(executor.cancels.some(row => row.jobId === 'job-a')).toBe(true)
  await core.shutdown()
})

it('keeps accepted-unstarted jobs across a restart and interrupts running ones', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-restart-'))
  roots.push(root)
  const state = new StateStore(join(root, 'state.json'))
  state.putJob({ jobId: 'queued', fence: 1, state: 'accepted', goal: 'survive', acceptedAt: 1, usage: 0 })
  state.putJob({ jobId: 'running', fence: 1, state: 'running', goal: 'interrupt me', acceptedAt: 1, startedAt: 2, usage: 0 })
  await state.save()

  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new FakeExecutor()
  const core = new WorkerCore({ state, memory, executor, pluginVersion: '0.1.0', settings: () => settings() })
  executor.hooks = core.hooks
  const events: PluginEvent[] = []
  core.subscribe(event => { events.push(event) })
  await core.start()
  expect(events.find(event => event.type === 'job.result' && event.jobId === 'running')).toMatchObject({ status: 'interrupted' })
  expect(executor.jobs.map(job => job.jobId)).toEqual(['queued'])
  await core.shutdown()
})

it('forwards an approval and applies the first answer', async () => {
  const { core, events } = makeCore()
  await core.start()
  await core.handle({ type: 'job.submit', protocolVersion: '1', requestId: 'r1', jobId: 'job-ask', fence: 0, goal: 'ask before writing' })
  const open = await waitFor(events, event => event.type === 'ask.open')
  if (open.type !== 'ask.open') throw new Error('wrong event')
  expect(open.kind).toBe('approval')
  await core.handle({ type: 'ask.answer', protocolVersion: '1', requestId: 'r2', askId: open.askId, jobId: 'job-ask', fence: 0, answer: 'allow-once', answeredBy: 'fast-agent' })
  const closed = await waitFor(events, event => event.type === 'ask.closed')
  expect(closed).toMatchObject({ outcome: 'allow-once', by: 'fast-agent' })
  await waitFor(events, event => event.type === 'job.result' && event.status === 'done')
  await expect(core.handle({ type: 'ask.answer', protocolVersion: '1', requestId: 'r3', askId: open.askId, jobId: 'job-ask', fence: 0, answer: 'deny', answeredBy: 'operator' })).rejects.toMatchObject({ code: 'ask/already-settled' })
  await core.shutdown()
})

it('lets a local answer win over the hub', async () => {
  const { core, events } = makeCore()
  await core.start()
  await core.handle({ type: 'job.submit', protocolVersion: '1', requestId: 'r1', jobId: 'job-local', fence: 0, goal: 'ask first' })
  const open = await waitFor(events, event => event.type === 'ask.open')
  if (open.type !== 'ask.open') throw new Error('wrong event')
  expect(core.localAnswer(open.askId, 'deny')).toBe(true)
  await waitFor(events, event => event.type === 'ask.closed' && event.by === 'local')
  await core.shutdown()
})

it('stops a job at its token budget with a budget result', async () => {
  const { core, executor, events } = makeCore({ settings: settings({ tokens: 100 }) })
  await core.start()
  await core.handle({ type: 'job.submit', protocolVersion: '1', requestId: 'r1', jobId: 'job-budget', fence: 0, goal: 'spend everything' })
  const result = await waitFor(events, event => event.type === 'job.result')
  expect(result).toMatchObject({ status: 'budget' })
  expect(executor.cancels.some(row => row.jobId === 'job-budget' && row.reason === 'budget')).toBe(true)
  await core.shutdown()
})

it('runs two submitted jobs and cancels only the named one', async () => {
  const { core, executor, events } = makeCore()
  await core.start()
  await core.handle({ type: 'job.submit', protocolVersion: '1', requestId: 'r1', jobId: 'one', fence: 0, goal: 'slow first' })
  await core.handle({ type: 'job.submit', protocolVersion: '1', requestId: 'r2', jobId: 'two', fence: 0, goal: 'quick second' })
  await waitFor(events, event => event.type === 'job.progress' && event.jobId === 'one')
  await waitFor(events, event => event.type === 'job.progress' && event.jobId === 'two')
  await core.handle({ type: 'job.cancel', protocolVersion: '1', requestId: 'r3', jobId: 'one', fence: 0 })
  await waitFor(events, event => event.type === 'job.result' && event.jobId === 'one' && event.status === 'cancelled')
  await waitFor(events, event => event.type === 'job.result' && event.jobId === 'two')
  expect(executor.cancels.map(row => row.jobId)).toEqual(['one'])
  await core.shutdown()
})

it('adds, confirms and rescinds memory without ever returning a rescinded fact', async () => {
  const { core, memory } = makeCore()
  await core.start()
  const added = await core.handle({ type: 'memory.add', protocolVersion: '1', requestId: 'm1', fact: 'Prefers morning deep work.', category: 'RULES' }) as { factId: string }
  expect(memory.search('morning')).toHaveLength(1)
  await core.handle({ type: 'memory.confirm', protocolVersion: '1', requestId: 'm2', factId: added.factId })
  await core.handle({ type: 'memory.rescind', protocolVersion: '1', requestId: 'm3', factId: added.factId, reason: 'changed' })
  expect(memory.search('morning')).toHaveLength(0)
  expect(memory.list()).toHaveLength(0)
  const again = await core.handle({ type: 'memory.add', protocolVersion: '1', requestId: 'm4', fact: 'Prefers morning deep work.', category: 'RULES' }) as { factId: string; duplicate: boolean }
  expect(again.duplicate).toBe(false)
  expect(again.factId).not.toBe(added.factId)
  await core.shutdown()
})

it('absorbs a rescind by content hash and tombstones a re-added duplicate', async () => {
  const { core, memory } = makeCore()
  await core.start()
  const added = await core.handle({ type: 'memory.add', protocolVersion: '1', requestId: 'h1', fact: 'Prefers morning deep work.', category: 'RULES' }) as { factId: string }
  const hash = factContentHash('Prefers morning deep work.', 'RULES')
  expect(added.factId.startsWith(`fact-${hash.slice(0, 12)}`)).toBe(true)
  // A bare content hash resolves to the stored fact.
  const byHash = await core.handle({ type: 'memory.rescind', protocolVersion: '1', requestId: 'h2', factId: hash.slice(0, 12), reason: 'changed' })
  expect(byHash).toMatchObject({ accepted: true })
  expect(memory.search('morning')).toHaveLength(0)
  // Re-adding gets a fresh id; rescinding the old id absorbs the duplicate.
  const again = await core.handle({ type: 'memory.add', protocolVersion: '1', requestId: 'h3', fact: 'Prefers morning deep work.', category: 'RULES' }) as { factId: string }
  expect(again.factId).not.toBe(added.factId)
  expect(memory.search('morning')).toHaveLength(1)
  await core.handle({ type: 'memory.rescind', protocolVersion: '1', requestId: 'h4', factId: added.factId, reason: 'still not true' })
  expect(memory.search('morning')).toHaveLength(0)
  await core.shutdown()
})

it('retains events until acked and resumes after the cursor', async () => {
  const { core } = makeCore()
  await core.start()
  await core.handle({ type: 'job.submit', protocolVersion: '1', requestId: 'r1', jobId: 'job-stream', fence: 0, goal: 'stream' })
  await new Promise(resolve => setTimeout(resolve, 30))
  const all = core.replay(0)
  expect(all.length).toBeGreaterThan(0)
  const first = all[0]!.seq
  core.acknowledge(first)
  expect(core.replay(0).every(event => event.seq > first)).toBe(true)
  expect(core.replay(first)).toEqual(core.replay(0))
  await core.shutdown()
})
