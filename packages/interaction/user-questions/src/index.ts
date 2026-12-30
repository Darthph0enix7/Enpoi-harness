/**
 * Service Definition for the user-questions capability seam (`ctx.userQuestions`): a UI-backed service for
 * pausing an agent tool call until the human answers a question. The model-
 * facing tool lives in `@deepseek-ai/dsh-tool-ask-user`; UI packages compose
 * answerers on the Agent-scoped Cordis waterfall.
 *
 * @module @deepseek-ai/dsh-user-questions
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { createUserMessage, HarnessError, type MessageId, type ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import z from '@deepseek-ai/schemastery'
import { userQuestionProjectionDefinition, type UserQuestionProjectionState } from './projection.ts'
import { TimedQuestionWait } from './timed-wait.ts'
import {
  answerBatchFromText, childQuestionIdentity, DEFAULT_PARENT_TIMEOUT_SEC, frameQuestionsForUser,
  renderChildQuestionNotice, type ChildQuestionIdentity,
} from './child-questions.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    userQuestions: UserQuestionService
  }
}

import type {
  AskUserQuestionAnswer, AskUserQuestionItem, AskUserQuestionRequestEvent, PendingUserQuestion,
} from './types.ts'

export type {
  AskUserQuestionAnswer, AskUserQuestionAnswerItem, AskUserQuestionIntent, AskUserQuestionItem,
  AskUserQuestionOption, PendingUserQuestion, SettledUserQuestion, UserQuestionProjectionView,
  UserQuestionState, SubagentQuestionMessageSource,
} from './types.ts'
export { DEFAULT_PARENT_TIMEOUT_SEC } from './child-questions.ts'
export type { ChildQuestionIdentity } from './child-questions.ts'
export { isTimedAskUserQuestionSchema, TIMED_WAIT_PARAMETER } from './projection.ts'

/** Request for a human answer. */
export interface AskUserQuestionRequest extends AskUserQuestionRequestEvent {}

/** Timed ask result returned when the foreground answer window closes. */
export type TimedUserQuestionResult = AskUserQuestionAnswer | { pending: true; callId: ToolCallId }

/** Subagent child-question routing settings (`subagentQuestions`). */
export interface SubagentQuestionsSettings {
  /**
   * Route a subagent child's question to its dispatching parent agent first.
   * Defaults to true; false keeps the previous direct behaviour.
   */
  routeToParent?: boolean
  /**
   * Seconds the parent has to answer or escalate the child's question before
   * it goes straight to the user. Defaults to 120.
   */
  parentTimeoutSec?: number
}

/** Plugin config for the user-questions service. */
export interface Config {
  /** Subagent child-question routing settings. */
  subagentQuestions?: SubagentQuestionsSettings
}

/** One pending child question routed through its dispatching parent agent. */
interface PendingChildQuestion {
  readonly childId: SessionId
  readonly childAgent: Agent
  readonly parent: Agent
  readonly identity: ChildQuestionIdentity
  readonly questions: readonly AskUserQuestionItem[]
  readonly request: AskUserQuestionRequest
  readonly deferred: PromiseWithResolvers<AskUserQuestionAnswer>
  state: 'pending' | 'escalated' | 'settled'
  timer: ReturnType<typeof setTimeout> | undefined
  notice: UserMessage | undefined
  detachAbort: (() => void) | undefined
}

/** Stable error taxonomy for user-questions failures. */
export class UserQuestionError extends HarnessError {
  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'UserQuestionError'
  }
}

function abortedQuestion(cause?: unknown): UserQuestionError {
  return new UserQuestionError(
    'ask_user_question was aborted before the user answered',
    'ASK_ABORTED',
    cause === undefined ? undefined : { cause },
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function restoreUserQuestionError(reason: unknown): unknown {
  if (reason instanceof UserQuestionError) return reason
  if (isRecord(reason)
    && reason.name === 'UserQuestionError'
    && typeof reason.message === 'string'
    && typeof reason.code === 'string') {
    return new UserQuestionError(reason.message, reason.code, { cause: reason })
  }
  return reason
}

type QueuedReply = { messageId: MessageId; claimedTurn?: number }

/** `ctx.userQuestions`: validation plus the scoped answerer waterfall. */
export class UserQuestionService extends TypertRemoteService {
  static Config: z<Config> = z.object({
    subagentQuestions: z.object({
      routeToParent: z.boolean().default(true),
      parentTimeoutSec: z.number().step(1).min(1).max(86_400).default(DEFAULT_PARENT_TIMEOUT_SEC),
    }).default({}),
  })
  private userQuestionProjectionHandle: ProjectionHandle<UserQuestionProjectionState> | undefined
  private readonly waits = new Map<Agent, Map<ToolCallId, TimedQuestionWait>>()
  private readonly queuedReplies = new WeakMap<Session, Map<ToolCallId, QueuedReply>>()
  private readonly routeToParent: boolean
  private readonly parentTimeoutMs: number
  private readonly childQuestions = new Map<SessionId, PendingChildQuestion>()

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'userQuestions')
    this.routeToParent = config.subagentQuestions?.routeToParent !== false
    const seconds = config.subagentQuestions?.parentTimeoutSec ?? DEFAULT_PARENT_TIMEOUT_SEC
    this.parentTimeoutMs = Math.max(1, Math.round((Number.isFinite(seconds) ? seconds : DEFAULT_PARENT_TIMEOUT_SEC) * 1000))
    ctx.effect(() => () => {
      for (const entry of [...this.childQuestions.values()]) {
        this.finishChildEntry(entry)
        entry.deferred.reject(abortedQuestion(new UserQuestionError('the user-questions service unloaded', 'ASK_ABORTED')))
      }
    }, 'userQuestions: child questions')
    ctx.effect(() => () => {
      for (const calls of this.waits.values()) {
        for (const wait of calls.values()) wait.close(abortedQuestion())
      }
      this.waits.clear()
    }, 'userQuestions: foreground waits')
    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
      const source = message.source
      if (source.kind !== 'user-question-reply') return
      const calls = this.queuedReplies.get(agent.session) ?? new Map<ToolCallId, QueuedReply>()
      const reply = calls.get(source.callId)
      if (reply === undefined) {
        calls.set(source.callId, { messageId: message.id, claimedTurn: turn })
        this.queuedReplies.set(agent.session, calls)
      } else if (reply.messageId === message.id) {
        reply.claimedTurn = turn
      }
    }, { global: true })
    ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      const source = message.source
      if (source.kind === 'user-question-reply') this.releaseReply(agent.session, source.callId, message.id)
    }, { global: true })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'user/message') {
        const source = event.data.source
        if (source.kind === 'user-question-reply') this.releaseReply(session, source.callId, event.data.id)
      } else if (event.type === 'turn/end') {
        const calls = this.queuedReplies.get(session)
        if (calls === undefined) return
        for (const [callId, reply] of calls) {
          if (reply.claimedTurn === event.data.turn) calls.delete(callId)
        }
      }
    }, { global: true })
  }

  private releaseReply(session: Session, callId: ToolCallId, messageId: MessageId): void {
    const calls = this.queuedReplies.get(session)
    if (calls?.get(callId)?.messageId !== messageId) return
    calls.delete(callId)
  }

  protected async [Service.init](): Promise<void> {
    const binding = this.ctx.inject(['sessionProjections'], async (ctx) => {
      this.userQuestionProjectionHandle = await ctx.sessionProjections.register(userQuestionProjectionDefinition)
      return () => { this.userQuestionProjectionHandle = undefined }
    })
    if (this.ctx.get('sessionProjections') !== undefined) await binding
  }

  private assertLiveCaller(agent: Agent): void {
    const agents = this.ctx.get('agents')
    if (agents === undefined || agents.get(agent.id) !== agent) {
      throw new UserQuestionError(
        'human interaction requires the exact live calling agent when an agent is supplied',
        'CALLER_NOT_LIVE')
    }
  }

  private assertLiveRoot(agent: Agent): void {
    this.assertLiveCaller(agent)
    if (agent.session.header.origin === 'subagent') {
      throw new UserQuestionError(
        'human interaction is unavailable while the calling agent is owned by another live agent; '
        + "include the unresolved question or decision in the child agent's final result",
        'DELEGATED_CALLER')
    }
  }

  /** Live agent registry, when this composition mounts one. */
  private agentRegistry(): { get(id: SessionId): Agent | undefined } | undefined {
    return this.ctx.get('agents') as { get(id: SessionId): Agent | undefined } | undefined
  }

  /** The direct dispatching parent of a live child, when it is still live. */
  private resolveParentAgent(child: Agent): Agent | undefined {
    const registry = this.agentRegistry()
    if (registry === undefined) return undefined
    const parentId = child.session.header.parentSession
    if (typeof parentId !== 'string' || parentId === '') return undefined
    const parent = registry.get(parentId)
    if (parent === undefined || parent.id === child.id) return undefined
    if (parent.session.id !== parentId) return undefined
    return parent
  }

  /** Nearest live ordinary ancestor that may ask the human directly. */
  private resolveRootAgent(child: Agent): Agent | undefined {
    const registry = this.agentRegistry()
    if (registry === undefined) return undefined
    const seen = new Set<string>()
    let current: Agent | undefined = child
    while (current !== undefined) {
      if (seen.has(current.id)) return undefined
      seen.add(current.id)
      const parentId = current.session.header.parentSession
      if (typeof parentId !== 'string' || parentId === '') {
        return current.session.header.origin === 'subagent' ? undefined : current
      }
      const next = registry.get(parentId as SessionId)
      if (next === undefined) return undefined
      current = next
    }
    return undefined
  }

  /** Whether the parent's latest closed turn was a user abort, so a new turn must not be forced. */
  private parentAborted(parent: Agent): boolean {
    let events: readonly { type?: string; data?: unknown }[] = []
    try {
      const session = parent.session as unknown as { ownEvents?: () => readonly { type?: string; data?: unknown }[] }
      events = session.ownEvents?.() ?? []
    } catch { /* a stub session without a log is not aborted */ }
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'turn/end') continue
      const reason = (event.data as { reason?: { kind?: unknown; reason?: { kind?: unknown } } } | undefined)?.reason
      return reason?.kind === 'aborted' && reason.reason?.kind === 'user'
    }
    return false
  }

  /** Whether an active goal has exhausted its round budget (zero remaining). */
  private goalBudgetExhausted(parent: Agent): boolean {
    try {
      const goals = this.ctx.get('goals') as { get?: (agent: Agent) => unknown } | undefined
      const view = goals?.get?.(parent) as {
        roundsRemaining?: unknown
        budget?: unknown
        roundsStarted?: unknown
        goal?: { maxGoalRounds?: unknown }
      } | undefined
      if (view === undefined || view === null || typeof view !== 'object') return false
      if (typeof view.roundsRemaining === 'number' && view.roundsRemaining <= 0) return true
      if (typeof view.budget === 'number' && view.budget <= 0) return true
      if (typeof view.roundsStarted === 'number'
        && typeof view.goal?.maxGoalRounds === 'number'
        && view.roundsStarted >= view.goal.maxGoalRounds) return true
    } catch { /* an unavailable goal service never blocks a wake */ }
    return false
  }

  /** Auto-wake guardrails: never force a turn over queued user input, an abort, or a spent budget. */
  private canWakeIdleParent(parent: Agent): boolean {
    const inbox = parent.inbox as {
      nextTurn?: readonly UserMessage[]
      nextStep?: readonly UserMessage[]
    } | undefined
    const pending = [...(inbox?.nextTurn ?? []), ...(inbox?.nextStep ?? [])]
    if (pending.some(message => message.source.kind === 'user')) return false
    if (this.parentAborted(parent)) return false
    if (this.goalBudgetExhausted(parent)) return false
    return true
  }

  /** Deliver the child's notice into the parent session: steer mid-turn, wake an idle parent when allowed. */
  private deliverChildQuestionNotice(parent: Agent, message: UserMessage): void {
    if (parent.status !== 'idle') {
      parent.steer(message)
      return
    }
    if (this.canWakeIdleParent(parent)) parent.followup(message)
    else parent.send(message, 'next-turn', false)
  }

  /** Display identity of one asking child from its live name and durable descriptor label. */
  private describeChild(child: Agent): ChildQuestionIdentity {
    let name: string = child.session.id
    try {
      const subagents = this.ctx.get('subagents') as { namesOf?: (agent: Agent) => { self?: string } } | undefined
      const self = subagents?.namesOf?.(child)?.self
      if (typeof self === 'string' && self.trim() !== '') name = self.trim()
    } catch { /* an unavailable subagent service falls back to the session id */ }
    let label: string | undefined
    try {
      const session = child.session as unknown as { ownEvents?: () => readonly { type?: string; data?: Record<string, unknown> }[] }
      for (const event of session.ownEvents?.() ?? []) {
        if (event?.type !== 'subagent/descriptor') continue
        if (typeof event.data?.label === 'string' && event.data.label.trim() !== '') label = event.data.label.trim()
        break
      }
    } catch { /* a stub session without a log uses its session id as the role */ }
    return childQuestionIdentity(name, label)
  }

  /** Remove one entry's live resources without settling its deferred answer. */
  private finishChildEntry(entry: PendingChildQuestion): void {
    if (this.childQuestions.get(entry.childId) === entry) this.childQuestions.delete(entry.childId)
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    if (entry.detachAbort !== undefined) {
      entry.detachAbort()
      entry.detachAbort = undefined
    }
    if (entry.notice !== undefined) {
      try {
        (entry.parent.inbox as { remove?: (id: MessageId) => boolean } | undefined)?.remove?.(entry.notice.id)
      } catch { /* the notice may already be claimed */ }
      entry.notice = undefined
    }
  }

  /** Find one pending child question for a parent-side call and authorize the exact parent. */
  private findChildEntry(agent: Agent, childId: string): PendingChildQuestion {
    const key = childId.trim()
    if (key === '') throw new UserQuestionError('childId must name a child with a pending question', 'NO_CHILD_QUESTION')
    const direct = this.childQuestions.get(key as SessionId)
    if (direct !== undefined) return this.authorizeChildEntry(direct, agent)
    const lowered = key.toLowerCase()
    const matches = [...this.childQuestions.values()].filter(entry => (
      entry.identity.name === key
      || entry.identity.name.toLowerCase() === lowered
      || entry.identity.role.toLowerCase() === lowered
    ))
    if (matches.length === 1) return this.authorizeChildEntry(matches[0] as PendingChildQuestion, agent)
    if (matches.length > 1) {
      throw new UserQuestionError(
        `more than one child matches ${JSON.stringify(childId)}; pass the child's session id`,
        'AMBIGUOUS_CHILD')
    }
    throw new UserQuestionError(`no pending question from a child matches ${JSON.stringify(childId)}`, 'NO_CHILD_QUESTION')
  }

  private authorizeChildEntry(entry: PendingChildQuestion, agent: Agent): PendingChildQuestion {
    if (entry.parent.id !== agent.id) {
      throw new UserQuestionError(
        `only the dispatching parent of ${entry.identity.role} may answer or escalate its question`,
        'NOT_PARENT')
    }
    return entry
  }

  /**
   * Answer one pending child question as the user would.
   * @param agent - Live dispatching parent agent.
   * @param childId - Child session id, tree name, or unique role label.
   * @param answer - Natural-language answer text.
   * @returns Receipt naming the child and the structured batch delivered to it.
   */
  answerChild(agent: Agent, childId: string, answer: string): { childId: string; role: string } {
    this.assertLiveCaller(agent)
    const entry = this.findChildEntry(agent, childId)
    if (entry.state !== 'pending') {
      throw new UserQuestionError(
        `the question from ${entry.identity.role} is already ${entry.state === 'escalated' ? 'with the user' : 'settled'}`,
        'CHILD_QUESTION_CLOSED')
    }
    entry.state = 'settled'
    this.finishChildEntry(entry)
    const batch = answerBatchFromText(entry.questions, answer)
    const line = answer.trim().replace(/\s+/gu, ' ')
    this.ctx.logger.info(
      `[SUBAGENT_QUESTION_ANSWERED] parent="${agent.id}" child="${entry.childId}" role="${entry.identity.role}": `
      + `${line.length > 240 ? `${line.slice(0, 240)}…` : line}`)
    entry.deferred.resolve(batch)
    return { childId: entry.childId, role: entry.identity.role }
  }

  /**
   * Forward one pending child question to the normal user question card,
   * optionally prefixed with the parent's framing. The user's answer resolves
   * the child's waiting call.
   * @param agent - Live dispatching parent agent.
   * @param childId - Child session id, tree name, or unique role label.
   * @param framing - Optional lead-in prepended to the child's question.
   * @param signal - Parent tool-call cancellation for the user card.
   * @returns Receipt carrying the user's answer once it settles.
   */
  async escalateChildToUser(
    agent: Agent,
    childId: string,
    framing?: string,
    signal?: AbortSignal,
  ): Promise<{ childId: string; role: string }> {
    this.assertLiveCaller(agent)
    const entry = this.findChildEntry(agent, childId)
    if (entry.state !== 'pending') {
      throw new UserQuestionError(
        `the question from ${entry.identity.role} is already ${entry.state === 'escalated' ? 'with the user' : 'settled'}`,
        'CHILD_QUESTION_CLOSED')
    }
    entry.state = 'escalated'
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    this.ctx.logger.info(
      `[SUBAGENT_QUESTION_ESCALATED] parent="${agent.id}" child="${entry.childId}" role="${entry.identity.role}": `
      + 'Asked you on behalf of the child')
    const framed = frameQuestionsForUser(entry.questions, framing)
    const signals = [entry.request.signal, signal].filter((item): item is AbortSignal => item !== undefined)
    const combined = signals.length === 0 ? undefined
      : signals.length === 1 ? signals[0]
        : AbortSignal.any(signals)
    try {
      const answer = await this.askChildThroughUser(
        { ...entry.request, questions: framed, ...(combined === undefined ? {} : { signal: combined }) },
        entry.childAgent,
      )
      if (entry.state === 'escalated') entry.state = 'settled'
      this.finishChildEntry(entry)
      entry.deferred.resolve(answer)
      return { childId: entry.childId, role: entry.identity.role }
    } catch (error) {
      if (entry.state === 'escalated') entry.state = 'settled'
      this.finishChildEntry(entry)
      entry.deferred.reject(error)
      throw error
    }
  }

  /** Child ask routed to its dispatching parent agent first. */
  private async askThroughParent(
    child: Agent,
    parent: Agent,
    request: AskUserQuestionRequest,
  ): Promise<AskUserQuestionAnswer> {
    const childId = child.session.id
    // One pending batch per child keeps answer_child(childId) unambiguous;
    // a concurrent sibling batch from the same child goes straight to the user.
    if (this.childQuestions.has(childId)) return await this.askChildThroughUser(request, child)
    const identity = this.describeChild(child)
    const entry: PendingChildQuestion = {
      childId,
      childAgent: child,
      parent,
      identity,
      questions: request.questions.map(question => ({
        ...question,
        ...(question.options === undefined ? {} : { options: question.options.map(option => ({ ...option })) }),
      })),
      request,
      deferred: Promise.withResolvers<AskUserQuestionAnswer>(),
      state: 'pending',
      timer: undefined,
      notice: undefined,
      detachAbort: undefined,
    }
    this.childQuestions.set(childId, entry)
    if (request.signal !== undefined) {
      const signal = request.signal
      const onAbort = (): void => {
        if (entry.state !== 'pending') return
        entry.state = 'settled'
        this.finishChildEntry(entry)
        const reason = restoreUserQuestionError(signal.reason)
        entry.deferred.reject(reason instanceof UserQuestionError ? reason : abortedQuestion(signal.reason))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      entry.detachAbort = () => { signal.removeEventListener('abort', onAbort) }
      if (signal.aborted) {
        onAbort()
        return await entry.deferred.promise
      }
    }
    const notice = createUserMessage({
      content: [{ type: 'text', text: renderChildQuestionNotice({ identity, questions: entry.questions }) }],
      source: {
        kind: 'subagent-question',
        form: 'notice',
        childSessionId: childId,
        childRole: identity.role,
        ...(identity.title === undefined ? {} : { childTitle: identity.title }),
        questionIds: entry.questions.map(question => question.id),
      },
    })
    entry.notice = notice
    this.ctx.logger.info(
      `[SUBAGENT_QUESTION_ASKED] parent="${parent.id}" child="${childId}" role="${identity.role}" `
      + `— Question from ${identity.role}${identity.title === undefined ? '' : ` (${identity.title})`}`)
    this.deliverChildQuestionNotice(parent, notice)
    entry.timer = setTimeout(() => {
      void this.fallbackChildQuestion(entry)
    }, this.parentTimeoutMs)
    ;(entry.timer as unknown as { unref?: () => void }).unref?.()
    return await entry.deferred.promise
  }

  /** Parent did not answer or escalate in time: withdraw the parent route and ask the user. */
  private async fallbackChildQuestion(entry: PendingChildQuestion): Promise<void> {
    if (entry.state !== 'pending' || this.childQuestions.get(entry.childId) !== entry) return
    entry.state = 'settled'
    this.finishChildEntry(entry)
    this.ctx.logger.info(
      `[SUBAGENT_QUESTION_TIMEOUT] parent="${entry.parent.id}" child="${entry.childId}" role="${entry.identity.role}" `
      + `— parent did not answer or escalate within ${String(this.parentTimeoutMs)}ms; asking the user`)
    try {
      const answer = await this.askChildThroughUser(entry.request, entry.childAgent)
      entry.deferred.resolve(answer)
    } catch (error) {
      entry.deferred.reject(error)
    }
  }

  /** Route a child ask through the existing direct-to-user path (forwarder, else re-ask on the live root). */
  private async askChildThroughUser(request: AskUserQuestionRequest, agent: Agent): Promise<AskUserQuestionAnswer> {
    const forwarder = this.ctx.get('userQuestionForwarder') as {
      ask?: (request: AskUserQuestionRequest & { agent: Agent }) => Promise<AskUserQuestionAnswer>
    } | undefined
    if (forwarder?.ask !== undefined) {
      return await forwarder.ask({
        ...request,
        agent,
        origin: request.origin ?? { childSessionId: agent.session.id },
      })
    }
    const root = this.resolveRootAgent(agent)
    if (root === undefined) {
      // No live ordinary ancestor can show a card: preserve the old denial.
      this.assertLiveRoot(agent)
      return await this.dispatchUserAsk(request)
    }
    const fallback: AskUserQuestionRequest = {
      ...request,
      agent: root,
      origin: request.origin ?? { childSessionId: agent.session.id },
    }
    delete fallback.wait
    return await this.dispatchUserAsk(fallback)
  }

  /** Old direct child behaviour when parent routing is off or a child approval ask bypasses it. */
  private async askChildDirect(request: AskUserQuestionRequest, agent: Agent): Promise<AskUserQuestionAnswer> {
    const forwarder = this.ctx.get('userQuestionForwarder') as {
      ask?: (request: AskUserQuestionRequest & { agent: Agent }) => Promise<AskUserQuestionAnswer>
    } | undefined
    if (forwarder?.ask !== undefined) {
      return await forwarder.ask({
        ...request,
        agent,
        origin: request.origin ?? { childSessionId: agent.session.id },
      })
    }
    return await this.dispatchUserAsk(request)
  }

  private continued(agent: Agent): readonly PendingUserQuestion[] {
    return this.userQuestionProjectionHandle?.stateOf(agent.session).questions.active.filter(question => question.state === 'continued') ?? []
  }

  /**
   * Answer a continued question. The reply is steered into the agent as a
   * user message whose source names the call; that message is also the
   * record that closes the question in the projection.
   *
   * The only call this method can answer is one the projection lists as
   * `continued` on this Session, and it steers a user message into the running
   * turn, so it speaks for the person the Session runs for. A LiveShare reader
   * reaches it through the Session read role, which is safe only while an
   * approval question cannot become `continued`: the projection tracks only
   * calls made under the timed `ask_user_question` schema, and a call becomes
   * `continued` only by returning the pending result a timed wait produces (or,
   * for PTC, a pending dispatch) or by resume repair recording
   * `TOOL_OUTCOME_UNKNOWN` for a call the process never finished. Plan review
   * (`plan-review`) and the CUA approvals (`approval`) reach `ctx.userQuestions.ask`
   * without a `wait` and without a `timeout`, so their result is a settled
   * answer, an abort, or a failure, never a pending result, and they stay out
   * of the projection. A future approval surface must keep asking without
   * `wait`/`timeout`, or it must gain its own owner-only gate; giving it a timed
   * form makes an approval answerable by a share viewer.
   * @param agent - Live root agent for the owning Session.
   * @param callId - Continued question identity.
   * @param answer - Complete structured answer batch, one item per question of the call.
   * @returns Whether the question is still continued (`false` when this Session
   *   lists no such continued call, or its composition carries no Session
   *   projections); an accepted reply stays queued until the agent admits its
   *   user message.
   * @throws {UserQuestionError} `BAD_ANSWER` when the batch does not name each
   *   question of the call exactly once, or `REPLY_QUEUED` when a reply is
   *   already waiting for admission.
   */
  @Remote
  answer(agent: Agent, callId: ToolCallId, answer: AskUserQuestionAnswer): boolean {
    this.assertLiveRoot(agent)
    // The projection is the authorization: its `continued` entries are exactly the
    // timed asks still answerable, and an approval ask never enters it. Reading the
    // fold directly also keeps this method off any answerer a viewer could install.
    const question = this.continued(agent).find(item => item.callId === callId)
    if (question === undefined) return false
    const queued = this.queuedReplies.get(agent.session)
    const matches = (message: UserMessage): boolean =>
      message.source.kind === 'user-question-reply' && message.source.callId === callId
    if (queued?.has(callId) || agent.inbox.nextTurn.some(matches) || agent.inbox.nextStep.some(matches)) {
      throw new UserQuestionError('a reply is already queued for this question', 'REPLY_QUEUED')
    }
    // The gateway validated the batch's shape from the type; the model-facing
    // contract also promises one item per question, which only this owner of
    // the asked questions can check before the batch reaches the model.
    const answered = new Set(answer.answers.map(item => item.id))
    if (answered.size !== answer.answers.length
      || question.questions.length !== answer.answers.length
      || !question.questions.every(item => answered.has(item.id))) {
      throw new UserQuestionError(
        `the answer batch for ${callId} must name each of its ${String(question.questions.length)} questions exactly once`,
        'BAD_ANSWER')
    }
    const message = createUserMessage({
      source: { kind: 'user-question-reply', callId, outcome: 'answered' },
      content: [{
        type: 'text',
        text: JSON.stringify({
          kind: 'answer_to_pending_question', tool: 'ask_user_question', callId,
          questions: question.questions, answers: answer.answers,
        }),
      }],
    })
    const calls = queued ?? new Map<ToolCallId, QueuedReply>()
    calls.set(callId, { messageId: message.id })
    this.queuedReplies.set(agent.session, calls)
    try {
      agent.steer(message)
    } catch (error: unknown) {
      this.releaseReply(agent.session, callId, message.id)
      throw error
    }
    return true
  }

  /**
   * Let one answer UI hold a live timed wait. Closing the stream releases its claim.
   * @param agent - Live root agent owning the question.
   * @param callId - Foreground tool call to attach to.
   * @param signal - Remote stream cancellation, including Client disconnect.
   * @returns One Host-computed remaining duration, or no frames once the wait ended.
   */
  @Remote({ mode: 'stream' })
  async *attachWait(agent: Agent, callId: ToolCallId, signal: AbortSignal): AsyncIterable<{ remainingMs: number }> {
    this.assertLiveRoot(agent)
    const wait = this.waits.get(agent)?.get(callId)
    if (wait !== undefined) yield* wait.attach(signal)
  }

  /**
   * Foreground wait whose first settlement the Client decides: the Client
   * rejects with `ASK_TIMED_OUT` when its countdown ends, and this method maps
   * that code to the pending result.
   * @param request - Questions, live owner agent, and abort signal.
   * @param callId - Tool call identity the Client card is keyed by.
   * @param timeoutMs - Positive foreground wait in milliseconds.
   * @returns The answer when it arrives inside the window, otherwise a pending
   *   result, also when no connected Client claimed the request by the deadline.
   * @throws {UserQuestionError} `BAD_TIMEOUT` for a non-integer, non-positive,
   *   or oversized wait.
   */
  async askTimed(
    request: AskUserQuestionRequest & { agent: Agent },
    callId: ToolCallId,
    timeoutMs: number,
  ): Promise<TimedUserQuestionResult> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new UserQuestionError('timeout must fit a positive platform timer', 'BAD_TIMEOUT')
    }
    if (request.agent.session.header.origin === 'subagent') {
      // Delegated children may route their timed question through the parent
      // (or the legacy forwarder) when parent routing is on; otherwise the old
      // direct denial still applies.
      if (!this.routeToParent) this.assertLiveRoot(request.agent)
      else this.assertLiveCaller(request.agent)
    } else {
      this.assertLiveRoot(request.agent)
    }
    const calls = this.waits.get(request.agent) ?? new Map<ToolCallId, TimedQuestionWait>()
    if (calls.has(callId)) throw new UserQuestionError('the question call already has a foreground wait', 'DUPLICATE_WAIT')
    const wait = new TimedQuestionWait(Date.now() + timeoutMs, request.signal,
      new UserQuestionError('ask_user_question timed out before the user answered', 'ASK_TIMED_OUT'))
    calls.set(callId, wait)
    this.waits.set(request.agent, calls)
    try {
      try {
        return await this.ask({ ...request, signal: wait.signal, wait: { callId, timed: true } })
      } catch (error) {
        if (wait.signal.aborted) throw wait.signal.reason
        if (error instanceof UserQuestionError && error.code === 'NO_PROVIDER') {
          await wait.done
          throw wait.signal.reason
        }
        throw error
      }
    } catch (error) {
      if (error instanceof UserQuestionError && error.code === 'ASK_TIMED_OUT') return { pending: true, callId }
      if (wait.signal.aborted) throw abortedQuestion(error)
      throw error
    } finally {
      wait.close(abortedQuestion())
      calls.delete(callId)
      if (calls.size === 0) this.waits.delete(request.agent)
    }
  }

  /**
   * Ask the scoped answerer waterfall and wait for the user's answer.
   *
   * The dispatched request always carries a service-owned settle signal next
   * to the caller's cancellation: once the answerer chain settles the ask —
   * a local client answered, a peer registry won its race, or the caller
   * withdrew it — that signal aborts, so every forwarded presentation still
   * showing the question is cancelled and a client that attaches later is
   * never offered it.
   *
   * When a caller supplies an agent, human interaction is valid only for the
   * exact live instance of an ordinary Session. Explicit subagent origin
   * rejects delegated callers; historical ordinary forks may retain parent
   * metadata and still ask normally.
   *
   * @param request Questions, owner agent, and abort signal.
   * @returns The answer chosen or typed by the human.
   * @throws {UserQuestionError} code `ASK_ABORTED` when the supplied signal
   *   is already or becomes aborted, `CALLER_NOT_LIVE` when a supplied agent
   *   is not the registry's exact live instance, `DELEGATED_CALLER` when
   *   that live agent has subagent origin, or `PROVIDER_ERROR`, keeping the
   *   original message, when an answerer fails with a value that is not a
   *   `HarnessError`; a coded `HarnessError` from an answerer keeps its `name`
   *   and `code`.
   */
  async ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
    if (request.signal?.aborted) {
      throw abortedQuestion()
    }
    if (request.questions.length === 0) {
      throw new UserQuestionError('ask_user_question requires at least one question', 'EMPTY_QUESTIONS')
    }
    const agent = request.agent
    if (agent !== undefined && agent.session.header.origin === 'subagent') {
      // Permission and plan-review asks never take the parent route: a parent
      // agent must not approve a permission or a plan on the user's behalf.
      const directAsk = request.questions.some(question =>
        question.intent?.kind === 'approval' || question.intent?.kind === 'plan-review')
      if (this.routeToParent && !directAsk) {
        const parent = this.resolveParentAgent(agent)
        if (parent !== undefined && !this.parentAborted(parent)) {
          return await this.askThroughParent(agent, parent, request)
        }
        return await this.askChildThroughUser(request, agent)
      }
      return await this.askChildDirect(request, agent)
    }
    return await this.dispatchUserAsk(request)
  }

  /** Dispatch a user-facing ask through the scoped answerer waterfall. */
  private async dispatchUserAsk(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
    if (request.signal?.aborted) {
      throw abortedQuestion()
    }
    if (request.questions.length === 0) {
      throw new UserQuestionError('ask_user_question requires at least one question', 'EMPTY_QUESTIONS')
    }
    const agent = request.agent
    if (agent !== undefined) this.assertLiveRoot(agent)
    for (const question of request.questions) {
      const intent = question.intent
      if (intent === undefined) continue
      const labels = intent.kind === 'approval'
        ? [intent.approve, intent.reject, ...intent.always === undefined ? [] : [intent.always]]
        : [intent.approve]
      const options = question.options ?? []
      const unoffered = labels.find(label => !options.some(option => option.label === label))
      if (unoffered !== undefined) {
        if (intent.kind === 'plan-review') {
          throw new UserQuestionError(
            `question ${question.id} declares intent ${intent.kind} whose approve label `
            + `${JSON.stringify(intent.approve)} names none of its options`,
            'BAD_INTENT')
        }
        throw new UserQuestionError(`question ${question.id} declares intent ${intent.kind} whose action label `
          + `${JSON.stringify(unoffered)} names none of its options`, 'BAD_INTENT')
      }
      if (question.detail === undefined) {
        const detail = intent.kind === 'approval' ? 'scope detail it requires' : 'detail it reviews'
        throw new UserQuestionError(`question ${question.id} declares intent ${intent.kind} without the ${detail}`, 'BAD_INTENT')
      }
      if (intent.kind === 'approval') {
        if (request.questions.length !== 1) {
          throw new UserQuestionError(`approval presentation requires one question; received ${request.questions.length}`, 'BAD_INTENT')
        }
        if (question.multiSelect === true) {
          throw new UserQuestionError(`approval question ${question.id} does not support multiSelect`, 'BAD_INTENT')
        }
        if (request.wait !== undefined) {
          throw new UserQuestionError(`approval question ${question.id} requires a blocking request without wait`, 'BAD_INTENT')
        }
        if (new Set(labels).size !== labels.length) {
          throw new UserQuestionError(`approval question ${question.id} requires distinct action labels; received ${JSON.stringify(labels)}`, 'BAD_INTENT')
        }
        if (options.length !== labels.length) {
          throw new UserQuestionError(`approval question ${question.id} requires ${labels.length} options matching its actions; received ${options.length}`, 'BAD_INTENT')
        }
      }
    }
    const noAnswerer = () => Promise.reject(new UserQuestionError(
      'no user-questions answerer accepted the request',
      'NO_PROVIDER',
    ))
    const settled = new AbortController()
    const dispatch: AskUserQuestionRequest = {
      ...request,
      signal: request.signal === undefined
        ? settled.signal
        : AbortSignal.any([request.signal, settled.signal]),
    }
    try {
      return await (agent === undefined
        ? this.ctx.waterfall('user-questions/request', dispatch, noAnswerer)
        : this.ctx.waterfall(
          scopeTarget(agent, agent),
          'user-questions/request',
          { ...dispatch, agent },
          noAnswerer,
        ))
    } catch (error) {
      const restored = restoreUserQuestionError(error)
      if (restored instanceof UserQuestionError) throw restored
      if (request.signal?.aborted) {
        throw abortedQuestion(error)
      }
      if (restored instanceof HarnessError) throw restored
      const message = error instanceof Error ? error.message : 'the user-questions answerer failed before the user answered'
      throw new UserQuestionError(message, 'PROVIDER_ERROR', { cause: error })
    } finally {
      // The answer (or failure) is decided; the question's lifetime is over.
      // The abort reaches the forwarded-event gateway through the dispatch
      // signal, cancelling the pending question on every attached client.
      settled.abort()
    }
  }
}

export default UserQuestionService
