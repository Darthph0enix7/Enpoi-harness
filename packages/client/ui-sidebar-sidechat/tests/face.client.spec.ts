// @vitest-environment jsdom
/** Route mapping, draft persistence, and typed error keys. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { FREE_ROUTE, createSideChatFace, routeHint, routeRequest } from '../src/client/face.ts'
import type { ModelGroup } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import {
  loadActiveThread, loadDraft, loadRoute, saveActiveThread, saveDraft, saveRoute,
} from '../src/client/draft.ts'
import { SIDE_CHAT_ERROR_KEYS, sideChatErrorKey } from '../src/client/errors.ts'

const SESSION = 'face-session' as SessionId

afterEach(() => { localStorage.clear() })

const group = (id: string, label: string, members: readonly { provider: string; model: string; effort?: string }[]): ModelGroup => ({
  id,
  label,
  members: members.map(member => ({ ...member })),
  selectors: [],
  disabled: false,
}) as unknown as ModelGroup

describe('routeRequest', () => {
  it('keeps the free group group-only and sends concrete provider/model pairs', () => {
    expect(routeRequest(FREE_ROUTE)).toEqual({ ok: true, fields: { group: 'free' } })
    expect(routeRequest({ provider: 'p', model: 'm' })).toEqual({ ok: true, fields: { provider: 'p', model: 'm' } })
    expect(routeRequest({ provider: 'p', model: 'm', reasoningEffort: 'high' }))
      .toEqual({ ok: true, fields: { provider: 'p', model: 'm', effort: 'high' } })
    expect(routeRequest({ provider: '', model: '', chain: 'free', reasoningEffort: 'low' }))
      .toEqual({ ok: true, fields: { group: 'free', effort: 'low' } })
  })

  it('sends only the first model of a non-free group and reports the group head', () => {
    const lookup = (id: string) => id === 'stable'
      ? group('stable', 'Stable', [
        { provider: 'first-provider', model: 'first-model', effort: 'high' },
        { provider: 'second-provider', model: 'second-model' },
      ])
      : undefined
    expect(routeRequest({ provider: '', model: '', chain: 'stable' }, lookup)).toEqual({
      ok: true,
      fields: { group: 'stable', provider: 'first-provider', model: 'first-model', effort: 'high' },
    })
    expect(routeHint({ provider: '', model: '', chain: 'stable' }, lookup)).toEqual({
      kind: 'head', group: 'Stable', provider: 'first-provider', model: 'first-model',
    })
  })

  it('returns a typed error for a missing or empty group instead of falling back to free', () => {
    const lookup = (id: string) => id === 'empty' ? group('empty', 'Empty', []) : undefined
    expect(routeRequest({ provider: '', model: '', chain: 'missing' }, lookup)).toMatchObject({
      ok: false, code: 'side-chat/route-unavailable',
    })
    expect(routeRequest({ provider: '', model: '', chain: 'empty' }, lookup)).toMatchObject({
      ok: false, code: 'side-chat/route-unavailable',
    })
    expect(routeHint({ provider: '', model: '', chain: 'missing' }, lookup)).toEqual({
      kind: 'unavailable', group: 'missing',
    })
  })
})

describe('default route', () => {
  it('stores a picked model or group as the default for new side chats', async () => {
    const mutate = vi.fn(async () => ({ ok: true }))
    const describeSettings = async () => ({ ok: true as const, value: { namespaces: [{ ns: 'side-chat', value: { defaultRoute: 'free' }, revision: 4 }] } })
    const face = createSideChatFace({ sideChat: {} } as never, { describe: describeSettings, mutate })
    await face.saveDefaultRoute?.({ provider: 'p', model: 'vendor/m' })
    await face.saveDefaultRoute?.({ provider: '', model: '', chain: 'stable' })
    expect(mutate.mock.calls).toEqual([
      ['side-chat', [{ op: 'set', path: ['defaultRoute'], value: 'p/vendor/m' }], 4],
      ['side-chat', [{ op: 'set', path: ['defaultRoute'], value: 'stable' }], 4],
    ])
  })
})

describe('draft persistence', () => {
  it('keeps the draft, active thread, and route per session and falls back safely', () => {
    expect(loadDraft(SESSION)).toBe('')
    expect(loadActiveThread(SESSION)).toBeUndefined()
    expect(loadRoute(SESSION)).toEqual(FREE_ROUTE)
    saveDraft(SESSION, 'half-written question')
    saveActiveThread(SESSION, 'thread-9')
    saveRoute(SESSION, { provider: 'p', model: 'm', reasoningEffort: 'high' })
    expect(loadDraft(SESSION)).toBe('half-written question')
    expect(loadActiveThread(SESSION)).toBe('thread-9')
    expect(loadRoute(SESSION)).toEqual({ provider: 'p', model: 'm', reasoningEffort: 'high' })
    saveDraft(SESSION, '')
    saveActiveThread(SESSION, undefined)
    expect(loadDraft(SESSION)).toBe('')
    expect(loadActiveThread(SESSION)).toBeUndefined()
    localStorage.setItem(`dsh_side_chat_route_v1:${SESSION}`, '{not json')
    expect(loadRoute(SESSION)).toEqual(FREE_ROUTE)
    localStorage.setItem(`dsh_side_chat_route_v1:${SESSION}`, '{"provider":"","model":"","chain":""}')
    expect(loadRoute(SESSION)).toEqual(FREE_ROUTE)
  })
})

describe('sideChatErrorKey', () => {
  it('maps every typed side-chat code and falls back for unknown or missing codes', () => {
    for (const code of Object.keys(SIDE_CHAT_ERROR_KEYS)) {
      expect(sideChatErrorKey(code)).toBe(SIDE_CHAT_ERROR_KEYS[code])
    }
    expect(sideChatErrorKey('side-chat/unknown')).toBe('error.failed')
    expect(sideChatErrorKey(undefined)).toBe('error.unknown')
  })
})
