// @vitest-environment jsdom
/**
 * Settings → Context: the engine switch, the editable 1M soft limit, the full
 * Keeper/summariser pickers, embeddings, memory and board each write one fenced
 * leaf to the namespace the host actually reads (orchestration parameters.context,
 * the context.embeddings entry, and the context.recall entry). The moved
 * orchestration groups live under Advanced.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { en as contextEn } from '../src/client/context-locales.ts'

const contextT = (key: string, params?: Record<string, unknown>): string => {
  const template = (contextEn as Record<string, string>)[key] ?? key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match)
}
const modelT = (key: string): string => key

interface MutateBody {
  method: string
  payload: { args: { ns: string; expectedRevision?: number; ops: Array<{ op: string; path: string[]; value?: unknown }> } }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

function describeResponse(engine: 'legacy' | 'v2'): Response {
  return jsonResponse({
    result: {
      ok: true,
      value: {
        namespaces: [
          {
            ns: 'enpoi-orchestration',
            revision: 3,
            value: {
              parameters: {
                context: {
                  engine,
                  budget: { rMax: 0.65, rMin: 0.2, w0: 65_536, w1: 1_048_576 },
                  keeper: { chain: 'free' },
                  board: { subagentsWrite: false },
                },
                keeper: { leaseMs: 45_000 },
                compaction: { thresholdRatio: 0.6 },
                memory: { retrieverTopK: 10, retrieverCharBudget: 1_200 },
              },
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

interface MutateRequest {
  method: string
  payload?: { args?: { ops?: Array<{ path: string[]; value?: unknown }> } }
}

const READOUT = { route: 'session model a/b', thresholdTokens: 120_000, retainTokens: 20_000, contextWindow: 1_000_000 }

async function mount(engine: 'legacy' | 'v2' = 'legacy') {
  let liveEngine = engine
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as MutateRequest
    if (body.method === 'settings.describe') return describeResponse(liveEngine)
    if (body.method === 'settings.mutate') {
      const engineOp = body.payload?.args?.ops?.find(op => op.path.join('.') === 'parameters.context.engine')
      if (engineOp?.value === 'v2' || engineOp?.value === 'legacy') liveEngine = engineOp.value
      return jsonResponse({ result: { ok: true } })
    }
    if (body.method === 'diagnostics.embedderStatus') {
      return jsonResponse({
        result: {
          ok: true,
          value: {
            available: true,
            status: { state: 'ready', modelId: 'granite-97m-r2', rssMB: 96, crashCount: 0 },
            decision: { tier: 'standard', reason: '64 GB RAM, 28 threads, AVX2' },
          },
        },
      })
    }
    throw new Error(`unexpected method ${body.method}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  const mod = await import('../src/client/ContextSettings.tsx')
  render(
    <mod.ContextSettings
      t={contextT}
      modelT={modelT}
      directory={null}
      useCompactionPolicy={(((selector: (value: typeof READOUT) => unknown) => selector(READOUT)) as never)}
      useCatalog={(((selector: (value: unknown) => unknown) => selector(undefined)) as never)}
      loadPolicyModels={() => {}}
    />,
  )
  return fetchMock
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('ContextSettings', () => {
  it('writes the v2 engine switch to parameters.context.engine with the revision fence', async () => {
    const fetchMock = await mount('legacy')
    fireEvent.click(await screen.findByLabelText('New context system'))
    await waitFor(() => { expect(mutateBodies(fetchMock)).toHaveLength(1) })
    const body = mutateBodies(fetchMock)[0]!
    expect(body.payload.args.ns).toBe('enpoi-orchestration')
    expect(body.payload.args.expectedRevision).toBe(3)
    expect(body.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'context', 'engine'], value: 'v2' },
    ])
    // The curve editor appears with the engine.
    expect(await screen.findByText('Soft-limit curve')).toBeTruthy()
    expect(screen.getByLabelText('% at 64k')).toBeTruthy()
  }, 20_000)

  it('writes the curve endpoints and shape through the budget leaves', async () => {
    const fetchMock = await mount('v2')
    const atOneMeg = await screen.findByLabelText('% at 1M') as HTMLInputElement
    expect(atOneMeg.value).toBe('20')
    fireEvent.change(atOneMeg, { target: { value: '25' } })
    fireEvent.blur(atOneMeg)
    await waitFor(() => { expect(mutateBodies(fetchMock)).toHaveLength(1) })
    const rMin = mutateBodies(fetchMock)[0]!
    expect(rMin.payload.args.ns).toBe('enpoi-orchestration')
    expect(rMin.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'context', 'budget', 'rMin'], value: 0.25 },
    ])

    const shape = screen.getByLabelText('Shape') as HTMLInputElement
    fireEvent.change(shape, { target: { value: '2' } })
    fireEvent.blur(shape)
    await waitFor(() => { expect(mutateBodies(fetchMock)).toHaveLength(2) })
    expect(mutateBodies(fetchMock)[1]!.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'context', 'budget', 'exponent'], value: 2 },
    ])
  }, 20_000)

  it('shows the Keeper and summariser pickers and the auto tier decision', async () => {
    await mount('v2')
    expect(await screen.findByText('Keeper model')).toBeTruthy()
    expect(screen.getByText('Summarizer model')).toBeTruthy()
    expect(await screen.findByText(/Auto picks standard/)).toBeTruthy()
    expect(screen.getByText(/granite-97m-r2 · 96 MB/)).toBeTruthy()
    expect(screen.getByText('Ready')).toBeTruthy()
  }, 20_000)

  it('labels each briefing role with its name and effect under a disclosure', async () => {
    const fetchMock = await mount('v2')
    expect(await screen.findByText('Roles')).toBeTruthy()
    expect(screen.getByText('5 of 5 roles')).toBeTruthy()
    // Collapsed by default: the role switches stay out of the way.
    expect(screen.queryByText('Send project briefing to Explorer')).toBeNull()
    fireEvent.click(screen.getByLabelText('Show the 5 briefing roles (5 enabled)'))
    expect(screen.getByText('Send project briefing to Explorer')).toBeTruthy()
    expect(screen.getByText('Send project briefing to The Oracle')).toBeTruthy()
    expect(screen.getAllByText(/arrive as a system section/)).toHaveLength(5)
    expect(screen.getByLabelText('Send project briefing to Explorer').getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(screen.getByLabelText('Send project briefing to Explorer'))
    await waitFor(() => { expect(mutateBodies(fetchMock)).toHaveLength(1) })
    expect(mutateBodies(fetchMock)[0]!.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'context', 'subagents', 'briefingRoles'], value: ['fixer', 'librarian', 'designer', 'oracle'] },
    ])
  }, 20_000)

  it('writes the embedding tier and enable flag to the context.embeddings entry', async () => {
    const fetchMock = await mount('v2')
    fireEvent.change(await screen.findByLabelText('Embeddings'), { target: { value: 'off' } })
    await waitFor(() => { expect(mutateBodies(fetchMock)).toHaveLength(1) })
    const body = mutateBodies(fetchMock)[0]!
    expect(body.payload.args.ns).toBe('context.embeddings')
    expect(body.payload.args.expectedRevision).toBe(5)
    expect(body.payload.args.ops).toEqual([
      { op: 'set', path: ['tier'], value: 'off' },
      { op: 'set', path: ['enabled'], value: false },
    ])
  }, 20_000)

  it('writes search hints, subagent board writes and memory retrieval to their host paths', async () => {
    const fetchMock = await mount('v2')
    fireEvent.click(await screen.findByLabelText('Search hints'))
    await waitFor(() => { expect(mutateBodies(fetchMock)).toHaveLength(1) })
    const hints = mutateBodies(fetchMock)[0]!
    expect(hints.payload.args.ns).toBe('context.recall')
    expect(hints.payload.args.expectedRevision).toBe(9)
    expect(hints.payload.args.ops).toEqual([{ op: 'set', path: ['hintCount'], value: 0 }])

    fireEvent.click(screen.getByLabelText('Subagent board writes'))
    await waitFor(() => { expect(mutateBodies(fetchMock)).toHaveLength(2) })
    const board = mutateBodies(fetchMock)[1]!
    expect(board.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'context', 'board', 'subagentsWrite'], value: true },
    ])

    const topK = screen.getByLabelText('Facts per search') as HTMLInputElement
    fireEvent.change(topK, { target: { value: '12' } })
    fireEvent.blur(topK)
    await waitFor(() => { expect(mutateBodies(fetchMock)).toHaveLength(3) })
    const memory = mutateBodies(fetchMock)[2]!
    expect(memory.payload.args.ns).toBe('enpoi-orchestration')
    expect(memory.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'memory', 'retrieverTopK'], value: 12 },
    ])
  }, 20_000)

  it('keeps the moved orchestration groups in the collapsed Advanced card', async () => {
    await mount('v2')
    fireEvent.click(await screen.findByRole('button', { name: /Advanced/ }))
    expect(await screen.findByText('Context Keeper runtime')).toBeTruthy()
    expect(screen.getByText('Legacy engine')).toBeTruthy()
    expect(screen.getByText('Keeper block & output')).toBeTruthy()
    expect(screen.getByText('Compartments & facts')).toBeTruthy()
    expect(screen.getByText('Recall & snippets')).toBeTruthy()
    const lease = screen.getByLabelText('Lease') as HTMLInputElement
    expect(lease.value).toBe('45')
  }, 20_000)
})
