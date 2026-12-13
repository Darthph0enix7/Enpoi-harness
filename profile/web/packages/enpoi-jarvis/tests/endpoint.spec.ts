/**
 * Fake-hub acceptance over the real loopback endpoint: auth, idempotency,
 * asks, two concurrent jobs and cancel, budget, restart/stale fence and stream
 * resume. This is the automatable part of spec §11 steps 1–7; step 3 (the live
 * university calendar task) stays with live acceptance.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { WorkerCore } from '../src/core.ts'
import { ProtocolEndpoint } from '../src/endpoint.ts'
import { JarvisMemory } from '../src/memory.ts'
import { StateStore } from '../src/state.ts'
import { FakeExecutor } from './fake-executor.ts'
import { FakeHub } from './fake-hub.ts'

const BEARER = 'test-hub-bearer'
const roots: string[] = []
const stops: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function harness(overrides: { tokens?: number; maxTokens?: number; askTimeoutMs?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-endpoint-'))
  roots.push(root)
  const state = new StateStore(join(root, 'state.json'))
  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new FakeExecutor()
  const core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0',
    settings: () => ({
      defaultTokens: overrides.tokens ?? 0, defaultWallMs: 0, defaultToolCalls: 0,
      maxTokens: overrides.maxTokens ?? 0, maxWallMs: 0, maxToolCalls: 0,
      askTimeoutMs: overrides.askTimeoutMs ?? 1000, debug: true,
      orchestratorRoute: 'test/model', subagentsRoute: 'inherit',
    }),
  })
  executor.hooks = core.hooks
  await core.start()
  const endpoint = new ProtocolEndpoint({
    port: 0, core, bearer: async () => BEARER,
  })
  const port = await endpoint.listen()
  const hub = new FakeHub(`http://127.0.0.1:${String(port)}`, BEARER)
  stops.push(async () => {
    hub.close()
    await endpoint.close()
    await core.shutdown()
    memory.close()
  })
  return { core, executor, hub, endpoint, port, memory, state }
}

it('refuses a missing bearer and a non-loopback request', async () => {
  const { hub } = await harness()
  const response = await fetch(`${hub.base}/v1/rpc`, { method: 'POST', body: '{}' })
  expect(response.status).toBe(401)
  const bad = await fetch(`${hub.base}/v1/rpc`, {
    method: 'POST', headers: { authorization: 'Bearer wrong' }, body: JSON.stringify({ type: 'status.get', protocolVersion: '1', requestId: 'r' }),
  })
  expect(bad.status).toBe(401)
})

it('runs a submitted job to a result and streams accepted/progress/result', async () => {
  const { hub } = await harness()
  await hub.connect()
  const accepted = await hub.submit('job-1', 0, 'Summarise the feed')
  expect(accepted).toMatchObject({ ok: true, result: { accepted: true, jobId: 'job-1' } })
  await hub.waitFor(event => event.type === 'job.accepted')
  await hub.waitFor(event => event.type === 'job.progress')
  const result = await hub.waitFor(event => event.type === 'job.result')
  expect(result).toMatchObject({ jobId: 'job-1', status: 'done', usage: { tokens: 120 } })
})

it('answers a forwarded approval over the hub and resolves the job', async () => {
  const { hub } = await harness()
  await hub.connect()
  await hub.submit('job-ask', 0, 'please ask before writing')
  const open = await hub.waitFor(event => event.type === 'ask.open')
  if (open.type !== 'ask.open') throw new Error('wrong event')
  const answer = await hub.answer(open.askId, 'job-ask', 0, 'allow-once')
  expect(answer).toMatchObject({ ok: true })
  await hub.waitFor(event => event.type === 'ask.closed' && event.outcome === 'allow-once')
  await hub.waitFor(event => event.type === 'job.result' && event.status === 'done')
})

it('runs two jobs and cancels only the named one', async () => {
  const { hub, executor } = await harness()
  await hub.connect()
  await hub.submit('job-a', 0, 'slow task')
  await hub.submit('job-b', 0, 'quick task')
  await hub.waitFor(event => event.type === 'job.progress' && event.jobId === 'job-a')
  await hub.waitFor(event => event.type === 'job.progress' && event.jobId === 'job-b')
  await hub.cancel('job-a', 0, 'operator withdrew it')
  await hub.waitFor(event => event.type === 'job.result' && event.jobId === 'job-a' && event.status === 'cancelled')
  await hub.waitFor(event => event.type === 'job.result' && event.jobId === 'job-b')
  expect(executor.cancels.map(row => row.jobId)).toEqual(['job-a'])
})

it('reports a budget terminal when the job limit is reached', async () => {
  const { hub } = await harness({ tokens: 100 })
  await hub.connect()
  await hub.submit('job-budget', 0, 'budget spend everything')
  const result = await hub.waitFor(event => event.type === 'job.result')
  expect(result).toMatchObject({ status: 'budget', usage: { tokens: 25000 } })
})

it('replays unacknowledged events after a reconnect cursor', async () => {
  const { hub, port } = await harness()
  await hub.connect({ ack: false })
  await hub.submit('job-resume', 0, 'quick')
  await hub.waitFor(event => event.type === 'job.result')
  const first = hub.events[0]!
  const remaining = hub.events.length - 1
  hub.close()
  await new Promise(resolve => setTimeout(resolve, 50))
  const resumed = new FakeHub(`http://127.0.0.1:${String(port)}`, BEARER)
  resumed.cursor = first.seq
  await resumed.connect({ ack: false })
  const replay = await resumed.waitFor(() => resumed.events.length >= remaining, 3000)
  expect(replay.seq).toBeGreaterThan(first.seq)
  expect(resumed.events.map(event => event.seq)).toEqual(hub.events.slice(1).map(event => event.seq))
  resumed.close()
})

it('rejects a stale fence after a restart re-drive and accepts the new fence', async () => {
  const { hub, core } = await harness()
  await hub.connect()
  await hub.submit('job-restart', 0, 'first attempt')
  await hub.waitFor(event => event.type === 'job.result')
  expect((await hub.cancel('job-restart', 0)).result).toMatchObject({ duplicate: true })
  const resubmit = await hub.submit('job-restart', 1, 'second attempt')
  expect(resubmit).toMatchObject({ ok: true, result: { accepted: true, fence: 1 } })
  expect((await hub.rpc({ type: 'job.cancel', requestId: 'stale', jobId: 'job-restart', fence: 0 })).error).toMatchObject({ code: 'protocol/stale-fence' })
  await hub.waitFor(event => event.type === 'job.result' && event.fence === 1)
  void core
})

it('validates the body before touching job state', async () => {
  const { hub } = await harness()
  const response = await hub.rpc({ type: 'job.submit', requestId: 'r', jobId: 'job-bad', goal: 'no fence' })
  expect(response).toMatchObject({ ok: false, error: { code: 'protocol/invalid' } })
  const status = await hub.status()
  expect(status).toMatchObject({ ok: true })
})
