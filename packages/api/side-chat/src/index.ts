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
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-subagent'
import { buildSideChatContext } from './context.ts'
import { runSideChatLoop } from './loop.ts'
import { SideChatError, resolveSideChatRoute } from './model.ts'
import { readSessionEvents } from './session-read.ts'
import { buildSideChatTools } from './tools.ts'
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
  /** Maximum model turns (tool rounds) per ask. */
  readonly maxTurns?: number
  /** Output-token cap per model call. */
  readonly maxTokens?: number
  /** End-to-end time budget per ask in milliseconds. */
  readonly timeoutMs?: number
  /** Context window in tokens used to size the built context. */
  readonly contextWindowTokens?: number
}

/** Validated config. */
export const Config = Schema.object({
  maxThreadsPerSession: Schema.number().min(1).default(8),
  maxThreadsTotal: Schema.number().min(1).default(64),
  maxParallelAsks: Schema.number().min(1).default(2),
  maxTurns: Schema.number().min(1).default(4),
  maxTokens: Schema.number().min(1).default(1024),
  timeoutMs: Schema.number().min(1).default(30_000),
  contextWindowTokens: Schema.number().min(1).default(8192),
})

interface ResolvedConfig {
  readonly maxThreadsPerSession: number
  readonly maxThreadsTotal: number
  readonly maxParallelAsks: number
  readonly maxTurns: number
  readonly maxTokens: number
  readonly timeoutMs: number
  readonly contextWindowTokens: number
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
  error?: string | undefined
  readonly createdAt: number
  updatedAt: number
  controller?: AbortController | undefined
}

function resolveConfig(config: SideChatConfig): ResolvedConfig {
  return {
    maxThreadsPerSession: config.maxThreadsPerSession ?? 8,
    maxThreadsTotal: config.maxThreadsTotal ?? 64,
    maxParallelAsks: config.maxParallelAsks ?? 2,
    maxTurns: config.maxTurns ?? 4,
    maxTokens: config.maxTokens ?? 1024,
    timeoutMs: config.timeoutMs ?? 30_000,
    contextWindowTokens: config.contextWindowTokens ?? 8192,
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
      const route = resolveSideChatRoute(this.ctx, request)
      const snapshot = await readSessionEvents(this.ctx, sessionId)
      const workspace = snapshot.header.cwd
      const context = buildSideChatContext({
        events: snapshot.events,
        question,
        ...workspace === undefined ? {} : { workspace },
        contextWindowTokens: this.config.contextWindowTokens,
      })
      if (this.activeAsks >= this.config.maxParallelAsks) {
        throw new SideChatError('side-chat/busy', 'Too many side-chat asks are running at once.')
      }
      const thread = this.acquireThread(request.threadId, sessionId, question, context.asOfSeq, context.asOf)
      this.activeAsks += 1
      const controller = new AbortController()
      thread.controller = controller
      thread.running = true
      thread.error = undefined
      thread.updatedAt = Date.now()
      let timedOut = false
      const didTimeOut = (): boolean => timedOut
      const timeout = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, this.config.timeoutMs)
      timeout.unref()
      try {
        const tools = buildSideChatTools({
          ctx: this.ctx,
          sessionId,
          ...workspace === undefined ? {} : { workspace },
          events: snapshot.events,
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
        })
        thread.answer = result.answer
        thread.provider = result.provider
        thread.model = result.model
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
        }
      } catch (error) {
        thread.running = false
        thread.updatedAt = Date.now()
        const sideError = didTimeOut()
          ? new SideChatError('side-chat/timeout', `Side chat exceeded ${String(this.config.timeoutMs)} ms.`)
          : error instanceof SideChatError
            ? error
            : new SideChatError('side-chat/failed', error instanceof Error ? error.message : String(error))
        thread.error = sideError.message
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
      thread.controller?.abort()
      thread.running = false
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
      if (existing !== undefined) {
        if (existing.running) throw new SideChatError('side-chat/busy', 'That thread is already running.')
        existing.question = question
        existing.asOfSeq = asOfSeq
        existing.asOf = asOf
        existing.updatedAt = now
        return existing
      }
      return this.createThread(requested, sessionId, question, asOfSeq, asOf, now)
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
      createdAt: now,
      updatedAt: now,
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
