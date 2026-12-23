// @vitest-environment jsdom
/**
 * Context settings write paths: every edit is one revision-fenced
 * `settings.mutate` leaf (or group) on the namespace the host reads, with
 * conflict retry. The Keeper accepts a group id or a plain provider/model.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'

interface MutateBody {
  method: string
  payload: { args: { ns: string; expectedRevision?: number; ops: Array<{ op: string; path: string[]; value?: unknown }> } }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

function describeResponse(revision = 3): Response {
  return jsonResponse({
    result: {
      ok: true,
      value: {
        namespaces: [
          {
            ns: 'enpoi-orchestration',
            revision,
            value: {
              parameters: {
                context: {
                  engine: 'v2',
                  budget: { rMax: 0.65, rMin: 0.2, w0: 65_536, w1: 1_048_576 },
                  keeper: { chain: 'openai/gpt-5.2' },
                  board: { subagentsWrite: false },
                  subagents: { briefing: false, briefingTokens: 3_000, briefingRoles: ['explorer'] },
                },
                keeper: { leaseMs: 45_000 },
                compaction: { thresholdRatio: 0.6 },
                memory: { retrieverTopK: 10, retrieverCharBudget: 1_200 },
              },
              personas: { compaction: { provider: 'local', model: 'qwen3-32b', chain: 'free' } },
            },
          },
          { ns: 'context.embeddings', revision: 5, value: { tier: 'auto', enabled: true } },
          { ns: 'context.recall', revision: 9, value: { hintCount: 3, enabled: true } },
        ],
      },
    },
  })
}

function mutateBodies(fetchMock: ReturnType<typeof vi.fn>): MutateBody[] {
  return fetchMock.mock.calls
    .map(call => JSON.parse(String((call as [string, RequestInit])[1].body)) as MutateBody)
    .filter(body => body.method === 'settings.mutate')
}

async function load(options: { conflictOnce?: boolean } = {}) {
  let revision = 3
  let conflicts = options.conflictOnce === true ? 1 : 0
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as MutateBody
    if (body.method === 'settings.describe') return describeResponse(revision)
    if (body.method === 'settings.mutate') {
      if (conflicts > 0) {
        conflicts -= 1
        revision += 1
        return jsonResponse({ result: { ok: false, error: { code: 'settings/conflict' } } })
      }
      return jsonResponse({ result: { ok: true } })
    }
    throw new Error(`unexpected method ${body.method}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  const store = await import('../src/client/context-store.ts')
  await store.refreshContextSettings()
  return { store, fetchMock }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

async function settleFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return
    await new Promise((resolve) => { setTimeout(resolve, 1) })
  }
  throw new Error('timed out waiting for the fenced write')
}

describe('context-store writes', () => {
  it('writes a plain provider/model Keeper route as the chain value (fenced)', async () => {
    const { store, fetchMock } = await load()
    store.setKeeperChain('openai/gpt-5.2')
    await settleFor(() => mutateBodies(fetchMock).length >= 1)
    const body = mutateBodies(fetchMock)[0]!
    expect(body.payload.args.ns).toBe('enpoi-orchestration')
    expect(body.payload.args.expectedRevision).toBe(3)
    expect(body.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'context', 'keeper', 'chain'], value: 'openai/gpt-5.2' },
    ])
  })

  it('writes the summariser seat to personas.compaction with its optional group', async () => {
    const { store, fetchMock } = await load()
    store.setSummarizerRoute({ provider: 'local', model: 'qwen3-32b', chain: 'free' })
    await settleFor(() => mutateBodies(fetchMock).length >= 1)
    const body = mutateBodies(fetchMock)[0]!
    expect(body.payload.args.ops).toEqual([
      { op: 'set', path: ['personas', 'compaction'], value: { provider: 'local', model: 'qwen3-32b', chain: 'free' } },
    ])
  })

  it('writes the 1M soft limit as the curve anchor ratio and resets it', async () => {
    const { store, fetchMock } = await load()
    store.setSoftLimitTokens(262_144)
    await settleFor(() => mutateBodies(fetchMock).length >= 1)
    const body = mutateBodies(fetchMock)[0]!
    expect(body.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'context', 'budget', 'rMin'], value: 0.25 },
    ])
    store.resetSoftLimit()
    await settleFor(() => mutateBodies(fetchMock).length >= 2)
    const reset = mutateBodies(fetchMock)[1]!
    expect(reset.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'context', 'budget', 'rMin'], value: 0.2 },
    ])
  })

  it('writes nested orchestration groups as one fenced field or group reset', async () => {
    const { store, fetchMock } = await load()
    store.setContextParam('keeperRuntime', 'leaseMs', 60_000)
    await settleFor(() => mutateBodies(fetchMock).length >= 1)
    expect(mutateBodies(fetchMock)[0]!.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'keeper', 'leaseMs'], value: 60_000 },
    ])
    store.resetContextGroup('memory')
    await settleFor(() => mutateBodies(fetchMock).length >= 2)
    expect(mutateBodies(fetchMock)[1]!.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'memory', 'retrieverTopK'], value: 20 },
      { op: 'set', path: ['parameters', 'memory', 'retrieverCharBudget'], value: 20_000 },
      { op: 'set', path: ['parameters', 'memory', 'retrieverItemChars'], value: 4_000 },
      { op: 'set', path: ['parameters', 'memory', 'getMaxIds'], value: 100 },
    ])
  })

  it('edits and resets the compaction group without rewriting its mode or the whole group', async () => {
    const { store, fetchMock } = await load()
    store.setContextParam('compaction', 'thresholdRatio', 0.55)
    await settleFor(() => mutateBodies(fetchMock).length >= 1)
    expect(mutateBodies(fetchMock)[0]!.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'compaction', 'thresholdRatio'], value: 0.55 },
    ])
    store.resetContextGroup('compaction')
    await settleFor(() => mutateBodies(fetchMock).length >= 2)
    const ops = mutateBodies(fetchMock)[1]!.payload.args.ops
    expect(ops.every(op => op.op === 'set' && op.path.length === 3 && op.path[0] === 'parameters' && op.path[1] === 'compaction')).toBe(true)
    expect(ops.map(op => op.path[2])).toEqual([
      'thresholdRatio', 'retainRatio', 'headroomTokens', 'retainTokens',
      'pruneThresholdChars', 'pruneHeadChars', 'pruneTailChars',
    ])
    expect(ops.some(op => op.path[2] === 'mode')).toBe(false)
  })

  it('re-reads and retries a conflicted write with the fresh revision', async () => {
    const { store, fetchMock } = await load({ conflictOnce: true })
    store.setKeeperChain('free')
    await settleFor(() => mutateBodies(fetchMock).length >= 2)
    const bodies = mutateBodies(fetchMock)
    expect(bodies).toHaveLength(2)
    expect(bodies[0]!.payload.args.expectedRevision).toBe(3)
    expect(bodies[1]!.payload.args.expectedRevision).toBe(4)
  })

  it('reads the canonical Keeper chain and summariser seat from one document', async () => {
    const { store } = await load()
    const view = store.getContextSettings()
    expect(view.keeperChain).toBe('openai/gpt-5.2')
    expect(view.summarizer).toEqual({ provider: 'local', model: 'qwen3-32b', chain: 'free' })
    expect(view.budget.exponent).toBe(1)
  })
})

describe('context-store briefing knobs', () => {
  it('reads the briefing settings from context.subagents', async () => {
    const { store } = await load()
    expect(store.getContextSettings().briefing).toEqual({
      enabled: false,
      tokens: 3_000,
      roles: ['explorer'],
      defaultForRoles: true,
    })
  })

  it('writes the enable flag, token ceiling (0 = auto) and role set', async () => {
    const { store, fetchMock } = await load()
    store.setBriefingEnabled(true)
    await settleFor(() => mutateBodies(fetchMock).length >= 1)
    expect(mutateBodies(fetchMock)[0]!.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'context', 'subagents', 'briefing'], value: true },
    ])
    store.setBriefingTokens(0)
    await settleFor(() => mutateBodies(fetchMock).length >= 2)
    expect(mutateBodies(fetchMock)[1]!.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'context', 'subagents', 'briefingTokens'], value: null },
    ])
    // Turning on the only remaining shipped role restores the implicit all set.
    store.setBriefingRole('fixer', true)
    await settleFor(() => mutateBodies(fetchMock).length >= 3)
    expect(mutateBodies(fetchMock)[2]!.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'context', 'subagents', 'briefingRoles'], value: ['explorer', 'fixer'] },
    ])
  })
})

describe('context-store optimistic/echo discipline', () => {
  it('coalesces sequential curve drags into one fenced mutate', async () => {
    const { store, fetchMock } = await load()
    // Three pointer ticks in a row must not send three mutates.
    store.setBudgetCurve({ rMin: 0.1 })
    store.setBudgetCurve({ rMin: 0.15 })
    store.setBudgetCurve({ rMin: 0.25 })
    expect(store.getContextSettings().budget.rMin).toBeCloseTo(0.25)
    expect(mutateBodies(fetchMock)).toHaveLength(0)
    await store.flushContextWrites()
    const bodies = mutateBodies(fetchMock)
    expect(bodies).toHaveLength(1)
    expect(bodies[0]!.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'context', 'budget', 'rMin'], value: 0.25 },
    ])
    expect(store.getContextWriteState().saving).toBe(false)
    expect(store.getContextWriteState().savedAt).toBeGreaterThan(0)
  })

  it('drops a describe that began before a newer local edit instead of reverting', async () => {
    let releaseDescribe: (() => void) | undefined
    let firstDescribe = true
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as MutateBody
      if (body.method === 'settings.describe') {
        if (firstDescribe) {
          firstDescribe = false
          await new Promise<void>((resolve) => { releaseDescribe = resolve })
        }
        return describeResponse(3)
      }
      if (body.method === 'settings.mutate') return jsonResponse({ result: { ok: true } })
      throw new Error(`unexpected method ${body.method}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const store = await import('../src/client/context-store.ts')

    // A refresh reads revision 3 (rMin 0.2) but is still in flight…
    const refresh = store.refreshContextSettings()
    await Promise.resolve()
    // …when the operator drags the curve to 0.4.
    store.setBudgetCurve({ rMin: 0.4 })
    releaseDescribe?.()
    await refresh
    // The stale answer must not overwrite the newer local edit.
    expect(store.getContextSettings().budget.rMin).toBeCloseTo(0.4)

    await store.flushContextWrites()
    expect(mutateBodies(fetchMock).some(body => body.payload.args.ops
      .some(op => op.path.join('.') === 'parameters.context.budget.rMin' && op.value === 0.4))).toBe(true)
  })

  it('rolls back to the last server view when the write is refused', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as MutateBody
      if (body.method === 'settings.describe') return describeResponse(3)
      if (body.method === 'settings.mutate') {
        return jsonResponse({ result: { ok: false, error: { code: 'gateway/bad-request' } } })
      }
      throw new Error(`unexpected method ${body.method}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const store = await import('../src/client/context-store.ts')
    await store.refreshContextSettings()
    const before = store.getContextSettings().budget.rMin
    store.setSoftLimitTokens(524_288)
    expect(store.getContextSettings().budget.rMin).toBeCloseTo(0.5)
    await store.flushContextWrites()
    expect(store.getContextSettings().budget.rMin).toBeCloseTo(before)
    expect(store.getContextWriteState().failed).toBe(true)
  })

  it('serializes a burst of different-key writes so each fence sees the previous commit', async () => {
    let revision = 3
    const seen: Array<number | undefined> = []
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as MutateBody
      if (body.method === 'settings.describe') return describeResponse(revision)
      if (body.method === 'settings.mutate') {
        seen.push(body.payload.args.expectedRevision)
        revision += 1
        return jsonResponse({ result: { ok: true } })
      }
      throw new Error(`unexpected method ${body.method}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const store = await import('../src/client/context-store.ts')
    await store.refreshContextSettings()

    // Two edits to different leaves land in the same flush. Fenced concurrently
    // they would share revision 3 and one would conflict; serialized, the second
    // write reads the revision the first committed.
    store.setKeeperChain('openai/gpt-5.2')
    store.setContextEngine('v2')
    await store.flushContextWrites()

    expect(seen).toEqual([3, 4])
    expect(store.getContextSettings().keeperChain).toBe('openai/gpt-5.2')
    expect(store.getContextSettings().engine).toBe('v2')
  })

  it('ignores a describe older than the revision already adopted', async () => {
    let revision = 5
    let keeperChain = 'new/model'
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as MutateBody
      if (body.method !== 'settings.describe') throw new Error(`unexpected method ${body.method}`)
      return jsonResponse({
        result: {
          ok: true,
          value: {
            namespaces: [{
              ns: 'enpoi-orchestration',
              revision,
              value: { parameters: { context: { keeper: { chain: keeperChain } } } },
            }],
          },
        },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const store = await import('../src/client/context-store.ts')
    await store.refreshContextSettings()
    expect(store.getContextSettings().keeperChain).toBe('new/model')

    // A push-triggered read that started before the commit answers revision 4.
    revision = 4
    keeperChain = 'old/model'
    await store.refreshContextSettings({ fresh: true })
    expect(store.getContextSettings().keeperChain).toBe('new/model')
  })
})

describe('context-store adoption fence', () => {
  it('drops a describe issued before the adopted revision even at an equal revision', async () => {
    const releases: Array<(() => void) | undefined> = []
    let describes = 0
    let revision = 3
    let rMin = 0.2
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as MutateBody
      if (body.method !== 'settings.describe') throw new Error(`unexpected method ${body.method}`)
      describes += 1
      const call = describes
      // The pushed read is held; the settle read for the commit lands first.
      if (call === 2) await new Promise<void>((resolve) => { releases[call] = resolve })
      const response = jsonResponse({
        result: {
          ok: true,
          value: {
            namespaces: [{
              ns: 'enpoi-orchestration',
              revision,
              value: { parameters: { context: { budget: { rMin } } } },
            }],
          },
        },
      })
      return response
    })
    vi.stubGlobal('fetch', fetchMock)
    const store = await import('../src/client/context-store.ts')
    await store.refreshContextSettings()
    expect(store.getContextSettings().budget.rMin).toBeCloseTo(0.2)

    // A push-triggered read is issued now and answers revision 3 with the
    // pre-commit value once released.
    const push = store.refreshContextSettings()
    await Promise.resolve()

    // The commit's own post-write read adopts revision 3 with the committed
    // value (revision reuse: the namespace revision is content-derived).
    rMin = 0.7
    await store.refreshContextSettings({ fresh: true })
    expect(store.getContextSettings().budget.rMin).toBeCloseTo(0.7)

    // The earlier-issued answer must not overwrite the newer adoption.
    rMin = 0.2
    revision = 3
    releases[2]?.()
    await push
    expect(store.getContextSettings().budget.rMin).toBeCloseTo(0.7)
  })

  it('adopts a strictly newer revision that a slower read answers', async () => {
    let revision = 3
    let keeperChain = 'a/model'
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as MutateBody
      if (body.method !== 'settings.describe') throw new Error(`unexpected method ${body.method}`)
      return jsonResponse({
        result: {
          ok: true,
          value: {
            namespaces: [{
              ns: 'enpoi-orchestration',
              revision,
              value: { parameters: { context: { keeper: { chain: keeperChain } } } },
            }],
          },
        },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const store = await import('../src/client/context-store.ts')
    await store.refreshContextSettings()
    expect(store.getContextSettings().keeperChain).toBe('a/model')
    // Another client commits a newer document; the push read applies it.
    revision = 4
    keeperChain = 'b/model'
    await store.refreshContextSettings()
    expect(store.getContextSettings().keeperChain).toBe('b/model')
  })
})

describe('context-store rapid edit convergence', () => {
  it('serializes overlapping flushes so the last rapid edit wins', async () => {
    let revision = 3
    let keeper = 'openai/gpt-5.2'
    const seen: Array<number | undefined> = []
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as MutateBody
      if (body.method === 'settings.describe') {
        return jsonResponse({
          result: {
            ok: true,
            value: {
              namespaces: [{
                ns: 'enpoi-orchestration',
                revision,
                value: { parameters: { context: { keeper: { chain: keeper } } } },
              }],
            },
          },
        })
      }
      if (body.method === 'settings.mutate') {
        seen.push(body.payload.args.expectedRevision)
        const op = body.payload.args.ops.find(op => op.path.join('.') === 'parameters.context.keeper.chain')
        await new Promise(resolve => setTimeout(resolve, 15))
        revision += 1
        if (typeof op?.value === 'string') keeper = op.value
        return jsonResponse({ result: { ok: true } })
      }
      throw new Error(`unexpected method ${body.method}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const store = await import('../src/client/context-store.ts')
    await store.refreshContextSettings()

    store.setKeeperChain('a/model')
    const first = store.flushContextWrites()
    await new Promise(resolve => setTimeout(resolve, 5))
    // A second edit arrives while the first flush is still on the wire.
    store.setKeeperChain('b/model')
    const second = store.flushContextWrites()
    const [, ok] = await Promise.all([first, second])

    expect(ok).toBe(true)
    expect(seen).toEqual([3, 4])
    expect(store.getContextSettings().keeperChain).toBe('b/model')
  })
})
