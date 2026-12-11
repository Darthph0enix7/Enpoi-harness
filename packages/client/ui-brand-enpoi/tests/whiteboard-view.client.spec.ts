// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  parseBoardStore,
  resolveBoardText,
  saveBoardText,
} from '../src/client/whiteboard-view.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

const store = parseBoardStore({
  version: 9,
  boards: {
    root: { version: 3, text: '# root board', updatedAt: 3 },
    middle: { version: 2, text: '# middle board', updatedAt: 2 },
  },
})

describe('client board root chain', () => {
  it('walks the full ancestry like the host, not just the direct parent', () => {
    const resolved = resolveBoardText(store, {
      sessionId: 'leaf',
      parentSessionId: 'middle',
      ancestorSessionIds: ['leaf', 'middle', 'root'],
    })
    expect(resolved?.rootSessionId).toBe('middle')
    const deep = resolveBoardText(store, {
      sessionId: 'leaf',
      ancestorSessionIds: ['leaf', 'middle', 'root'],
    })
    expect(deep?.rootSessionId).toBe('middle')
    const rootOnly = resolveBoardText(store, { sessionId: 'leaf', ancestorSessionIds: ['leaf', 'root'] })
    expect(rootOnly?.rootSessionId).toBe('root')
  })
})

describe('client board save path', () => {
  it('writes through the host remote so history and budget enforcement apply', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ result: { ok: true, value: { ok: true } } }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await saveBoardText('root', '# new text', 3)).toBe('ok')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { body: string }]
    expect(url).toBe('/api/enpoiWhiteboard.write')
    const body = JSON.parse(init.body) as { payload: { args: Record<string, unknown> } }
    expect(body.payload.args).toEqual({ sessionId: 'root', text: '# new text', baseVersion: 3 })
  })

  it('reports a version conflict from the host write result', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ result: { ok: true, value: { ok: false, reason: 'conflict' } } }),
    })))
    expect(await saveBoardText('root', 'x', 1)).toBe('conflict')
  })
})
