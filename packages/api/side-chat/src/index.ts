/**
 * Side chat: a read-only, bounded, in-memory question/answer surface over a
 * session. It runs a small tool loop directly on `ctx.llm.stream` with a fixed
 * read-only tool set, so nothing appears in chat lists and the main session's
 * log is never modified.
 *
 * @module @deepseek-ai/dsh-api-side-chat
 */

import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { createAssistantMessage, createUserMessage, type Message } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-subagent'
import { buildSideChatContext } from './context.ts'
import { runSideChatLoop } from './loop.ts'
import { SideChatError, resolveSideChatRoute, type SideChatRoute } from './model.ts'
import { readSessionEvents } from './session-read.ts'
import { DEFAULT_SENSITIVE_FOLDER_PATTERNS, DEFAULT_SENSITIVE_PATTERNS, buildSideChatTools } from './tools.ts'
import type {
  SideChatAnswer,
  SideChatAskRequest,
  SideChatThreadRequest,
  SideChatThreadsRequest,
  SideChatThreadView,
  SideChatTurnView,
} from './types.ts'

export * from './context.ts'
export * from './loop.ts'
export * from './model.ts'
export * from './session-read.ts'
export * from './tools.ts'
export * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Read-only side chat over a session. */
    sideChat: SideChatService
  }
}

/** Service config for the side chat plugin. */
export interface SideChatConfig {
  /** Maximum in-memory threads kept per session. */
  readonly maxThreadsPerSession?: number
  /** Maximum in-memory threads kept in total. */
  readonly maxThreadsTotal?: number
  /** Maximum side-chat asks running at once. */
  readonly maxParallelAsks?: number
  /** Maximum model turns (tool rounds) per ask; 8 leaves room for log and file reads. */
  readonly maxTurns?: number
  /** Output-token cap per model call; 4096 covers reasoning plus a visible answer on free reasoning models. */
  readonly maxTokens?: number
  /** End-to-end time budget per ask in milliseconds; 120 s covers slow free reasoning models. */
  readonly timeoutMs?: number
  /** Context window in tokens used to size the built context. */
  readonly contextWindowTokens?: number
  /** Sensitive path patterns refused or skipped by the file tools; defaults to {@link DEFAULT_SENSITIVE_PATTERNS}. */
  readonly sensitivePaths?: readonly string[]
  /** Sensitive folder patterns checked against the absolute path too; defaults to {@link DEFAULT_SENSITIVE_FOLDER_PATTERNS}. */
  readonly sensitiveFolderPaths?: readonly string[]
  /** Default route for new side chats: `free`, a group id, or `provider/model`. */
  readonly defaultRoute?: string | { get(): string }
}

/** Validated config. */
export const Config = Schema.object({
  maxThreadsPerSession: Schema.number().min(1).default(8),
  maxThreadsTotal: Schema.number().min(1).default(64),
  maxParallelAsks: Schema.number().min(1).default(2),
  maxTurns: Schema.number().min(1).default(8),
  maxTokens: Schema.number().min(1).default(4096),
  timeoutMs: Schema.number().min(1).default(120_000),
  contextWindowTokens: Schema.number().min(1).default(8192),
  sensitivePaths: Schema.array(Schema.string()).default([...DEFAULT_SENSITIVE_PATTERNS]),
  sensitiveFolderPaths: Schema.array(Schema.string()).default([...DEFAULT_SENSITIVE_FOLDER_PATTERNS]),
  // Volatile: the panel's model picker edits it live, without a remount that would drop open threads.
  defaultRoute: Schema.string().default('free').volatile(),
})

interface ResolvedConfig {
  readonly maxThreadsPerSession: number
  readonly maxThreadsTotal: number
  readonly maxParallelAsks: number
  readonly maxTurns: number
  readonly maxTokens: number
  readonly timeoutMs: number
  readonly contextWindowTokens: number
  readonly sensitivePaths: readonly string[]
  readonly sensitiveFolderPaths: readonly string[]
  /** Read per ask: a settings write updates the live value in place. */
  readonly defaultRoute: () => string
}

interface ThreadTurnState {
  readonly question: string
  answer?: string | undefined
  provider?: string | undefined
  model?: string | undefined
  asOfSeq: number
  asOf: number
  truncated: boolean
  error?: string | undefined
  errorCode?: string | undefined
  readonly time: number
  running: boolean
}

interface ThreadState {
  readonly threadId: string
  readonly sessionId: string
  readonly question: string
  answer?: string | undefined
  provider?: string | undefined
  model?: string | undefined
  asOfSeq: number
  asOf: number
  running: boolean
  truncated: boolean
  error?: string | undefined
  errorCode?: string | undefined
  readonly createdAt: number
  updatedAt: number
  controller?: AbortController | undefined
  turns: ThreadTurnState[]
}

/** Maximum turns retained per thread and returned in the thread view. */
export const MAX_THREAD_TURNS = 20

/** Build plain question/answer replay messages from completed turns, newest within budget. */
function buildReplayHistory(turns: readonly ThreadTurnState[], maxChars = 32_000): Message[] {
  const selected: ThreadTurnState[] = []
  let used = 0
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    if (turn === undefined || turn.answer === undefined) continue
    const size = turn.question.length + turn.answer.length + 128
    if (used + size > maxChars && selected.length > 0) break
    used += size
    selected.push(turn)
  }
  selected.reverse()
  const messages: Message[] = []
  for (const turn of selected) {
    messages.push(createUserMessage({
      content: [{ type: 'text', text: turn.question }],
      source: { kind: 'user' },
    }))
    messages.push(createAssistantMessage({
      content: [{ type: 'text', text: turn.answer ?? '' }],
      source: { provider: turn.provider ?? '', model: turn.model ?? '' },
    }))
  }
  return messages
}

/** Validate a caller-supplied thread id: 1-128 chars, no whitespace or path separators. */
function normalizeThreadId(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new SideChatError('side-chat/invalid-thread-id', 'A thread id must be a string.')
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(trimmed)) {
    throw new SideChatError(
      'side-chat/invalid-thread-id',
      'A thread id must be 1-128 characters of letters, digits, dot, underscore, colon, or hyphen, starting with a letter or digit.',
    )
  }
  return trimmed
}

function resolveConfig(config: SideChatConfig): ResolvedConfig {
  return {
    maxThreadsPerSession: config.maxThreadsPerSession ?? 8,
    maxThreadsTotal: config.maxThreadsTotal ?? 64,
    maxParallelAsks: config.maxParallelAsks ?? 2,
    maxTurns: config.maxTurns ?? 8,
    maxTokens: config.maxTokens ?? 4096,
    timeoutMs: config.timeoutMs ?? 120_000,
    contextWindowTokens: config.contextWindowTokens ?? 8192,
    sensitivePaths: config.sensitivePaths ?? DEFAULT_SENSITIVE_PATTERNS,
    sensitiveFolderPaths: config.sensitiveFolderPaths ?? DEFAULT_SENSITIVE_FOLDER_PATTERNS,
    defaultRoute: () => {
      const value = config.defaultRoute
      return (typeof value === 'object' ? value.get() : value) ?? 'free'
    },
  }
}

/** Resolve the model's effective prompt window, falling back to the configured size. */
async function resolveContextWindowTokens(
  ctx: Context,
  route: SideChatRoute,
  fallback: number,
  signal: AbortSignal,
): Promise<number> {
  const llm = ctx.get('llm') as {
    effectiveWindow?: (
      provider: string,
      model: string,
      signal?: AbortSignal,
    ) => Promise<{ promptTokens?: number; contextWindow?: number }>
  } | undefined
  if (llm?.effectiveWindow === undefined) return fallback
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => { reject(new SideChatError('side-chat/stopped', 'Side chat was stopped.')) }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const window = await Promise.race([llm.effectiveWindow(route.provider, route.model, signal), aborted])
    const tokens = window.promptTokens ?? window.contextWindow
    if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) return Math.floor(tokens)
  } catch (error) {
    if (signal.aborted) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
    if (error instanceof SideChatError) throw error
    // A route that cannot report its window keeps the conservative configured size.
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
  return fallback
}

function toTurnView(turn: ThreadTurnState): SideChatTurnView {
  return {
    question: turn.question,
    ...turn.answer === undefined ? {} : { answer: turn.answer },
    ...turn.provider === undefined ? {} : { provider: turn.provider },
    ...turn.model === undefined ? {} : { model: turn.model },
    asOfSeq: turn.asOfSeq,
    asOf: turn.asOf,
    truncated: turn.truncated,
    ...turn.error === undefined ? {} : { error: turn.error },
    ...turn.errorCode === undefined ? {} : { errorCode: turn.errorCode },
    time: turn.time,
    running: turn.running,
  }
}

function toView(thread: ThreadState): SideChatThreadView {
  return {
    threadId: thread.threadId,
    sessionId: thread.sessionId,
    question: thread.question,
    ...thread.answer === undefined ? {} : { answer: thread.answer },
    ...thread.provider === undefined ? {} : { provider: thread.provider },
    ...thread.model === undefined ? {} : { model: thread.model },
    asOfSeq: thread.asOfSeq,
    asOf: thread.asOf,
    running: thread.running,
    truncated: thread.truncated,
    ...thread.error === undefined ? {} : { error: thread.error },
    ...thread.errorCode === undefined ? {} : { errorCode: thread.errorCode },
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    turns: thread.turns.map(toTurnView),
  }
}

/**
 * Host service exposing the `sideChat` Remote namespace.
 */
export class SideChatService extends TypertRemoteService {
  static Config = Config
  static inject = ['llm']

  private readonly config: ResolvedConfig
  private readonly threadStore = new Map<string, ThreadState>()
  private activeAsks = 0

  /**
   * @param ctx - owning Host context.
   * @param config - bounds for threads, turns, output, time, and parallelism.
   */
  constructor(ctx: Context, config: SideChatConfig = {}) {
    super(ctx, 'sideChat', { namespace: 'sideChat' })
    this.config = resolveConfig(config)
    ctx.effect(() => () => {
      for (const thread of this.threadStore.values()) thread.controller?.abort()
      this.threadStore.clear()
    }, 'side-chat: threads')
  }

  /**
   * Ask a question about a session. Runs a bounded read-only tool loop and
   * returns the answer with the point of the session it is based on.
   * @param request - session, question, optional thread, and optional explicit route.
   * @returns the answer, route, as-of marker, and running state.
   */
  @Remote
  async ask(request: SideChatAskRequest): Promise<SideChatAnswer> {
    return await this.call(async () => {
      const sessionId = typeof request.sessionId === 'string' ? request.sessionId.trim() : ''
      const question = typeof request.question === 'string' ? request.question.trim() : ''
      if (sessionId === '') throw new SideChatError('side-chat/session-not-found', 'A sessionId is required.')
      if (question === '') throw new SideChatError('side-chat/failed', 'A question is required.')
      if (this.activeAsks >= this.config.maxParallelAsks) {
        throw new SideChatError('side-chat/busy', 'Too many side-chat asks are running at once.')
      }
      const route = resolveSideChatRoute(this.ctx, request, this.config.defaultRoute())
      // Register or find the thread before any await so a UI can stop or close
      // a new thread immediately, even before the session read finishes.
      const thread = this.acquireThread(request, sessionId, question, Date.now())
      const controller = new AbortController()
      const timer = { timedOut: false }
      const timeout = setTimeout(() => {
        timer.timedOut = true
        controller.abort()
      }, this.config.timeoutMs)
      timeout.unref()
      this.activeAsks += 1
      const now = Date.now()
      const turn: ThreadTurnState = {
        question,
        asOfSeq: -1,
        asOf: now,
        truncated: false,
        time: now,
        running: true,
      }
      thread.turns.push(turn)
      if (thread.turns.length > MAX_THREAD_TURNS) thread.turns.splice(0, thread.turns.length - MAX_THREAD_TURNS)
      thread.controller = controller
      thread.running = true
      thread.answer = undefined
      thread.provider = undefined
      thread.model = undefined
      thread.truncated = false
      thread.error = undefined
      thread.errorCode = undefined
      thread.asOfSeq = -1
      thread.asOf = now
      thread.updatedAt = now
      const isAborted = (): boolean => controller.signal.aborted
      try {
        const snapshot = await readSessionEvents(this.ctx, sessionId, controller.signal)
        if (isAborted()) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
        const workspace = snapshot.header.cwd
        const contextWindowTokens = await resolveContextWindowTokens(this.ctx, route, this.config.contextWindowTokens, controller.signal)
        if (isAborted()) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
        const context = buildSideChatContext({
          events: snapshot.events,
          question,
          ...workspace === undefined ? {} : { workspace },
          contextWindowTokens,
        })
        turn.asOfSeq = context.asOfSeq
        turn.asOf = context.asOf
        thread.asOfSeq = context.asOfSeq
        thread.asOf = context.asOf
        const tools = buildSideChatTools({
          ctx: this.ctx,
          sessionId,
          ...workspace === undefined ? {} : { workspace },
          events: snapshot.events,
          sensitivePaths: this.config.sensitivePaths,
          sensitiveFolderPaths: this.config.sensitiveFolderPaths,
        })
        const result = await runSideChatLoop({
          ctx: this.ctx,
          route,
          system: context.system,
          user: context.user,
          question: context.question,
          tools,
          signal: controller.signal,
          maxTurns: this.config.maxTurns,
          maxTokens: this.config.maxTokens,
          contextWindowTokens,
          history: buildReplayHistory(thread.turns),
        })
        turn.answer = result.answer
        turn.provider = result.provider
        turn.model = result.model
        turn.truncated = result.truncated
        turn.error = undefined
        turn.errorCode = undefined
        turn.running = false
        thread.answer = result.answer
        thread.provider = result.provider
        thread.model = result.model
        thread.truncated = result.truncated
        thread.asOfSeq = context.asOfSeq
        thread.asOf = context.asOf
        thread.running = false
        thread.updatedAt = Date.now()
        return {
          threadId: thread.threadId,
          answer: result.answer,
          provider: result.provider,
          model: result.model,
          asOfSeq: context.asOfSeq,
          asOf: context.asOf,
          running: false,
          truncated: result.truncated,
        }
      } catch (error) {
        const sideError = timer.timedOut
          ? new SideChatError('side-chat/timeout', `Side chat exceeded ${String(this.config.timeoutMs)} ms.`)
          : error instanceof SideChatError
            ? error
            : new SideChatError('side-chat/failed', error instanceof Error ? error.message : String(error))
        turn.error = sideError.message
        turn.errorCode = sideError.code
        turn.running = false
        thread.running = false
        thread.answer = undefined
        thread.provider = undefined
        thread.model = undefined
        thread.truncated = false
        thread.updatedAt = Date.now()
        thread.error = sideError.message
        thread.errorCode = sideError.code
        throw sideError
      } finally {
        clearTimeout(timeout)
        thread.controller = undefined
        this.activeAsks -= 1
      }
    })
  }

  /**
   * List in-memory threads for one session.
   * @param request - session whose threads are listed.
   * @returns thread views in creation order.
   */
  @Remote
  async threads(request: SideChatThreadsRequest): Promise<readonly SideChatThreadView[]> {
    return await this.call(() => {
      const sessionId = typeof request.sessionId === 'string' ? request.sessionId.trim() : ''
      return [...this.threadStore.values()]
        .filter(thread => thread.sessionId === sessionId)
        .sort((left, right) => left.createdAt - right.createdAt)
        .map(toView)
    })
  }

  /**
   * Stop a running thread without removing it.
   * @param request - thread to stop.
   * @returns true when the thread existed.
   */
  @Remote
  async stop(request: SideChatThreadRequest): Promise<boolean> {
    return await this.call(() => {
      const thread = this.threadStore.get(request.threadId)
      if (thread === undefined) return false
      if (thread.controller !== undefined) thread.controller.abort()
      else thread.running = false
      thread.updatedAt = Date.now()
      return true
    })
  }

  /**
   * Stop and remove a thread.
   * @param request - thread to close.
   * @returns true when the thread existed.
   */
  @Remote
  async close(request: SideChatThreadRequest): Promise<boolean> {
    return await this.call(() => {
      const thread = this.threadStore.get(request.threadId)
      if (thread === undefined) return false
      thread.controller?.abort()
      this.threadStore.delete(request.threadId)
      return true
    })
  }

  private acquireThread(
    request: SideChatAskRequest,
    sessionId: string,
    question: string,
    now: number,
  ): ThreadState {
    const requestedThreadId = normalizeThreadId(request.threadId)
    const requestedNewId = normalizeThreadId(request.newThreadId)
    if (requestedThreadId !== undefined && requestedNewId !== undefined) {
      throw new SideChatError('side-chat/invalid-thread-id', 'Supply either threadId or newThreadId, not both.')
    }
    if (requestedThreadId !== undefined) {
      const existing = this.threadStore.get(requestedThreadId)
      if (existing === undefined) {
        throw new SideChatError('side-chat/thread-not-found', `Thread not found: ${requestedThreadId}`)
      }
      if (existing.sessionId !== sessionId) {
        throw new SideChatError('side-chat/thread-not-found', `Thread ${requestedThreadId} belongs to another session.`)
      }
      if (existing.running) throw new SideChatError('side-chat/busy', 'That thread is already running.')
      existing.updatedAt = now
      return existing
    }
    const threadId = requestedNewId ?? randomUUID()
    if (requestedNewId !== undefined && this.threadStore.has(threadId)) {
      throw new SideChatError('side-chat/thread-exists', `Thread already exists: ${threadId}`)
    }
    return this.createThread(threadId, sessionId, question, now)
  }

  private createThread(
    threadId: string,
    sessionId: string,
    question: string,
    now: number,
  ): ThreadState {
    const perSession = [...this.threadStore.values()].filter(thread => thread.sessionId === sessionId)
    if (perSession.length >= this.config.maxThreadsPerSession) {
      const victim = perSession
        .filter(thread => !thread.running)
        .sort((left, right) => left.updatedAt - right.updatedAt)[0]
      if (victim === undefined) {
        throw new SideChatError('side-chat/limit', 'Too many side-chat threads for this session.')
      }
      this.threadStore.delete(victim.threadId)
    }
    if (this.threadStore.size >= this.config.maxThreadsTotal) {
      const victim = [...this.threadStore.values()]
        .filter(thread => !thread.running)
        .sort((left, right) => left.updatedAt - right.updatedAt)[0]
      if (victim === undefined) {
        throw new SideChatError('side-chat/limit', 'Too many side-chat threads.')
      }
      this.threadStore.delete(victim.threadId)
    }
    const thread: ThreadState = {
      threadId,
      sessionId,
      question,
      asOfSeq: -1,
      asOf: now,
      running: false,
      truncated: false,
      createdAt: now,
      updatedAt: now,
      turns: [],
    }
    this.threadStore.set(threadId, thread)
    return thread
  }

  private async call<T>(fn: () => Promise<T> | T): Promise<T> {
    try {
      return await fn()
    } catch (error) {
      if (error instanceof RemoteError) throw error
      if (error instanceof SideChatError) throw new RemoteError(error.code, error.message, {})
      throw new RemoteError('side-chat/failed', error instanceof Error ? error.message : String(error), {})
    }
  }
}

export default SideChatService
