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

  it('prefers the project-keyed board over every session key', () => {
    const project = parseBoardStore({
      version: 9,
      boards: {
        'ws-42': { version: 5, text: '# project board', updatedAt: 5 },
        'session-root': { version: 4, text: '# fallback board', updatedAt: 4 },
        root: { version: 3, text: '# legacy root', updatedAt: 3 },
      },
    })
    const byWorkspace = resolveBoardText(project, {
      sessionId: 'leaf',
      ancestorSessionIds: ['leaf', 'root'],
      projectId: 'ws-42',
    })
    expect(byWorkspace?.rootSessionId).toBe('ws-42')
    // Without a workspace id the unregistered-project fallback wins over the
    // pre-project root key.
    const byFallback = resolveBoardText(project, {
      sessionId: 'leaf',
      ancestorSessionIds: ['leaf', 'root'],
    })
    expect(byFallback?.rootSessionId).toBe('session-root')
  })

  it('still resolves a pre-W53 board keyed by the root session id', () => {
    const legacy = parseBoardStore({
      version: 1,
      boards: { root: { version: 2, text: '# legacy', updatedAt: 2 } },
    })
    const resolved = resolveBoardText(legacy, { sessionId: 'leaf', ancestorSessionIds: ['leaf', 'root'] })
    expect(resolved?.rootSessionId).toBe('root')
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
    expect(url).toBe('/api/enpoiWhiteboard/write')
    const body = JSON.parse(init.body) as { payload: { args: Record<string, unknown> } }
    expect(body.payload.args).toEqual({ request: { sessionId: 'root', text: '# new text', baseVersion: 3 } })
  })

  it('reports a version conflict from the host write result', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ result: { ok: true, value: { ok: false, reason: 'conflict' } } }),
    })))
    expect(await saveBoardText('root', 'x', 1)).toBe('conflict')
  })
})
