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

function settings(overrides: Partial<{ tokens: number; wallMs: number; toolCalls: number; maxTokens: number; askTimeoutMs: number; resumeAfterRestart: boolean; resultLearning: boolean; resultOutcome: boolean; resultEffectsDetail: boolean }> = {}) {
  return {
    defaultTokens: overrides.tokens ?? 0,
    defaultWallMs: overrides.wallMs ?? 0,
    defaultToolCalls: 0,
    maxTokens: overrides.maxTokens ?? 0,
    maxWallMs: 0,
    maxToolCalls: 0,
    askTimeoutMs: overrides.askTimeoutMs ?? 500,
    debug: true,
    orchestratorRoute: 'test/model',
    subagentsRoute: 'inherit',
    resumeAfterRestart: overrides.resumeAfterRestart ?? false,
    resultOutcome: overrides.resultOutcome ?? false,
    resultEffectsDetail: overrides.resultEffectsDetail ?? false,
  }
}

function makeCore(options: { memory?: JarvisMemory; state?: StateStore; settings?: ReturnType<typeof settings>; changesFor?: ConstructorParameters<typeof WorkerCore>[0]['changesFor']; suggestionsFor?: ConstructorParameters<typeof WorkerCore>[0]['suggestionsFor'] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-core-'))
  roots.push(root)
  const state = options.state ?? new StateStore(join(root, 'state.json'))
  const memory = options.memory ?? new JarvisMemory(join(root, 'memory.db'))
  const executor = new FakeExecutor()
  const core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0', settings: () => options.settings ?? settings(),
    ...options.changesFor === undefined ? {} : { changesFor: options.changesFor },
    ...options.suggestionsFor === undefined ? {} : { suggestionsFor: options.suggestionsFor },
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

it('omits provisional changes[]/suggestions[] unless resultLearning is enabled (strict hub decoder)', async () => {
  const jobId = jid('nochanges')
  const { core, events } = makeCore({
    changesFor: () => [{ kind: 'skill', action: 'create', target: 'x', summary: 's', at: '2026-12-18T10:00:00Z' }],
    suggestionsFor: () => [{ kind: 'note', summary: 'n', evidence: 'e' }],
  })
  await core.start()
  await core.handle({ type: 'job.submit', requestId: rid('nc1'), jobId, fence: 1, goal: 'g', context })
  await waitFor(events, event => event.type === 'job.accepted')
  core.hooks.turnEnd(jobId, 'done', 'ok')
  const result = await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId) as Record<string, unknown>
  expect(result.changes).toBeUndefined()
  expect(result.suggestions).toBeUndefined()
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


it('reports effects none for a read-only job and unknown for a mutating tool call', async () => {
  const { core, executor, events } = makeCore()
  await core.start()
  const readOnly = jid('readonly')
  await core.handle({ type: 'job.submit', requestId: rid('ro1'), jobId: readOnly, fence: 1, goal: 'read', context })
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === readOnly)
  core.noteToolCall(readOnly, 'mcp__jarvis-hub__knowledge_search')
  executor.hooks?.turnEnd(readOnly, 'done', 'Read only.')
  expect(events.find(event => event.type === 'job.result' && event.jobId === readOnly)).toMatchObject({ status: 'done', effects: 'none' })

  const mutating = jid('mutating')
  await core.handle({ type: 'job.submit', requestId: rid('ro2'), jobId: mutating, fence: 1, goal: 'write', context })
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === mutating)
  core.noteToolCall(mutating, 'mcp__jarvis-hub__calendar_event_upsert')
  executor.hooks?.turnEnd(mutating, 'done', 'Wrote.')
  expect(events.find(event => event.type === 'job.result' && event.jobId === mutating)).toMatchObject({ status: 'done', effects: 'unknown' })
  await core.shutdown()
})

it('emits the cancelled terminal before a slow executor stop settles', async () => {
  const { core, executor, events } = makeCore()
  await core.start()
  const jobId = jid('slowcancel')
  await core.handle({ type: 'job.submit', requestId: rid('sc1'), jobId, fence: 1, goal: 'slow', context })
  await waitFor(events, event => event.type === 'job.accepted')
  const release = Promise.withResolvers<void>()
  const original = executor.cancel.bind(executor)
  executor.cancel = async () => { await release.promise }
  const pending = core.handle({ type: 'job.cancel', requestId: rid('sc2'), jobId, fence: 1, reason: 'stop' })
  const terminal = await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId)
  expect(terminal).toMatchObject({ status: 'cancelled', effects: 'none' })
  release.resolve()
  await pending
  executor.cancel = original
  await core.shutdown()
})

it('clears a stale lastError when a job starts successfully', async () => {
  const { core, events, state } = makeCore()
  state.setLastError('Unknown agent preset: jarvis')
  await core.start()
  const jobId = jid('stale')
  await core.handle({ type: 'job.submit', requestId: rid('sle1'), jobId, fence: 1, goal: 'fresh', context })
  await waitFor(events, event => event.type === 'job.accepted')
  expect(state.value.lastError).toBeUndefined()
  expect((await core.status()).lastError).toBeUndefined()
  await core.shutdown()
})

it('handles tools.refresh without touching job state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-refresh-'))
  roots.push(root)
  const state = new StateStore(join(root, 'state.json'))
  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new FakeExecutor()
  let refreshed = 0
  const core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0', settings: () => settings(),
    onRefreshTools: async () => { refreshed += 1 },
  })
  executor.hooks = core.hooks
  await core.start()
  expect(await core.handle({ type: 'tools.refresh', requestId: rid('tr1') })).toMatchObject({ type: 'ack', status: 'accepted' })
  expect(refreshed).toBe(1)
  expect(state.jobs()).toEqual([])
  await core.shutdown()
})

it('re-announces still-open asks with the same askId', async () => {
  const { core, events } = makeCore()
  await core.start()
  const jobId = jid('reask')
  await core.handle({ type: 'job.submit', requestId: rid('ra1'), jobId, fence: 1, goal: 'ask', context })
  const open = await waitFor(events, event => event.type === 'ask.open')
  if (open.type !== 'ask.open') throw new Error('wrong event')
  const before = events.filter(event => event.type === 'ask.open').length
  core.reannounceOpenAsks()
  const opens = events.filter(event => event.type === 'ask.open')
  expect(opens.length).toBe(before + 1)
  expect(opens.at(-1)).toMatchObject({ askId: open.askId, jobId, kind: 'approval' })
  expect((opens.at(-1) as { seq: number }).seq).toBeGreaterThan((open as { seq: number }).seq)
  await core.shutdown()
})

it('re-queues an in-flight job on restart when resume.afterRestart is enabled', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-resume-'))
  roots.push(root)
  const state = new StateStore(join(root, 'state.json'))
  const jobId = jid('resume')
  state.putJob({ jobId, fence: 1, state: 'running', goal: 'continue me', acceptedAt: 1, startedAt: 2, usage: 0 })
  await state.save()
  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new FakeExecutor()
  const core = new WorkerCore({ state, memory, executor, pluginVersion: '0.1.0', settings: () => settings({ resumeAfterRestart: true }) })
  executor.hooks = core.hooks
  const events: PluginEvent[] = []
  core.subscribe(event => { events.push(event) })
  await core.start()
  expect(events.find(event => event.type === 'job.result' && event.jobId === jobId)).toBeUndefined()
  await waitFor(events, event => event.type === 'job.accepted' && event.jobId === jobId)
  await core.shutdown()
})

it('rejects tools.refresh when the refresher fails instead of acknowledging accepted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-refresh-fail-'))
  roots.push(root)
  const state = new StateStore(join(root, 'state.json'))
  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new FakeExecutor()
  const core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0', settings: () => settings(),
    onRefreshTools: async () => { throw new Error('connection gave up; no tools/list issued') },
  })
  executor.hooks = core.hooks
  await core.start()
  const ack = await core.handle({ type: 'tools.refresh', requestId: rid('trf1') })
  expect(ack).toMatchObject({ type: 'ack', status: 'rejected' })
  expect(String((ack as { reason?: string }).reason)).toContain('connection gave up')
  expect(state.value.lastError).toContain('tool refresh failed')
  await core.shutdown()
})

it('reports the optional mcp status extension with servers and per-session tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-status-mcp-'))
  roots.push(root)
  const state = new StateStore(join(root, 'state.json'))
  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new FakeExecutor()
  const core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0', settings: () => settings(),
    mcpStatus: () => ({ servers: [{ name: 'testmcp', enabled: true, state: 'connected', toolCount: 1 }], sessions: [] }),
  })
  executor.hooks = core.hooks
  await core.start()
  expect(core.status().mcp).toEqual({ servers: [{ name: 'testmcp', enabled: true, state: 'connected', toolCount: 1 }], sessions: [] })
  await core.shutdown()
})

it('classifies the harness mcp tool, Jarvis memory search and coding memory search as read-only for effects', async () => {
  const { core, events } = makeCore()
  await core.start()
  const jobId = jid('mcpread')
  await core.handle({ type: 'job.submit', requestId: rid('mr1'), jobId, fence: 1, goal: 'read only tools', context })
  await waitFor(events, event => event.type === 'job.accepted')
  core.hooks.toolCall(jobId, 'mcp')
  core.hooks.toolCall(jobId, 'jarvis_memory_search')
  core.hooks.toolCall(jobId, 'coding_memory_search')
  core.hooks.turnEnd(jobId, 'done', 'Listed servers.')
  const result = await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId)
  expect(result).toMatchObject({ status: 'done', effects: 'none' })
  await core.shutdown()
})

it('includes provisional changes[] and suggestions[] from the self-admin ledger in job.result', async () => {
  const jobId = jid('changes')
  const { core, events } = makeCore({
    settings: { ...settings(), resultLearning: true },
    changesFor: id => id === jobId ? [{ kind: 'skill', action: 'create', target: 'deploy', summary: 'Wrote Jarvis skill deploy.', at: '2026-12-18T10:00:00Z' }] : undefined,
    suggestionsFor: id => id === jobId ? [{ kind: 'note', summary: 'Remember the site login flow.', evidence: 'Job opened the login page.' }] : undefined,
  })
  await core.start()
  await core.handle({ type: 'job.submit', requestId: rid('ch1'), jobId, fence: 1, goal: 'create a skill', context })
  await waitFor(events, event => event.type === 'job.accepted')
  core.hooks.turnEnd(jobId, 'done', 'Wrote skill deploy.')
  const result = await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId)
  expect(result).toMatchObject({
    status: 'done',
    changes: [{ kind: 'skill', action: 'create', target: 'deploy' }],
    suggestions: [{ kind: 'note', summary: 'Remember the site login flow.' }],
  })
  await core.shutdown()
})

it('reports provider_unavailable with the chain/pool failure summary when every route failed (D1)', async () => {
  const { core, executor, events } = makeCore({ settings: settings({ resultOutcome: true }) })
  await core.start()
  const jobId = jid('provfail')
  await core.handle({ type: 'job.submit', requestId: rid('pf1'), jobId, fence: 1, goal: 'work', context })
  await waitFor(events, event => event.type === 'job.accepted')
  Object.assign(executor, {
    providerFailure: (id: string) => id === jobId
      ? { summary: 'opencode-go/model: TIMEOUT (empty answer) → opencode-go/backup; final: MODEL_CHAIN_EXHAUSTED', everyRouteFailed: true }
      : undefined,
  })
  executor.hooks.turnEnd(jobId, 'failed', 'Model call failed.')
  const result = await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId) as Record<string, unknown>
  expect(result).toMatchObject({
    status: 'failed', outcome: 'provider_unavailable',
    stopReason: expect.stringContaining('provider_unavailable'),
  })
  expect(String(result.stopReason)).toContain('MODEL_CHAIN_EXHAUSTED')
  expect(String(result.summary)).toContain('Provider unavailable')
  expect(String(result.reason)).toContain('MODEL_CHAIN_EXHAUSTED')
  await core.shutdown()
})

it('classifies a wall-budget ending as incomplete/wall_budget with a stable stopReason (D2)', async () => {
  const { core, events } = makeCore({ settings: settings({ wallMs: 1, resultOutcome: true }) })
  await core.start()
  const jobId = jid('wall')
  await core.handle({ type: 'job.submit', requestId: rid('wb1'), jobId, fence: 1, goal: 'work in progress one moment', context })
  const result = await waitFor(events, event => event.type === 'job.result' && event.jobId === jobId) as Record<string, unknown>
  expect(result).toMatchObject({
    status: 'budget', stopReason: 'wall_budget', outcome: 'incomplete', reason: 'wall_budget',
  })
  expect(String(result.summary)).toContain('wall time limit')
  await core.shutdown()
})
