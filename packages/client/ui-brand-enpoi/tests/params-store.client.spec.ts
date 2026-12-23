// @vitest-environment jsdom
/** Orchestration parameter edits are leaf writes and never rewrite compaction.mode. */
import { afterEach, describe, expect, it, vi } from 'vitest'

interface Body {
  method: string
  payload?: { args?: { ns?: string; ops?: Array<{ op: string; path: string[]; value?: unknown }> } }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('params-store compaction edits', () => {
  it('writes only the edited leaf and preserves compaction.mode', async () => {
    const mutations: Body[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Body
      if (body.method === 'settings.describe') {
        return jsonResponse({
          result: {
            ok: true,
            value: {
              namespaces: [{
                ns: 'enpoi-orchestration',
                revision: 2,
                value: { parameters: { compaction: { mode: 'mechanical', thresholdRatio: 0.6, retainRatio: 0.16 } } },
              }],
            },
          },
        })
      }
      if (url.includes('settings.mutate')) {
        mutations.push(body)
        return jsonResponse({ result: { ok: true } })
      }
      throw new Error(`unexpected ${url} ${body.method}`)
    }))
    const store = await import('../src/client/params-store.ts')
    store.setOrchestrationParam('compaction', 'thresholdRatio', 0.55)
    for (let i = 0; i < 50 && mutations.length === 0; i += 1) await new Promise((resolve) => { setTimeout(resolve, 1) })
    expect(mutations).toHaveLength(1)
    expect(mutations[0]!.payload?.args?.ns).toBe('enpoi-orchestration')
    expect(mutations[0]!.payload?.args?.ops).toEqual([
      { op: 'set', path: ['parameters', 'compaction', 'thresholdRatio'], value: 0.55 },
    ])
    expect(mutations[0]!.payload?.args?.ops?.some(op => op.path.length <= 2)).toBe(false)
  })
})
