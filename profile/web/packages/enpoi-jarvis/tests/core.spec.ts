/**
 * Core semantics without a harness: fences, idempotent request replay,
 * restart reconciliation, asks, budgets and the memory authority — exercised
 * through the canonical protocol v1 request and event shapes.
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
import { jid, rid } from './ids.ts'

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

const context = { conversationTail: [] as string[] }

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
  const requestId = rid('submit')
  const request = { type: 'job.submit' as const, requestId, jobId: jid('one'), fence: 1, goal: 'hello', context }
  expect(await core.handle(request)).toMatchObject({ type: 'ack', status: 'accepted', jobId: jid('one'), fence: 1 })
  expect(['queued', 'running']).toContain(state.job(jid('one'))?.state)
  const first = await core.handle(request)
  expect(first).toMatchObject({ status: 'duplicate' })
  await expect(core.handle({ ...request, goal: 'other' })).rejects.toMatchObject({ code: 'protocol/request-conflict' })
  await core.shutdown()
  expect(requestHash(request)).toBe(requestHash({ ...request }))
})

it('rejects a stale fence and supersedes a running job with a higher one', async () => {
  const { core, executor, events } = makeCore()
  await core.start()
  const jobId = jid('stale')
  await core.handle({ type: 'job.submit', requestId: rid('s1'), jobId, fence: 2, goal: 'slow work', context })
  await waitFor(events, event => event.type === 'job.accepted')
  await expect(core.handle({ type: 'job.cancel', requestId: rid('s2'), jobId, fence: 1, reason: 'stale' })).rejects.toMatchObject({ code: 'protocol/stale-fence' })
  await core.handle({ type: 'job.submit', requestId: rid('s3'), jobId, fence: 3, goal: 'slow work again', context })
  await waitFor(events, event => event.type === 'job.result' && event.status === 'interrupted')
  expect(executor.cancels.some(row => row.jobId === jobId)).toBe(true)
  await core.shutdown()
})

it('keeps accepted-unstarted jobs across a restart and interrupts running ones', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-restart-'))
  roots.push(root)
  const state = new StateStore(join(root, 'state.json'))
  const queuedId = jid('queued')
  const runningId = jid('running')
  state.putJob({ jobId: queuedId, fence: 1, state: 'accepted', goal: 'survive', acceptedAt: 1, usage: 0 })
  state.putJob({ jobId: runningId, fence: 1, state: 'running', goal: 'interrupt me', acceptedAt: 1, startedAt: 2, usage: 0 })
  await state.save()

  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new FakeExecutor()
  const core = new WorkerCore({ state, memory, executor, pluginVersion: '0.1.0', settings: () => settings() })
  executor.hooks = core.hooks
  const events: PluginEvent[] = []
  core.subscribe(event => { events.push(event) })
  await core.start()
  expect(events.find(event => event.type === 'job.result' && event.jobId === runningId)).toMatchObject({ status: 'interrupted', effects: 'unknown' })
  expect(executor.jobs.map(job => job.jobId)).toEqual([queuedId])
  await core.shutdown()
})

it('forwards an approval and applies the first answer', async () => {
  const { core, events } = makeCore()
  await core.start()
  const jobId = jid('ask')
  await core.handle({ type: 'job.submit', requestId: rid('a1'), jobId, fence: 1, goal: 'ask before writing', context })
  const open = await waitFor(events, event => event.type === 'ask.open')
  if (open.type !== 'ask.open') throw new Error('wrong event')
  expect(open.kind).toBe('approval')
  expect(open.options.map(option => option.label)).toEqual(['Allow once', 'Deny'])
  expect(Number.isNaN(Date.parse(open.expiresAt))).toBe(false)
  await core.handle({ type: 'ask.answer', requestId: rid('a2'), askId: open.askId, jobId, fence: 1, answer: 'allow-once', answeredBy: 'fast-agent' })
  const closed = await waitFor(events, event => event.type === 'ask.closed')
  expect(closed).toMatchObject({ outcome: 'answered', by: 'fast-agent' })
  const result = await waitFor(events, event => event.type === 'job.result')
  expect(result).toMatchObject({ status: 'done', effects: 'unknown' })
  await expect(core.handle({ type: 'ask.answer', requestId: rid('a3'), askId: open.askId, jobId, fence: 1, answer: 'deny', answeredBy: 'operator' })).rejects.toMatchObject({ code: 'ask/already-settled' })
  await core.shutdown()
})

it('lets a local answer win over the hub', async () => {
  const { core, events } = makeCore()
  await core.start()
  const jobId = jid('local')
  await core.handle({ type: 'job.submit', requestId: rid('l1'), jobId, fence: 1, goal: 'ask first', context })
  const open = await waitFor(events, event => event.type === 'ask.open')
  if (open.type !== 'ask.open') throw new Error('wrong event')
  expect(core.localAnswer(open.askId, 'deny')).toBe(true)
  await waitFor(events, event => event.type === 'ask.closed' && event.by === 'local')
  await core.shutdown()
})

it('stops a job at its token budget with a budget result', async () => {
  const { core, executor, events } = makeCore({ settings: settings({ tokens: 100 }) })
  await core.start()
  const jobId = jid('budget')
  await core.handle({ type: 'job.submit', requestId: rid('b1'), jobId, fence: 1, goal: 'budget spend everything', context })
  const result = await waitFor(events, event => event.type === 'job.result')
  expect(result).toMatchObject({ status: 'budget', effects: 'unknown' })
  expect(executor.cancels.some(row => row.jobId === jobId && row.reason === 'budget')).toBe(true)
  await core.shutdown()
})

it('runs two submitted jobs and cancels only the named one', async () => {
  const { core, executor, events } = makeCore()
  await core.start()
  const one = jid('one')
  const two = jid('two')
  await core.handle({ type: 'job.submit', requestId: rid('j1'), jobId: one, fence: 1, goal: 'slow first', context })
  await core.handle({ type: 'job.submit', requestId: rid('j2'), jobId: two, fence: 1, goal: 'quick second', context })
  await waitFor(events, event => event.type === 'job.progress' && event.jobId === one)
  await waitFor(events, event => event.type === 'job.progress' && event.jobId === two)
  await core.handle({ type: 'job.cancel', requestId: rid('j3'), jobId: one, fence: 1, reason: 'withdrawn' })
  await waitFor(events, event => event.type === 'job.result' && event.jobId === one && event.status === 'cancelled')
  await waitFor(events, event => event.type === 'job.result' && event.jobId === two)
  expect(executor.cancels.map(row => row.jobId)).toEqual([one])
  await core.shutdown()
})

it('adds, confirms and rescinds memory without ever returning a rescinded fact', async () => {
  const { core, memory } = makeCore()
  await core.start()
  await core.handle({ type: 'memory.add', requestId: rid('m1'), fact: { text: 'Prefers morning deep work.', subject: 'schedule' }, reason: 'hub fact' })
  expect(memory.search('morning')).toHaveLength(1)
  const factId = memory.search('morning')[0]!.id
  await core.handle({ type: 'memory.confirm', requestId: rid('m2'), factId, reason: 'confirmed' })
  await core.handle({ type: 'memory.rescind', requestId: rid('m3'), factId, reason: 'changed' })
  expect(memory.search('morning')).toHaveLength(0)
  expect(memory.list()).toHaveLength(0)
  await core.handle({ type: 'memory.add', requestId: rid('m4'), fact: { text: 'Prefers morning deep work.' }, reason: 'again' })
  const again = memory.search('morning')[0]!
  expect(again.id).not.toBe(factId)
  await core.shutdown()
})

it('absorbs a rescind by content hash and tombstones a re-added duplicate', async () => {
  const { core, memory } = makeCore()
  await core.start()
  await core.handle({ type: 'memory.add', requestId: rid('h1'), fact: { text: 'Prefers morning deep work.' }, reason: 'hub fact' })
  const added = memory.list()[0]!
  const hash = factContentHash('Prefers morning deep work.', 'PROJECT')
  expect(added.id.startsWith(`fact-${hash.slice(0, 12)}`)).toBe(true)
  // A bare content hash resolves to the stored fact.
  await core.handle({ type: 'memory.rescind', requestId: rid('h2'), factId: hash.slice(0, 12), reason: 'changed' })
  expect(memory.search('morning')).toHaveLength(0)
  // Re-adding gets a fresh id; rescinding the old id absorbs the duplicate.
  await core.handle({ type: 'memory.add', requestId: rid('h3'), fact: { text: 'Prefers morning deep work.' }, reason: 'again' })
  const again = memory.search('morning')[0]!
  expect(again.id).not.toBe(added.id)
  await core.handle({ type: 'memory.rescind', requestId: rid('h4'), factId: added.id, reason: 'still not true' })
  expect(memory.search('morning')).toHaveLength(0)
  await core.shutdown()
})

it('retains events until acked and resumes after the cursor', async () => {
  const { core } = makeCore()
  await core.start()
  await core.handle({ type: 'job.submit', requestId: rid('r1'), jobId: jid('stream'), fence: 1, goal: 'stream', context })
  await new Promise(resolve => setTimeout(resolve, 30))
  const all = core.replay(0)
  expect(all.length).toBeGreaterThan(0)
  const first = (all[0] as { seq: number }).seq
  core.acknowledge(first)
  expect(core.replay(0).every(event => (event as { seq: number }).seq > first)).toBe(true)
  expect(core.replay(first)).toEqual(core.replay(0))
  await core.shutdown()
})
