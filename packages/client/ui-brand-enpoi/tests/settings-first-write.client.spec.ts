// @vitest-environment jsdom
/**
 * Regression: the FIRST settings write after page load must stick.
 *
 * The browser shares one coalesced settings.describe reader with a 250 ms
 * cache. A write's post-commit reconcile and the pushed refresh both land
 * inside that window; before the fix they received the cached pre-write
 * document, reverted the operator's value, and a rapid second write fenced on
 * the cached pre-write revision and exhausted its conflicts. The stores must
 * read the wire after a write or a pushed trigger.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

interface Body {
  method: string
  payload: { args: { ns: string; expectedRevision?: number; ops: Array<{ op: string; path: string[]; value?: unknown }> } }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
  delete (globalThis as { __dshSettingsDescribe?: unknown }).__dshSettingsDescribe
})

/**
 * Wire up a fake host (describe through the shared reader, mutate through
 * fetch) and load the context/params/persona stores against it.
 */
async function boot() {
  const server = {
    revision: 1,
    rMin: 0.2,
    keeper: 'old/model',
    paramsLease: 45_000,
    persona: 'old/model',
    records: [] as Body[],
  }
  const describeSends = { count: 0 }
  const describeValue = () => ({
    namespaces: [{
      ns: 'enpoi-orchestration',
      revision: server.revision,
      value: {
        parameters: {
          context: { budget: { rMin: server.rMin, rMax: 0.65 }, keeper: { chain: server.keeper } },
          keeper: { leaseMs: server.paramsLease },
        },
        personas: { compaction: { provider: 'local', model: server.persona } },
      },
    }],
  })
  const sharedDescribe = await import('@deepseek-ai/dsh-client-connection/src/client/settings-describe.ts')
  sharedDescribe.installSettingsDescribe(async () => {
    describeSends.count += 1
    return new Response(JSON.stringify({ result: { ok: true, value: describeValue() } }), {
      status: 200,
      headers: { 'content-type': 'application/json', etag: `"r${server.revision}"` },
    })
  })
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body
    if (body.method !== 'settings.mutate') throw new Error(`unexpected method ${body.method}`)
    server.records.push(body)
    const expected = body.payload.args.expectedRevision
    if (expected !== undefined && expected !== server.revision) {
      return jsonResponse({ result: { ok: false, error: { code: 'settings/conflict', message: 'stale' } } })
    }
    for (const op of body.payload.args.ops) {
      const path = op.path.join('.')
      if (path === 'parameters.context.budget.rMin') server.rMin = op.value as number
      else if (path === 'parameters.context.keeper.chain') server.keeper = op.value as string
      else if (path === 'parameters.keeper.leaseMs') server.paramsLease = op.value as number
      else if (path === 'personas.compaction') server.persona = (op.value as { model: string }).model
    }
    server.revision += 1
    return jsonResponse({ result: { ok: true, value: { ns: 'enpoi-orchestration', revision: server.revision } } })
  })
  vi.stubGlobal('fetch', fetchMock)

  const store = await import('../src/client/context-store.ts')
  await store.refreshContextSettings()
  return { server, describeSends, fetchMock, store }
}

describe('settings writes after page load', () => {
  it('the first curve write sticks and a rapid second write fences on the committed revision', async () => {
    const { server, store, fetchMock } = await boot()
    expect(store.getContextSettings().budget.rMin).toBeCloseTo(0.2)

    // First write after page load: the shared describe answer is < 250 ms old.
    store.setBudgetCurve({ rMin: 0.4 })
    await store.flushContextWrites()
    expect(server.rMin).toBeCloseTo(0.4)
    expect(server.records.map(record => record.payload.args.expectedRevision)).toEqual([1])
    expect(store.getContextSettings().budget.rMin).toBeCloseTo(0.4)

    // A second write immediately (still inside the shared cache window).
    store.setKeeperChain('new/model')
    const ok = await store.flushContextWrites()
    expect(ok).toBe(true)
    expect(server.records.map(record => record.payload.args.expectedRevision)).toEqual([1, 2])
    expect(server.keeper).toBe('new/model')
    expect(store.getContextSettings().keeperChain).toBe('new/model')
    expect(store.getContextSettings().budget.rMin).toBeCloseTo(0.4)
    expect(store.getContextWriteState().failed).toBe(false)
    expect(fetchMock).toHaveBeenCalled()
  })

  it('a pushed commit inside the shared cache window reaches the context, params and persona stores', async () => {
    const { server, store, describeSends } = await boot()
    const helper = await import('../src/client/settings-refresh.ts')
    const persona = await import('../src/client/persona-store.ts')
    const params = await import('../src/client/params-store.ts')
    await vi.waitFor(() => {
      expect(persona.getPersonaAssignments().compaction).toBeDefined()
      expect(params.getOrchestrationParams().keeper.leaseMs).toBe(45_000)
    })
    helper.registerSettingsRefresh('context-test', () => store.refreshContextSettings())
    helper.registerSettingsRefresh('params-test', () => params.refreshFromServer())
    helper.registerSettingsRefresh('persona-test', () => persona.refreshFromServer())
    const sendsBefore = describeSends.count

    // Another client commits moments after the last read (still cached).
    server.revision = 2
    server.rMin = 0.33
    server.paramsLease = 60_000
    server.persona = 'external/model'
    helper.requestSettingsRefresh()
    await vi.waitFor(() => {
      expect(store.getContextSettings().budget.rMin).toBeCloseTo(0.33)
      expect(params.getOrchestrationParams().keeper.leaseMs).toBe(60_000)
    })
    await vi.waitFor(() => {
      expect(persona.getPersonaAssignments().compaction).toMatchObject({ model: 'external/model' })
    })
    // The three stores shared one fresh wire read.
    expect(describeSends.count - sendsBefore).toBe(1)
  })
})
