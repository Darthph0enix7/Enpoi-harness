/**
 * Per-session side chat drafts, active thread, and route persistence.
 *
 * The panel is a tab that unmounts when closed, so the draft, the selected
 * thread, and the chosen model route live in localStorage keyed by session.
 */
import type { ModelSelection } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { FREE_ROUTE } from './face.ts'

const DRAFT_PREFIX = 'dsh_side_chat_draft_v1:'
const THREAD_PREFIX = 'dsh_side_chat_thread_v1:'
const ROUTE_PREFIX = 'dsh_side_chat_route_v1:'

function read(key: string): string | undefined {
  try {
    return localStorage.getItem(key) ?? undefined
  } catch {
    return undefined
  }
}

function write(key: string, value: string | undefined): void {
  try {
    if (value === undefined || value === '') localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    // Storage can be unavailable in private or embedded contexts; the panel still works.
  }
}

/** Load the saved draft for one session. */
export function loadDraft(sessionId: SessionId): string {
  return read(`${DRAFT_PREFIX}${sessionId}`) ?? ''
}

/** Save or clear the draft for one session. */
export function saveDraft(sessionId: SessionId, text: string): void {
  write(`${DRAFT_PREFIX}${sessionId}`, text)
}

/** Load the saved active thread id for one session. */
export function loadActiveThread(sessionId: SessionId): string | undefined {
  const value = read(`${THREAD_PREFIX}${sessionId}`)
  return value === undefined || value === '' ? undefined : value
}

/** Save or clear the active thread id for one session. */
export function saveActiveThread(sessionId: SessionId, threadId: string | undefined): void {
  write(`${THREAD_PREFIX}${sessionId}`, threadId)
}

/** Whether a model route was explicitly saved for one session. */
export function hasSavedRoute(sessionId: SessionId): boolean {
  return read(`${ROUTE_PREFIX}${sessionId}`) !== undefined
}

/** Load the saved model route for one session, falling back to the free group. */
export function loadRoute(sessionId: SessionId): ModelSelection {
  const raw = read(`${ROUTE_PREFIX}${sessionId}`)
  if (raw === undefined) return FREE_ROUTE
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return FREE_ROUTE
    const value = parsed as Record<string, unknown>
    const provider = typeof value.provider === 'string' ? value.provider : ''
    const model = typeof value.model === 'string' ? value.model : ''
    const chain = typeof value.chain === 'string' && value.chain !== '' ? value.chain : undefined
    const reasoningEffort = typeof value.reasoningEffort === 'string' && value.reasoningEffort !== ''
      ? value.reasoningEffort
      : undefined
    if (provider === '' && model === '' && chain === undefined) return FREE_ROUTE
    return {
      provider,
      model,
      ...chain === undefined ? {} : { chain },
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
    }
  } catch {
    return FREE_ROUTE
  }
}

/** Save the chosen model route for one session. */
export function saveRoute(sessionId: SessionId, selection: ModelSelection): void {
  write(`${ROUTE_PREFIX}${sessionId}`, JSON.stringify(selection))
}
