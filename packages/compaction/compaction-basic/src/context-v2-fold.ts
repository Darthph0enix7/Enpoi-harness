/**
 * Live context-system v2 fold controller (D3 §4 M3/M4/M5, §9, §14).
 *
 * Replaces the legacy summariser bridge when `context.engine: v2`:
 *
 * - when the working set crosses `soft`, plan the oldest finished L4 span and
 *   persist a `context/fold-prepared` payload;
 * - build one deterministic compartment per chunk immediately (the never-blocked
 *   floor) and run the Keeper in the background through the configured
 *   `context.keeper.chain`, validating each chunk and retrying once with the
 *   validator errors, else keeping the deterministic compartment;
 * - apply a held result at an apply moment (root turn ended, hold timeout,
 *   hard limit, model switch) as a `surfaceOp: replace` of the whole span, plus
 *   `context/compartment`, `context/ledger` and `context/keeper-block` events
 *   and a `compaction/telemetry` record.
 *
 * Everything that mutates the surface is synchronous once the apply moment is
 * chosen, so no request or digest pass can interleave between the plan and the
 * replacements. The Keeper call itself is the only async work and it never
 * blocks a turn.
 *
 * @module @deepseek-ai/dsh-compaction-basic/context-v2-fold
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { createMessage, type Message, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { CompartmentRecord, KeeperBlockVersion, LedgerEntry } from '@deepseek-ai/dsh-context-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { deriveEventMessage } from '@deepseek-ai/dsh-session/surface'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CompactionTelemetryTrigger } from '@deepseek-ai/dsh-compaction'
import type {
  CompactionId,
} from '@deepseek-ai/dsh-compaction'
import { appendCompactionTelemetry } from './telemetry.ts'
import { assertNoActiveCompaction } from './region.ts'
import {
  buildDeterministicCompartment,
  buildKeeperPrompt,
  checkSpanStale,
  chunkSpan,
  classifyEvent,
  collectRecorderFacts,
  foldReducer,
  initialFoldState,
  keeperInputBudget,
  mergeRecorderFacts,
  planFold,
  renderBody,
  renderKeeperBlock,
  renderRecorderFacts,
  restoreFoldState,
  shouldApply,
  validateKeeperOutput,
  type ApplyObservation,
  type ContextFoldPreparedChunk,
  type ContextFoldPreparedEventData,
  type ContextFoldTrigger,
  type ContextSettings,
  type DeterministicCompartment,
  type FoldChunk,
  type FoldNode,
  type FoldTurn,
  type FoldMachineState,
  type KeeperOutput,
  type KeeperValidationError,
  type ResolvedBudget,
  type RetentionClass,
} from '@deepseek-ai/dsh-context-engine'

/** Source marker of a fold compartment surface message. */
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** A fold compartment replacing a prepared span.
     * @persistenceAttribution
     */
    'context-compartment': {
      readonly kind: 'context-compartment'
      /** Every original surface seq the compartment shadows. */
      readonly of: readonly number[]
    }
  }
}

/** Result of one background Keeper call for one chunk. */
export type KeeperChunkResult =
  | {
    readonly ok: true
    readonly output: KeeperOutput
    readonly provider?: string
    readonly model?: string
  }
  | {
    readonly ok: false
    readonly reason: string
    readonly errors?: readonly KeeperValidationError[]
  }

/** One chunk handed to a Keeper runner. */
export interface KeeperRunInput {
  readonly chunk: FoldChunk
  readonly prompt: { system: string; user: string }
  readonly settings: ContextSettings
  readonly attempt: number
}

/**
 * Keeper runner seam. The default implementation talks to the live LLM through
 * `context.keeper.chain`; tests inject a scripted runner so failover, invalid
 * output and rate limits are deterministic.
 */
export type KeeperRunner = (input: KeeperRunInput, signal: AbortSignal) => Promise<KeeperChunkResult>

/** One per-session fold runtime. */
interface FoldRuntime {
  machine: FoldMachineState
  budget?: ResolvedBudget | undefined
  settings?: ContextSettings | undefined
  /** Deterministic compartments built at prepare time, keyed by chunk index. */
  deterministic: Map<number, DeterministicCompartment>
  /** Keeper outputs that arrived before the apply moment, keyed by chunk index. */
  keeper: Map<number, { output: KeeperOutput; provider?: string; model?: string }>
  /** In-flight background preparation; never awaited by a turn. */
  preparing?: Promise<void> | undefined
  /** Prepared wall-clock time used for the hold timeout. */
  preparedAt?: number | undefined
  /** Sequence of the last applied span end, for restart idempotency. */
  foldedThrough?: number | undefined
  /** Abort the background Keeper when the session detaches or a fold is applied. */
  abort?: AbortController | undefined
  /** The payload persisted at prepare time (also carried by the event). */
  lastPayload?: ContextFoldPreparedEventData | undefined
}

/** Options for {@link ContextV2Fold}. */
export interface ContextV2FoldOptions {
  /** Inject a scripted Keeper runner (tests). */
  keeperRunner?: KeeperRunner
  /** Clock seam. */
  now?: () => number
}

/** Build the surface view (`FoldTurn[]`) from the live session surface. */
export function collectFoldTurns(
  session: Session,
  prices: ReadonlyMap<SessionSeq, number>,
): FoldTurn[] {
  const surface = new Set(session.surface.nodes)
  const turnOrder: number[] = []
  const turnEvents = new Map<number, SessionEvent[]>()
  const turnNodes = new Map<number, FoldNode[]>()
  const ended = new Set<number>()
  const startAt = new Map<number, number>()
  const endAt = new Map<number, number>()
  let current: number | undefined

  const ensure = (turn: number): void => {
    if (turnEvents.has(turn)) return
    turnOrder.push(turn)
    turnEvents.set(turn, [])
    turnNodes.set(turn, [])
  }

  for (let seq = 0; seq < session.seq; seq += 1) {
    const event = session.eventAt(seq as SessionSeq)
    if (event === undefined) continue
    if (event.type === 'turn/start') {
      current = event.data.turn
      ensure(current)
      startAt.set(current, event.time)
      turnEvents.get(current)?.push(event)
      continue
    }
    if (event.type === 'turn/end') {
      ensure(event.data.turn)
      turnEvents.get(event.data.turn)?.push(event)
      endAt.set(event.data.turn, event.time)
      ended.add(event.data.turn)
      current = undefined
      continue
    }
    if (current === undefined) continue
    ensure(current)
    turnEvents.get(current)?.push(event)
    if (!surface.has(event.seq)) continue
    const message = deriveEventMessage(event) ?? undefined
    const retention: RetentionClass = classifyEvent(event) ?? 'X'
    // Never fold the system head, Keeper/board/runtime-context nodes or an
    // unknown node: the system head has its own rewrite contract, and the rest
    // must stay live.
    if (retention === 'K' || retention === 'X') continue
    if (event.type === 'system/message' || event.type === 'developer/message') continue
    const text = messageText(message)
    turnNodes.get(current)?.push({
      seq: event.seq,
      kind: retention,
      text,
      tokens: prices.get(event.seq) ?? 0,
      event,
    })
  }

  const turns: FoldTurn[] = []
  for (const turn of turnOrder) {
    const nodes = turnNodes.get(turn) ?? []
    if (nodes.length === 0) continue
    const startedAt = startAt.get(turn)
    const endedAt = endAt.get(turn)
    turns.push({
      turn,
      nodes,
      finished: ended.has(turn),
      events: turnEvents.get(turn) ?? [],
      ...startedAt === undefined ? {} : { startedAt },
      ...endedAt === undefined ? {} : { endedAt },
    })
  }
  return turns
}

function messageText(message: Message | undefined): string {
  if (message === undefined) return ''
  return message.content
    .map(block => block.type === 'text' ? block.text : block.type === 'tool-call' ? block.name : '')
    .filter(value => value.length > 0)
    .join('\n')
}

function compartmentText(compartment: DeterministicCompartment, keeper: KeeperOutput | undefined): string {
  if (keeper === undefined) return renderBody(compartment.body)
  const lines: string[] = [
    `[compartment ${String(keeper.period.fromSeq)}–${String(keeper.period.toSeq)} · Keeper]`,
    keeper.title,
    ...keeper.summary,
  ]
  for (const directive of keeper.userDirectives) lines.push(`U ${String(directive.seq)}: ${directive.quote}`)
  for (const change of keeper.changes) {
    lines.push(`change: ${change.what}${change.commit === undefined ? '' : ` (${change.commit})`}`)
  }
  for (const fix of keeper.fixes) lines.push(`fix: ${fix.error} → ${fix.fix}`)
  for (const item of keeper.openItems) lines.push(`open: ${item.what}`)
  if (compartment.body.appendix.lines.length > 0) lines.push('appendix:', ...compartment.body.appendix.lines)
  return lines.join('\n')
}

/** Runtime state per session. */
export class ContextV2Fold {
  private readonly runs = new WeakMap<Session, FoldRuntime>()
  private readonly keeperRunner: KeeperRunner | undefined
  private readonly now: () => number

  constructor(private readonly ctx: Context, options: ContextV2FoldOptions = {}) {
    this.keeperRunner = options.keeperRunner
    this.now = options.now ?? (() => Date.now())
  }

  /** Forget all state for a session (reset / detach). */
  reset(session: Session): void {
    this.runs.get(session)?.abort?.abort()
    this.runs.delete(session)
  }

  /** Restore a held fold from the last `context/fold-prepared` event. */
  restore(session: Session): FoldMachineState {
    const runtime = this.runtime(session)
    let prepared: ContextFoldPreparedEventData | undefined
    for (let seq = 0; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq as SessionSeq)
      if (event?.type === 'context/fold-prepared') prepared = event.data.prepared
    }
    if (prepared === undefined) return runtime.machine
    runtime.machine = restoreFoldState(prepared)
    runtime.preparedAt = prepared.preparedAt
    runtime.deterministic = new Map()
    for (const chunk of prepared.chunks) {
      const deterministic = chunk.deterministic
      if (deterministic === undefined) continue
      runtime.deterministic.set(chunk.index, {
        id: deterministic.id,
        title: deterministic.title,
        seqFrom: chunk.fromSeq as SessionSeq,
        seqTo: chunk.toSeq as SessionSeq,
        seqs: chunk.seqs as SessionSeq[],
        epoch: 1,
        tier: 'deterministic',
        deterministic: true,
        depth: 0,
        createdAt: new Date(prepared.preparedAt).toISOString(),
        tokens: chunk.tokens,
        body: { kind: 'deterministic', title: deterministic.title, dateRange: {}, summary: [], directives: [], traces: [], errors: [], reports: [], facts: [], appendix: { files: [], commits: [], errorCodes: [], testCommands: [], lines: [] }, sourceEventSeqs: chunk.seqs as SessionSeq[], tokens: chunk.tokens },
      })
    }
    return runtime.machine
  }

  /** Current machine state (diagnostics/tests). */
  stateOf(session: Session): FoldMachineState {
    return this.runtime(session).machine
  }

  /** Await the background Keeper preparation, when one is in flight. */
  whenPrepared(session: Session): Promise<void> {
    return this.runtime(session).preparing ?? Promise.resolve()
  }

  /**
   * Prepare a fold when the working set is at or above `soft`. Returns once the
   * deterministic floor and the persisted payload exist; the Keeper keeps
   * running in the background.
   */
  async prepare(
    agent: Agent,
    budget: ResolvedBudget,
    settings: ContextSettings,
    options: { trigger?: ContextFoldTrigger; signal?: AbortSignal; force?: boolean } = {},
  ): Promise<boolean> {
    const session = agent.session
    const runtime = this.runtime(session)
    if (runtime.preparing !== undefined) return false
    if (runtime.machine.state === 'preparing' || runtime.machine.state === 'ready'
      || runtime.machine.state === 'deterministic-ready' || runtime.machine.state === 'applying') return false
    const measurement = this.ctx.tokenMeter.measure(session)
    if (!options.force && measurement.totalTokens < budget.soft) return false
    const turns = collectFoldTurns(session, new Map(measurement.nodes.map(node => [node.seq, node.tokens])))
    const fixedTokens = Math.max(0, measurement.totalTokens - turns.reduce(
      (sum, turn) => sum + turn.nodes.reduce((acc, node) => acc + node.tokens, 0), 0))
    const plan = planFold(turns, {
      target: budget.target,
      tail: budget.tail,
      soft: budget.soft,
      hard: budget.hard,
      detReportChars: settings.compartments.detReportChars,
      pasteKeepChars: settings.compartments.pasteKeepChars,
      overheadTokens: fixedTokens,
    })
    if (plan.span === undefined || plan.span.turns.length === 0) return false

    runtime.machine = foldReducer(runtime.machine, {
      type: 'beginPrepare',
      trigger: options.trigger ?? 'soft',
    })
    runtime.budget = budget
    runtime.settings = settings
    runtime.deterministic = new Map()
    runtime.keeper = new Map()
    runtime.preparedAt = this.now()
    const abort = new AbortController()
    if (options.signal !== undefined) {
      if (options.signal.aborted) abort.abort()
      else options.signal.addEventListener('abort', () => abort.abort(), { once: true })
    }
    runtime.abort = abort

    const memberWindow = await this.keeperWindow(settings, options.signal)
    const keeperBudget = keeperInputBudget(
      memberWindow > 0 ? memberWindow : Math.max(1, Math.floor(budget.soft)),
      settings.keeper.inputBudgetRatio,
      1_000,
    )
    const chunks = chunkSpan(plan.span, keeperBudget)
    const deterministic = new Map<number, DeterministicCompartment>()
    const preparedChunks: ContextFoldPreparedChunk[] = []
    for (const chunk of chunks) {
      const compartment = buildDeterministicCompartment(chunk.turns, {
        detReportChars: settings.compartments.detReportChars,
        pasteKeepChars: settings.compartments.pasteKeepChars,
        factsTokens: settings.compartments.factsTokens,
        id: `det-${String(chunk.fromSeq)}-${String(chunk.toSeq)}`,
      })
      deterministic.set(chunk.index, compartment)
      preparedChunks.push({
        index: chunk.index,
        fromSeq: chunk.fromSeq,
        toSeq: chunk.toSeq,
        seqs: [...chunk.seqs] as SessionSeq[],
        tokens: compartment.tokens,
        deterministic: { id: compartment.id, title: compartment.title, tokens: compartment.tokens },
      })
    }
    runtime.deterministic = deterministic
    const payload: ContextFoldPreparedEventData = {
      trigger: options.trigger ?? 'soft',
      window: budget.hard,
      soft: budget.soft,
      hard: budget.hard,
      target: budget.target,
      span: {
        fromTurn: plan.span.fromTurn,
        toTurn: plan.span.toTurn,
        fromSeq: plan.span.fromSeq as SessionSeq,
        toSeq: plan.span.toSeq as SessionSeq,
        seqs: [...plan.span.seqs] as SessionSeq[],
        turns: plan.span.turns.map(turn => ({
          turn: turn.turn,
          seqs: turn.nodes.map(node => node.seq),
          tokens: turn.nodes.reduce((sum, node) => sum + node.tokens, 0),
        })),
        rawTokens: plan.span.rawTokens,
      },
      chunks: preparedChunks,
      deterministic: true,
      attempt: runtime.machine.attempts,
      preparedAt: runtime.preparedAt,
    }
    session.append('context/fold-prepared', { prepared: payload }, { ignorable: true })
    runtime.lastPayload = payload
    runtime.machine = foldReducer(runtime.machine, { type: 'prepared', payload, now: runtime.preparedAt })
    runtime.preparing = this.runKeeper(runtime, chunks, settings, abort.signal)
      .catch((error: unknown) => {
        this.ctx.logger?.debug(
          `context v2 fold: keeper preparation failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
      .finally(() => { runtime.preparing = undefined })
    return true
  }

  /** Keep one validated Keeper output per chunk, retrying once on invalid JSON. */
  private async runKeeper(
    runtime: FoldRuntime,
    chunks: readonly FoldChunk[],
    settings: ContextSettings,
    signal: AbortSignal,
  ): Promise<void> {
    if (!settings.keeper.enabled) {
      runtime.machine = foldReducer(runtime.machine, {
        type: 'prepareFailed',
        reason: 'keeper disabled',
        now: this.now(),
      })
      return
    }
    const runner = this.keeperRunner ?? ((input, runSignal) => this.runKeeperViaLlm(input, runSignal))
    let firstError: string | undefined
    for (const chunk of chunks) {
      if (signal.aborted) return
      const compartments = runtime.deterministic
      const compartment = compartments.get(chunk.index)
      if (compartment === undefined) continue
      const facts = mergeRecorderFacts(chunk.turns.map(turn => collectRecorderFacts(turn.events ?? [])))
      const factsAppendix = renderRecorderFacts(facts, settings.compartments.factsTokens)
      const prompt = buildKeeperPrompt({
        chunk,
        factsAppendix: factsAppendix.lines,
        lastCompartmentTitles: [...compartments.values()]
          .filter(other => other !== compartment)
          .slice(-2)
          .map(other => other.title),
      })
      let result = await runner({ chunk, prompt, settings, attempt: 0 }, signal)
      if (!result.ok) {
        firstError = result.reason
        result = await runner({ chunk, prompt, settings, attempt: 1 }, signal)
      }
      if (result.ok) {
        runtime.keeper.set(chunk.index, {
          output: result.output,
          ...result.provider === undefined ? {} : { provider: result.provider },
          ...result.model === undefined ? {} : { model: result.model },
        })
      } else {
        firstError ??= result.reason
      }
    }
    if (signal.aborted) return
    // The deterministic floor became applyable in `prepare`; the Keeper only
    // upgrades individual chunks. A fully failed Keeper leaves the same
    // deterministic result, so record the cause for telemetry but never block.
    if (runtime.keeper.size === 0 && firstError !== undefined) {
      this.ctx.logger?.debug(`context v2 fold: keeper fell back to deterministic: ${firstError}`)
    }
  }

  /**
   * Evaluate the apply moment and land the fold synchronously when allowed.
   * @returns true when a fold was applied.
   */
  maybeApply(
    target: Agent | Session,
    overrides: Partial<ApplyObservation> = {},
  ): boolean {
    const session = 'session' in target ? target.session : target
    const runtime = this.runtime(session)
    const budget = runtime.budget
    if (budget === undefined) return false
    const observation: ApplyObservation = {
      rootTurnEnded: !this.turnOpen(session),
      runningSubagents: 0,
      toolsInFlight: 0,
      workingSetTokens: this.ctx.tokenMeter.measure(session).totalTokens,
      hard: budget.hard,
      now: this.now(),
      holdTimeoutSec: runtime.settings?.keeper.holdTimeoutSec ?? 600,
      ...overrides,
    }
    const decision = shouldApply(runtime.machine, observation)
    if (!decision.apply) return false
    return this.applyNow(session, runtime, decision.reason === 'hard' ? 'hard' : decision.reason === 'holdTimeout' ? 'holdTimeout' : decision.reason === 'modelSwitch' ? 'modelSwitch' : 'soft', decision.reason)
  }

  /**
   * Apply deterministic compartments immediately (hard limit with nothing
   * ready, overflow recovery, or a model switch that must fit now).
   */
  applyDeterministic(
    agent: Agent,
    budget: ResolvedBudget,
    settings: ContextSettings,
    trigger: ContextFoldTrigger,
  ): boolean {
    const session = agent.session
    const runtime = this.runtime(session)
    runtime.budget = budget
    runtime.settings = settings
    if (runtime.deterministic.size === 0 || runtime.lastPayload === undefined) {
      // Build the floor directly from the current surface, synchronously.
      const measurement = this.ctx.tokenMeter.measure(session)
      const turns = collectFoldTurns(session, new Map(measurement.nodes.map(node => [node.seq, node.tokens])))
      const fixedTokens = Math.max(0, measurement.totalTokens - turns.reduce(
        (sum, turn) => sum + turn.nodes.reduce((acc, node) => acc + node.tokens, 0), 0))
      const plan = planFold(turns, {
        target: Math.min(budget.target, Math.max(1, budget.soft)),
        tail: budget.tail,
        soft: budget.soft,
        hard: budget.hard,
        detReportChars: settings.compartments.detReportChars,
        pasteKeepChars: settings.compartments.pasteKeepChars,
        overheadTokens: fixedTokens,
      })
      if (plan.span === undefined) return false
      const chunks = chunkSpan(plan.span, Math.max(1, Math.floor(budget.soft)))
      runtime.deterministic = new Map()
      runtime.keeper = new Map()
      for (const chunk of chunks) {
        runtime.deterministic.set(chunk.index, buildDeterministicCompartment(chunk.turns, {
          detReportChars: settings.compartments.detReportChars,
          pasteKeepChars: settings.compartments.pasteKeepChars,
          factsTokens: settings.compartments.factsTokens,
          id: `det-${String(chunk.fromSeq)}-${String(chunk.toSeq)}`,
        }))
      }
      this.storePrepared(
        session,
        runtime,
        plan.span.seqs,
        plan.span.fromTurn,
        plan.span.toTurn,
        plan.span.rawTokens,
        plan.span.fromSeq,
        plan.span.toSeq,
        trigger,
      )
    }
    return this.applyNow(session, runtime, trigger, 'hard')
  }

  /** Land one prepared fold as a contiguous surface replacement plus durable rows. */
  private applyNow(
    session: Session,
    runtime: FoldRuntime,
    trigger: ContextFoldTrigger,
    reason: string,
  ): boolean {
    if (runtime.machine.state !== 'ready' && runtime.machine.state !== 'deterministic-ready'
      && runtime.machine.state !== 'emergency') return false
    const payload = runtime.lastPayload
    const budget = runtime.budget
    if (payload === undefined || budget === undefined) return false
    assertNoActiveCompaction(session, 'context v2 fold')
    const current = session.surface.nodes.filter((seq) => {
      const event = session.eventAt(seq)
      return event !== undefined && payload.span.seqs.includes(seq)
    })
    const stale = checkSpanStale(payload, current)
    if (stale.stale) {
      // Discard the held result; the next pre-step re-prepares it once and the
      // caller's hard/overflow path can still use the deterministic floor.
      runtime.machine = foldReducer(runtime.machine, { type: 'reset' })
      runtime.lastPayload = undefined
      runtime.deterministic = new Map()
      runtime.keeper = new Map()
      return false
    }
    const startedAt = this.now()
    const settings = runtime.settings
    if (settings === undefined) return false
    const compartments: DeterministicCompartment[] = []
    const keeperByIndex = runtime.keeper
    for (const chunk of payload.chunks) {
      const deterministic = runtime.deterministic.get(chunk.index)
      if (deterministic === undefined) continue
      const keeper = keeperByIndex.get(chunk.index)
      compartments.push(deterministic)
      const body = compartmentText(deterministic, keeper?.output ?? chunk.keeper)
      const provider = keeper?.provider
      const model = keeper?.model
      this.appendCompartmentRow(session, deterministic, body, keeper?.output ?? chunk.keeper, provider, model)
    }
    if (compartments.length === 0) return false
    const text = compartments
      .map((compartment, index) => {
        const chunk = payload.chunks[index]
        const keeper = chunk === undefined ? undefined : runtime.keeper.get(chunk.index)
        return compartmentText(compartment, keeper?.output ?? chunk?.keeper)
      })
      .join('\n\n')
    const message: UserMessage = createMessage({
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'context-compartment', of: payload.span.seqs },
    })
    const openTurn = this.openTurn(session)
    const compactionId = brandString<CompactionId>(randomUUID())
    const turn = openTurn ?? null
    session.append('compaction/start', { compactionId, turn })
    const summarySeq = session.append('compaction/summary', {
      compactionId,
      summary: [{ type: 'text', text }],
      shadowedRange: { start: payload.span.fromSeq as SessionSeq, end: payload.span.toSeq as SessionSeq },
      shadowedSeqs: [...payload.span.seqs] as SessionSeq[],
      shadowedTokenCount: payload.span.rawTokens,
      provider: [...runtime.keeper.values()][0]?.provider ?? '',
      model: [...runtime.keeper.values()][0]?.model ?? '',
    }).seq
    session.append('user/message', message, {
      surfaceOp: { op: 'replace', startSeq: payload.span.fromSeq as SessionSeq, endSeq: payload.span.toSeq as SessionSeq },
      sourceEventSeqs: [...new Set([...payload.span.seqs.map(Number), summarySeq as number])] as SessionSeq[],
    })
    this.appendKeeperBlock(session, payload, runtime, settings)
    session.append('compaction/end', { compactionId, turn })
    const after = this.ctx.tokenMeter.measure(session).totalTokens
    try {
      appendCompactionTelemetry(session, {
        compactionId,
        phase: 'end',
        trigger: telemetryTrigger(trigger),
        totalTokensBefore: payload.span.rawTokens + after,
        totalTokensAfter: after,
        contextWindow: budget.hard,
        thresholdTokens: budget.soft,
        retainTokens: budget.target,
        durationMs: Math.max(0, this.now() - startedAt),
      })
    } catch {
      // Telemetry is best-effort.
    }
    runtime.foldedThrough = payload.span.toSeq
    runtime.machine = foldReducer(runtime.machine, { type: 'apply', now: this.now() })
    runtime.machine = foldReducer(runtime.machine, { type: 'applied' })
    runtime.machine = foldReducer(runtime.machine, { type: 'reset' })
    runtime.lastPayload = undefined
    runtime.deterministic = new Map()
    runtime.keeper = new Map()
    runtime.budget = undefined
    this.ctx.logger?.info(
      `context v2 fold (${reason}, ${trigger}): ${String(compartments.length)} compartment(s) from seqs `
      + `${String(payload.span.fromSeq)}-${String(payload.span.toSeq)}, ${String(payload.span.rawTokens)} tokens`,
    )
    return true
  }

  private appendCompartmentRow(
    session: Session,
    compartment: DeterministicCompartment,
    body: string,
    keeper: KeeperOutput | undefined,
    provider: string | undefined,
    model: string | undefined,
  ): void {
    const record: CompartmentRecord = {
      id: `${keeper === undefined ? 'det' : 'keeper'}-${String(compartment.seqFrom)}-${String(compartment.seqTo)}`,
      projectId: `session-${String(session.id)}`,
      sessionId: String(session.id),
      seqFrom: compartment.seqFrom,
      seqTo: compartment.seqTo,
      createdAt: new Date(this.now()).toISOString(),
      epoch: 1,
      tier: keeper === undefined ? 'deterministic' : 'keeper',
      deterministic: keeper === undefined,
      title: keeper?.title ?? compartment.title,
      body,
      ...provider === undefined ? {} : { sourceRoute: `${provider}/${model ?? ''}` },
    }
    session.append('context/compartment', { compartment: record }, { ignorable: true })
    if (keeper === undefined) return
    for (const entry of ledgerEntriesOf(session, keeper, compartment)) {
      session.append('context/ledger', { entry }, { ignorable: true })
    }
  }

  private appendKeeperBlock(
    session: Session,
    payload: ContextFoldPreparedEventData,
    runtime: FoldRuntime,
    settings: ContextSettings,
  ): void {
    const ledger = this.recentLedger(session)
    const latest = [...runtime.keeper.values()].at(-1)?.output
    const block = renderKeeperBlock({
      ledger,
      ...latest === undefined
        ? {}
        : { narrative: { title: latest.title, summary: latest.summary, vision: latest.vision } },
      budget: Math.max(
        settings.keeper.blockMin,
        Math.min(settings.keeper.blockMax, Math.floor(payload.soft * settings.keeper.blockRatio)),
      ),
    })
    const version: KeeperBlockVersion = {
      id: `keeper-${String(session.id)}-${String(this.now())}`,
      projectId: `session-${String(session.id)}`,
      sessionId: String(session.id),
      version: ledger.length + 1,
      createdAt: new Date(this.now()).toISOString(),
      body: block.markdown,
      source: latest === undefined ? 'deterministic' : 'keeper',
    }
    session.append('context/keeper-block', { version }, { ignorable: true })
  }

  private recentLedger(session: Session): LedgerEntry[] {
    const rows: LedgerEntry[] = []
    for (let seq = 0; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq as SessionSeq)
      if (event?.type === 'context/ledger') rows.push(event.data.entry)
    }
    return rows
  }

  private runtime(session: Session): FoldRuntime {
    let runtime = this.runs.get(session)
    if (runtime === undefined) {
      runtime = { machine: initialFoldState(), deterministic: new Map(), keeper: new Map() }
      this.runs.set(session, runtime)
    }
    return runtime
  }

  private turnOpen(session: Session): number | undefined {
    let open: number | undefined
    for (let seq = 0; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq as SessionSeq)
      if (event?.type === 'turn/start') open = event.data.turn
      else if (event?.type === 'turn/end' && open === event.data.turn) open = undefined
    }
    return open
  }

  private openTurn(session: Session): number | undefined {
    return this.turnOpen(session)
  }

  /**
   * Resolve the smallest declared window among the Keeper chain members, so
   * chunking fits the member that answers. Falls back to 0 when the chain is
   * not resolvable in this composition.
   */
  private async keeperWindow(settings: ContextSettings, signal?: AbortSignal): Promise<number> {
    const service = this.ctx.get('modelChains') as {
      resolve?: (id: string) => { links?: readonly { provider: string; model: string }[] } | undefined
    } | undefined
    if (service?.resolve === undefined) return 0
    let chain
    try {
      chain = service.resolve(settings.keeper.chain)
    } catch {
      return 0
    }
    if (chain?.links === undefined || chain.links.length === 0) return 0
    let smallest = Number.POSITIVE_INFINITY
    for (const link of chain.links) {
      try {
        const info = await this.ctx.llm.resolveModelInfo(link.provider, link.model, signal)
        const window = info.context?.contextWindow
        if (typeof window === 'number' && window > 0) smallest = Math.min(smallest, window)
      } catch {
        // A member without metadata does not bound the others.
      }
    }
    return Number.isFinite(smallest) ? smallest : 0
  }

  /** Default Keeper runner: live LLM through `context.keeper.chain`. */
  private async runKeeperViaLlm(input: KeeperRunInput, signal: AbortSignal): Promise<KeeperChunkResult> {
    const route = this.keeperRoute(input.settings)
    if (route === undefined) return { ok: false, reason: 'no keeper route is resolvable' }
    const text = input.attempt === 0
      ? `${input.prompt.system}\n\n${input.prompt.user}`
      : `${input.prompt.system}\n\n${input.prompt.user}\n\nYour previous reply was rejected. Return one JSON object only.`
    const messages = [{ role: 'user' as const, content: [{ type: 'text' as const, text }] }]
    try {
      const assembler = await collectText(this.ctx, {
        provider: route.provider,
        model: route.model,
        chain: input.settings.keeper.chain,
        messages,
        maxTokens: 4_000,
        purpose: 'compaction',
        signal,
      })
      const validation = validateKeeperOutput(assembler, {
        chunk: input.chunk,
        appendix: {
          files: [], commits: [], errorCodes: [], testCommands: [], lines: [],
        },
      })
      if (!validation.ok) {
        return {
          ok: false,
          reason: validation.errors.map(error => `${error.code}: ${error.message}`).join('; '),
          errors: validation.errors,
        }
      }
      return { ok: true, output: validation.value as KeeperOutput, provider: route.provider, model: route.model }
    } catch (error: unknown) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  private keeperRoute(settings: ContextSettings): { provider: string; model: string } | undefined {
    const service = this.ctx.get('modelChains') as {
      resolve?: (id: string) => { links?: readonly { provider: string; model: string }[] } | undefined
    } | undefined
    const link = service?.resolve?.(settings.keeper.chain)?.links?.[0]
    return link === undefined ? undefined : { provider: link.provider, model: link.model }
  }


  /** Build and persist a payload from the current deterministic map (test/diagnostic seam). */
  storePrepared(
    session: Session,
    runtime: FoldRuntime,
    seqs: readonly number[],
    fromTurn: number,
    toTurn: number,
    rawTokens: number,
    fromSeq: number,
    toSeq: number,
    trigger: ContextFoldTrigger,
  ): void {
    const budget = runtime.budget
    const chunks: ContextFoldPreparedChunk[] = [...runtime.deterministic.entries()].map(([index, compartment]) => ({
      index,
      fromSeq: compartment.seqFrom,
      toSeq: compartment.seqTo,
      seqs: [...compartment.seqs],
      tokens: compartment.tokens,
      deterministic: { id: compartment.id, title: compartment.title, tokens: compartment.tokens },
    }))
    const payload: ContextFoldPreparedEventData = {
      trigger,
      window: budget?.hard ?? 0,
      soft: budget?.soft ?? 0,
      hard: budget?.hard ?? 0,
      target: budget?.target ?? 0,
      span: {
        fromTurn,
        toTurn,
        fromSeq: fromSeq as SessionSeq,
        toSeq: toSeq as SessionSeq,
        seqs: [...seqs] as SessionSeq[],
        turns: [],
        rawTokens,
      },
      chunks,
      deterministic: true,
      attempt: runtime.machine.attempts,
      preparedAt: this.now(),
    }
    runtime.lastPayload = payload
    runtime.machine = {
      state: 'deterministic-ready',
      prepared: payload,
      readyAt: payload.preparedAt,
      attempts: runtime.machine.attempts,
    }
    session.append('context/fold-prepared', { prepared: payload }, { ignorable: true })
  }
}

/** Map a fold trigger onto the compaction-telemetry vocabulary. */
function telemetryTrigger(trigger: ContextFoldTrigger): CompactionTelemetryTrigger {
  switch (trigger) {
    case 'modelSwitch': return 'modelSwitch'
    case 'overflow': return 'overflow'
    case 'manual': return 'manual'
    case 'soft':
    case 'hard':
    case 'holdTimeout': return 'pressure'
  }
}

/** One-shot text collection through the live LLM (Keeper call). */
async function collectText(
  ctx: Context,
  options: Parameters<Context['llm']['stream']>[0],
): Promise<string> {
  const parts: string[] = []
  for await (const chunk of ctx.llm.stream(options)) {
    if (chunk.type === 'block-end' && chunk.block.type === 'text') parts.push(chunk.block.text)
  }
  return parts.join('\n')
}

function ledgerEntriesOf(
  session: Session,
  keeper: KeeperOutput,
  compartment: DeterministicCompartment,
): LedgerEntry[] {
  const createdAt = new Date().toISOString()
  const base = {
    projectId: `session-${String(session.id)}`,
    sessionId: String(session.id),
    createdAt,
    source: 'keeper' as const,
    actor: 'keeper',
    status: 'active' as const,
    supersedes: [] as string[],
  }
  const entries: LedgerEntry[] = []
  for (const directive of keeper.userDirectives) {
    entries.push({
      ...base,
      id: `dir-${String(directive.seq)}-${String(compartment.seqTo)}`,
      kind: 'directive',
      seqs: [directive.seq],
      data: { quote: directive.quote, status: directive.status },
    })
  }
  for (const decision of keeper.decisions) {
    entries.push({
      ...base,
      id: `dec-${String(decision.seqs[0] ?? compartment.seqTo)}-${String(compartment.seqTo)}`,
      kind: 'decision',
      seqs: decision.seqs,
      data: { what: decision.what, why: decision.why, rejected: decision.rejected },
      ...decision.supersedes === undefined ? {} : { supersedes: [decision.supersedes] },
    })
  }
  for (const change of keeper.changes) {
    entries.push({
      ...base,
      id: `chg-${String(change.seqs[0] ?? compartment.seqTo)}-${String(compartment.seqTo)}`,
      kind: 'change',
      seqs: change.seqs,
      data: {
        files: change.files,
        what: change.what,
        why: change.why,
        ...change.commit === undefined ? {} : { commit: change.commit },
        ...change.tests === undefined ? {} : { tests: change.tests },
      },
    })
  }
  for (const fix of keeper.fixes) {
    entries.push({
      ...base,
      id: `fix-${String(fix.seqs[0] ?? compartment.seqTo)}-${String(compartment.seqTo)}`,
      kind: 'fix',
      seqs: fix.seqs,
      data: { error: fix.error, cause: fix.cause, fix: fix.fix },
    })
  }
  for (const item of keeper.openItems) {
    entries.push({
      ...base,
      id: `open-${String(item.seqs[0] ?? compartment.seqTo)}-${String(compartment.seqTo)}`,
      kind: 'openItem',
      seqs: item.seqs,
      data: { what: item.what },
    })
  }
  for (const vision of keeper.vision) {
    entries.push({
      ...base,
      id: `vis-${String(compartment.seqTo)}-${String(entries.length)}`,
      kind: 'vision',
      seqs: keeper.period === undefined ? [] : [keeper.period.fromSeq, keeper.period.toSeq],
      data: { statement: vision },
    })
  }
  return entries
}
