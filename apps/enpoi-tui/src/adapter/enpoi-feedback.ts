/**
 * Session-level feedback over the Host's `sessionFeedback` Remote.
 *
 * The same owner-only endpoint the Web feedback dialog calls
 * (`sessionFeedback/record`): the Host appends the `feedback/record` event,
 * then runs its collect → triage → submit pipeline in the background. The TUI
 * sends the exact request shape the Web sends, including the share flags, so
 * the two surfaces cannot drift into different payloads.
 *
 * @module enpoi/feedback
 */

import { hostRpc } from './enpoi-admin.js'

/** One of the fixed feedback categories (durable Host vocabulary). */
export type FeedbackCategory =
  | 'task-result'
  | 'instruction-following'
  | 'product-interaction'
  | 'service-stability'
  | 'resource-cost'
  | 'security-privacy-permission'
  | 'other'

/** Categories in the order both surfaces present them. */
export const FEEDBACK_CATEGORIES: readonly FeedbackCategory[] = [
  'task-result',
  'instruction-following',
  'product-interaction',
  'service-stability',
  'resource-cost',
  'security-privacy-permission',
  'other',
]

/** Which optional payload sections the human shares. */
export interface FeedbackShareFlags {
  readonly systemInfo: boolean
  readonly context: boolean
  readonly session: boolean
  readonly message: boolean
}

/** One request for {@link recordSessionFeedback}. */
export interface SessionFeedbackRequest {
  readonly sessionId: string
  readonly text?: string
  readonly category?: FeedbackCategory
  readonly share: FeedbackShareFlags
  readonly submit?: boolean
}

/** What the Host reported after recording the remark. */
export interface SessionFeedbackValue {
  readonly recorded: true
  readonly submitted: { readonly id: string } | null
  readonly analysis: unknown
}

/** The Remote's discriminated result. */
type SessionFeedbackResult =
  | { readonly ok: true; readonly value: SessionFeedbackValue }
  | { readonly ok: false; readonly error: { readonly code: string; readonly sessionId?: string } }

/** A Host refusal the dialog can show verbatim. */
export class SessionFeedbackError extends Error {
  readonly code: string
  constructor(message: string, code = 'feedback-failed') {
    super(message)
    this.name = 'SessionFeedbackError'
    this.code = code
  }
}

/**
 * Record one Session remark and run the Host's pipeline.
 *
 * @param request - session, remark, category, and share flags.
 * @returns the Host's recorded/submitted/analysis value.
 * @throws {SessionFeedbackError} when the Host refuses or no live Session
 *   carries the id.
 */
export async function recordSessionFeedback(request: SessionFeedbackRequest): Promise<SessionFeedbackValue> {
  const result = await hostRpc<SessionFeedbackResult>('sessionFeedback/record', {
    request: {
      sessionId: request.sessionId,
      ...(request.text === undefined || request.text.trim() === '' ? {} : { text: request.text.trim() }),
      ...(request.category === undefined ? {} : { category: request.category }),
      share: request.share,
      submit: request.submit ?? true,
    },
  })
  if (result?.ok !== true) {
    const code = result?.error?.code ?? 'feedback-failed'
    throw new SessionFeedbackError(
      code === 'session-not-found' ? 'the session is no longer live' : code,
      code,
    )
  }
  return result.value
}
