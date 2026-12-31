// @vitest-environment jsdom
/** Route mapping, draft persistence, and typed error keys. */
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { FREE_ROUTE, routeRequest } from '../src/client/face.ts'
import {
  loadActiveThread, loadDraft, loadRoute, saveActiveThread, saveDraft, saveRoute,
} from '../src/client/draft.ts'
import { SIDE_CHAT_ERROR_KEYS, sideChatErrorKey } from '../src/client/errors.ts'

const SESSION = 'face-session' as SessionId

afterEach(() => { localStorage.clear() })

describe('routeRequest', () => {
  it('keeps the free group group-only and sends concrete provider/model pairs', () => {
    expect(routeRequest(FREE_ROUTE)).toEqual({})
    expect(routeRequest({ provider: 'p', model: 'm' })).toEqual({ provider: 'p', model: 'm' })
    expect(routeRequest({ provider: 'p', model: 'm', reasoningEffort: 'high' }))
      .toEqual({ provider: 'p', model: 'm', effort: 'high' })
    expect(routeRequest({ provider: '', model: '', chain: 'free', reasoningEffort: 'low' }))
      .toEqual({ effort: 'low' })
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
