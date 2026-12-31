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
import type { Message } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-subagent'
import { buildSideChatContext } from './context.ts'
import { boundSideChatHistory, runSideChatLoop, sanitizeSideChatHistory } from './loop.ts'
import { SideChatError, resolveSideChatRoute, type SideChatRoute } from './model.ts'
import { readSessionEvents } from './session-read.ts'
import { DEFAULT_SENSITIVE_PATTERNS, buildSideChatTools } from './tools.ts'
import type {
  SideChatAnswer,
  SideChatAskRequest,
  SideChatThreadRequest,
  SideChatThreadsRequest,
  SideChatThreadView,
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
}

interface ThreadState {
  readonly threadId: string
  readonly sessionId: string
  question: string
  answer?: string
  provider?: string
  model?: string
  asOfSeq: number
  asOf: number
  running: boolean
  truncated: boolean
  error?: string | undefined
  readonly createdAt: number
  updatedAt: number
  controller?: AbortController | undefined
  messages: Message[]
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
  }
}

/** Resolve the model's effective prompt window, falling back to the configured size. */
async function resolveContextWindowTokens(ctx: Context, route: SideChatRoute, fallback: number): Promise<number> {
  try {
    const llm = ctx.get('llm') as {
      effectiveWindow?: (provider: string, model: string) => Promise<{ promptTokens?: number; contextWindow?: number }>
    } | undefined
    if (llm?.effectiveWindow === undefined) return fallback
    const window = await llm.effectiveWindow(route.provider, route.model)
    const tokens = window.promptTokens ?? window.contextWindow
    if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) return Math.floor(tokens)
  } catch {
    // A route that cannot report its window keeps the conservative configured size.
  }
  return fallback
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
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
  }
}

/**
 * Host service exposing the `sideChat` Remote namespace.
 */
export class SideChatService extends TypertRemoteService {
  static Config = Config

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
      const route = resolveSideChatRoute(this.ctx, request)
      const controller = new AbortController()
      const timer = { timedOut: false }
      const timeout = setTimeout(() => {
        timer.timedOut = true
        controller.abort()
      }, this.config.timeoutMs)
      timeout.unref()
      this.activeAsks += 1
      const acquired: ThreadState[] = []
      const transcript: Message[] = []
      try {
        const snapshot = await readSessionEvents(this.ctx, sessionId, controller.signal)
        const workspace = snapshot.header.cwd
        const contextWindowTokens = await resolveContextWindowTokens(this.ctx, route, this.config.contextWindowTokens)
        const context = buildSideChatContext({
          events: snapshot.events,
          question,
          ...workspace === undefined ? {} : { workspace },
          contextWindowTokens,
        })
        const thread = this.acquireThread(request.threadId, sessionId, question, context.asOfSeq, context.asOf)
        acquired.push(thread)
        thread.controller = controller
        thread.running = true
        thread.error = undefined
        thread.updatedAt = Date.now()
        const tools = buildSideChatTools({
          ctx: this.ctx,
          sessionId,
          ...workspace === undefined ? {} : { workspace },
          events: snapshot.events,
          sensitivePaths: this.config.sensitivePaths,
        })
        const result = await runSideChatLoop({
          ctx: this.ctx,
          route,
          system: context.system,
          user: context.user,
          tools,
          signal: controller.signal,
          maxTurns: this.config.maxTurns,
          maxTokens: this.config.maxTokens,
          contextWindowTokens,
          history: thread.messages,
          transcript,
        })
        thread.messages = boundSideChatHistory(sanitizeSideChatHistory(transcript))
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
        const thread = acquired[0]
        if (thread !== undefined) {
          if (transcript.length > 0) thread.messages = boundSideChatHistory(sanitizeSideChatHistory(transcript))
          thread.running = false
          thread.updatedAt = Date.now()
          thread.error = sideError.message
        }
        throw sideError
      } finally {
        clearTimeout(timeout)
        const thread = acquired[0]
        if (thread !== undefined) thread.controller = undefined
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
    threadId: string | undefined,
    sessionId: string,
    question: string,
    asOfSeq: number,
    asOf: number,
  ): ThreadState {
    const now = Date.now()
    const requested = typeof threadId === 'string' ? threadId.trim() : ''
    if (requested !== '') {
      const existing = this.threadStore.get(requested)
      if (existing === undefined) {
        throw new SideChatError('side-chat/thread-not-found', `Thread not found: ${requested}`)
      }
      if (existing.sessionId !== sessionId) {
        throw new SideChatError('side-chat/thread-not-found', `Thread ${requested} belongs to another session.`)
      }
      if (existing.running) throw new SideChatError('side-chat/busy', 'That thread is already running.')
      existing.asOfSeq = asOfSeq
      existing.asOf = asOf
      existing.updatedAt = now
      return existing
    }
    return this.createThread(randomUUID(), sessionId, question, asOfSeq, asOf, now)
  }

  private createThread(
    threadId: string,
    sessionId: string,
    question: string,
    asOfSeq: number,
    asOf: number,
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
      asOfSeq,
      asOf,
      running: false,
      truncated: false,
      createdAt: now,
      updatedAt: now,
      messages: [],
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
