/**
 * Read-only session access for side chat through the session-query service,
 * which prefers a live session and falls back to persisted storage. Never
 * appends.
 *
 * @module @deepseek-ai/dsh-api-side-chat/session-read
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import { SideChatError } from './model.ts'

/** One read-only snapshot of a session's header and events. */
export interface SessionSnapshot {
  /** Session header. */
  readonly header: SessionHeader
  /** Events in log order. */
  readonly events: readonly SessionEvent[]
}

/** Join only text blocks in content order. */
export function contentText(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
}

/** Extract searchable text from one event, including plugin-owned events such as compaction summaries. */
export function eventText(event: SessionEvent): string {
  switch (event.type) {
    case 'user/message':
      return contentText(event.data.content)
    case 'assistant/message':
      return contentText(event.data.message.content)
    case 'tool/call':
      return `${event.data.name} ${event.data.arguments}`
    case 'tool/result':
      return contentText(event.data.message.content)
    default: {
      const data = event.data as unknown
      if (data !== null && typeof data === 'object') {
        const summary = (data as { summary?: unknown }).summary
        if (typeof summary === 'string') return summary
        try {
          return JSON.stringify(data)
        } catch {
          return ''
        }
      }
      return ''
    }
  }
}

/**
 * Read a session's header and events without mutating it.
 * @param ctx - context exposing the optional `sessionQuery` service.
 * @param sessionId - live or persisted session id.
 * @param signal - optional cancellation.
 * @returns the header and events.
 * @throws {SideChatError} when the session cannot be found.
 */
export async function readSessionEvents(
  ctx: Context,
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionSnapshot> {
  const query = ctx.get('sessionQuery')
  if (query === undefined) {
    throw new SideChatError('side-chat/session-query-unavailable', 'The session-query service is not mounted.')
  }
  try {
    using observation = await query.observeSession(
      sessionId as SessionId,
      { projectionMode: 'none', ...signal === undefined ? {} : { signal } },
    )
    return { header: observation.header, events: observation.events }
  } catch (error) {
    if (signal?.aborted === true) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
    if (error instanceof SideChatError) throw error
    const code = error instanceof SessionQueryError
      ? error.code
      : error !== null && typeof error === 'object' && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined
    if (code === 'SESSION_QUERY_ABORTED') throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
    if (code === 'SESSION_QUERY_CORRUPT_SESSION' || code === 'SESSION_QUERY_SOURCE_CONFLICT') {
      throw new SideChatError('side-chat/session-corrupt', `Session log is corrupt: ${sessionId}`)
    }
    if (code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
      throw new SideChatError('side-chat/session-not-found', `Session not found: ${sessionId}`)
    }
    throw new SideChatError(
      'side-chat/failed',
      error instanceof Error ? error.message : `Failed to read session: ${sessionId}`,
    )
  }
}
