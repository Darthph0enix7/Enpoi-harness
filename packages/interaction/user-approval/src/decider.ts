/**
 * External approval/question decider seam (`ctx.approvals`).
 *
 * A plugin registers a scoped decider; asks still reach the local UI/TUI
 * because the listener is prepended, starts the local chain first, and races
 * it. The first answer wins, a losing decider answer is discarded, and no
 * decider can return a standing grant. Failure, silence, or a thrown decider
 * falls closed to the local chain — never open.
 *
 * @module @deepseek-ai/dsh-user-approval/decider
 */

import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ApprovalOutcome, ApprovalRequestEvent } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    approvals: ApprovalDeciderService
  }
}

/** Read-only session projection a decider matches on. */
export interface DeciderSession {
  /** Session id. */
  readonly id: string
  /** Session working directory, when recorded. */
  readonly cwd?: string
  /** Owning workspace id, when the session is attached to one. */
  readonly workspace?: string
  /** Recorded agent preset, or null when none was selected. */
  readonly preset?: string | null
  /** Workspace tags, in registry order. */
  readonly tags: readonly string[]
  /** Session origin (`subagent`, `peer`, …), when recorded. */
  readonly origin?: string
  /** Parent session id for a delegated session. */
  readonly parentSession?: string
  /** Delegation depth from the root. */
  readonly delegationDepth?: number
}

/** One question a decider may answer, projected from the ask. */
export interface DeciderQuestion {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
}

/** One answered question item; matches the user-questions answer vocabulary. */
export interface DeciderQuestionAnswerItem {
  readonly id: string
  readonly selected: string[]
  readonly custom?: string
}

/** An approval ask handed to a decider. */
export interface DeciderApprovalAsk {
  readonly kind: 'approval'
  /** Harness-minted correlation id; the durable audit id stays the approval service's. */
  readonly askId: string
  readonly agent: Agent
  readonly session: DeciderSession
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  /** Absolute deadline derived from the decider's `timeoutMs`. */
  readonly expiresAt: number
  readonly signal: AbortSignal
}

/** A structured user-question ask handed to a decider. */
export interface DeciderQuestionAsk {
  readonly kind: 'question'
  readonly askId: string
  readonly agent?: Agent
  readonly session: DeciderSession
  readonly questions: readonly DeciderQuestion[]
  readonly expiresAt: number
  readonly signal: AbortSignal
}

/** Any ask a decider receives. */
export type DeciderAsk = DeciderApprovalAsk | DeciderQuestionAsk

/**
 * Closed decider answer vocabulary. `allow-once` and `deny` are the only
 * approval outcomes; `allowed-always` is structurally impossible.
 */
export type DeciderAnswer =
  | { readonly kind: 'approval'; readonly outcome: 'allow-once' | 'deny' }
  | { readonly kind: 'question'; readonly answers: readonly DeciderQuestionAnswerItem[] }

/** What a decider does when its own deadline expires with no answer. */
export type DeciderTimeoutOutcome = 'defer' | 'deny' | 'no-answer'

/** Closed report emitted when an ask with a decider settles. */
export interface DeciderClosed {
  readonly askId: string
  readonly kind: 'approval' | 'question'
  readonly by: 'decider' | 'local' | 'timeout' | 'none'
  /** Normalized outcome: the local approval outcome, or the decider's decision. */
  readonly outcome: 'allow-once' | 'deny' | 'local' | 'timeout' | 'unavailable' | 'error'
}

/** One plugin-registered decider. */
export interface ApprovalDecider {
  /** Stable id for diagnostics and replacement. */
  readonly id: string
  /** Higher wins when several deciders match; ties use the latest registration. */
  readonly priority?: number
  /** Whether this decider owns asks from the given session. */
  match(session: DeciderSession): boolean
  /**
   * Answer one ask. Return `undefined` to abstain and leave the local chain in
   * charge. A thrown error is treated as abstention (fail closed locally).
   * @param ask - the pending approval or question.
   * @returns a closed answer, or `undefined` to abstain.
   */
  onAsk(ask: DeciderAsk): Promise<DeciderAnswer | undefined> | DeciderAnswer | undefined
  /** Observe where the ask settled; never awaited. */
  onClosed?(closed: DeciderClosed): void
  /** Bound on this decider's own decision; absent means no decider deadline. */
  readonly timeoutMs?: number
  /** Action at the decider deadline; default `'defer'`. */
  readonly timeoutOutcome?: DeciderTimeoutOutcome
}

const NEVER: Promise<never> = new Promise(() => {})

type Decision =
  | { readonly kind: 'answer'; readonly answer: DeciderAnswer }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'abstain' }
  | { readonly kind: 'no-answer' }

/** Structural workspace lookup without importing the workspace package. */
interface WorkspaceLookup {
  list(): readonly {
    readonly id: unknown
    readonly path: string
    readonly tags?: readonly string[]
    readonly sessionIds?: readonly unknown[]
  }[]
}

/** Structural preset lookup without importing the preset package. */
interface PresetLookup {
  presetForSession?(session: Session): string | null
}

const EMPTY_SESSION: DeciderSession = { id: '', tags: [] }

/** Structural user-questions request/answer pair (the owning package declares the event). */
interface QuestionRequest {
  readonly questions: readonly DeciderQuestion[]
  readonly agent?: Agent
  readonly signal?: AbortSignal
}
interface QuestionAnswer {
  readonly answers: readonly DeciderQuestionAnswerItem[]
}
type QuestionListener = (request: QuestionRequest, next: () => Promise<QuestionAnswer>) => Promise<QuestionAnswer>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Service Definition for external deciders. Mounted by the approval service,
 * so it exists wherever `ctx.approval` does.
 */
export class ApprovalDeciderService extends Service {
  private readonly deciders: ApprovalDecider[] = []

  constructor(ctx: Context) {
    super(ctx, 'approvals')
  }

  protected async [Service.init](): Promise<void> {
    this.ctx.on('approval/request', (request, next) => this.decideApproval(request, next), { prepend: true })
    // The user-questions event is declared by its owning package; a structural
    // view keeps this package's reference graph acyclic (the two packages are
    // siblings on the event bus, not on each other's build graph).
    const on = (this.ctx as unknown as {
      on(name: string, listener: QuestionListener, options?: { prepend?: boolean }): () => void
    }).on.bind(this.ctx)
    on('user-questions/request', (request, next) => this.decideQuestion(request, next), { prepend: true })
  }

  /**
   * Contribute one decider. The caller owns the effect:
   * `ctx.effect(() => ctx.approvals.registerDecider(spec))`.
   * @param decider - the scoped decider.
   * @returns an idempotent disposer.
   */
  registerDecider(decider: ApprovalDecider): () => void {
    let disposed = false
    this.deciders.push(decider)
    return () => {
      if (disposed) return
      disposed = true
      const index = this.deciders.indexOf(decider)
      if (index >= 0) this.deciders.splice(index, 1)
    }
  }

  /** Registered deciders, highest priority then latest registration first. */
  private candidates(): readonly ApprovalDecider[] {
    return [...this.deciders].reverse().sort((left, right) => (right.priority ?? 0) - (left.priority ?? 0))
  }

  private select(session: DeciderSession): ApprovalDecider | undefined {
    for (const decider of this.candidates()) {
      try {
        if (decider.match(session)) return decider
      } catch (error) {
        this.ctx.logger.warn(`approval decider ${decider.id} match failed: ${String(error)}`)
      }
    }
    return undefined
  }

  /** Project one session into the read-only decider view. */
  private sessionOf(session: Session): DeciderSession {
    const header = session.header as {
      readonly cwd?: unknown
      readonly origin?: unknown
      readonly parentSession?: unknown
      readonly delegationDepth?: unknown
      readonly agentPreset?: unknown
    }
    const workspaceRegistry = this.ctx.get('workspaceRegistry') as WorkspaceLookup | undefined
    let workspace: string | undefined
    let tags: readonly string[] = []
    try {
      const match = workspaceRegistry?.list().find(entry =>
        (entry.sessionIds ?? []).some(id => String(id) === String(session.id))
        || entry.path === header.cwd)
      if (match !== undefined) {
        workspace = String(match.id)
        tags = match.tags ?? []
      }
    } catch {
      // A workspace read is best-effort; a fault must not hide the ask.
    }
    const presets = this.ctx.get('agentPresets') as PresetLookup | undefined
    let preset: string | null | undefined
    try {
      preset = presets?.presetForSession?.(session)
    } catch {
      preset = undefined
    }
    return {
      id: String(session.id),
      ...typeof header.cwd === 'string' ? { cwd: header.cwd } : {},
      ...workspace === undefined ? {} : { workspace },
      ...preset === undefined ? {} : { preset },
      tags,
      ...typeof header.origin === 'string' ? { origin: header.origin } : {},
      ...typeof header.parentSession === 'string' ? { parentSession: header.parentSession } : {},
      ...typeof header.delegationDepth === 'number' ? { delegationDepth: header.delegationDepth } : {},
    }
  }

  /** Invoke one decider with its own deadline and cancellation. */
  private invoke(decider: ApprovalDecider, ask: DeciderAsk): Promise<Decision> {
    const timeoutMs = decider.timeoutMs ?? 0
    return new Promise<Decision>((resolve) => {
      let done = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (value: Decision): void => {
        if (done) return
        done = true
        if (timer !== undefined) clearTimeout(timer)
        ask.signal.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const onAbort = (): void => { finish({ kind: 'abstain' }) }
      if (timeoutMs > 0) {
        timer = setTimeout(() => { finish({ kind: 'timeout' }) }, timeoutMs)
        timer.unref?.()
      }
      if (ask.signal.aborted) { finish({ kind: 'abstain' }); return }
      ask.signal.addEventListener('abort', onAbort, { once: true })
      Promise.resolve()
        .then(() => decider.onAsk(ask))
        .then(
          (answer) => {
            if (answer === undefined) { finish({ kind: 'abstain' }); return }
            finish({ kind: 'answer', answer })
          },
          // A throwing decider abstains; the local chain (or the ask-level
          // timeout) decides, so a broken hub can never auto-allow.
          () => { finish({ kind: 'abstain' }) },
        )
    })
  }

  /** Notify a decider where its ask settled, contained and unawaited. */
  private closed(decider: ApprovalDecider, report: DeciderClosed): void {
    try {
      decider.onClosed?.(report)
    } catch (error) {
      this.ctx.logger.warn(`approval decider ${decider.id} onClosed failed: ${String(error)}`)
    }
  }

  private async decideApproval(
    request: ApprovalRequestEvent,
    next: () => Promise<ApprovalOutcome>,
  ): Promise<ApprovalOutcome> {
    // A host-level exec ask is owner-only: no external decider may answer it.
    if ((request as ApprovalRequestEvent & { peerExec?: boolean }).peerExec === true) return next()
    const session = this.sessionOf(request.agent.session)
    const decider = this.select(session)
    if (decider === undefined) return next()
    const askId = randomUUID()
    const timeoutMs = decider.timeoutMs ?? 0
    const ask: DeciderApprovalAsk = {
      kind: 'approval',
      askId,
      agent: request.agent,
      session,
      toolName: request.toolName,
      ...request.callId === undefined ? {} : { callId: String(request.callId) },
      ...request.reason === undefined ? {} : { reason: request.reason },
      expiresAt: timeoutMs > 0 ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY,
      signal: request.signal ?? new AbortController().signal,
    }
    // Start the local chain first: the card/UI must appear even while the
    // external decider is thinking, and a local human may answer first.
    const local = next().catch((): ApprovalOutcome => 'unavailable')
    const decision = this.invoke(decider, ask)
    type Winner = { readonly side: 'local'; readonly outcome: ApprovalOutcome } | { readonly side: 'decider'; readonly outcome: ApprovalOutcome }
    const localWinner: Promise<Winner> = local.then(outcome => ({ side: 'local', outcome }))
    const externalWinner: Promise<Winner> = decision.then((result): Winner | Promise<never> => {
      switch (result.kind) {
        case 'answer': {
          const outcome = result.answer.kind === 'approval'
            ? result.answer.outcome === 'allow-once' ? 'allowed-once' : 'rejected'
            : undefined
          // A question answer for an approval ask is malformed data: abstain.
          return outcome === undefined ? NEVER : { side: 'decider', outcome }
        }
        case 'timeout': {
          const action = decider.timeoutOutcome ?? 'defer'
          if (action === 'deny') return { side: 'decider', outcome: 'rejected' }
          if (action === 'no-answer') return { side: 'decider', outcome: 'unavailable' }
          // 'defer' keeps the local chain in charge; the decider never wins.
          return NEVER
        }
        case 'abstain':
        case 'no-answer':
          return NEVER
      }
    })
    const winner = await Promise.race([localWinner, externalWinner])
    if (winner.side === 'local') {
      this.closed(decider, {
        askId, kind: 'approval', by: 'local',
        outcome: winner.outcome === 'allowed-once' ? 'allow-once' : winner.outcome === 'rejected' ? 'deny' : 'local',
      })
      return winner.outcome
    }
    this.closed(decider, {
      askId, kind: 'approval', by: 'decider',
      outcome: winner.outcome === 'allowed-once' ? 'allow-once' : 'deny',
    })
    return winner.outcome
  }

  private async decideQuestion(
    request: QuestionRequest,
    next: () => Promise<QuestionAnswer>,
  ): Promise<QuestionAnswer> {
    const session = request.agent === undefined ? EMPTY_SESSION : this.sessionOf(request.agent.session)
    const decider = this.select(session)
    if (decider === undefined) return next()
    const askId = randomUUID()
    const timeoutMs = decider.timeoutMs ?? 0
    const ask: DeciderQuestionAsk = {
      kind: 'question',
      askId,
      ...request.agent === undefined ? {} : { agent: request.agent },
      session,
      questions: request.questions,
      expiresAt: timeoutMs > 0 ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY,
      signal: request.signal ?? new AbortController().signal,
    }
    const local = Promise.resolve().then(next).then(
      answer => ({ side: 'local' as const, answer }),
      (error: unknown) => ({ side: 'local-error' as const, error }),
    )
    const external = this.invoke(decider, ask).then((result) => {
      switch (result.kind) {
        case 'answer':
          if (result.answer.kind !== 'question') return { side: 'abstain' as const }
          if (!validQuestionAnswer(result.answer.answers, request.questions)) return { side: 'abstain' as const }
          return { side: 'decider' as const, answer: { answers: result.answer.answers } }
        case 'timeout': {
          const action = decider.timeoutOutcome ?? 'defer'
          if (action === 'deny') {
            this.closed(decider, { askId, kind: 'question', by: 'timeout', outcome: 'unavailable' })
            return { side: 'decider' as const, error: new HarnessError('the external decider declined the question', 'DECIDER_DENIED') }
          }
          if (action === 'no-answer') {
            this.closed(decider, { askId, kind: 'question', by: 'timeout', outcome: 'unavailable' })
            return { side: 'decider' as const, error: new HarnessError('the external decider returned no answer', 'DECIDER_NO_ANSWER') }
          }
          return { side: 'abstain' as const }
        }
        case 'abstain':
        case 'no-answer':
          return { side: 'abstain' as const }
      }
    })
    let winner = await Promise.race([local, external]) as
      | { side: 'local'; answer: QuestionAnswer }
      | { side: 'decider'; answer: QuestionAnswer }
      | { side: 'abstain' }
      | { side: 'local-error'; error: unknown }
      | { side: 'decider'; error: unknown }
    if (winner.side === 'abstain') {
      // The decider has no answer; the local chain alone decides (and may
      // still reject NO_PROVIDER).
      winner = await local
    }
    if (winner.side === 'decider') {
      if ('error' in winner) throw winner.error
      this.closed(decider, { askId, kind: 'question', by: 'decider', outcome: 'allow-once' })
      return winner.answer
    }
    if (winner.side === 'local') {
      this.closed(decider, { askId, kind: 'question', by: 'local', outcome: 'local' })
      return winner.answer
    }
    // The local chain failed before the decider answered. When it failed for
    // lack of an answerer, the decider may still answer; otherwise rethrow.
    const localError = winner.error
    const code = isRecord(localError) && typeof localError.code === 'string' ? localError.code : undefined
    if (code !== 'NO_PROVIDER') throw localError
    const late = await external
    if (late.side === 'decider') {
      if ('error' in late) throw late.error
      this.closed(decider, { askId, kind: 'question', by: 'decider', outcome: 'allow-once' })
      return late.answer
    }
    this.closed(decider, { askId, kind: 'question', by: 'none', outcome: 'error' })
    throw localError
  }
}

/** Validate a decider question batch against the asked questions. */
function validQuestionAnswer(
  answers: readonly DeciderQuestionAnswerItem[],
  questions: readonly DeciderQuestion[],
): boolean {
  if (answers.length !== questions.length) return false
  const answered = new Set(answers.map(answer => answer.id))
  if (answered.size !== answers.length) return false
  return questions.every(question => answered.has(question.id)
    && Array.isArray(answers.find(answer => answer.id === question.id)?.selected))
}

/** Mount the decider seam under one approval service. */
export async function mountApprovalDeciders(ctx: Context): Promise<void> {
  await ctx.plugin(ApprovalDeciderService)
}
