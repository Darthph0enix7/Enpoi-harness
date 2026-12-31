/** Typed side-chat failure codes mapped to their localized copy keys. */
import type { SidebarChatKey } from './locales.ts'

/** Every typed side-chat failure code the Host can return. */
export const SIDE_CHAT_ERROR_KEYS: Readonly<Record<string, SidebarChatKey>> = {
  'side-chat/no-free-model': 'error.no-free-model',
  'side-chat/invalid-route': 'error.invalid-route',
  'side-chat/session-not-found': 'error.session-not-found',
  'side-chat/session-query-unavailable': 'error.session-query-unavailable',
  'side-chat/session-corrupt': 'error.session-corrupt',
  'side-chat/thread-not-found': 'error.thread-not-found',
  'side-chat/thread-exists': 'error.thread-exists',
  'side-chat/invalid-thread-id': 'error.invalid-thread-id',
  'side-chat/limit': 'error.limit',
  'side-chat/question-too-large': 'error.question-too-large',
  'side-chat/busy': 'error.busy',
  'side-chat/stopped': 'error.stopped',
  'side-chat/timeout': 'error.timeout',
  'side-chat/failed': 'error.failed',
  'side-chat/route-unavailable': 'error.route-unavailable',
}

/**
 * Resolve the copy key for one Remote failure code.
 * @param code - Remote failure code, when known.
 * @returns the localized error key.
 */
export function sideChatErrorKey(code: string | undefined): SidebarChatKey {
  if (code === undefined) return 'error.unknown'
  return SIDE_CHAT_ERROR_KEYS[code] ?? 'error.failed'
}
