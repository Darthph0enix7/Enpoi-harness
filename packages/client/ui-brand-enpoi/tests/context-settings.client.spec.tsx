// @vitest-environment jsdom
/**
 * Settings → Context: the engine switch is one fenced write, Advanced reveals
 * the few tunables, and each control writes the namespace the host actually
 * reads (orchestration parameters.context, the context.embeddings entry, and
 * the context.recall entry). The embedder status line renders the auto tier
 * decision from the diagnostics Remote.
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
  render(<mod.ContextSettings t={contextT} modelT={modelT} />)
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
    expect(await screen.findByRole('button', { name: /Advanced/ })).toBeTruthy()
  }, 20_000)

  it('reveals Advanced with the 1M soft readout, the auto tier decision and the live status', async () => {
    await mount('v2')
    fireEvent.click(await screen.findByRole('button', { name: /Advanced/ }))
    expect(await screen.findByText('210k')).toBeTruthy()
    expect(await screen.findByText(/Auto picks standard/)).toBeTruthy()
    expect(await screen.findByText(/granite-97m-r2 · 96 MB/)).toBeTruthy()
    expect(screen.getByText('Ready')).toBeTruthy()
  }, 20_000)

  it('writes the embedding tier and enable flag to the context.embeddings entry', async () => {
    const fetchMock = await mount('v2')
    fireEvent.click(await screen.findByRole('button', { name: /Advanced/ }))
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

  it('writes search hints and subagent board writes to their host namespaces', async () => {
    const fetchMock = await mount('v2')
    fireEvent.click(await screen.findByRole('button', { name: /Advanced/ }))
    fireEvent.click(await screen.findByLabelText('Search hints'))
    await waitFor(() => { expect(mutateBodies(fetchMock)).toHaveLength(1) })
    const hints = mutateBodies(fetchMock)[0]!
    expect(hints.payload.args.ns).toBe('context.recall')
    expect(hints.payload.args.expectedRevision).toBe(9)
    expect(hints.payload.args.ops).toEqual([{ op: 'set', path: ['hintCount'], value: 0 }])

    fireEvent.click(screen.getByLabelText('Subagent board writes'))
    await waitFor(() => { expect(mutateBodies(fetchMock)).toHaveLength(2) })
    const board = mutateBodies(fetchMock)[1]!
    expect(board.payload.args.ns).toBe('enpoi-orchestration')
    expect(board.payload.args.ops).toEqual([
      { op: 'set', path: ['parameters', 'context', 'board', 'subagentsWrite'], value: true },
    ])
  }, 20_000)
})
