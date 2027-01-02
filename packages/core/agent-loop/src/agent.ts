/**
 * Default Agent driver over queued turns and step-boundary input. Every request
 * is derived from the session log.
 * @module dsh-agent-loop/agent
 */

import type {
  Agent,
  AgentCancelCause,
  AgentEventDispatch,
  AgentIterationIntent,
  AgentOptions,
  AgentSurfaceIntentOptions,
  AgentStatus,
  CancelOptions,
  ModelSelection,
  ModelSelectionProjectionState,
  InboxTarget,
  InboxState,
  PreStepDecision,
  RequestErrorAction,
} from '@deepseek-ai/dsh-agent'
import { AgentModel, agentEvents, assembleContextFor, isGroupOnlySelection } from '@deepseek-ai/dsh-agent'
import type {
  AnsweringLink, ChainRecoveryState, GenerateOptions, LlmCallConfig, Message, ModelChainLink, ModelChainResolver, PreparedLlmCall,
  ResolvedRetryPolicy,
} from '@deepseek-ai/dsh-llm'
import {
  IDLE_TIMEOUT_CODE,
  LLM_CHAIN_SWITCHED_EVENT,
  LlmError,
  MODEL_CHAIN_EXHAUSTED_CODE,
  ReasoningEffortId,
  createAssistantMessage,
  createDeveloperMessage,
  errorChain,
  llmNativeFileInputsEqual,
  markAgentLoopRequest,
  type LlmFailure,
} from '@deepseek-ai/dsh-llm'
import { assertNever, deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { Scope } from '@deepseek-ai/dsh-scope'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { EpochHeader, RequestContext, Session, SessionId, SessionSeq, SurfaceIntent, SurfaceOp, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import { canonicalHeader, headerEquals, ToolCallRecovery } from '@deepseek-ai/dsh-session'
import { renderContextSections } from '@deepseek-ai/dsh-system-prompt'
import type { PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import { ToolBatchExecutionError } from '@deepseek-ai/dsh-tools'
import type { ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { ReactLoopInbox } from './inbox.ts'
import { RuntimeContextProjection } from './runtime-context.ts'
import { AssistantStreamAttempt } from './assistant-stream.ts'
import { orderToolBatches, completeToolBatches } from './request-order.ts'
import { MAX_TOKENS_CONTINUATION_SOURCE, createMaxTokensContinuationMessage } from './max-tokens-continuation.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Ignorable notice that a stalled committed stream switched to another group member. */
    'llm/chain-switched': import('@deepseek-ai/dsh-llm').LlmChainSwitchedEventData
  }
}

/** Projected facts consumed by this driver; registration stays with the factory. */
interface LoopProjections {
  /** Current model selection, including pending changes. */
  readonly modelSelection: () => ModelSelectionProjectionState
  /** Current queued and claimed input. */
  readonly inbox: () => InboxState
}

type Phase =
  | { kind: 'idle'; lastTurn: number }
  | {
    kind: 'maintenance'
    abort: AbortController
    lastTurn: number
    wakeRequested: boolean
  }
  | { kind: 'running'; abort: AbortController; turn: number; step: number; wakeRequested: boolean }

type StepEndReason = Extract<TurnEndReason, { kind: 'completed' | 'max-tokens' }>

type PreparedStep =
  | { kind: 'reject' }
  | {
    kind: 'enter'
    messages: UserMessage[]
    startsRequestSeries?: true
    assembly: PromptAssembly
    selection: Readonly<ModelSelection>
    /** Admission shared by the step's declarations and dispatch; the turn disposes it after the step. */
    toolSet: ResolvedToolSet
  }

/** One step's model-group snapshot; links are copied so a mid-step edit cannot change a retry. */
interface ChainSnapshot {
  /** Group id used by audit lines. */
  readonly id: string
  /** Ordered links, never empty. */
  readonly links: readonly ModelChainLink[]
}

/** Chain ids already warned about, so fail-open writes one stderr line per id. */
const warnedStepChainIds = new Set<string>()

/**
 * Failure codes that describe the REQUEST'S OWN ROUTE (a retired model id or a
 * broken route profile) rather than the request or the provider itself. Such a
 * route cannot bind an adapter, so the step rescues it from the model group or
 * the Agent's configured default. Deliberately excludes transient/provider-wide
 * codes: those already fail over inside the LLM wire loop.
 */
const ROUTE_UNUSABLE_PREPARE_CODES: ReadonlySet<string> = new Set(['UNKNOWN_MODEL', 'INVALID_CONFIG'])

/** Read the model-group id carried alongside one request config (declared on `GenerateOptions.chain`). */
function chainOf(config: LlmCallConfig): string | undefined {
  return (config as LlmCallConfig & { chain?: string }).chain
}

/**
 * Re-route one proposed config onto a group link. The link's own effort wins; a
 * link that is the config's own route keeps the requested effort, and any other
 * link drops an effort its model does not own so the model resolves its default.
 * @param config - config proposed by the request waterfall.
 * @param link - link that owns the retried attempt.
 * @returns the link-routed config.
 */
function routeToLink(config: LlmCallConfig, link: ModelChainLink): LlmCallConfig {
  // The link's route changes here; effort stays the operator's choice (or
  // absent) so the LLM runtime applies the per-member effort rule once. The
  // runtime reads the link's own effort from the group row for this member.
  return {
    ...config,
    provider: link.provider,
    model: link.model,
  }
}

/** Remove adapter-derived values before plugins propose the next request config. */
function requestProposal(header: EpochHeader): LlmCallConfig {
  if (header.adapterDefaults === undefined) return header.config
  const proposal = { ...header.config }
  if (header.adapterDefaults.reasoningEffort === true) delete proposal.reasoningEffort
  if (header.adapterDefaults.maxTokens === true) delete proposal.maxTokens
  return proposal
}

/**
 * Read the cause `cancel()` passed when aborting a loop-owned signal, copying
 * only the fields `turn/end` records. The live reason stays the caller's
 * object, and Node's fetch assigns a `stack` onto it that `Session.append`
 * would either log or reject as data JSON cannot hold.
 * @param signal - a turn or maintenance signal this loop owns.
 * @returns the copied cause, or undefined while the signal is still live.
 */
function abortedCancelCause(signal: AbortSignal): AgentCancelCause | undefined {
  if (!signal.aborted) return undefined
  // `cancel()` is the only aborter of the signals this loop owns.
  const cause = signal.reason as AgentCancelCause
  switch (cause.kind) {
    case 'user':
      return {
        kind: 'user',
        ...cause.participant === undefined ? {} : { participant: cause.participant },
        ...cause.intent === undefined ? {} : { intent: cause.intent },
        ...cause.revertFromSeq === undefined ? {} : { revertFromSeq: cause.revertFromSeq },
      }
    case 'parent':
    case 'disposed':
      return { kind: cause.kind }
    case 'hook':
      return { kind: 'hook', reason: cause.reason }
    /* v8 ignore next -- cancel accepts the closed AgentCancelCause union */
    default:
      return assertNever(cause)
  }
}

/**
 * The durable failure for a thrown error: an `LlmError` contributes its own
 * facts, any other error keeps a producer-stamped string `code` (e.g. the tool
 * scheduler's `TOOL_FAILED`) and otherwise flattens under `UNKNOWN`.
 * @param error - the thrown value.
 * @returns the structured failure recorded in the turn ending.
 */
function failureOf(error: unknown): LlmFailure {
  if (error instanceof LlmError) return error.failure
  const code = (error as { code?: unknown } | null | undefined)?.code
  return {
    message: errorChain(error),
    code: typeof code === 'string' && code.length > 0 ? code : 'UNKNOWN',
  }
}

/**
 * Failure codes produced by the cancellation path itself: recording one in an
 * aborted turn ending would describe the cancel, not the reason for it.
 */
const CANCELLATION_FAILURE_CODES: ReadonlySet<string> = new Set(['ABORTED'])

/** Drives one session through turn and step boundaries. */
export class ReactLoopAgent implements Agent {
  readonly model: AgentModel
  readonly inbox: ReactLoopInbox
  private phase: Phase
  private activityDone: Promise<void> = Promise.resolve()

  /** The agent-scoped registration boundary; the lifecycle owner unwinds it after the driver exits. */
  readonly scope: Scope
  readonly ctx: Context

  /** Fused dispatcher, built once in the constructor so hot-path dispatches never allocate. */
  private readonly dispatch: AgentEventDispatch

  /** Terminal provider failure seen by this turn's last request attempt, for the abort path. */
  private lastRequestFailure: LlmFailure | undefined

  /**
   * Per-message surface metadata for the next append (revert-commit shadowing).
   * Keyed by message id (not object identity): the inbox round-trip snapshots
   * messages through the `agent/inbox/spliced` event, so the appended object
   * is a clone. A cold resume reconstructs messages without the entry and
   * appends normally (the revert shadow is a one-shot commit, not a replayable
   * property).
   */
  private readonly pendingSurfaceOps = new Map<string, {
    surfaceOp: SurfaceOp
    sourceEventSeqs?: SessionSeq[]
    clearRevert?: boolean
    /** Iteration edge recorded with the replacement, with `variantSeq` filled at append. */
    iteration?: AgentIterationIntent
  }>()

  /**
   * Continuation turns already granted to the current owner-task chain. A
   * turn seeded by a max-tokens continuation keeps the chain; any other turn
   * resets it, so the budget is per owner turn rather than per session.
   */
  private continuationChain = 0
  /**
   * Whether the current turn belongs to an interactive owner task: it was
   * seeded by operator input or by one of this policy's own continuations.
   * Goal rounds, scheduled deliveries, and other autonomous seeds are not
   * continued here even though they run through the same loop.
   */
  private continuationEligible = false
  /** Whether this loop instance has appended its initial/resume request anchor. */
  private requestHeaderLogged = false
  /** Surface generation at attachment or the preceding built request. */
  private requestSurfaceGeneration: number
  private readonly runtimeContext: RuntimeContextProjection
  /** Process-local revision of assistant frames for this attached Session. */
  private assistantStreamRevision = 0
  private assistantAttemptCounter = 0
  /** Identities fully frozen by this loop; weak references do not retain replaced history. */
  private readonly frozenMessages = new WeakSet<Message>()

  constructor(
    private loopCtx: Context,
    public readonly id: SessionId,
    public readonly options: AgentOptions,
    public readonly session: Session,
    projections: LoopProjections,
    lastTurn: number,
    private readonly lifetimeSignal: AbortSignal,
  ) {
    this.requestSurfaceGeneration = session.surface.contentGeneration
    this.dispatch = agentEvents(loopCtx, this)
    this.scope = createScope(loopCtx, this)
    this.ctx = this.scope.ctx
    this.model = new AgentModel(projections.modelSelection, session, options)
    this.inbox = new ReactLoopInbox(projections.inbox, session, this.dispatch)
    this.phase = { kind: 'idle', lastTurn }
    this.runtimeContext = new RuntimeContextProjection(this.ctx, session)
  }

  get status(): AgentStatus {
    return this.phase.kind === 'idle' || this.phase.kind === 'maintenance' ? 'idle' : 'running'
  }

  /** Commit a phase and publish its externally visible status transition. */
  private setPhase(next: Phase): void {
    const previousStatus = this.status
    this.phase = next
    const status = this.status
    if (status !== previousStatus) {
      this.dispatch.emit('agent/status', { status })
    }
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean, options?: {
    /** Surface metadata applied when the loop appends this message (revert-commit shadowing). */
    surfaceOp?: SurfaceOp
    /** Provenance seqs cited by a replacement surfaceOp (all shadowed surface node seqs). */
    sourceEventSeqs?: SessionSeq[]
    /** Append `revert/state { fromSeq: null }` atomically after this message (revert-commit). */
    clearRevert?: boolean
    /** Append the durable `revert/iteration` edge after this message (revert-iteration commit/restore). */
    iteration?: AgentIterationIntent
    /** Pending message this one is queued directly ahead of; appended when absent. */
    before?: UserMessage['id']
  }): void {
    if (options?.surfaceOp !== undefined || options?.iteration !== undefined) {
      this.pendingSurfaceOps.set(message.id, {
        surfaceOp: options.surfaceOp ?? 'append',
        ...options.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs },
        ...options.clearRevert === true ? { clearRevert: true } : {},
        ...options.iteration === undefined ? {} : { iteration: options.iteration },
      })
    }
    // Waking input cannot join an aborted activity, so it starts the next turn.
    // Captured before the insertion so a reentrant cancel from a splice observer cannot reclassify it.
    const wakingAfterAbort = wakeup && this.phase.kind !== 'idle' && this.phase.abort.signal.aborted
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target
    const pending = resolvedTarget === 'next-turn' ? this.inbox.nextTurn : this.inbox.nextStep
    const ahead = options?.before === undefined ? -1 : pending.findIndex(queued => queued.id === options.before)
    this.inbox.splice(resolvedTarget, ahead < 0 ? Infinity : ahead, 0, [message])
    if (wakeup) this.wakeDriver(wakingAfterAbort)
  }

  followup(input: UserMessage, options?: AgentSurfaceIntentOptions): void {
    this.send(input, 'next-turn', true, options)
  }

  steer(input: UserMessage, options?: AgentSurfaceIntentOptions): void {
    this.send(input, 'next-step', true, options)
  }

  inject(input: UserMessage): void {
    this.send(input, 'next-step', false)
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    try {
      if (!options.keepInbox) this.inbox.clear()
    } finally {
      // Queue persistence must not prevent cancellation of admitted work.
      if (this.phase.kind !== 'idle') {
        if (!options.keepInbox) this.phase.wakeRequested = false
        this.phase.abort.abort(cause)
      }
    }
  }

  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.phase.kind !== 'idle') throw new Error(`agent "${this.id}" already has active work`)
    const done = Promise.withResolvers<void>()
    const maintenance: Phase = {
      kind: 'maintenance',
      abort: new AbortController(),
      lastTurn: this.phase.lastTurn,
      wakeRequested: false,
    }
    this.setPhase(maintenance)
    this.activityDone = done.promise
    return (async () => {
      try {
        return await job(maintenance.abort.signal)
      } finally {
        this.setPhase({ kind: 'idle', lastTurn: maintenance.lastTurn })
        const cause = abortedCancelCause(maintenance.abort.signal)
        if (cause?.kind !== 'disposed' && maintenance.wakeRequested && this.inbox.hasPending) this.wakeDriver()
        done.resolve()
      }
    })()
  }

  /**
   * Start one driver, or latch its wake behind maintenance or an aborted
   * activity. A wake sent while idle always opens its turn boundary, even
   * when its message was cleared; only a latched replay is suppressed when
   * the queue no longer holds the wake.
   * @param wakeAfterAbort - the {@link send} classification, captured before
   *   the inbox insertion so a reentrant cancel cannot reclassify it.
   */
  private wakeDriver(wakeAfterAbort = false): void {
    if (this.lifetimeSignal.aborted) return
    if (this.phase.kind !== 'idle') {
      // Maintenance and aborted drivers cannot deliver the wake: latch it for
      // replay at convergence. Live drivers claim queued work themselves;
      // disposal never latches, so teardown waits on no model turn.
      const reason = abortedCancelCause(this.phase.abort.signal)
      if (reason?.kind !== 'disposed' && (this.phase.kind === 'maintenance' || wakeAfterAbort)) {
        this.phase.wakeRequested = true
      }
      return
    }
    const driver = Promise.withResolvers<void>()
    this.activityDone = driver.promise
    this.setPhase({
      kind: 'running',
      abort: new AbortController(),
      turn: this.phase.lastTurn,
      step: 0,
      wakeRequested: false,
    })
    this.loopCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject)
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      await (activity = this.activityDone)
    } while (activity !== this.activityDone)
  }

  /** Report one failure at its live boundary, then preserve it for driver containment. */
  private throwError(error: unknown): never {
    const turn = this.phase.kind === 'running' ? this.phase.turn : this.phase.lastTurn
    const step = this.phase.kind === 'running' ? this.phase.step : 0
    this.dispatch.emit('agent/error', { turn, step, error })
    throw error
  }

  private async kick(): Promise<void> {
    try {
      while (await this.turn()) {}
    } catch (_error) {
      // Reported failures and cancellation are contained at the driver boundary.
    } finally {
      /* v8 ignore next -- kick owns a running phase until this driver boundary */
      if (this.phase.kind === 'running') {
        const { turn, wakeRequested } = this.phase
        this.setPhase({ kind: 'idle', lastTurn: turn })
        if (wakeRequested && this.inbox.hasPending) this.wakeDriver()
      }
    }
  }

  /**
   * Wait (bounded by the group service) for a member of the group this Agent
   * is on, when the group currently resolves none, e.g. while its catalogue is
   * still loading. Only cancellation throws: any other failure must surface
   * after the claim, because a notice left unclaimed is redelivered on idle
   * and would wake the failing Agent again without end.
   * @param signal - turn abort signal.
   */
  private async awaitGroupMember(signal: AbortSignal): Promise<void> {
    try {
      const chain = this.model.groupSelection()?.chain
      if (chain === undefined) return
      const service = this.ctx.get('modelChains') as ModelChainResolver | undefined
      await service?.resolveWhenReady?.(chain, { signal })
    } catch (error: unknown) {
      if (!signal.aborted) this.ctx.logger.warn(`agent "${this.id}" could not wait for its model group: ${errorChain(error)}`)
    }
    signal.throwIfAborted()
  }

  /** Whether no model resolves now; a throwing read is left to fail after the claim. */
  private lacksModel(): boolean {
    try {
      return this.model.current() === undefined
    } catch {
      return false
    }
  }

  /**
   * Name the declared group that leaves this Agent without a model.
   * @returns the group id, or undefined when the Agent is on no declared group.
   */
  private emptyGroup(): string | undefined {
    const chain = this.model.groupSelection()?.chain
    if (chain === undefined) return undefined
    const service = this.ctx.get('modelChains') as ModelChainResolver | undefined
    return service?.declared?.(chain) === true ? chain : undefined
  }

  private async preStep(target: InboxTarget, position: { turn: number; step: number }): Promise<PreparedStep> {
    /* v8 ignore next -- private callers establish the running phase before proposing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": pre-step outside running phase`)
    const signal = this.phase.abort.signal
    // An Agent that has a model claims in the same tick, exactly as before.
    if (this.lacksModel()) await this.awaitGroupMember(signal)
    const queuedSteps = new Set(this.inbox.nextStep.map(message => message.id))
    const claimed = this.inbox.claim(target, position.turn)
    if (position.step === 1) {
      const continuationSeeded = claimed.some(message => message.source.kind === MAX_TOKENS_CONTINUATION_SOURCE)
      this.continuationEligible = continuationSeeded
        || claimed.some(message => message.source.kind === 'user')
      if (!continuationSeeded) this.continuationChain = 0
    }
    const selection = this.model.current()
    if (selection === undefined) {
      const group = this.emptyGroup()
      if (group !== undefined) {
        // A claimed message is recorded only once its step opens. Put it back
        // so the user's input runs with the next wake instead of vanishing.
        for (const message of claimed.toReversed()) {
          this.inbox.prepend(queuedSteps.has(message.id) ? 'next-step' : 'next-turn', message)
        }
        throw new LlmError(
          `model group "${group}" has no model available right now; choose another model or try again later`,
          MODEL_CHAIN_EXHAUSTED_CODE,
        )
      }
      throw new Error(`agent "${this.id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection`)
    }
    let toolSet = await this.loopCtx.tools.resolve({ agent: this, modelSelection: selection, signal })
    try {
      let assembly = await this.loopCtx.systemPrompt.assemble({ ...assembleContextFor(this, signal), modelSelection: selection, toolSet })
      signal.throwIfAborted()
      const decision = await this.dispatch.waterfall(
        'agent/pre-step', { messages: claimed, ...position, signal, modelSelection: selection },
        (): Promise<PreStepDecision> => {
          const sections = renderContextSections(assembly)
          const context = this.runtimeContext.project(sections)
          return Promise.resolve<PreStepDecision>({
            kind: 'enter',
            messages: context === undefined ? claimed : [...claimed, context],
          })
        },
      )
      signal.throwIfAborted()
      if (decision.kind === 'reject') {
        toolSet.dispose()
        return decision
      }
      if (decision.toolsChanged === true) {
        toolSet.dispose()
        toolSet = await this.loopCtx.tools.resolve({ agent: this, modelSelection: selection, signal })
        assembly = await this.loopCtx.systemPrompt.assemble({ ...assembleContextFor(this, signal), modelSelection: selection, toolSet })
        signal.throwIfAborted()
      }
      return { ...decision, assembly, selection, toolSet }
    } catch (error: unknown) {
      toolSet.dispose()
      throw error
    }
  }

  /** Open one turn before claiming its first proposed step. */
  private async turn(): Promise<boolean> {
    if (this.phase.kind !== 'running') {
      this.throwError(new Error(`agent "${this.id}": turn without driver reservation`))
    }
    const phase = this.phase
    const { signal } = phase.abort
    signal.throwIfAborted()
    const turn = phase.turn + 1
    try {
      this.session.closeOpenTurn()
      this.session.closeOpenCompaction()
      this.session.append('turn/start', { turn })
    } catch (error: unknown) {
      this.throwError(error)
    }
    phase.turn = turn
    this.lastRequestFailure = undefined
    let turnEnds: TurnEndReason | null = null
    let target: InboxTarget = 'next-turn'
    try {
      while (true) {
        signal.throwIfAborted()
        const step = phase.step + 1
        const decision = await this.preStep(target, { turn, step })
        if (decision.kind === 'reject') {
          turnEnds = { kind: 'blocked' }
          return false
        }
        try {
          if (turnEnds && decision.messages.length === 0) break
          // A removed waking message or an enter decision rewritten to empty
          // still owns the initial turn boundary, but it spends no model call.
          if (phase.step === 0 && decision.messages.length === 0) {
            turnEnds = { kind: 'completed' }
            return false
          }
          signal.throwIfAborted()
          this.session.append('step/start', { turn, step })
          phase.step = step
          const toolRecovery = new ToolCallRecovery()
          const stopRecovery = this.ctx.on('session/event', (session, event) => {
            if (session === this.session) toolRecovery.observe(event)
          })
          let stepFailed = false
          try {
            // max-tokens is sticky: once any step hits the ceiling, later steps
            // that complete normally must not downgrade the turn outcome.
            const stepEnd = await this.step(decision)
            // max-tokens stays sticky: a later completed step must not
            // downgrade the turn outcome.
            if (turnEnds === null || turnEnds.kind !== 'max-tokens') turnEnds = stepEnd
          } catch (error: unknown) {
            stepFailed = true
            try {
              for (const event of toolRecovery.results()) {
                this.session.append('tool/result', event.data, {
                  surfaceOp: 'append',
                  ...event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs },
                })
              }
            } catch (recoveryError: unknown) {
              throw new AggregateError([error, recoveryError], 'Step failed and its pending tool results could not be recorded', { cause: error })
            }
            throw error
          } finally {
            stopRecovery()
            // A step settles its own tool batch before closing: an assistant
            // message can outlive a provider failure, cancellation, or scheduler
            // failure with calls that never received a result, and that log
            // shape poisons every later request on every provider. Synthetic
            // results live inside the open step, matching crash repair's shape.
            // On a failed step the catch above already recorded (or attempted
            // to record) those results; retrying here would replace that
            // composed error with the same cleanup failure and lose the cause.
            if (!stepFailed) this.session.closeUnansweredToolCalls(turn, step)
            try {
              this.session.append('step/end', { turn, step })
            } catch (error: unknown) {
              // Keep the step's own failure; the turn close below retries.
              if (!stepFailed) throw error
            }
          }
        } finally {
          // Admission closes once the step's tool batch settles or no step opens.
          decision.toolSet.dispose()
        }
        signal.throwIfAborted()
        if (turnEnds && this.inbox.nextStep.length === 0) {
          await this.dispatch.serial('agent/turn-stopping', { turn, signal })
          signal.throwIfAborted()
        }
        if (turnEnds && this.inbox.nextStep.length === 0) {
          this.continueTruncatedTurn(turnEnds)
          break
        }
        target = 'next-step'
      }
    } catch (error: unknown) {
      if (signal.aborted) {
        // The provider failure that preceded the cancellation is durable in the
        // turn ending: a peer must be able to tell a quota stop from a plain stop.
        const failure = error instanceof LlmError ? error.failure : this.lastRequestFailure
        turnEnds = {
          kind: 'aborted',
          reason: abortedCancelCause(signal) ?? (signal.reason as AgentCancelCause),
          ...(failure === undefined ? {} : { error: failure }),
        }
        throw error
      }
      // Every failure is structured: an `LlmError` keeps its facts, a producer
      // that stamped its own `code` keeps it, anything else flattens to
      // `errorChain` text under the `UNKNOWN` code.
      turnEnds = { kind: 'error', error: failureOf(error) }
      this.throwError(error)
    } finally {
      try {
        this.session.closeOpenStep()
        this.session.closeOpenCompaction()
        // oxlint-disable-next-line typescript/no-non-null-assertion -- every exit assigns a turn ending
        this.session.append('turn/end', { turn, reason: turnEnds! })
      } catch (error: unknown) {
        this.throwError(error)
      }
    }
    if (!this.inbox.hasPending) return false
    phase.abort = new AbortController()
    // A fresh controller makes a latch set on the old one stale: the live driver claims the queue itself.
    phase.wakeRequested = false
    phase.step = 0
    return true
  }

  /**
   * Grant one bounded continuation after a turn stopped at the output cap.
   * The seed is queued before `turn/end` is recorded, so the log states the
   * intent before the ending it explains and the next ordinary turn admits the
   * model-visible `user/message`. Owner work already queued wins instead; a
   * subagent child is left to the driver that owns its truncation policy.
   * @param turnEnds - this turn's settled outcome.
   */
  private continueTruncatedTurn(turnEnds: TurnEndReason): void {
    if (turnEnds.kind !== 'max-tokens') {
      this.continuationChain = 0
      return
    }
    const budget = this.loopCtx.agentLoop.config.maxTokensContinuations.get()
    if (!this.continuationEligible
      || this.session.header.origin === 'subagent'
      || budget <= 0
      || this.continuationChain >= budget
      || this.inbox.nextTurn.length > 0
      || this.inbox.nextStep.length > 0) {
      this.continuationChain = 0
      return
    }
    try {
      this.followup(createMaxTokensContinuationMessage())
    } catch (error: unknown) {
      // A rejected queue write must not rewrite the turn outcome: the turn
      // still ended at the output cap and the operator sees its honest banner.
      this.ctx.logger.warn(
        `agent "${this.id}" max-tokens continuation was not accepted: ${errorChain(error)}`,
      )
      this.continuationChain = 0
      return
    }
    this.continuationChain += 1
  }

  private async step(decision: Extract<PreparedStep, { kind: 'enter' }>): Promise<StepEndReason | null> {
    /* v8 ignore next -- private callers establish the running phase before executing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": step outside running phase`)
    const { turn, step, abort: { signal } } = this.phase
    signal.throwIfAborted()

    const { assembly } = decision
    this.recordInitialGroupIntent()
    let firstAttempt = true
    let chainResolved = false
    let chain: ChainSnapshot | undefined
    /** One step-scoped recovery record shared by every retry layer of this step. */
    const recovery: ChainRecoveryState = {
      attempted: new Set<string>(),
      permanent: new Set<string>(),
      noResetRateLimit: new Set<string>(),
    }
    /** Explicit link for the next attempt, or undefined to keep the prepared route. */
    let nextLink: ModelChainLink | undefined
    /** Routes whose committed stream stalled and were retried on a later member. */
    const stalledAttempts: { provider: string; model: string; reason: string }[] = []
    while (true) {
      const link = nextLink
      const { config, preparedCall } = await this.prepareRequest(turn, step, decision.selection, signal, link)
      if (!chainResolved) {
        chainResolved = true
        chain = this.snapshotChain(config)
      }
      recovery.attempted.add(`${config.provider}/${config.model}`)
      const currentContext = this.loopCtx.systemPrompt.refreshContext(assembly, {
        ...assembleContextFor(this, signal), modelSelection: decision.selection,
      })
      const sections = renderContextSections(currentContext)
      const context = this.runtimeContext.project(sections)
      signal.throwIfAborted()
      const startsRequestSeries = firstAttempt && decision.startsRequestSeries === true
      let contextAdmitted = false
      // A retry writes only the rebuild that an intervening compaction requires.
      for (const { message, intent } of assembly.systemUpdates(!firstAttempt)) {
        this.session.append('system/message', { turn, step, message }, intent)
      }
      if (firstAttempt) {
        for (const message of decision.messages) {
          const pending = this.pendingSurfaceOps.get(message.id)
          if (pending !== undefined) this.pendingSurfaceOps.delete(message.id)
          const intent: SurfaceIntent<'user/message'> = pending === undefined
            ? { surfaceOp: 'append' }
            : {
              surfaceOp: pending.surfaceOp,
              ...pending.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: pending.sourceEventSeqs },
            }
          if (message.source.kind === 'runtime-context') {
            if (context !== undefined && !contextAdmitted) {
              const replaced = this.runtimeContext.replacementFor(context)
              this.session.append('user/message', context, replaced === undefined
                ? { surfaceOp: 'append' }
                : {
                  surfaceOp: { op: 'replace', startSeq: replaced, endSeq: replaced },
                  sourceEventSeqs: [replaced],
                })
              contextAdmitted = true
            }
            continue
          }
          const appended = this.session.append('user/message', message, intent)
          // Revert-iteration: the replacement's exact seq is known only now, so
          // the durable edge is appended immediately after it. The marker is
          // log-only and ignorable, so older builds skip it instead of
          // refusing the log.
          if (pending?.iteration !== undefined) {
            this.session.append('revert/iteration', {
              groupAnchor: pending.iteration.groupAnchor,
              previousSeq: pending.iteration.previousSeq,
              variantSeq: appended.seq,
              startSeq: pending.iteration.startSeq,
              endSeq: pending.iteration.endSeq,
              cause: pending.iteration.cause,
              ...pending.iteration.restoredFromSeq === undefined
                ? {}
                : { restoredFromSeq: pending.iteration.restoredFromSeq },
            }, { ignorable: true })
          }
          // Revert-commit: clear the boundary atomically with the shadowing
          // append, so a dropped message can never leave a stale boundary.
          // revert/state is log-only by type registration (never reaches the
          // surface); no ignorable flag — the engine dropped per-event
          // ignorable from new appends.
          if (pending?.clearRevert === true) {
            this.session.append('revert/state', { fromSeq: null, cause: 'commit' })
          }
        }
      }
      if (context !== undefined && !contextAdmitted) {
        const replaced = this.runtimeContext.replacementFor(context)
        this.session.append('user/message', context, replaced === undefined
          ? { surfaceOp: 'append' }
          : {
            surfaceOp: { op: 'replace', startSeq: replaced, endSeq: replaced },
            sourceEventSeqs: [replaced],
          })
      }
      firstAttempt = false
      const request = this.buildRequest(
        config, preparedCall, assembly.tools, { turn, step }, startsRequestSeries, signal,
        decision.selection.reasoningEffort, recovery,
      )
      const live = new AssistantStreamAttempt(
        this.session.id,
        ++this.assistantAttemptCounter,
        () => ++this.assistantStreamRevision,
        turn,
        step,
        (frame) => { this.dispatch.emit('agent/assistant-stream', { frame }) },
      )
      let started = false
      // The route the answering model actually ran under. The runtime reports
      // it on the terminal chunk when its own group loop escalated away from
      // the proposed route; absent means the proposed route answered.
      let answeredLink: AnsweringLink | undefined
      let answeringUsage: import('@deepseek-ai/dsh-llm').TokenUsage | null | undefined
      try {
        const stream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request)
        signal.throwIfAborted()
        live.start()
        started = true
        for await (const chunk of stream) {
          signal.throwIfAborted()
          if (chunk.type === 'finish') {
            if (chunk.answeringLink !== undefined) answeredLink = chunk.answeringLink
            if (chunk.answeringUsage !== undefined) answeringUsage = chunk.answeringUsage
          }
          live.push(chunk)
        }
        signal.throwIfAborted()
      } catch (error: unknown) {
        if (!started) throw error
        try {
          if (signal.aborted) {
            const content = live.interruptedBlocks()
            if (content.length > 0) {
              live.settle('assistant/message', () => this.session.append('assistant/message', {
                turn,
                step,
                message: createAssistantMessage({
                  content,
                  source: {
                    provider: answeredLink?.provider ?? request.provider,
                    model: answeredLink?.model ?? request.model,
                    ...request.chain === undefined ? {} : { chain: request.chain },
                    ...live.replayState === undefined ? {} : { replayState: live.replayState },
                  },
                }),
                interrupted: true,
                ...live.usage === undefined ? {} : { usage: live.usage },
                ...answeringUsage === undefined ? {} : { answeringUsage },
                stream: live.stream,
              }, { surfaceOp: 'append' }).seq)
            } else {
              live.settle(
                'assistant/attempt',
                () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
              )
            }
          } else {
            live.settle(
              'assistant/attempt',
              () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
            )
          }
        } catch (settlementError: unknown) {
          throw new AggregateError(
            [error, settlementError],
            'Assistant stream failed and its durable settlement was rejected',
            { cause: error },
          )
        }
        throw error
      }
      try {
        const finish = live.finish
        if (finish.kind === 'error' || finish.kind === 'aborted') {
          // A cancellation artifact says nothing about why the turn stopped; keep
          // only provider facts so an aborted turn's ending stays informative.
          if (!CANCELLATION_FAILURE_CODES.has(finish.failure.code)) this.lastRequestFailure = finish.failure
          live.settle(
            'assistant/attempt',
            () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
          )
          const failed = this.failedRequestRoute(request, preparedCall, finish.failure)
          // A committed stream that stalled past its idle deadline is retried
          // on the next ready member: the partial output is discarded by the
          // attempt settlement above and the step restarts with a clean
          // assembler. A visible notice names the member that took over.
          if (finish.failure.code === IDLE_TIMEOUT_CODE && chain !== undefined && !signal.aborted) {
            // Advance from the member that actually ran and stalled, skipping
            // every member already attempted in this step, wrapping around the
            // snapshot so a named last member still reaches the earlier links.
            const stallNext = this.nextChainLink(chain, failed, recovery)
            if (stallNext !== undefined) {
              stalledAttempts.push({ provider: failed.provider, model: failed.model, reason: finish.failure.message })
              const message = `switched to ${stallNext.model} after stall`
              try {
                this.session.append(LLM_CHAIN_SWITCHED_EVENT, {
                  chain: chain.id,
                  turn,
                  step,
                  from: { provider: failed.provider, model: failed.model },
                  to: { provider: stallNext.provider, model: stallNext.model },
                  message,
                }, { ignorable: true })
              } catch {
                // A diagnostics notice never changes the retry outcome.
              }
              process.stderr.write(
                `[model-chain] ${chain.id}: step ${turn}/${step} stall → `
                + `link ${String(chain.links.indexOf(stallNext) + 1)} ${stallNext.provider}/${stallNext.model}\n`,
              )
              nextLink = stallNext
              continue
            }
            stalledAttempts.push({ ...failed, reason: finish.failure.message })
            if (stalledAttempts.length > 0) {
              const named = stalledAttempts
                .map(entry => `${entry.provider}/${entry.model} (${IDLE_TIMEOUT_CODE}: ${entry.reason})`)
                .join('; ')
              throw new LlmError(
                `model chain "${chain.id}" failed after ${String(stalledAttempts.length)} stalled attempt(s): ${named}`,
                MODEL_CHAIN_EXHAUSTED_CODE,
              )
            }
          }
          const recoveryStartedAt = performance.now()
          const action = await this.dispatch.waterfall(
            'agent/request-error', {
              turn,
              step,
              provider: failed.provider,
              model: failed.model,
              failure: finish.failure,
              retryPolicy: failed.retryPolicy,
              signal,
            },
            () => Promise.resolve<RequestErrorAction>(undefined),
          )
          const recoveryElapsed = performance.now() - recoveryStartedAt
          signal.throwIfAborted()
          if (action?.kind !== 'retry') {
            if (stalledAttempts.length > 0 && chain !== undefined) {
              const named = stalledAttempts
                .map(entry => `${entry.provider}/${entry.model} (stalled: ${entry.reason})`)
                .join('; ')
              throw new LlmError(
                `model chain "${chain.id}" failed after ${String(stalledAttempts.length)} stalled attempt(s): ${named}`,
                MODEL_CHAIN_EXHAUSTED_CODE,
              )
            }
            throw LlmError.fromFailure(finish.failure)
          }
          if (action.sameRoute === true) {
            // A deliberate quota-park wait is outside the active-call budget:
            // pause its absolute clock for the parked interval and retry the
            // same route position.
            if (recovery.deadlineAt !== undefined && Number.isFinite(recovery.deadlineAt)) {
              recovery.deadlineAt += recoveryElapsed
            }
            if (recovery.retryDeadlineAt !== undefined && Number.isFinite(recovery.retryDeadlineAt)) {
              recovery.retryDeadlineAt += recoveryElapsed
            }
            // The wait may have repaired any member, so the whole group is
            // eligible again; permanent failures stay excluded.
            recovery.attempted.clear()
            nextLink = link
          } else if (chain !== undefined) {
            const actual = { provider: failed.provider, model: failed.model }
            nextLink = this.nextChainLink(chain, actual, recovery)
            if (nextLink === undefined) {
              // Every member was tried: an approved retry starts a new round
              // over the group instead of repeating a single member.
              recovery.attempted.clear()
              nextLink = this.nextChainLink(chain, actual, recovery)
                ?? chain.links[chain.links.length - 1]
            }
            if (nextLink !== undefined
              && (nextLink.provider !== actual.provider || nextLink.model !== actual.model)) {
              process.stderr.write(
                `[model-chain] ${chain.id}: step ${turn}/${step} retry → `
                + `link ${String(chain.links.indexOf(nextLink) + 1)} ${nextLink.provider}/${nextLink.model}\n`,
              )
            }
          } else {
            nextLink = undefined
          }
          continue
        }

        const message = createAssistantMessage({
          content: live.blocks(),
          source: {
            provider: answeredLink?.provider ?? request.provider,
            model: answeredLink?.model ?? request.model,
            ...request.chain === undefined ? {} : { chain: request.chain },
            ...live.replayState !== undefined ? { replayState: live.replayState } : {},
          },
        })
        live.settle(
          'assistant/message',
          () => this.session.append('assistant/message', {
            turn,
            step,
            message,
            ...live.usage === undefined ? {} : { usage: live.usage },
            ...answeringUsage === undefined ? {} : { answeringUsage },
            stream: live.stream,
          }, { surfaceOp: 'append' }).seq,
        )
        if (finish.kind === 'max-tokens') return { kind: 'max-tokens' }

        const toolCalls = message.content.filter(block => block.type === 'tool-call')
        if (toolCalls.length === 0) return { kind: 'completed' }
        const maxParallelToolCalls = this.loopCtx.agentLoop.config.maxParallelToolCalls.get()
        try {
          const result = await this.loopCtx.tools.execute({
            calls: toolCalls, signal, agent: this, log: { turn, step },
            maxParallelToolCalls, toolSet: decision.toolSet,
          })
          for (const context of result.additionalContexts) {
            this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [context])
          }
          return result.concluded ? { kind: 'completed' } : null
        } catch (error: unknown) {
          if (!(error instanceof ToolBatchExecutionError)) throw error
          for (const context of error.partial.additionalContexts) {
            this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [context])
          }
          throw error.cause
        }
      } catch (error: unknown) {
        if (!live.ended) live.abandon()
        throw error
      }
    }
  }

  /**
   * The route and retry policy one terminal request failure actually ran
   * under. The LLM seam stamps every adapter failure with the route that
   * produced it, so a runtime chain or prefilter may have run a link other
   * than the proposed route; that link's policy prices its own retries. A
   * failure without a provider keeps the proposed provider and the policy
   * prepared for it, and a route removed since dispatch offers no policy
   * rather than borrowing another route's budget.
   * @param request - the request the loop dispatched.
   * @param preparedCall - the prepared starting route, when one existed.
   * @param failure - the terminal failure facts.
   * @returns route and policy to hand to `agent/request-error`.
   */
  private failedRequestRoute(
    request: GenerateOptions,
    preparedCall: PreparedLlmCall | undefined,
    failure: LlmFailure,
  ): { provider: string; model: string; retryPolicy: ResolvedRetryPolicy | undefined } {
    const provider = failure.provider ?? request.provider
    const model = failure.model ?? request.model
    if (failure.provider === undefined || failure.provider === request.provider) {
      return { provider, model, retryPolicy: preparedCall?.retryPolicy }
    }
    let retryPolicy: ResolvedRetryPolicy | undefined
    try {
      retryPolicy = this.loopCtx.llm.providerRetryPolicy(failure.provider)
    } catch (error) {
      if (!(error instanceof LlmError) || error.code !== 'NO_ADAPTER') throw error
      // The failure names a route that is no longer registered: it has no
      // policy, and the failure must stay terminal rather than inherit one.
      retryPolicy = undefined
    }
    return { provider, model, retryPolicy }
  }

  /**
   * Next unattempted group link after the member that actually ran, wrapping
   * around the step's frozen snapshot. A member recorded as attempted in this
   * step (by an inner chain pass or an earlier outer retry) is skipped.
   * @param chain - step snapshot, or undefined when the step carries no usable group.
   * @param after - route that actually ran and failed/stalled.
   * @param recovery - step-scoped attempted-member record.
   * @returns the next link, or undefined when every member was already tried.
   */
  private nextChainLink(
    chain: ChainSnapshot | undefined,
    after: { readonly provider: string; readonly model: string },
    recovery: ChainRecoveryState,
  ): ModelChainLink | undefined {
    if (chain === undefined) return undefined
    const start = chain.links.findIndex(link =>
      link.provider === after.provider && link.model === after.model)
    for (let offset = 1; offset <= chain.links.length; offset += 1) {
      const index = start < 0 ? offset - 1 : (start + offset) % chain.links.length
      const candidate = chain.links[index]
      if (candidate === undefined) continue
      const key = `${candidate.provider}/${candidate.model}`
      if (recovery.attempted.has(key) || recovery.permanent.has(key)) continue
      return candidate
    }
    return undefined
  }

  /**
   * Bind a route that still exists when the step's recorded route names a
   * model, provider, or route profile this build no longer serves. The group's
   * other links are tried first (the group is the durable choice), then the
   * Agent's configured default route as a last resort for a stale single-model
   * selection. The proposed route is skipped because it just failed
   * preparation. A non-route failure (for example cancellation) propagates
   * immediately, and an exhausted fallback returns undefined so the caller
   * keeps the original route failure.
   * @param config - config carrying the unusable route and optional group.
   * @param signal - step cancellation.
   * @returns the prepared live route, or undefined when nothing can bind.
   */
  private async prepareFallbackRoute(
    config: LlmCallConfig,
    signal: AbortSignal,
  ): Promise<{ config: LlmCallConfig; preparedCall: PreparedLlmCall } | undefined> {
    const tried = new Set<string>([`${config.provider}/${config.model}`])
    const attempt = async (candidate: LlmCallConfig): Promise<{ config: LlmCallConfig; preparedCall: PreparedLlmCall } | undefined> => {
      const key = `${candidate.provider}/${candidate.model}`
      if (tried.has(key)) return undefined
      tried.add(key)
      try {
        const preparedCall = await this.loopCtx.llm.prepareCall(candidate, signal)
        return { config: preparedCall.config, preparedCall }
      } catch (error: unknown) {
        // Only another unusable route continues the walk; cancellation and
        // adapter failures that say nothing about the route stay fatal.
        if (!(error instanceof LlmError) || !ROUTE_UNUSABLE_PREPARE_CODES.has(error.code)) throw error
        return undefined
      }
    }
    const chain = this.snapshotChain(config)
    if (chain !== undefined) {
      for (const link of chain.links) {
        const prepared = await attempt(routeToLink(config, link))
        if (prepared !== undefined) return prepared
      }
    }
    // The Agent's configured default (deployment or preset route) survives a
    // session whose recorded single-model choice was retired. Omitted effort
    // and group follow that default instead of inheriting the stale route.
    const { provider: _provider, model: _model, reasoningEffort: _effort, chain: _chain, ...controls } =
      config as LlmCallConfig & { chain?: string }
    const fallback = this.options
    if (fallback.provider !== undefined && fallback.model !== undefined) {
      const prepared = await attempt({
        ...controls,
        provider: fallback.provider,
        model: fallback.model,
        ...fallback.reasoningEffort === undefined ? {} : { reasoningEffort: fallback.reasoningEffort },
        ...fallback.chain === undefined ? {} : { chain: fallback.chain },
      })
      if (prepared !== undefined) return prepared
    }
    return undefined
  }

  /**
   * Snapshot the model group one resolved request carries. The optional
   * registry is read structurally; a missing service, unknown id, throwing
   * resolver, or link-less group fails open to the config's own route with one
   * stderr warning per group id.
   * @param config - config resolved for the step's first attempt.
   * @returns copied links for this step's retries, or undefined to keep single-model routing.
   */
  private snapshotChain(config: LlmCallConfig): ChainSnapshot | undefined {
    const chainId = chainOf(config)
    if (chainId === undefined) return undefined
    const service = this.ctx.get('modelChains') as ModelChainResolver | undefined
    if (service === undefined) {
      this.warnChainFailOpen(chainId, 'no model-chains service is mounted')
      return undefined
    }
    let resolved: ReturnType<ModelChainResolver['resolve']>
    try {
      resolved = service.resolve(chainId)
    } catch (error: unknown) {
      // A broken group registry must not fail the step: fall back to the current model.
      this.warnChainFailOpen(chainId, `resolving the group failed (${errorChain(error)})`)
      return undefined
    }
    if (resolved === undefined) {
      this.warnChainFailOpen(chainId, 'the group id is not declared')
      return undefined
    }
    const links = resolved.links
      .filter(link => typeof link.provider === 'string' && link.provider.length > 0
        && typeof link.model === 'string' && link.model.length > 0)
      .map((link): ModelChainLink => ({
        provider: link.provider,
        model: link.model,
        ...link.effort === undefined ? {} : { effort: link.effort },
      }))
    if (links.length === 0) {
      this.warnChainFailOpen(chainId, 'the group declares no usable links')
      return undefined
    }
    return { id: resolved.id, links }
  }

  /** Write one fail-open diagnostic per group id. */
  private warnChainFailOpen(chainId: string, reason: string): void {
    if (warnedStepChainIds.has(chainId)) return
    warnedStepChainIds.add(chainId)
    process.stderr.write(
      `[model-chain] ${chainId}: ${reason}; step retries keep the current model\n`,
    )
  }

  /**
   * Record the default group-only intent once, at the first request of a
   * blank Session. Opening or resuming never calls this, so their logs stay
   * unchanged; explicit picks already recorded a selection.
   */
  private recordInitialGroupIntent(): void {
    if (this.session.requestHeader() !== undefined) return
    for (let seq = 0; seq < this.session.seq; seq += 1) {
      if (this.session.eventAt(seq as never)?.type === 'model/selection') return
    }
    const intent = this.model.groupSelection()
    if (intent === null || intent.chain === undefined) return
    this.session.append('model/selection', {
      provider: '',
      model: '',
      chain: intent.chain,
      ...intent.reasoningEffort === undefined ? {} : { reasoningEffort: intent.reasoningEffort },
    })
  }

  /** Resolve request config for the step's selection and bind its adapter before admitting model-visible input. */
  private async prepareRequest(
    turn: number,
    step: number,
    selection: Readonly<ModelSelection>,
    signal: AbortSignal,
    link?: ModelChainLink,
  ): Promise<{ config: LlmCallConfig; preparedCall?: PreparedLlmCall }> {
    const { session } = this

    // A loop instance seeds output controls from its options until it logs its
    // own header; later steps re-resolve marked defaults.
    const maxTokens = this.options.maxTokens
    const persisted: Partial<LlmCallConfig> = this.requestHeaderLogged
      // oxlint-disable-next-line typescript/no-non-null-assertion -- the instance logged the header it now folds
      ? requestProposal(session.requestHeader()!)
      : maxTokens === undefined ? {} : { maxTokens }
    const { provider: _provider, model: _model, reasoningEffort: _effort, ...controls } = persisted
    const seedConfig = deepFreeze(structuredClone({ ...controls, ...selection }))
    const proposedConfig = await this.dispatch.waterfall(
      'agent/request', { turn, step, signal },
      () => Promise.resolve(seedConfig),
    )
    signal.throwIfAborted()
    if (proposedConfig.provider !== selection.provider || proposedConfig.model !== selection.model) {
      throw new Error(`agent "${this.id}": agent/request proposed "${proposedConfig.provider}/${proposedConfig.model}" after step preparation fixed "${selection.provider}/${selection.model}"; use agent.model.select() before step preparation`)
    }
    if (proposedConfig.reasoningEffort !== selection.reasoningEffort) {
      throw new Error(`agent "${this.id}": agent/request proposed reasoning effort "${proposedConfig.reasoningEffort ?? 'adapter default'}" after step preparation fixed "${selection.reasoningEffort ?? 'adapter default'}"; use agent.model.select() before step preparation`)
    }
    const routedConfig = link === undefined ? proposedConfig : routeToLink(proposedConfig, link)
    if (!routedConfig.provider || !routedConfig.model) {
      throw new Error(`agent "${this.id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or supply both via the agent/request waterfall`)
    }
    let config: LlmCallConfig
    let preparedCall: PreparedLlmCall | undefined
    try {
      preparedCall = await this.loopCtx.llm.prepareCall(routedConfig, signal)
      config = preparedCall.config
    } catch (error: unknown) {
      if (!(error instanceof LlmError)) throw error
      // Middleware may serve an unregistered route; terminal dispatch still requires an adapter.
      if (error.code === 'NO_ADAPTER') {
        config = routedConfig
      } else if (ROUTE_UNUSABLE_PREPARE_CODES.has(error.code)) {
        // A recorded per-session route can outlive its model. Bind the group's
        // live link (or the Agent's configured default for a stale single-model
        // choice) instead of failing the step before the chain loop can fail
        // over. The request header this step logs then records the live route,
        // which heals the session's model selection projection without
        // rewriting its log.
        const fallback = await this.prepareFallbackRoute(routedConfig, signal)
        if (fallback === undefined) throw error
        config = fallback.config
        preparedCall = fallback.preparedCall
        this.recordRescuedSelection(selection, config, preparedCall)
      } else {
        throw error
      }
    }
    signal.throwIfAborted()
    return { config, ...preparedCall === undefined ? {} : { preparedCall } }
  }

  /**
   * Replace a recorded selection that just proved unusable with the live route
   * this step bound. The appended `model/selection` retires the stale pending
   * value, so the projection's `next` no longer shows the dead route and the
   * logged request header agrees with it. A concurrent operator selection made
   * after this step began is left in place: only an unchanged recorded selection
   * is healed.
   * @param selection - the selection fixed when this step began.
   * @param config - the live route prepared in its place.
   */
  private recordRescuedSelection(
    selection: Readonly<ModelSelection>,
    config: LlmCallConfig,
    preparedCall: PreparedLlmCall,
  ): void {
    const durable = this.model.recordedSelection()
    // A group-only selection is never replaced by the member that happened to
    // answer or by the link this step fell back to. While the group has members
    // or is still declared (its catalogue may be loading) the durable intent
    // stays group-only; only a group that is gone records the concrete fallback
    // route (without the dead chain).
    if (durable !== null && isGroupOnlySelection(durable)) {
      let groupExists = false
      try {
        const service = this.ctx.get('modelChains') as ModelChainResolver | undefined
        groupExists = (service?.resolve(durable.chain)?.links.length ?? 0) > 0
          || service?.declared?.(durable.chain) === true
      } catch {
        groupExists = false
      }
      if (groupExists) return
      if (config.provider === '' || config.model === '') return
      const fallbackEffort = preparedCall.adapterDefaults.reasoningEffort === true
        ? undefined
        : config.reasoningEffort
      const healed: ModelSelection = {
        provider: config.provider,
        model: config.model,
        ...fallbackEffort === undefined ? {} : { reasoningEffort: fallbackEffort },
      }
      this.model.select(healed)
      return
    }
    const recorded = this.model.current()
    if (recorded === undefined
      || recorded.provider !== selection.provider || recorded.model !== selection.model
      || recorded.chain !== selection.chain || recorded.reasoningEffort !== selection.reasoningEffort) {
      return
    }
    const chain = chainOf(config)
    // An adapter-defaulted effort stays implicit, exactly like a recorded header.
    const effort = preparedCall.adapterDefaults.reasoningEffort === true ? undefined : config.reasoningEffort
    const healed: ModelSelection = {
      provider: config.provider,
      model: config.model,
      ...chain === undefined ? {} : { chain },
      ...effort === undefined ? {} : { reasoningEffort: effort },
    }
    if (healed.provider === recorded.provider && healed.model === recorded.model
      && healed.chain === recorded.chain && healed.reasoningEffort === recorded.reasoningEffort) {
      return
    }
    this.model.select(healed)
  }

  /** Log the resolved envelope and derive a frozen request from the admitted surface. */
  private buildRequest(
    config: LlmCallConfig,
    preparedCall: PreparedLlmCall | undefined,
    tools: GenerateOptions['tools'] & object,
    position: { turn: number; step: number },
    startsRequestSeries: boolean,
    signal: AbortSignal,
    operatorEffort: ReasoningEffortId | undefined,
    recovery?: ChainRecoveryState,
  ): GenerateOptions {
    const { session } = this
    const surfaceGeneration = session.surface.contentGeneration
    const header = canonicalHeader({
      config,
      ...preparedCall === undefined ? {} : { adapterDefaults: preparedCall.adapterDefaults },
      ...tools.length > 0 ? { tools } : {},
    })
    const baseline = this.session.requestHeader()
    const startsSeries = startsRequestSeries
      || this.requestSurfaceGeneration !== surfaceGeneration
    let headerSeq: SessionSeq | undefined
    if (!this.requestHeaderLogged) {
      // Compaction during the first resumed pre-step must still mark a new series.
      headerSeq = this.session.append('request/header', {
        header,
        reason: baseline === undefined ? 'initial' : 'resume',
        ...startsSeries ? { startsSeries: true } : {},
      }).seq
      this.requestHeaderLogged = true
    } else if (baseline === undefined || !headerEquals(baseline, header)) {
      headerSeq = this.session.append('request/header', {
        header,
        reason: 'change',
        ...startsSeries ? { startsSeries: true } : {},
      }).seq
    } else if (startsSeries) {
      this.session.append('request/header', { header, reason: 'series' })
    }
    if (baseline !== undefined && headerSeq !== undefined) {
      const previousNames = new Set(baseline.tools?.map(tool => tool.name))
      const currentNames = new Set(tools.map(tool => tool.name))
      const additions = tools.filter(tool => !previousNames.has(tool.name))
        .map(tool => ({ type: 'tool-addition' as const, toolName: tool.name }))
      const removals = (baseline.tools ?? []).filter(tool => !currentNames.has(tool.name))
        .map(tool => ({ type: 'tool-removal' as const, toolName: tool.name }))
      if (additions.length > 0 || removals.length > 0) {
        session.append('developer/message', {
          ...position,
          message: createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [...additions, ...removals] }),
          ...additions.length > 0 ? { headerSeq } : {},
        }, { surfaceOp: 'append' })
      }
    }
    this.requestSurfaceGeneration = surfaceGeneration

    const contextWindow = preparedCall?.context?.contextWindow
    const maxInputTokens = preparedCall?.context?.maxInputTokens !== undefined
      && preparedCall.context.maxInputTokensSource !== 'default'
      ? preparedCall.context.maxInputTokens
      : undefined
    const systemPromptUpdate = preparedCall?.systemPromptUpdate
    const nativeFileInputs = preparedCall?.nativeFileInputs
    const requestContext: RequestContext = {
      provider: config.provider,
      model: config.model,
      ...contextWindow === undefined ? {} : { contextWindow },
      ...maxInputTokens === undefined ? {} : { maxInputTokens },
      ...systemPromptUpdate === undefined ? {} : { systemPromptUpdate },
      ...nativeFileInputs === undefined ? {} : { nativeFileInputs },
    }
    const previousContext = session.requestContext()
    if (previousContext?.provider !== requestContext.provider
      || previousContext.model !== requestContext.model
      || previousContext.contextWindow !== requestContext.contextWindow
      || previousContext.maxInputTokens !== requestContext.maxInputTokens
      || previousContext.systemPromptUpdate !== requestContext.systemPromptUpdate
      || !llmNativeFileInputsEqual(previousContext.nativeFileInputs, requestContext.nativeFileInputs)) {
      session.append('request/context', requestContext)
    }
    signal.throwIfAborted()

    // canonicalHeader is shallow; append logs a detached snapshot, not these local values.
    deepFreeze(header)
    // Repair tool-batch adjacency on the wire only: an injected message that
    // landed between an assistant's tool calls and their results would be
    // rejected by strict providers, and would poison every later turn because
    // the durable order never changes. Then synthesize a transient result for
    // any call the history still leaves unanswered (an older or interior log
    // the live turn close never reached): no provider may see an orphan call.
    // Persisted events stay untouched.
    const boundaryMessages = orderToolBatches(completeToolBatches(session.deriveMessages()))
    for (const message of boundaryMessages) {
      if (this.frozenMessages.has(message)) continue
      deepFreeze(message)
      this.frozenMessages.add(message)
    }
    Object.freeze(boundaryMessages)
    const request = markAgentLoopRequest(Object.freeze({
      ...header.config,
      ...chainOf(header.config) === undefined ? {} : { operatorReasoningEffort: operatorEffort ?? null },
      ...recovery === undefined ? {} : { chainRecovery: recovery },
      messages: boundaryMessages,
      toolHistory: session.toolHistory(),
      ...header.tools !== undefined ? { tools: header.tools } : {},
      sessionId: this.session.id,
      signal,
    }))
    return request
  }
}
