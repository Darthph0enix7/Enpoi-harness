/**
 * Wire-facing types for the side chat Remote namespace.
 *
 * @module @deepseek-ai/dsh-api-side-chat/types
 */

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** No free model is available in the free model group. */
    'side-chat/no-free-model': {}
    /** Only one of provider/model was supplied. */
    'side-chat/invalid-route': {}
    /** The named session does not exist. */
    'side-chat/session-not-found': {}
    /** The named thread does not exist (evicted or lost in a restart). */
    'side-chat/thread-not-found': {}
    /** A caller-supplied new thread id is already in use. */
    'side-chat/thread-exists': {}
    /** A caller-supplied thread id is malformed or too long. */
    'side-chat/invalid-thread-id': {}
    /** The session-query service is not mounted. */
    'side-chat/session-query-unavailable': {}
    /** The session log is corrupt or conflicting. */
    'side-chat/session-corrupt': {}
    /** A thread or turn bound was reached. */
    'side-chat/limit': {}
    /** The question alone does not fit the model window. */
    'side-chat/question-too-large': {}
    /** The configured default model group is no longer available. */
    'side-chat/route-unavailable': {}
    /** Too many side-chat asks are running at once. */
    'side-chat/busy': {}
    /** The ask was stopped or cancelled. */
    'side-chat/stopped': {}
    /** The ask exceeded its time budget. */
    'side-chat/timeout': {}
    /** Unclassified side-chat failure. */
    'side-chat/failed': {}
  }
}

/** One side-chat question against a session. */
export interface SideChatAskRequest {
  /** Session whose log and workspace the answer is based on. */
  readonly sessionId: string
  /** The user's question. */
  readonly question: string
  /** Continue an existing in-memory thread instead of starting a new one. */
  readonly threadId?: string
  /** Model group id to use when no explicit provider/model is given (`free` is the free group). */
  readonly group?: string
  /** Start a new thread with this caller-supplied id (validated format and length). */
  readonly newThreadId?: string
  /** Explicit provider route; must be paired with `model`. */
  readonly provider?: string
  /** Explicit model id; must be paired with `provider`. */
  readonly model?: string
  /** Adapter-owned reasoning effort for the call. */
  readonly effort?: string
}

/** One completed (or still running) side-chat answer. */
export interface SideChatAnswer {
  /** In-memory thread identity. */
  readonly threadId: string
  /** Visible answer text; empty while the call is still running. */
  readonly answer: string
  /** Provider route that answered. */
  readonly provider: string
  /** Model id that answered. */
  readonly model: string
  /** Last main-session event seq the answer is based on. */
  readonly asOfSeq: number
  /** Unix epoch milliseconds of that event (or the ask time for an empty log). */
  readonly asOf: number
  /** Whether the thread is still running. */
  readonly running: boolean
  /** Whether the answer was cut by the model's output limit. */
  readonly truncated: boolean
}

/** One question/answer turn inside a side-chat thread. */
export interface SideChatTurnView {
  /** The question asked in this turn. */
  readonly question: string
  /** Visible answer text, when this turn produced one. */
  readonly answer?: string
  /** Provider route that answered this turn, when it answered. */
  readonly provider?: string
  /** Model id that answered this turn, when it answered. */
  readonly model?: string
  /** Last main-session event seq this turn is based on. */
  readonly asOfSeq: number
  /** Unix epoch milliseconds of that event (or the ask time for an empty log). */
  readonly asOf: number
  /** Whether this turn's answer was cut by the model's output limit. */
  readonly truncated: boolean
  /** Typed failure message when this turn failed. */
  readonly error?: string
  /** Typed failure code when this turn failed. */
  readonly errorCode?: string
  /** Unix epoch milliseconds the turn started. */
  readonly time: number
  /** Whether this turn is still running. */
  readonly running: boolean
}

/** One in-memory side-chat thread as listed by `threads`. */
export interface SideChatThreadView {
  /** In-memory thread identity. */
  readonly threadId: string
  /** Session the thread belongs to. */
  readonly sessionId: string
  /** The question that opened the thread. */
  readonly question: string
  /** Latest answer text, when one has been produced. */
  readonly answer?: string
  /** Provider route of the latest answer, when one has been produced. */
  readonly provider?: string
  /** Model id of the latest answer, when one has been produced. */
  readonly model?: string
  /** Last main-session event seq the thread is based on. */
  readonly asOfSeq: number
  /** Unix epoch milliseconds of that event. */
  readonly asOf: number
  /** Whether the thread is still running. */
  readonly running: boolean
  /** Whether the latest answer was cut by the model's output limit. */
  readonly truncated: boolean
  /** Typed failure message when the latest ask failed. */
  readonly error?: string
  /** Typed failure code when the latest ask failed. */
  readonly errorCode?: string
  /** Unix epoch milliseconds the thread was created. */
  readonly createdAt: number
  /** Unix epoch milliseconds the thread last changed. */
  readonly updatedAt: number
  /** Bounded list of turns in this thread, oldest first. */
  readonly turns: readonly SideChatTurnView[]
}

/** Request for `threads`. */
export interface SideChatThreadsRequest {
  /** Session whose threads are listed. */
  readonly sessionId: string
}

/** Request for `stop` and `close`. */
export interface SideChatThreadRequest {
  /** Thread identity. */
  readonly threadId: string
}
