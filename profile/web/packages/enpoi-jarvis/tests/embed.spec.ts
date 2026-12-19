/**
 * Local embedding endpoint (doc 113 §1): auth on the Jarvis port, request
 * limits, typed unavailable fast-fail, timeout bound, model-agnostic
 * fingerprint, encoding modes and the fingerprint-change event.
 */
import { afterEach, expect, it } from 'vitest'
import type { EmbedderLike, EmbedderVectorLike, EmbedModelLike } from '../src/embed.ts'
import { EmbedMonitor, MAX_EMBED_TIMEOUT_MS, parseEmbedRequest } from '../src/embed.ts'
import { ProtocolEndpoint } from '../src/endpoint.ts'
import { WorkerCore } from '../src/core.ts'
import { JarvisMemory } from '../src/memory.ts'
import { StateStore } from '../src/state.ts'
import { validateEmbedResponse, validateEmbedStatus, validatePluginEvent } from '../src/protocol/validate.ts'
import { FakeExecutor } from './fake-executor.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BEARER = 'embed-test-bearer'
const stops: (() => Promise<void>)[] = []
const roots: string[] = []

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const MODEL: EmbedModelLike = {
  id: 'fake-embed-1', revision: 'rev-aaa', pooling: 'cls', normalize: true, dims: 4,
  prompts: { query: 'Q: ', doc: '' }, maxTokens: 256,
}

interface FakeOptions {
  model?: EmbedModelLike
  state?: string
  tierOff?: boolean
  summary?: string
  delayMs?: number
  returnsUndefined?: boolean
  never?: boolean
  extraStatus?: Record<string, unknown>
}

function fakeEmbedder(options: FakeOptions = {}): EmbedderLike & { warmups: number; calls: { texts: readonly string[]; kind: string }[]; model: EmbedModelLike; statusState: string } {
  const model = options.model ?? { ...MODEL }
  const scale = 1 / 127
  const values = Int8Array.from([127, 0, -127, 64])
  const embedder = {
    model,
    warmups: 0,
    calls: [] as { texts: readonly string[]; kind: string }[],
    statusState: options.state ?? 'ready',
    status() {
      return { state: embedder.statusState, modelId: embedder.model.id, reason: 'fake', lastError: options.summary, ...options.extraStatus }
    },
    async resolve() {
      const current = embedder.model
      return {
        decision: {
          tier: options.tierOff === true ? 'off' : 'standard',
          modelId: current.id,
          dims: current.dims,
          artifact: { quant: 'q4-test', files: [{ path: 'model.onnx', sha256: 'deadbeef'.repeat(8) }] },
        },
        catalog: [current],
      }
    },
    async embedOptional(texts: readonly string[], kind: 'query' | 'doc'): Promise<readonly EmbedderVectorLike[] | undefined> {
      embedder.calls.push({ texts, kind })
      if (options.never === true) return await new Promise(() => {})
      if (options.delayMs !== undefined) await new Promise(resolve => setTimeout(resolve, options.delayMs))
      if (options.returnsUndefined === true) return undefined
      return texts.map(() => ({ values, scale }))
    },
    async warmup() { embedder.warmups += 1 },
  }
  return embedder
}

async function embedHarness(embedder: EmbedderLike | undefined) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-embed-'))
  roots.push(root)
  const state = new StateStore(join(root, 'state.json'))
  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new FakeExecutor()
  let monitor: EmbedMonitor | undefined
  const core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0',
    settings: () => ({
      defaultTokens: 0, defaultWallMs: 0, defaultToolCalls: 0, maxTokens: 0, maxWallMs: 0, maxToolCalls: 0,
      askTimeoutMs: 1000, debug: true, orchestratorRoute: null, subagentsRoute: 'inherit',
    }),
    embedStatus: () => monitor?.lastStatus(),
  })
  executor.hooks = core.hooks
  monitor = new EmbedMonitor({
    embedder: () => embedder,
    onChange: meta => { core.emit({ type: 'embed.changed', model: meta.model, revision: meta.revision, fingerprint: meta.fingerprint }) },
  })
  await core.start()
  const endpoint = new ProtocolEndpoint({
    port: 0, core, bearer: async () => BEARER,
    embed: { embed: input => monitor.embed(input), status: warm => monitor.status(warm) },
  })
  const port = await endpoint.listen()
  stops.push(async () => { await endpoint.close(); await core.shutdown(); memory.close() })
  const base = `http://127.0.0.1:${String(port)}`
  const post = async (body: unknown, bearer = BEARER): Promise<{ status: number; json: Record<string, unknown> }> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (bearer !== '') headers.authorization = `Bearer ${bearer}`
    const response = await fetch(`${base}/v1/embed`, { method: 'POST', headers, body: JSON.stringify(body) })
    return { status: response.status, json: await response.json() as Record<string, unknown> }
  }
  const status = async (query = '', bearer = BEARER): Promise<{ status: number; json: Record<string, unknown> }> => {
    const headers: Record<string, string> = bearer === '' ? {} : { authorization: `Bearer ${bearer}` }
    const response = await fetch(`${base}/v1/embed/status${query}`, { headers })
    return { status: response.status, json: await response.json() as Record<string, unknown> }
  }
  const hubStatus = async (): Promise<{ embed?: { state?: string; model?: string | null; fingerprint?: { model?: string; revision?: string; dimensions?: number } } }> => core.status()
  return { base, core, monitor, post, status, hubStatus }
}

it('authenticates the embed routes with the same bearer as the protocol', async () => {
  const h = await embedHarness(fakeEmbedder())
  expect((await h.post({ requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA', kind: 'query', texts: ['hi'] }, '')).status).toBe(401)
  expect((await h.post({ requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA', kind: 'query', texts: ['hi'] }, 'wrong')).status).toBe(401)
  expect((await h.status('', '')).status).toBe(401)
  expect((await h.status('')).status).toBe(200)
})

it('serves int8-base64 by default and float on request, with the full fingerprint', async () => {
  const embedder = fakeEmbedder()
  const h = await embedHarness(embedder)
  const int8 = await h.post({ requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA', kind: 'query', texts: ['one', 'two'] })
  expect(int8.status).toBe(200)
  const body = int8.json as unknown as Record<string, unknown>
  expect(() => validateEmbedResponse(body)).not.toThrow()
  expect(body).toMatchObject({
    model: 'fake-embed-1', revision: 'rev-aaa', dimensions: 4, encoding: 'int8-base64',
    fingerprint: {
      model: 'fake-embed-1', revision: 'rev-aaa', artifactHash: 'deadbeef'.repeat(8), quantization: 'q4-test',
      dimensions: 4, pooling: 'cls', normalization: 'l2', prompts: { query: 'Q: ', doc: '' },
      maxTokens: 256, chunkerVersion: 'v1',
    },
  })
  expect(embedder.calls[0]).toEqual({ texts: ['one', 'two'], kind: 'query' })
  const vectors = body.vectors as string[]
  expect(vectors).toHaveLength(2)
  expect(Array.from(Buffer.from(vectors[0] as string, 'base64'), byte => byte > 127 ? byte - 256 : byte)).toEqual([127, 0, -127, 64])

  const float = await h.post({ requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGB', kind: 'document', texts: ['one'], encoding: 'float' })
  expect(float.status).toBe(200)
  expect(() => validateEmbedResponse(float.json)).not.toThrow()
  expect(float.json.encoding).toBe('float')
  const approx = (float.json.vectors as number[][])[0] as number[]
  expect(approx).toHaveLength(4)
  expect(approx[0]).toBeCloseTo(1, 5)
  expect(approx[1]).toBeCloseTo(0, 5)
  expect(approx[2]).toBeCloseTo(-1, 5)
  expect(embedder.calls[1]?.kind).toBe('doc')
})

it('rejects malformed embed requests and over-limit batches', async () => {
  const embedder = fakeEmbedder()
  const h = await embedHarness(embedder)
  const base = { requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA', kind: 'query', texts: ['x'] }
  expect((await h.post({ ...base, texts: Array.from({ length: 17 }, () => 'x') })).status).toBe(400)
  expect((await h.post({ ...base, timeoutMs: MAX_EMBED_TIMEOUT_MS + 1 })).status).toBe(400)
  expect((await h.post({ ...base, timeoutMs: 0 })).status).toBe(400)
  expect((await h.post({ ...base, kind: 'other' })).status).toBe(400)
  expect((await h.post({ ...base, encoding: 'float16' })).status).toBe(400)
  expect((await h.post({ ...base, texts: [] })).status).toBe(400)
  expect((await h.post({ ...base, extra: true })).status).toBe(400)
  expect((await h.post({ ...base, requestId: 'nope' })).status).toBe(400)
  expect(embedder.calls).toHaveLength(0)
  expect(() => parseEmbedRequest(base)).not.toThrow()
})

it('fails fast with typed embed/unavailable when the embedder is absent, off or returns nothing', async () => {
  const absent = await embedHarness(undefined)
  const start = Date.now()
  const noService = await absent.post({ requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA', kind: 'query', texts: ['x'] })
  expect(noService.status).toBe(503)
  expect(noService.json).toMatchObject({ ok: false, error: { code: 'embed/unavailable' } })
  expect(Date.now() - start).toBeLessThan(500)
  const status = await absent.status('')
  expect(status.json).toMatchObject({ ok: true, state: 'unavailable', model: null })

  const off = await embedHarness(fakeEmbedder({ state: 'off', tierOff: true }))
  const offResult = await off.post({ requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5GAA', kind: 'query', texts: ['x'] })
  expect(offResult.status).toBe(503)
  expect(offResult.json).toMatchObject({ ok: false, error: { code: 'embed/unavailable' } })
  expect((await off.status('')).json).toMatchObject({ state: 'unavailable' })

  const none = await embedHarness(fakeEmbedder({ returnsUndefined: true, summary: 'sidecar busy' }))
  const noneResult = await none.post({ requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5GAB', kind: 'query', texts: ['x'] })
  expect(noneResult.status).toBe(503)
  expect(noneResult.json).toMatchObject({ ok: false, error: { code: 'embed/unavailable', message: 'sidecar busy' } })
})

it('never blocks past the requested timeout (max 15 s)', async () => {
  const embedder = fakeEmbedder({ never: true })
  const h = await embedHarness(embedder)
  const start = Date.now()
  const result = await h.post({ requestId: 'req_01ARZ3NDEKTSV4RRFFQ69G5FGA', kind: 'query', texts: ['slow'], timeoutMs: 40 })
  expect(result.status).toBe(503)
  expect(result.json).toMatchObject({ ok: false, error: { code: 'embed/unavailable' } })
  expect(Date.now() - start).toBeLessThan(1000)
})

it('reports loaded/unloaded/loading status, warms on ?warm=1 and serves any configured model', async () => {
  const embedder = fakeEmbedder({ state: 'off' })
  const h = await embedHarness(embedder)
  const unloaded = await h.status('')
  expect(unloaded.json).toMatchObject({ ok: true, state: 'unloaded', model: 'fake-embed-1' })
  expect(() => validateEmbedStatus(unloaded.json)).not.toThrow()
  expect((unloaded.json.fingerprint as { model: string }).model).toBe('fake-embed-1')

  const warm = await h.status('?warm=1')
  expect(warm.json.state).toBe('unloaded')
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(embedder.warmups).toBe(1)

  embedder.statusState = 'loading'
  expect((await h.status('')).json.state).toBe('loading')
  embedder.statusState = 'ready'
  expect((await h.status('')).json.state).toBe('loaded')

  // Model-agnostic: a different configured model changes the fingerprint with no code change.
  embedder.model = { ...MODEL, id: 'other-embed-300m', revision: 'rev-bbb', pooling: 'mean', normalize: false, dims: 8, maxTokens: 512 }
  const other = await h.status('')
  expect(other.json).toMatchObject({
    state: 'loaded', model: 'other-embed-300m', dimensions: 8,
    fingerprint: { model: 'other-embed-300m', revision: 'rev-bbb', pooling: 'mean', normalization: 'none', dimensions: 8, maxTokens: 512 },
  })
})

it('changes status.embed.fingerprint and emits embed.changed when the active fingerprint changes', async () => {
  const embedder = fakeEmbedder()
  const h = await embedHarness(embedder)
  await h.monitor.check()
  const first = await h.hubStatus()
  expect(first.embed).toMatchObject({ state: 'loaded', model: 'fake-embed-1' })
  expect(h.core.replay(0).some(event => event.type === 'embed.changed')).toBe(false)

  await h.monitor.check()
  expect(h.core.replay(0).some(event => event.type === 'embed.changed')).toBe(false)

  embedder.model = { ...MODEL, id: 'second-model', revision: 'rev-ccc', dims: 8 }
  await h.monitor.check()
  const events = h.core.replay(0).filter(event => event.type === 'embed.changed')
  expect(events).toHaveLength(1)
  expect(() => validatePluginEvent(events[0])).not.toThrow()
  expect(events[0]).toMatchObject({ type: 'embed.changed', model: 'second-model', revision: 'rev-ccc', fingerprint: { model: 'second-model', dimensions: 8 } })
  const second = await h.hubStatus()
  expect(second.embed).toMatchObject({ model: 'second-model', fingerprint: { model: 'second-model', revision: 'rev-ccc' } })
  await h.monitor.check()
  expect(h.core.replay(0).filter(event => event.type === 'embed.changed')).toHaveLength(1)
})

it('exposes lastCrashReason, crashCount and circuitOpenUntil in embed.status and status.get (A4)', async () => {
  const embedder = fakeEmbedder({
    state: 'circuit-open',
    extraStatus: { lastCrashReason: 'CPU watchdog: 95% for over 60 s', crashCount: 3, circuitOpenUntil: 1_900_000_000_000 },
  })
  const h = await embedHarness(embedder)
  const response = await h.status('')
  expect(response.status).toBe(200)
  expect(response.json).toMatchObject({
    ok: true, state: 'unavailable',
    lastCrashReason: 'CPU watchdog: 95% for over 60 s', crashCount: 3, circuitOpenUntil: 1_900_000_000_000,
  })
  expect(() => validateEmbedStatus(response.json)).not.toThrow()
  const snapshot = await h.hubStatus() as { embed?: Record<string, unknown> }
  expect(snapshot.embed).toMatchObject({
    lastCrashReason: 'CPU watchdog: 95% for over 60 s', crashCount: 3, circuitOpenUntil: 1_900_000_000_000,
  })
  expect(() => validateEmbedStatus(snapshot.embed)).not.toThrow()
})
