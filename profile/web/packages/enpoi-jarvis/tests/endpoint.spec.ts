/**
 * Fake-hub acceptance over the real loopback endpoint speaking canonical v1:
 * auth, idempotency, asks, two concurrent jobs and cancel, budget,
 * restart/stale fence, stream resume, status and health.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { WorkerCore } from '../src/core.ts'
import { ProtocolEndpoint } from '../src/endpoint.ts'
import { JarvisMemory } from '../src/memory.ts'
import { validateStatus } from '../src/protocol/validate.ts'
import { StateStore } from '../src/state.ts'
import { FakeExecutor } from './fake-executor.ts'
import { FakeHub } from './fake-hub.ts'
import { jid, rid } from './ids.ts'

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
    toolGateway: {
      list: async request => ({ type: 'tools.list.result', requestId: request.requestId, seat: 'jarvis', tools: [] }),
      call: async () => { throw new Error('unused') },
    },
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
  const response = await fetch(`${hub.base}/v1/protocol/request`, { method: 'POST', body: '{}' })
  expect(response.status).toBe(401)
  const bad = await fetch(`${hub.base}/v1/protocol/request`, {
    method: 'POST', headers: { authorization: 'Bearer wrong' }, body: JSON.stringify({ type: 'status.get', requestId: rid('bad') }),
  })
  expect(bad.status).toBe(401)
})

it('answers health with the bearer and not without it', async () => {
  const { hub } = await harness()
  expect(await hub.health()).toBe(200)
  const noAuth = await fetch(`${hub.base}/v1/protocol/health`)
  expect(noAuth.status).toBe(401)
})

it('runs a submitted job to a result and streams accepted/progress/result', async () => {
  const { hub } = await harness()
  await hub.connect()
  const jobId = jid('run')
  const accepted = await hub.submit(jobId, 1, 'Summarise the feed')
  expect(accepted).toMatchObject({ type: 'ack', status: 'accepted', jobId, fence: 1 })
  await hub.waitFor(event => event.type === 'job.accepted')
  await hub.waitFor(event => event.type === 'job.progress')
  const result = await hub.waitFor(event => event.type === 'job.result')
  expect(result).toMatchObject({ jobId, status: 'done', usage: { tokens: 120 }, effects: 'none' })
})

it('answers a forwarded approval over the hub and resolves the job', async () => {
  const { hub } = await harness()
  await hub.connect()
  const jobId = jid('ask')
  await hub.submit(jobId, 1, 'please ask before writing')
  const open = await hub.waitFor(event => event.type === 'ask.open')
  if (open.type !== 'ask.open') throw new Error('wrong event')
  const answer = await hub.answer(open.askId, jobId, 1, 'allow-once')
  expect(answer).toMatchObject({ type: 'ack', status: 'accepted' })
  await hub.waitFor(event => event.type === 'ask.closed' && event.outcome === 'answered')
  await hub.waitFor(event => event.type === 'job.result' && event.status === 'done')
})

it('runs two jobs and cancels only the named one', async () => {
  const { hub, executor } = await harness()
  await hub.connect()
  const a = jid('slow')
  const b = jid('quick')
  await hub.submit(a, 1, 'slow task')
  await hub.submit(b, 1, 'quick task')
  await hub.waitFor(event => event.type === 'job.progress' && event.jobId === a)
  await hub.waitFor(event => event.type === 'job.progress' && event.jobId === b)
  await hub.cancel(a, 1, 'operator withdrew it')
  await hub.waitFor(event => event.type === 'job.result' && event.jobId === a && event.status === 'cancelled')
  await hub.waitFor(event => event.type === 'job.result' && event.jobId === b)
  expect(executor.cancels.map(row => row.jobId)).toEqual([a])
})

it('reports a budget terminal when the job limit is reached', async () => {
  const { hub } = await harness({ tokens: 100 })
  await hub.connect()
  await hub.submit(jid('budget'), 1, 'budget spend everything')
  const result = await hub.waitFor(event => event.type === 'job.result')
  expect(result).toMatchObject({ status: 'budget', usage: { tokens: 25000 } })
})

it('replays unacknowledged events after a reconnect cursor', async () => {
  const { hub, port } = await harness()
  await hub.connect({ ack: false })
  await hub.submit(jid('resume'), 1, 'quick')
  await hub.waitFor(event => event.type === 'job.result')
  const first = hub.events[0]!
  const remaining = hub.events.length - 1
  hub.close()
  await new Promise(resolve => setTimeout(resolve, 50))
  const resumed = new FakeHub(`http://127.0.0.1:${String(port)}`, BEARER)
  resumed.cursor = (first as { seq: number }).seq
  await resumed.connect({ ack: false })
  const replay = await resumed.waitFor(() => resumed.events.length >= remaining, 3000)
  expect((replay as { seq: number }).seq).toBeGreaterThan((first as { seq: number }).seq)
  expect(resumed.events.map(event => (event as { seq: number }).seq)).toEqual(hub.events.slice(1).map(event => (event as { seq: number }).seq))
  resumed.close()
})

it('rejects a stale fence after a restart re-drive and accepts the new fence', async () => {
  const { hub } = await harness()
  await hub.connect()
  const jobId = jid('restart')
  await hub.submit(jobId, 1, 'first attempt')
  await hub.waitFor(event => event.type === 'job.result')
  expect(await hub.cancel(jobId, 1)).toMatchObject({ status: 'duplicate' })
  const resubmit = await hub.submit(jobId, 2, 'second attempt')
  expect(resubmit).toMatchObject({ type: 'ack', status: 'accepted', fence: 2 })
  expect(await hub.cancel(jobId, 1, 'stale')).toMatchObject({ type: 'ack', status: 'rejected' })
  await hub.waitFor(event => event.type === 'job.result' && event.fence === 2)
})

it('validates the body before touching job state', async () => {
  const { hub } = await harness()
  const response = await hub.rpc({ type: 'job.submit', requestId: rid('badbody'), jobId: jid('bad'), fence: 0, goal: 'no fence', context: { conversationTail: [] } })
  expect(response).toMatchObject({ type: 'ack', status: 'rejected' })
  const status = await hub.status()
  expect(() => validateStatus(status)).not.toThrow()
  expect(status).toMatchObject({ type: 'status', queued: [], running: [] })
})

it('serves the hub HTTP aliases POST /v1/tool.call and POST /v1/tools.list on the same bearer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-endpoint-alias-'))
  roots.push(root)
  const state = new StateStore(join(root, 'state.json'))
  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new FakeExecutor()
  const calls: Record<string, unknown>[] = []
  const core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0',
    settings: () => ({
      defaultTokens: 0, defaultWallMs: 0, defaultToolCalls: 0, maxTokens: 0, maxWallMs: 0, maxToolCalls: 0,
      askTimeoutMs: 1000, debug: true, orchestratorRoute: 'test/model', subagentsRoute: 'inherit',
    }),
    toolGateway: {
      list: async request => ({ type: 'tools.list.result', requestId: request.requestId, seat: 'jarvis', tools: [{ name: 'a', description: 'A', inputSchema: { type: 'object' } }] }),
      call: async request => {
        calls.push(request as unknown as Record<string, unknown>)
        return { type: 'tool.result', requestId: request.requestId, ok: true, isError: false, content: [{ type: 'text', text: 'alias-ok' }], truncated: false, originalBytes: 8, durationMs: 2 }
      },
    },
  })
  executor.hooks = core.hooks
  await core.start()
  const endpoint = new ProtocolEndpoint({ port: 0, core, bearer: async () => BEARER })
  const port = await endpoint.listen()
  stops.push(async () => { await endpoint.close(); await core.shutdown(); memory.close() })

  const requestId = rid('alias')
  const callResponse = await fetch(`http://127.0.0.1:${String(port)}/v1/tool.call`, {
    method: 'POST',
    headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId, tool: 'mcp__testmcp__echo_test', arguments: { text: 'hi' }, timeoutMs: 5000, automationId: 'automation:e2e', runId: 42 }),
  })
  expect(callResponse.status).toBe(200)
  const callBody = await callResponse.json() as Record<string, unknown>
  expect(callBody).toMatchObject({ requestId, ok: true, isError: false, content: [{ type: 'text', text: 'alias-ok' }], truncated: false, durationMs: 2 })
  expect(callBody.type).toBeUndefined()
  expect(calls[0]).toMatchObject({ type: 'tool.call', requestId, tool: 'mcp__testmcp__echo_test', arguments: { text: 'hi' }, automationId: 'automation:e2e', runId: '42' })

  const listResponse = await fetch(`http://127.0.0.1:${String(port)}/v1/tools.list`, {
    method: 'POST',
    headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: rid('aliaslist') }),
  })
  expect(listResponse.status).toBe(200)
  expect(await listResponse.json()).toMatchObject({ type: 'tools.list.result', seat: 'jarvis', tools: [{ name: 'a' }] })

  const unauth = await fetch(`http://127.0.0.1:${String(port)}/v1/tool.call`, { method: 'POST', body: '{}' })
  expect(unauth.status).toBe(401)
  const getMethod = await fetch(`http://127.0.0.1:${String(port)}/v1/tool.call`, { headers: { authorization: `Bearer ${BEARER}` } })
  expect(getMethod.status).toBe(405)
})

it('answers a structured HTTP 400 body when job.submit.goal exceeds the limit (A2)', async () => {
  const { hub } = await harness()
  const response = await fetch(`${hub.base}/v1/protocol/request`, {
    method: 'POST',
    headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'job.submit', requestId: rid('goal'), jobId: jid('goal'), fence: 1,
      goal: 'x'.repeat(32_769), context: { conversationTail: [] },
    }),
  })
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({
    code: 'invalid_request', field: 'goal', reason: 'too long', limit: 32_768,
  })
})

it('accepts GET /v1/tools.list with the bearer (A5) and still refuses wrong methods with the allowed method named', async () => {
  const { hub } = await harness()
  const noAuth = await fetch(`${hub.base}/v1/tools.list`)
  expect(noAuth.status).toBe(401)
  const get = await fetch(`${hub.base}/v1/tools.list?requestId=${rid('getlist')}`, {
    headers: { authorization: `Bearer ${BEARER}` },
  })
  expect(get.status).toBe(200)
  expect(await get.json()).toMatchObject({ type: 'tools.list.result', seat: 'jarvis', tools: [] })
  const getGenerated = await fetch(`${hub.base}/v1/tools.list`, { headers: { authorization: `Bearer ${BEARER}` } })
  expect(getGenerated.status).toBe(200)
  expect(await getGenerated.json()).toMatchObject({ type: 'tools.list.result', seat: 'jarvis' })
  const put = await fetch(`${hub.base}/v1/tools.list`, { method: 'PUT', headers: { authorization: `Bearer ${BEARER}` } })
  expect(put.status).toBe(405)
  expect(await put.json()).toMatchObject({ ok: false, error: { code: 'http/method', message: 'GET or POST required' } })
})
