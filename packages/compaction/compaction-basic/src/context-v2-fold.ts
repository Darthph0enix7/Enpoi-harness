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

import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { createMessage, type GenerateOptions, type Message, type ReasoningEffortId, type TokenUsage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { CompartmentRecord, KeeperBlockVersion, LedgerEntry } from '@deepseek-ai/dsh-context-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, SessionEventInput, SessionEventMap, SessionEventType, SessionSeq } from '@deepseek-ai/dsh-session'
import { deriveEventMessage } from '@deepseek-ai/dsh-session/surface'
import { estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  CompactionFixedFloor,
  CompactionTargetUnreachableReason,
  CompactionTelemetryData,
  CompactionTelemetryTrigger,
} from '@deepseek-ai/dsh-compaction'
import type {
  CompactionId,
} from '@deepseek-ai/dsh-compaction'
import { appendCompactionTelemetry } from './telemetry.ts'
import { readContextSettings } from './context-v2.ts'
import { readCompactionMode, resolveCompactionSeat } from './settings.ts'
import { assertNoActiveCompaction } from './region.ts'
import {
  analyzeTail,
  buildDeterministicCompartment,
  buildKeeperPrompt,
  checkSpanStale,
  estimateCompartmentTokens,
  chunkSpan,
  classifyEvent,
  collectRecorderFacts,
  foldReducer,
  initialFoldState,
  keeperInputBudget,
  mergeRecorderFacts,
  raiseBudgetForFixedLayers,
  resolveBudget,
  planFold,
  planTierMerge,
  renderBody,
  renderKeeperBlock,
  renderRecorderFacts,
  restoreFoldState,
  shouldApply,
  validateKeeperOutput,
  type ApplyObservation,
  type ContextFoldPreparedChunk,
  type ContextFoldPreparedEventData,
  type ContextFoldPreparedSpan,
  type ContextFoldTrigger,
  type ContextSettings,
  type DeterministicAppendix,
  type DeterministicCompartment,
  type FoldChunk,
  type FoldNode,
  type FoldSpan,
  type FoldTurn,
  type FoldMachineState,
  type KeeperOutput,
  type KeeperValidationError,
  type MergeableCompartment,
  type MergedCompartment,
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

/**
 * Failure text shapes that mean the seat itself is dead (bad/expired
 * credential, missing permission, ended subscription) rather than a transient
 * model-quality error. A dead link opens its circuit immediately for the
 * configured dead-link cooldown and the chain fails over to the next seat.
 */
const KEEPER_DEAD_LINK_RE = new RegExp(
  String.raw`(?:\bauth(?:entication|orization)?\b|unauthori[sz]ed|forbidden|permission`
  + String.raw`|subscription|has ended|expired|invalid api key|not authorized|\b401\b|\b403\b)`,
  'iu',
)

/** Failure classes a Keeper link attempt can end in (telemetry/card reason vocabulary). */
export type KeeperFailureCategory = 'timeout' | 'idle' | 'auth' | 'rate-limit' | 'invalid' | 'provider'

/** Rate-limit / quota text shapes usable for telemetry classification. */
const KEEPER_RATE_LIMIT_RE = new RegExp(
  String.raw`(?:\brate[\s_-]?limit|too many requests|\b429\b|quota)`,
  'iu',
)

/**
 * Classify one Keeper attempt failure for visible telemetry: timeout, idle,
 * auth, rate-limit, invalid output, or a generic provider error. Explicit
 * validation errors always classify as `invalid`.
 */
export function classifyKeeperFailure(
  reason: string,
  errors?: readonly KeeperValidationError[],
): KeeperFailureCategory {
  if (errors !== undefined && errors.length > 0) return 'invalid'
  if (/keeper idle timeout/iu.test(reason)) return 'idle'
  if (/keeper (?:first-byte|attempt) timeout|stream idle timeout|\btimeout\b|timed out|deadline/iu.test(reason)) return 'timeout'
  if (KEEPER_DEAD_LINK_RE.test(reason)) return 'auth'
  if (KEEPER_RATE_LIMIT_RE.test(reason)) return 'rate-limit'
  return 'provider'
}

/** Map a shared runtime failure category/class into Keeper telemetry vocabulary. */
function keeperCategoryOf(category: string | undefined, reason: string): KeeperFailureCategory {
  switch (category) {
    case 'timeout': return 'timeout'
    case 'idle': return 'idle'
    case 'auth':
    case 'subscription': return 'auth'
    case 'rate_limit':
    case 'quota': return 'rate-limit'
    case 'invalid':
    case 'malformed': return 'invalid'
    case 'provider_5xx':
    case 'stream_closed':
    case 'unknown': return 'provider'
    default: return classifyKeeperFailure(reason)
  }
}

/** Result of one background Keeper call for one chunk. */
export type KeeperChunkResult =
  | {
    readonly ok: true
    readonly output: KeeperOutput
    readonly provider?: string
    readonly model?: string
    /** Cumulative billed usage of the background call(s) for this chunk. */
    readonly usage?: TokenUsage
  }
  | {
    readonly ok: false
    readonly reason: string
    readonly provider?: string
    readonly model?: string
    readonly errors?: readonly KeeperValidationError[]
    /** Stable class of the failure for telemetry/card display. */
    readonly category?: KeeperFailureCategory
    /** Cumulative billed usage of the background call(s) for this chunk. */
    readonly usage?: TokenUsage
  }

/** One abandoned promise is ignored after a deadline wins; never surface it. */
function swallowAbandoned(promise: Promise<unknown> | undefined): void {
  try { void promise?.catch(() => undefined) } catch { /* teardown is best effort */ }
}

/**
 * Bound one metadata promise without relying on its implementation to honor
 * an abort signal. Returns `undefined` when the deadline or abort wins; the
 * abandoned promise is swallowed so a late rejection never becomes unhandled.
 */
async function withMetadataDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const guard = Promise.resolve(promise)
  swallowAbandoned(guard)
  const deadline = new Promise<undefined>((resolve) => {
    if (signal?.aborted === true) { resolve(undefined); return }
    timer = setTimeout(() => { resolve(undefined) }, Math.max(1, timeoutMs))
    if (signal !== undefined) {
      onAbort = () => { resolve(undefined) }
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
  try {
    return await Promise.race([guard, deadline])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal !== undefined && onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

/** One chunk handed to a Keeper runner. */
export interface KeeperRunInput {
  readonly chunk: FoldChunk
  readonly prompt: { system: string; user: string }
  readonly settings: ContextSettings
  readonly attempt: number
  /** Deterministic identifier appendix for validator coverage (G1). */
  readonly appendix: DeterministicAppendix
  /** Chunk facts appendix lines, also embedded in the prompt. */
  readonly factsAppendix: readonly string[]
  /** Validator errors from the first attempt, when this is the one repair retry. */
  readonly repairErrors?: readonly KeeperValidationError[]
  /** Session identity for route/session affinity. */
  sessionId?: import('@deepseek-ai/dsh-session').SessionId
}

/** Which seat supplied the effective Keeper route. */
export type KeeperRouteSource = 'configured' | 'summarizer' | 'session'

/** One resolved Keeper route: ordered links and the seat that supplied them. */
export interface KeeperRouteResolution {
  /** `configured` = `context.keeper.chain`; `summarizer` = `personas.compaction`; `session` = the conversation route. */
  readonly source: KeeperRouteSource
  /** Ordered usable links the Keeper tries in order. */
  readonly links: ReadonlyArray<{ readonly provider: string; readonly model: string; readonly effort?: string }>
  /** Group id the configured or summariser seat named, when one did. */
  readonly chain?: string
  /** Owner-chosen effort for the summariser seat; the runtime applies it per member. */
  readonly operatorEffort?: string
}

/**
 * Keeper runner seam. The default implementation talks to the live LLM through
 * `context.keeper.chain`; tests inject a scripted runner so failover, invalid
 * output and rate limits are deterministic.
 */
export type KeeperRunner = (input: KeeperRunInput, signal: AbortSignal) => Promise<KeeperChunkResult>

/** Fixed-layer facts recorded for one planned fold. */
interface FoldPlanMeta {
  fixedTokens: number
  configuredTarget: number
  targetReached: boolean
  /** Why the target stayed unreachable, when `targetReached` is false. */
  targetUnreachableReason?: CompactionTargetUnreachableReason
  eligibleTurns: number
  reclaimTokens: number
  fixedFloor?: CompactionFixedFloor
}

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
  /** Whether the background Keeper can still upgrade the deterministic floor. */
  keeperPending?: boolean | undefined
  /** Timer that lands the deterministic floor when the Keeper exceeds its hold. */
  holdTimer?: ReturnType<typeof setTimeout> | undefined
  /** Session identity stamped on Keeper requests for route/session affinity. */
  sessionId?: import('@deepseek-ai/dsh-session').SessionId | undefined
  /** Route the current fold's Keeper uses, including which seat supplied it. */
  keeperRoute?: KeeperRouteResolution | undefined
  /** Provider/model currently answering (or about to answer) a Keeper call. */
  keeperInFlight?: { provider?: string; model?: string } | undefined
  /** Why the Keeper produced no compartment for the current fold (visible failure). */
  keeperFailure?: { provider?: string; model?: string; reason: string } | undefined
  /**
   * The deterministic fold already applied while its Keeper was still running.
   * Kept so a late Keeper result can upgrade it in place (or be stored for
   * recall when a newer fold has covered it).
   */
  applied?: AppliedFold | undefined
  /** Latest Keeper block body, for continuity across folds. */
  previousKeeperBlock?: string | undefined
  /** Recent ledger rows, handed to the Keeper as durable knowledge. */
  recentLedger?: readonly LedgerEntry[] | undefined
  /** Prepared wall-clock time used for the hold timeout. */
  preparedAt?: number | undefined
  /** Sequence of the last applied span end, for restart idempotency. */
  foldedThrough?: number | undefined
  /** Abort the background Keeper when the session detaches or a fold is applied. */
  abort?: AbortController | undefined
  /** The payload persisted at prepare time (also carried by the event). */
  lastPayload?: ContextFoldPreparedEventData | undefined
  /** Fold telemetry waiting for the first completed request after the cut. */
  pendingTelemetry?: PendingTelemetry | undefined
  /** Monotonic fold epoch used for tier-merge age/depth. */
  epoch?: number | undefined
  /** Fixed-layer facts of the prepared fold, for telemetry and the card. */
  planMeta?: FoldPlanMeta | undefined
  /** Last skipped (fixed-dominated) soft fold, kept for diagnostics/tests. */
  lastDominance?: (FoldPlanMeta & { soft: number; at: number }) | undefined
  /** Suppress repeated soft re-planning below this measured total. */
  skipBelowTokens?: number | undefined
  /** Seq at the skipped plan; a turn end after it re-opens planning. */
  skipAfterSeq?: number | undefined
  /** Once-per-session note for a fixed-dominated surface. */
  dominanceNoted?: boolean | undefined
  /** Turn of the last applied fold, for the churn interval. */
  lastFoldTurn?: number | undefined
}

/** Lazy after-request telemetry record for one applied fold. */
interface PendingTelemetry {
  compactionId: CompactionId
  trigger: CompactionTelemetryTrigger
  /** Seq of the end record; the after counters must come later. */
  afterSeq: number
}

/**
 * One fold that landed deterministically while its background Keeper was still
 * running; a late Keeper result may replace its surface compartment in place.
 */
interface AppliedSpanGroup {
  spanIndex: number
  summarySeq: SessionSeq
  surfaceMessageSeq: SessionSeq
  shadowedSeqs: SessionSeq[]
  chunkIndices: number[]
}

interface AppliedFold {
  compactionId: CompactionId
  payload: ContextFoldPreparedEventData
  deterministic: Map<number, DeterministicCompartment>
  shadowedSeqs: SessionSeq[]
  summarySeq: SessionSeq
  /** Surface message seq of the first applied compartment group. */
  surfaceMessageSeq: SessionSeq
  groups: AppliedSpanGroup[]
  epoch: number
  appliedAt: number
  /** Rows materialized by the deterministic apply, keyed by chunk index. */
  rows: Map<number, CompartmentRecord>
}

const BATCH_SURFACE_TYPES = new Set<string>([
  'system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result',
])

/**
 * One all-or-nothing fold transaction: every event is built and validated as a
 * batch before Session.append commits the whole sequence together. While the
 * batch is pending, its synthetic events answer surface reads (tier merge) so
 * planning sees the surface the batch will publish.
 */
class EventBatch {
  readonly inputs: SessionEventInput[] = []
  private readonly synthetic = new Map<number, SessionEvent>()

  constructor(
    private readonly session: Session,
    private readonly clock: () => number,
  ) {}

  get baseSeq(): number {
    return Number(this.session.seq)
  }

  get nextSeq(): number {
    return this.baseSeq + this.inputs.length
  }

  push<T extends SessionEventType>(
    type: T,
    data: SessionEventMap[T],
    opts?: Record<string, unknown>,
  ): SessionSeq {
    const seq = this.nextSeq
    const input = (opts === undefined ? [type, data] : [type, data, opts]) as unknown as SessionEventInput
    this.inputs.push(input)
    const surfaceOp = opts?.['surfaceOp']
    const sourceEventSeqs = opts?.['sourceEventSeqs']
    const ignorable = opts?.['ignorable']
    const event = {
      type,
      seq,
      time: this.clock(),
      data,
      ...(surfaceOp === undefined ? {} : { surfaceOp }),
      ...(sourceEventSeqs === undefined ? {} : { sourceEventSeqs }),
      ...(ignorable === true ? { ignorable: true } : {}),
    } as unknown as SessionEvent
    this.synthetic.set(seq, event)
    return seq as SessionSeq
  }

  eventAt(seq: SessionSeq): SessionEvent | undefined {
    const value = Number(seq)
    if (value < this.baseSeq) return this.session.eventAt(seq)
    return this.synthetic.get(value)
  }

  pendingEvents(): readonly SessionEvent[] {
    return [...this.synthetic.values()]
  }

  surfaceNodes(): SessionSeq[] {
    const nodes = [...this.session.surface.nodes]
    for (const event of this.synthetic.values()) {
      if (!BATCH_SURFACE_TYPES.has(event.type)) continue
      const op = (event as unknown as { surfaceOp?: unknown }).surfaceOp
      if (op === 'append') {
        nodes.push(event.seq)
        continue
      }
      if (typeof op !== 'object' || op === null) continue
      const record = op as { op?: unknown; startSeq?: unknown; endSeq?: unknown }
      if (record.op !== 'replace') continue
      const start = nodes.findIndex(seq => Number(seq) === Number(record.startSeq))
      const end = nodes.findIndex(seq => Number(seq) === Number(record.endSeq))
      if (start < 0 || end < start) continue
      nodes.splice(start, end - start + 1, event.seq)
    }
    return nodes
  }

  commit(): readonly SessionEvent[] {
    if (this.inputs.length === 0) return []
    return this.session.append(this.inputs)
  }
}

/**
 * Trigger that may start a new plan. `holdTimeout` is only an apply reason for
 * an already-prepared fold and must never create a plan below soft.
 */
export type ContextFoldPrepareTrigger = Exclude<ContextFoldTrigger, 'holdTimeout'>

/** Options for {@link ContextV2Fold}. */
export interface ContextV2FoldOptions {
  /** Inject a scripted Keeper runner (tests). */
  keeperRunner?: KeeperRunner
  /** Clock seam. */
  now?: () => number
}

/**
 * Injected-context sources that are superseded by a newer instance of the same
 * source: only the newest node must stay live, and every older one is ordinary
 * foldable history. Treating them as permanently fixed inflated the fixed-layer
 * measurement by the whole stale chain (runtime snapshots, skill catalogs,
 * agent instructions, recall hints, old digests/compartments/checkpoints).
 */
const SUPERSEDED_CONTEXT_KINDS = new Set([
  'runtime-context',
  'time-context',
  'skill-catalog',
  'agent-instructions',
  'context-recall',
  'enpoi-keeper',
])

/**
 * Derived history that is always foldable: a fold shadows it into a new
 * compartment that preserves its summary. The legacy pre-v2 checkpoint is
 * included so an old summarizer summary never acts as a permanent fixed floor.
 */
const DERIVED_HISTORY_KINDS = new Set([
  'context-digest',
  'context-compartment',
  'compact-checkpoint',
])

/** Newest surface seq per superseded-context source kind. */
function newestSupersededSeqs(session: Session): Map<string, number> {
  const newest = new Map<string, number>()
  for (const node of session.surface.nodes) {
    const event = session.eventAt(node)
    if (event?.type !== 'user/message') continue
    const kind = event.data.source.kind
    if (kind === undefined || !SUPERSEDED_CONTEXT_KINDS.has(kind)) continue
    const seq = Number(event.seq)
    const previous = newest.get(kind)
    if (previous === undefined || seq > previous) newest.set(kind, seq)
  }
  return newest
}

/**
 * Known context-bearing source kinds that may legally carry `form: 'notice'`
 * (a runtime snapshot in older logs, subagent settlements) and are therefore
 * not one-off optimizer/job notices.
 */
const CONTEXT_BEARING_NOTICE_KINDS = new Set([
  'subagent-settled',
  'skill-invocation',
  'time-context',
  'schedule',
  'approval',
  'session-reference',
  'subagent-request',
  'goal',
  ...SUPERSEDED_CONTEXT_KINDS,
])

/** Whether a surface user message is a one-off injected notice (foldable noise). */
function isIgnorableNoticeEvent(event: SessionEvent): boolean {
  if (event.type !== 'user/message') return false
  const source = event.data.source as { kind?: string; form?: string }
  if (source.form !== 'notice') return false
  const kind = source.kind
  if (kind === undefined || kind === 'user' || CONTEXT_BEARING_NOTICE_KINDS.has(kind)) return false
  return true
}

/** Build the surface view (`FoldTurn[]`) from the live session surface. */
export function collectFoldTurns(
  session: Session,
  prices: ReadonlyMap<SessionSeq, number>,
): FoldTurn[] {
  const surface = new Set(session.surface.nodes)
  const newestSuperseded = newestSupersededSeqs(session)
  const turnOrder: number[] = []
  const turnEvents = new Map<number, SessionEvent[]>()
  const turnNodes = new Map<number, FoldNode[]>()
  const ended = new Set<number>()
  const startAt = new Map<number, number>()
  const endAt = new Map<number, number>()
  let current: number | undefined
  let lastTurn: number | undefined
  /** Turn that owned each seq when it was appended (for positional replacements). */
  const seqTurn = new Map<number, number>()

  const ensure = (turn: number): void => {
    if (turnEvents.has(turn)) return
    turnOrder.push(turn)
    turnEvents.set(turn, [])
    turnNodes.set(turn, [])
  }

  /**
   * Surface replacements (turn digests, compartments, stubs, replayed lineage)
   * keep their old surface position but get a newer seq, often inside a later
   * turn. Attach them to the turn whose seqs they replaced so a fold includes
   * them in the span it already shadows positionally instead of re-appending
   * them forever after every fold (W122).
   */
  const ownerTurnOf = (event: SessionEvent): number | undefined => {
    const candidates: number[] = []
    const sourceSeqs = (event as { sourceEventSeqs?: readonly number[] }).sourceEventSeqs
    if (Array.isArray(sourceSeqs)) candidates.push(...sourceSeqs.map(Number))
    const op = (event as { surfaceOp?: unknown }).surfaceOp
    if (op !== undefined && typeof op === 'object' && op !== null) {
      const record = op as { op?: unknown; startSeq?: unknown; endSeq?: unknown }
      if (record.op === 'replace') {
        if (typeof record.startSeq === 'number') candidates.push(record.startSeq)
        if (typeof record.endSeq === 'number') candidates.push(record.endSeq)
      }
    }
    if (event.type === 'user/message') {
      const of = (event.data.source as { of?: unknown }).of
      if (Array.isArray(of)) candidates.push(...of.map(Number))
    }
    for (const candidate of candidates) {
      const turn = seqTurn.get(candidate)
      if (turn !== undefined) return turn
    }
    return undefined
  }

  // Foldable surface nodes that appear between turns (a fold compartment, a
  // digest, a superseded runtime/instruction snapshot) have no owning turn of
  // their own. Attach them to the most recent turn so recursive compaction can
  // reclaim them instead of letting them accumulate as permanent fixed layers;
  // the newest snapshot of a superseded source stays fixed.
  const attachNode = (turn: number, event: SessionEvent): void => {
    const message = deriveEventMessage(event) ?? undefined
    const retention: RetentionClass = classifyEvent(event) ?? 'X'
    const sourceKind = event.type === 'user/message' ? event.data.source.kind : undefined
    const derived = sourceKind !== undefined && DERIVED_HISTORY_KINDS.has(sourceKind)
    const notice = isIgnorableNoticeEvent(event)
    const superseded = sourceKind !== undefined && (
      derived || notice
      || (SUPERSEDED_CONTEXT_KINDS.has(sourceKind)
        && Number(event.seq) < (newestSuperseded.get(sourceKind) ?? Number(event.seq))))
    if ((retention === 'K' || retention === 'X') && !superseded) return
    if (event.type === 'system/message' || event.type === 'developer/message') return
    // A prior compartment/digest is a summary, not opaque runtime context:
    // keep its text as an S report so a deterministic or Keeper re-summary
    // carries the compacted knowledge forward. One-off notices are foldable
    // noise: shadow them without carrying their text into the compartment.
    const kind: RetentionClass = derived ? 'S' : notice ? 'N' : retention
    const text = messageText(message)
    turnNodes.get(turn)?.push({
      seq: event.seq,
      kind,
      text,
      tokens: prices.get(event.seq) ?? 0,
      event,
    })
  }

  for (let seq = 0; seq < session.seq; seq += 1) {
    const event = session.eventAt(seq as SessionSeq)
    if (event === undefined) continue
    // A replacement belongs to the turn it replaced, also when a later
    // replacement cites this one.
    const seqOwner = (event as { surfaceOp?: { op?: unknown } }).surfaceOp?.op === 'replace'
      ? ownerTurnOf(event) ?? current
      : current
    if (seqOwner !== undefined) seqTurn.set(seq, seqOwner)
    if (event.type === 'turn/start') {
      current = event.data.turn
      lastTurn = current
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
      lastTurn = event.data.turn
      current = undefined
      continue
    }
    if (current !== undefined) {
      ensure(current)
      turnEvents.get(current)?.push(event)
      if (surface.has(event.seq)) {
        const owner = ownerTurnOf(event)
        const target = owner ?? current
        if (target !== current) ensure(target)
        attachNode(target, event)
      }
      continue
    }
    if (!surface.has(event.seq) || lastTurn === undefined) continue
    // Maintenance shortens old results between turns. They stay ordinary
    // history of their own turn; leaving them out made each one split the fold.
    if (event.type === 'tool/result') {
      const owner = seqOwner ?? lastTurn
      ensure(owner)
      attachNode(owner, event)
      continue
    }
    if (event.type !== 'user/message') continue
    const sourceKind = event.data.source.kind
    if (sourceKind === undefined) continue
    // The legacy checkpoint has its own verbatim re-append path; keep its
    // pre-existing surface behavior when it was appended between turns.
    if (sourceKind === 'compact-checkpoint') continue
    const derived = DERIVED_HISTORY_KINDS.has(sourceKind)
    const notice = isIgnorableNoticeEvent(event)
    const oldSnapshot = SUPERSEDED_CONTEXT_KINDS.has(sourceKind)
      && Number(event.seq) < (newestSuperseded.get(sourceKind) ?? Number(event.seq))
    if (!derived && !oldSnapshot && !notice) continue
    const owner = ownerTurnOf(event) ?? lastTurn
    ensure(owner)
    attachNode(owner, event)
  }

  // Replacements carry newer seqs at older positions; keep surface order so a
  // call stays next to its result.
  const position = new Map(session.surface.nodes.map((seq, index) => [Number(seq), index]))
  const positionOf = (node: FoldNode): number => position.get(Number(node.seq)) ?? 0
  const turns: FoldTurn[] = []
  for (const turn of turnOrder) {
    const nodes = (turnNodes.get(turn) ?? []).sort((left, right) => positionOf(left) - positionOf(right))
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

/**
 * Stable content identity of one surface node, ignoring its message id/seq, so
 * a re-appended live node can be recognized when the same content is already
 * present later in the surface.
 */
function surfaceNodeKey(event: SessionEvent): string {
  const text = (content: readonly { type: string; text?: string }[] | undefined): string =>
    (content ?? []).map(block => block.type === 'text' ? (block.text ?? '') : '').join('')
  if (event.type === 'user/message') {
    const source = event.data.source as { kind?: string; of?: readonly number[] }
    return `user:${source.kind ?? ''}:${(source.of ?? []).join(',')}:${text(event.data.content)}`
  }
  if (event.type === 'developer/message' || event.type === 'system/message') {
    return `${event.type}:${text(event.data.message.content)}`
  }
  return `${event.type}:${String(event.seq)}`
}

/**
 * Mirror the loader's V4 span rule: the shadowed seqs must equal the positional
 * surface slice between the boundary seqs. Guarded pre-commit so a fold can
 * never append a `compaction/summary` the relationships validator would refuse.
 */
function foldSpanMatchesSurface(
  surface: readonly SessionSeq[],
  rangeStart: number,
  rangeEnd: number,
  shadowedSeqs: readonly number[],
): boolean {
  const startIdx = surface.findIndex(seq => Number(seq) === rangeStart)
  const endIdx = surface.findIndex(seq => Number(seq) === rangeEnd)
  if (startIdx < 0 || endIdx < startIdx) return false
  const slice = surface.slice(startIdx, endIdx + 1)
  return slice.length === shadowedSeqs.length
    && slice.every((seq, index) => Number(seq) === shadowedSeqs[index])
}

/** Stable content digest of the span's visible messages, in surface order. */
function spanSurfaceDigest(session: Session, seqs: readonly number[]): string {
  const hash = createHash('sha1')
  for (const rawSeq of seqs) {
    const seq = rawSeq as SessionSeq
    const event = session.eventAt(seq)
    hash.update(`${String(rawSeq)}:`)
    if (event === undefined) {
      hash.update('missing')
    } else {
      const message = deriveEventMessage(event) ?? undefined
      if (message !== undefined) {
        for (const block of message.content) {
          if (block.type === 'text') hash.update(`${String(block.text.length)}:${block.text}`)
          else if (block.type === 'tool-call') hash.update(`call:${block.id}:${block.name}:${block.arguments}`)
          else hash.update(JSON.stringify(block))
          hash.update('|')
        }
      } else {
        hash.update(event.type)
      }
    }
    hash.update('\n')
  }
  return hash.digest('hex')
}

/** Spans of a prepared payload; old logs carry a single `span`. */
function payloadSpans(payload: ContextFoldPreparedEventData): ContextFoldPreparedSpan[] {
  return payload.spans !== undefined && payload.spans.length > 0 ? payload.spans : [payload.span]
}

/** Chunks belonging to one span group. */
function groupChunks(
  chunks: readonly ContextFoldPreparedChunk[],
  spanIndex: number,
): ContextFoldPreparedChunk[] {
  return chunks.filter(chunk => (chunk.spanIndex ?? 0) === spanIndex)
}

/** Serialize a FoldSpan into its prepared payload shape. */
function preparedSpanOf(session: Session, span: FoldSpan): ContextFoldPreparedSpan {
  return {
    fromTurn: span.fromTurn,
    toTurn: span.toTurn,
    fromSeq: span.fromSeq,
    toSeq: span.toSeq,
    seqs: [...span.seqs],
    turns: span.turns.map(turn => ({
      turn: turn.turn,
      seqs: turn.nodes.map(node => node.seq),
      tokens: turn.nodes.reduce((sum, node) => sum + node.tokens, 0),
    })),
    rawTokens: span.rawTokens,
    digest: spanSurfaceDigest(session, span.seqs),
  }
}

/** Combined span record for legacy telemetry/header fields. */
function combineSpans(spans: readonly FoldSpan[]): FoldSpan | undefined {
  const first = spans[0]
  const last = spans[spans.length - 1]
  if (first === undefined || last === undefined) return undefined
  return {
    turns: spans.flatMap(span => [...span.turns]),
    fromTurn: first.fromTurn,
    toTurn: last.toTurn,
    fromSeq: first.fromSeq,
    toSeq: last.toSeq,
    seqs: spans.flatMap(span => [...span.seqs]),
    rawTokens: spans.reduce((sum, span) => sum + span.rawTokens, 0),
    projectedTokens: spans.reduce((sum, span) => sum + span.projectedTokens, 0),
  }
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
  const quarantined = new Set<number>()
  for (const directive of keeper.userDirectives) {
    lines.push(`U ${String(directive.seq)}: ${directive.quote}`)
    quarantined.add(Number(directive.seq))
  }
  // The deterministic body is the never-lost floor: a Keeper that omits an
  // operator message (for example after its own chain fell back to a smaller
  // model) must not shadow it out of the surface. Keep every directive the
  // Keeper did not already render, verbatim (paste rule already applied).
  for (const directive of compartment.body.directives) {
    if (quarantined.has(Number(directive.seq))) continue
    lines.push(`U ${String(directive.seq)}: ${directive.quote}`)
  }
  for (const change of keeper.changes) {
    lines.push(`change: ${change.what}${change.commit === undefined ? '' : ` (${change.commit})`}`)
  }
  for (const fix of keeper.fixes) lines.push(`fix: ${fix.error} → ${fix.fix}`)
  for (const item of keeper.openItems) lines.push(`open: ${item.what}`)
  if (compartment.body.appendix.lines.length > 0) lines.push('appendix:', ...compartment.body.appendix.lines)
  return lines.join('\n')
}

/** Runtime state per session. */
/** One live context-compartment surface message, parsed for tier matching. */
interface SurfaceCompartment extends MergeableCompartment {
  seq: SessionSeq
  of: number[]
}

/** Read the live L2 compartment block from one surface view, oldest first. */
function surfaceCompartmentsOf(
  nodes: readonly SessionSeq[],
  eventAt: (seq: SessionSeq) => SessionEvent | undefined,
): SurfaceCompartment[] {
  const result: SurfaceCompartment[] = []
  let compartmentIndex = 0
  nodes.forEach((seq) => {
    const event = eventAt(seq)
    if (event?.type !== 'user/message') return
    const source = event.data.source as { kind?: string; of?: readonly number[] }
    if (source.kind !== 'context-compartment') return
    const text = event.data.content.map(block => block.type === 'text' ? block.text : '').join('')
    const of = [...(source.of ?? [])].map(Number).sort((left, right) => left - right)
    const id = `surf-${String(of[0] ?? Number(seq))}-${String(of[of.length - 1] ?? Number(seq))}`
    const directives: { seq: number; quote: string }[] = []
    for (const match of text.matchAll(/^U (\d+): (.*)$/gmu)) {
      directives.push({ seq: Number(match[1]), quote: match[2] ?? '' })
    }
    const commits = (/^Commits?: (.*)$/mu.exec(text)?.[1] ?? '').split(', ').filter(Boolean)
    const files = (/^Files?: (.*)$/mu.exec(text)?.[1] ?? '').split(', ').filter(Boolean)
    const depth = Number(/^tier-depth: (\d+)$/mu.exec(text)?.[1] ?? 0)
    const tier = (/^tier: (.+)$/mu.exec(text)?.[1] ?? 'deterministic').trim()
    const body = text.split('\n\n').slice(1).join('\n\n') || text
    const title = (body.split('\n')[0] ?? 'compartment').trim()
    result.push({
      id,
      seq,
      of,
      epoch: ++compartmentIndex,
      depth,
      tier,
      title,
      seqFrom: of[0] ?? Number(seq),
      seqTo: of[of.length - 1] ?? Number(seq),
      createdAt: '',
      tokens: Math.max(1, Math.ceil(text.length / 4)),
      directives,
      files,
      commits,
      originalIds: [id],
      deterministic: true,
    })
  })
  return result
}

/** Render one tier-merged compartment as a surface message. */
function renderMergedCompartment(merged: MergedCompartment): string {
  const lines = [
    `tier: ${merged.tier}`,
    `tier-depth: ${String(merged.depth)}`,
    merged.title,
    ...merged.directives.map(directive => `U ${String(directive.seq)}: ${directive.quote}`),
    ...merged.commits.length === 0 ? [] : [`Commits: ${merged.commits.join(', ')}`],
    ...merged.files.length === 0 ? [] : [`Files: ${merged.files.join(', ')}`],
    `Merged compartments: ${merged.originalIds.join(', ')}`,
  ]
  return lines.join('\n')
}

/**
 * Split a planned span at surface nodes that cannot be safely re-appended
 * (system messages). User/developer live nodes stay inside the span and are
 * shadowed in lineage then re-appended by `applyNow`, so the compartment keeps
 * every folded U verbatim.
 *
 * A system message inside the planned range splits it into independent safe
 * segments. Every segment is folded in the same transaction: keeping only one
 * left most of the planned history in place.
 */
export function splitAtHardBarriers(session: Session, span: FoldSpan): FoldSpan[] {
  const from = Number(span.fromSeq)
  const to = Number(span.toSeq)
  const inSpan = new Set(span.seqs.map(seq => Number(seq)))
  const surface = session.surface.nodes.map(seq => Number(seq))
  // The surface is positional, not numeric: a re-appended older compartment
  // keeps an old seq yet sits before newer turns. Span the smallest positional
  // window that covers every node in the plan, so older compartments and
  // superseded snapshots are shadowed with the turns they belong to.
  const positions = [...inSpan]
    .map(seq => surface.indexOf(seq))
    .filter(index => index >= 0)
  const startIndex = positions.length > 0 ? Math.min(...positions) : surface.indexOf(from)
  const endIndex = positions.length > 0 ? Math.max(...positions) : surface.indexOf(to)
  const range = startIndex >= 0 && endIndex >= startIndex
    ? surface.slice(startIndex, endIndex + 1)
    : surface.filter(seq => seq >= from && seq <= to)
  if (range.length === 0) return []
  /**
   * Section names each live (non-empty) system-message node updates, and
   * whether it is a full prompt reset. A later system message touching the
   * same section supersedes the earlier delta: the step-owned append cannot be
   * re-emitted at a fold boundary, but an obsolete delta can be shadowed with
   * zero information loss (W122).
   */
  const systemSectionsAt = (index: number): { names: readonly string[]; reset: boolean } | undefined => {
    const seq = surface[index]
    if (seq === undefined) return undefined
    const event = session.eventAt(seq as SessionSeq)
    if (event?.type !== 'system/message') return undefined
    const message = (event.data as { message?: unknown } | undefined)?.message as {
      content?: readonly unknown[]
      source?: { kind?: string; reset?: boolean; complete?: boolean; sections?: readonly { name?: unknown }[] }
    } | undefined
    if (message === undefined || !Array.isArray(message.content) || message.content.length === 0) return undefined
    const source = message.source
    if (source?.kind !== 'system-prompt' || !Array.isArray(source.sections)) return undefined
    const names = source.sections
      .map(section => section?.name)
      .filter((name): name is string => typeof name === 'string' && name.length > 0)
    return { names, reset: source.reset === true || source.complete === true }
  }
  /** Whether every section an earlier system message updates is replaced later. */
  const supersededSystemMessage = (index: number): boolean => {
    const info = systemSectionsAt(index)
    if (info === undefined || info.names.length === 0) return false
    const later = new Set<string>()
    for (let laterIndex = index + 1; laterIndex < surface.length; laterIndex += 1) {
      const laterInfo = systemSectionsAt(laterIndex)
      if (laterInfo === undefined) continue
      if (laterInfo.reset) return true
      for (const name of laterInfo.names) later.add(name)
    }
    return info.names.every(name => later.has(name))
  }
  const blocks = (seq: number): boolean => {
    if (inSpan.has(seq)) return false
    const event = session.eventAt(seq as SessionSeq)
    if (event === undefined) return false
    if (event.type === 'user/message' || event.type === 'developer/message') return false
    if (event.type === 'system/message') {
      // An empty system placeholder (no content blocks) carries no prompt and
      // can be shadowed safely; only a real system prompt is a hard barrier.
      const data = (event as { data?: { message?: { content?: readonly unknown[] } } }).data
      const content = data?.message?.content
      if (Array.isArray(content) && content.length === 0) return false
      const index = surface.indexOf(Number(seq))
      if (index >= 0 && supersededSystemMessage(index)) return false
    }
    return true
  }
  const segments: number[][] = [[]]
  for (const seq of range) {
    if (blocks(seq)) segments.push([])
    else segments[segments.length - 1]?.push(seq)
  }
  return segments
    .map(segment => segmentSpan(span, surface, new Set(segment)))
    .filter((segment): segment is FoldSpan => segment !== undefined)
}

/** The part of a planned span that lies inside one contiguous surface segment. */
function segmentSpan(span: FoldSpan, surface: readonly number[], kept: ReadonlySet<number>): FoldSpan | undefined {
  const turns = span.turns
    .map(turn => ({ ...turn, nodes: turn.nodes.filter(node => kept.has(Number(node.seq))) }))
    .filter(turn => turn.nodes.length > 0)
  if (turns.length === 0) return undefined
  const seqs = span.seqs.filter(seq => kept.has(Number(seq)))
  // Boundary seqs must be the first and last kept span nodes in *surface*
  // order, so the applied positional slice starts at the oldest node of the
  // span (an older compartment can predate the first turn's first node).
  const keptPositions = [...new Set(seqs.map(seq => Number(seq)))]
    .map(seq => ({ seq, pos: surface.indexOf(seq) }))
    .filter(entry => entry.pos >= 0)
    .sort((left, right) => left.pos - right.pos)
  const first = keptPositions[0]?.seq
  const lastTurn = turns[turns.length - 1]
  const last = keptPositions[keptPositions.length - 1]?.seq
  if (first === undefined || last === undefined) return undefined
  const rawTokens = turns.reduce(
    (sum, turn) => sum + turn.nodes.reduce((acc, node) => acc + node.tokens, 0), 0,
  )
  const firstTurn = turns[0]
  if (firstTurn === undefined || lastTurn === undefined) return undefined
  return {
    ...span,
    turns,
    fromTurn: firstTurn.turn,
    toTurn: lastTurn.turn,
    fromSeq: first as SessionSeq,
    toSeq: last as SessionSeq,
    seqs,
    rawTokens,
    projectedTokens: Math.min(span.projectedTokens, rawTokens),
  }
}

/** Per-link metadata probe bound when validating a configured Keeper route. */
const KEEPER_ROUTE_PROBE_TIMEOUT_MS = 2_000
/** Bounded wait for a selector group whose catalogue is still loading. */
const KEEPER_CHAIN_READY_TIMEOUT_MS = 2_000

/** Structural view of the optional `modelChains` service this runner resolves through. */
interface KeeperModelChainsHandle {
  resolve?: (id: string) => { links?: readonly { provider: string; model: string; effort?: string }[] } | undefined
  resolveWhenReady?: (
    id: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<{ links?: readonly { provider: string; model: string; effort?: string }[] } | undefined>
}

/**
 * Resolve a group id (or a plain `provider/model` pair) through the optional
 * registry. A declared selector group is resolved through `resolveWhenReady`
 * (bounded) so its full live member list is used once the catalogue is ready;
 * every declared member is kept in order — an unusable member fails over at
 * attempt time instead of being silently dropped from the route.
 */
async function chainLinks(
  ctx: Context,
  id: string,
  signal?: AbortSignal,
): Promise<{ provider: string; model: string; effort?: string }[]> {
  const service = ctx.get('modelChains') as KeeperModelChainsHandle | undefined
  let links: readonly { provider: string; model: string; effort?: string }[] = []
  try {
    if (typeof service?.resolveWhenReady === 'function') {
      const ready = await withMetadataDeadline(
        service.resolveWhenReady(id, {
          timeoutMs: KEEPER_CHAIN_READY_TIMEOUT_MS,
          ...(signal === undefined ? {} : { signal }),
        }),
        KEEPER_CHAIN_READY_TIMEOUT_MS + 500,
        signal,
      )
      links = ready?.links ?? []
    }
    if (links.length === 0) {
      links = service?.resolve?.(id)?.links ?? []
    }
  } catch {
    try {
      links = service?.resolve?.(id)?.links ?? []
    } catch {
      links = []
    }
  }
  if (links.length === 0) {
    // A composition without a model-chains service still accepts a plain
    // `provider/model` seat value; split on the FIRST slash so model ids that
    // contain slashes stay intact.
    const slash = id.indexOf('/')
    if (slash > 0 && slash < id.length - 1) {
      return [{ provider: id.slice(0, slash), model: id.slice(slash + 1) }]
    }
  }
  return links
    .filter(link => link.provider.length > 0 && link.model.length > 0)
    .map(link => ({
      provider: link.provider,
      model: link.model,
      ...(typeof link.effort === 'string' && link.effort.length > 0 ? { effort: link.effort } : {}),
    }))
}

/** Drop duplicate provider/model pairs, preserving first-seen order. */
function dedupeLinks(
  links: ReadonlyArray<{ provider: string; model: string; effort?: string }>,
): { provider: string; model: string; effort?: string }[] {
  const seen = new Set<string>()
  const out: { provider: string; model: string; effort?: string }[] = []
  for (const link of links) {
    const key = `${link.provider}/${link.model}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(link)
  }
  return out
}

/**
 * Resolve the Keeper route with a three-step fallback: the configured
 * `context.keeper.chain` (all members in declared order), then the legacy
 * `personas.compaction` summariser seat and its chain, then the session's
 * current request route and its chain. The returned `source` is recorded in
 * fold telemetry and the compaction card so an operator can see that the
 * configured seat was unusable. Every member is kept: a member that cannot
 * answer fails over at attempt time rather than silently disappearing from the
 * route.
 * @param ctx - owning context (model chains, LLM, settings).
 * @param settings - effective v2 context settings.
 * @param session - session whose request header supplies the conversation route.
 * @param signal - optional cancellation for metadata/readiness waits.
 * @returns the resolved route, or `undefined` when no seat is routable.
 */
export async function resolveKeeperRoute(
  ctx: Context,
  settings: ContextSettings,
  session: Session,
  signal?: AbortSignal,
): Promise<KeeperRouteResolution | undefined> {
  const configured = await chainLinks(ctx, settings.keeper.chain, signal)
  if (configured.length === 0 && settings.keeper.chain.length > 0) {
    process.stderr.write(
      `[context v2 keeper] configured Keeper seat "${settings.keeper.chain}" has no link; falling back\n`,
    )
  }
  // The summariser seat and the conversation route are always appended as
  // failover members, not only when the configured seat is absent: a seat can
  // answer AUTH / permission / subscription-ended on the actual call, and the
  // Keeper must walk on to the next live link instead of dropping straight to
  // the deterministic floor (W92).
  const seat = resolveCompactionSeat(ctx)
  let summarizer: { provider: string; model: string; effort?: string }[] = []
  let seatEffort: string | undefined
  if (seat !== undefined) {
    const seatChain = seat.chain === undefined ? [] : await chainLinks(ctx, seat.chain, signal)
    const seatLink = seatChain.find(link => link.provider === seat.provider && link.model === seat.model)
    seatEffort = seat.effort
    // Keep each link's own effort; the owner's seat effort travels separately
    // as the operator effort so the LLM runtime picks it only where a member
    // supports it, else falls back to the link's own effort or the default.
    summarizer = dedupeLinks([seatLink ?? { provider: seat.provider, model: seat.model }, ...seatChain])
  }
  let sessionLinks: { provider: string; model: string; effort?: string }[] = []
  const route = session.requestHeader()?.config as {
    provider?: string
    model?: string
    chain?: unknown
  } | undefined
  if (route?.provider !== undefined && route.provider.length > 0
    && route.model !== undefined && route.model.length > 0) {
    const routeChain = typeof route.chain === 'string' && route.chain.length > 0
      ? await chainLinks(ctx, route.chain, signal)
      : []
    sessionLinks = dedupeLinks([{ provider: route.provider, model: route.model }, ...routeChain])
  }
  const links = dedupeLinks([...configured, ...summarizer, ...sessionLinks])
  if (links.length === 0) return undefined
  if (configured.length > 0) {
    return { source: 'configured', links, chain: settings.keeper.chain }
  }
  if (summarizer.length > 0) {
    return {
      source: 'summarizer',
      links,
      ...(seat?.chain === undefined ? {} : { chain: seat.chain }),
      ...(seatEffort === undefined ? {} : { operatorEffort: seatEffort }),
    }
  }
  return { source: 'session', links }
}

export class ContextV2Fold {
  private readonly runs = new WeakMap<Session, FoldRuntime>()
  private readonly keeperRunner: KeeperRunner | undefined
  private readonly now: () => number
  private readonly budgetNoted = new Set<string>()

  constructor(private readonly ctx: Context, options: ContextV2FoldOptions = {}) {
    this.keeperRunner = options.keeperRunner
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Resolve the effective budget for one session, raising soft/hard/target
   * above the measured fixed layers so a fold always has working room.
   * @param session - session whose surface supplies the fixed-layer price.
   * @param budget - configured budget.
   * @param settings - live context settings.
   * @returns the effective budget and whether it was raised.
   */
  resolveBudget(session: Session, budget: ResolvedBudget, settings: ContextSettings) {
    const measurement = this.ctx.tokenMeter.measure(session)
    const turns = collectFoldTurns(session, this.foldPrices(session, measurement))
    const protectedTail = analyzeTail(turns, budget.tail).protectedTokens
    return raiseBudgetForFixedLayers(
      budget,
      this.fixedTokensOf(measurement, turns),
      settings.budget.minWorkingTokens,
      protectedTail,
    )
  }

  /**
   * Price every surface node in the token meter's own surface unit.
   *
   * `measurement.nodes` are the heuristic prices `tokenMeter.measure()` uses
   * when it adds a surface delta (a replacement removes raw node prices and
   * adds the raw price of the new message). Scaling them by the provider
   * pressure made plans overstate the reclaim ~1.8x vs what `measure()`
   * actually reports afterwards (W137). Planning, projection and telemetry all
   * stay on this one unit; the provider tokenizer gap stays inside fixed
   * overhead, which is conservative and never credited as reclaim.
   * @param _session - session whose request envelope was available.
   * @param measurement - latest token measurement.
   * @returns surface seq to raw token price.
   */
  private foldPrices(
    _session: Session,
    measurement: ReturnType<Context['tokenMeter']['measure']>,
  ): Map<SessionSeq, number> {
    return new Map(measurement.nodes.map(node => [node.seq, Math.max(0, Math.round(node.tokens))]))
  }

  /** Fixed-layer price in the same raw unit the fold plan uses. */
  private fixedTokensOf(
    measurement: ReturnType<Context['tokenMeter']['measure']>,
    turns: readonly FoldTurn[],
  ): number {
    return Math.max(0, measurement.totalTokens - turns.reduce(
      (sum, turn) => sum + turn.nodes.reduce((acc, node) => acc + node.tokens, 0), 0))
  }

  /**
   * Break the irreducible fixed layers down by source in the same provider
   * token scale as the fold plan (system prompt, tool schemas, instructions,
   * reminder snapshots, stale derived history, other).
   */
  private floorBreakdown(
    session: Session,
    measurement: ReturnType<Context['tokenMeter']['measure']>,
    turns: readonly FoldTurn[],
  ): CompactionFixedFloor {
    const tools = Math.round(estimateToolsTokens(session.requestHeader()) * measurement.tokenScale)
    const foldable = new Set<number>()
    for (const turn of turns) for (const node of turn.nodes) foldable.add(Number(node.seq))
    const floor: CompactionFixedFloor = {
      total: 0,
      systemPrompt: 0,
      toolSchemas: tools,
      instructions: 0,
      reminders: 0,
      derivedHistory: 0,
      other: 0,
    }
    for (const node of measurement.nodes) {
      if (foldable.has(Number(node.seq))) continue
      const price = Math.max(0, Math.round(node.tokens))
      const event = session.eventAt(node.seq)
      if (event?.type === 'system/message') {
        floor.systemPrompt += price
      } else if (event?.type === 'user/message') {
        const kind = event.data.source.kind
        if ((kind as string | undefined) === 'agent-instructions') floor.instructions += price
        else if (kind !== undefined && SUPERSEDED_CONTEXT_KINDS.has(kind)) floor.reminders += price
        else if (kind !== undefined && DERIVED_HISTORY_KINDS.has(kind)) floor.derivedHistory += price
        else floor.other += price
      } else {
        floor.other += price
      }
    }
    floor.total = floor.systemPrompt + floor.toolSchemas + floor.instructions
      + floor.reminders + floor.derivedHistory + floor.other
    return floor
  }

  /**
   * Emit the one-time fixed-layer diagnostic for a session.
   * @param session - session whose budget was raised.
   * @param effective - result of {@link resolveBudget}.
   * @returns the note payload for the digest record, or undefined when already noted.
   */
  noteBudget(
    session: Session,
    effective: ReturnType<typeof raiseBudgetForFixedLayers>,
  ): { fixedTokens: number; configuredSoft: number; effectiveSoft: number } | undefined {
    if (!effective.raised && effective.fits && effective.shrunkTailTokens === 0) return undefined
    const id = String(session.id)
    if (this.budgetNoted.has(id)) return undefined
    this.budgetNoted.add(id)
    const parts = [`soft raised to ${String(effective.effectiveSoft)} because fixed layers are `
      + `${String(effective.fixedTokens)} (configured soft ${String(effective.configuredSoft)})`]
    if (effective.shrunkTailTokens > 0) {
      parts.push(`protected tail shrunk by ${String(effective.shrunkTailTokens)} to fit the window`)
    }
    if (!effective.fits) {
      parts.push('WARNING: fixed layers leave no room inside the window; hard clamped to '
        + `${String(effective.budget.hard)} with ${String(effective.overflowTokens)} tokens overflowing`)
    }
    const line = parts.join('; ')
    try { this.ctx.logger.info(`context v2: ${line}`) } catch { /* logger is optional */ }
    process.stderr.write(`[context v2] ${line}\n`)
    return {
      fixedTokens: effective.fixedTokens,
      configuredSoft: effective.configuredSoft,
      effectiveSoft: effective.effectiveSoft,
    }
  }

  /** Largest tail cap whose protected units fit the shrunk tail budget. */
  private shrunkTailCap(turns: readonly FoldTurn[], capMax: number, targetProtected: number): number {
    let low = 0
    let high = Math.max(0, Math.floor(capMax))
    let best = 0
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      if (analyzeTail(turns, mid).protectedTokens <= targetProtected) {
        best = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    return best
  }

  /** Forget all state for a session (reset / detach). */
  reset(session: Session): void {
    this.runs.get(session)?.abort?.abort()
    this.runs.delete(session)
  }

  /** Whether a turn is currently open (a soft fold must not apply mid-turn). */
  turnIsOpen(session: Session): boolean {
    return this.turnOpen(session) !== undefined
  }

  /**
   * Drop a prepared fold without applying it (cheap L5 relief already brought
   * the surface back under soft). The next soft crossing re-plans.
   */
  discard(session: Session): void {
    const runtime = this.runs.get(session)
    if (runtime === undefined) return
    runtime.abort?.abort()
    if (runtime.holdTimer !== undefined) clearTimeout(runtime.holdTimer)
    runtime.holdTimer = undefined
    runtime.machine = initialFoldState()
    runtime.lastPayload = undefined
    runtime.deterministic = new Map()
    runtime.keeper = new Map()
    runtime.applied = undefined
    runtime.keeperPending = false
    runtime.preparing = undefined
    runtime.budget = undefined
    runtime.planMeta = undefined
    runtime.preparedAt = undefined
  }

  /** Restore a held fold from the last `context/fold-prepared` event. */
  restore(session: Session): FoldMachineState {
    const runtime = this.runtime(session)
    let prepared: ContextFoldPreparedEventData | undefined
    let appliedAfterPrepared = false
    for (let seq = 0; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq as SessionSeq)
      if (event?.type === 'context/fold-prepared') {
        prepared = event.data.prepared
        appliedAfterPrepared = false
      } else if (prepared !== undefined && event?.type === 'compaction/summary') {
        // A persisted prepared payload is a hold candidate only until a fold
        // applies. The log keeps every `context/fold-prepared` forever, so
        // later resumes must never resurrect an already-applied plan.
        appliedAfterPrepared = true
      }
    }
    // Only an applied fold counts for the churn guard; a prepared plan that
    // was never applied must not suppress or enable the next fold (W137).
    runtime.lastFoldTurn = this.lastAppliedFoldTurn(session)
    // Repair an orphaned open bracket before any stale-plan return so a crash
    // prefix ending after a summary (already applied) is still unlocked.
    this.repairOrphanCompaction(session)
    if (prepared === undefined) return runtime.machine
    const surface = new Set(session.surface.nodes.map(seq => Number(seq)))
    const spanStillLive = Array.isArray(prepared.span?.seqs)
      && prepared.span.seqs.length > 0
      && prepared.span.seqs.every(seq => surface.has(Number(seq)))
    const measurement = this.ctx.tokenMeter.measure(session)
    const measured = measurement.totalTokens
    const belowSoft = measured < prepared.soft
    const contentChanged = prepared.span.digest !== undefined
      && prepared.span.digest !== spanSurfaceDigest(session, prepared.span.seqs)
    const staleHold = appliedAfterPrepared
      || prepared.trigger === 'holdTimeout'
      || !spanStillLive
      || contentChanged
      || belowSoft
    if (staleHold) {
      // Return to idle with no readyAt; a new plan only starts on a real
      // pressure trigger from the normal planning path.
      runtime.machine = initialFoldState()
      runtime.lastPayload = undefined
      runtime.preparedAt = undefined
      runtime.budget = undefined
      runtime.deterministic = new Map()
      runtime.keeper = new Map()
      return runtime.machine
    }
    const restoredSettings = readContextSettings(this.ctx)
    const rebuiltDeterministic = this.rebuildDeterministicCompartments(
      session, prepared, restoredSettings, measurement,
    )
    if (rebuiltDeterministic === undefined) {
      // A plan whose compartment bodies cannot be rebuilt exactly must never
      // become ready: discard it so the next pressure trigger replans.
      runtime.machine = initialFoldState()
      runtime.lastPayload = undefined
      runtime.preparedAt = undefined
      runtime.budget = undefined
      runtime.planMeta = undefined
      runtime.deterministic = new Map()
      runtime.keeper = new Map()
      return runtime.machine
    }
    runtime.machine = restoreFoldState(prepared)
    runtime.lastPayload = prepared
    runtime.preparedAt = prepared.preparedAt
    runtime.settings = restoredSettings
    const derived = prepared.window > 0
      ? resolveBudget({ window: prepared.window, settings: restoredSettings })
      : undefined
    runtime.budget = {
      ...(derived ?? {
        soft: prepared.soft,
        hard: prepared.hard,
        target: prepared.target,
        tail: Math.round(prepared.soft * restoredSettings.budget.tailRatio),
        board: 0,
        keeper: 0,
        digestBatch: 0,
        tailToolKeep: 0,
        spillInline: 0,
      }),
      ...(prepared.window > 0 ? { window: prepared.window } : {}),
      soft: prepared.soft,
      hard: prepared.hard,
      target: prepared.target,
      tail: prepared.tail ?? Math.round(prepared.soft * restoredSettings.budget.tailRatio),
    }
    runtime.planMeta = {
      fixedTokens: prepared.fixedTokens ?? 0,
      configuredTarget: prepared.configuredTarget ?? prepared.target,
      targetReached: prepared.targetReached !== false,
      eligibleTurns: prepared.eligibleTurns ?? 0,
      reclaimTokens: prepared.reclaimTokens ?? 0,
    }
    runtime.deterministic = rebuiltDeterministic
    return runtime.machine
  }

  /**
   * Rebuild every prepared deterministic compartment from the live validated
   * source nodes with the same builder and settings used in prepare. Any
   * mismatch (missing node, changed content, changed settings) refuses the
   * whole plan instead of applying a title-only empty body.
   */
  private rebuildDeterministicCompartments(
    session: Session,
    prepared: ContextFoldPreparedEventData,
    settings: ContextSettings,
    measurement: ReturnType<Context['tokenMeter']['measure']>,
  ): Map<number, DeterministicCompartment> | undefined {
    const turns = collectFoldTurns(session, this.foldPrices(session, measurement))
    const nodes = new Map<number, { turn: FoldTurn; node: FoldNode }>()
    for (const turn of turns) {
      for (const node of turn.nodes) {
        if (nodes.has(Number(node.seq))) return undefined
        nodes.set(Number(node.seq), { turn, node })
      }
    }
    const result = new Map<number, DeterministicCompartment>()
    for (const chunk of prepared.chunks) {
      const stored = chunk.deterministic
      if (stored === undefined) return undefined
      const chunkTurns: FoldTurn[] = []
      let current: FoldTurn | undefined
      let currentNodes: FoldNode[] = []
      const flush = (): void => {
        if (current === undefined) return
        chunkTurns.push({ ...current, nodes: currentNodes })
        current = undefined
        currentNodes = []
      }
      for (const rawSeq of chunk.seqs) {
        const entry = nodes.get(Number(rawSeq))
        if (entry === undefined) return undefined
        if (entry.turn !== current) {
          flush()
          current = entry.turn
        }
        currentNodes.push(entry.node)
      }
      flush()
      const seqs = chunkTurns.flatMap(turn => turn.nodes.map(node => Number(node.seq)))
      if (seqs.length !== chunk.seqs.length
        || seqs.some((seq, index) => seq !== Number(chunk.seqs[index]))) {
        return undefined
      }
      const compartment = buildDeterministicCompartment(chunkTurns, {
        detReportChars: settings.compartments.detReportChars,
        pasteKeepChars: settings.compartments.pasteKeepChars,
        factsTokens: settings.compartments.factsTokens,
        id: `det-${String(chunk.fromSeq)}-${String(chunk.toSeq)}`,
      })
      if (compartment.id !== stored.id
        || compartment.title !== stored.title
        || compartment.tokens !== stored.tokens
        || compartment.tokens !== chunk.tokens
        || Number(compartment.seqFrom) !== Number(chunk.fromSeq)
        || Number(compartment.seqTo) !== Number(chunk.toSeq)) {
        return undefined
      }
      result.set(chunk.index, compartment)
    }
    return result
  }

  /**
   * Whether a held plan survived a surface rewrite (hard relief). When its
   * span content is unchanged, keep the prepared plan and its Keeper work;
   * otherwise discard it so no stale span can apply (W137 review point 5).
   */
  reconcileHeldPlan(session: Session): boolean {
    const runtime = this.runs.get(session)
    const payload = runtime?.lastPayload
    if (runtime === undefined || payload === undefined) return false
    if (runtime.machine.state !== 'ready' && runtime.machine.state !== 'deterministic-ready') {
      return false
    }
    const current = session.surface.nodes.filter(seq => payload.span.seqs.includes(seq))
    const digest = payload.span.digest === undefined
      ? undefined
      : spanSurfaceDigest(session, payload.span.seqs)
    const stale = checkSpanStale(payload, current, undefined, digest)
    if (stale.stale) {
      this.discard(session)
      return false
    }
    return true
  }

  /** Whether the Keeper is still upgrading this session's held plan. */
  keeperRunning(session: Session): boolean {
    return this.runs.get(session)?.keeperPending === true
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
    options: {
      trigger?: ContextFoldPrepareTrigger
      signal?: AbortSignal
      force?: boolean
      awaitKeeper?: boolean
      /** Finish a pass that already rewrote the surface: fold on to `target` even below `soft`. */
      toTarget?: boolean
    } = {},
  ): Promise<boolean> {
    const session = agent.session
    const runtime = this.runtime(session)
    this.flushDeferredTelemetry(session)
    if ((options.trigger as string | undefined) === 'holdTimeout') return false
    if (runtime.preparing !== undefined) return false
    if (runtime.machine.state === 'preparing' || runtime.machine.state === 'ready'
      || runtime.machine.state === 'deterministic-ready' || runtime.machine.state === 'applying') return false
    const measurement = this.ctx.tokenMeter.measure(session)
    if (!options.force && measurement.totalTokens < (options.toTarget === true ? budget.target : budget.soft)) return false
    // A fixed-dominated surface skipped the last soft plan; do not rescan the
    // whole log every step until enough new content exists to make the next
    // fold worth its cache break.
    if (!options.force && (options.trigger ?? 'soft') === 'soft'
      && runtime.skipBelowTokens !== undefined
      && measurement.totalTokens < runtime.skipBelowTokens) {
      // A skipped soft fold is retried only after the surface has grown by a
      // meaningful reclaim, not on every finished turn (W137 fold churn).
      return false
    }
    const turns = collectFoldTurns(session, this.foldPrices(session, measurement))
    const fixedTokens = this.fixedTokensOf(measurement, turns)
    const protectedTail = analyzeTail(turns, budget.tail).protectedTokens
    const effective = raiseBudgetForFixedLayers(
      budget, fixedTokens, settings.budget.minWorkingTokens, protectedTail,
    )
    const trigger = options.trigger ?? 'soft'
    // No pressure above the effective soft means there is nothing worth
    // folding; this also covers a forced prepare invoked below the raised
    // fixed-layer floor.
    if (options.toTarget === true) {
      if (measurement.totalTokens <= effective.budget.target) return false
    } else if (measurement.totalTokens < effective.budget.soft) return false
    if (!options.force && options.toTarget !== true && trigger === 'soft') {
      // Churn guard: a fold is only worth its cache break once per few turns.
      const currentTurn = this.appliedTurn(session)
      if (measurement.totalTokens < effective.budget.hard
        && runtime.lastFoldTurn !== undefined && currentTurn !== undefined
        && currentTurn - runtime.lastFoldTurn < Math.max(1, settings.budget.minFoldIntervalTurns)) {
        return false
      }
    }
    const planTail = effective.shrunkTailTokens > 0
      ? this.shrunkTailCap(turns, budget.tail, effective.protectedTailTokens)
      : effective.budget.tail
    const plan = planFold(turns, {
      target: effective.budget.target,
      tail: planTail,
      soft: effective.budget.soft,
      hard: effective.budget.hard,
      detReportChars: settings.compartments.detReportChars,
      pasteKeepChars: settings.compartments.pasteKeepChars,
      factsTokens: settings.compartments.factsTokens,
      tokenScale: measurement.tokenScale,
      overheadTokens: fixedTokens,
    })
    const plannedSpans = (plan.spans ?? (plan.span === undefined ? [] : [plan.span]))
      .flatMap(candidate => splitAtHardBarriers(session, candidate))
    const span = combineSpans(plannedSpans)
    if (span === undefined || plannedSpans.length === 0) return false
    const planMeta: FoldPlanMeta = {
      ...this.metaForSpan(
        measurement.totalTokens,
        fixedTokens,
        budget.target,
        effective.budget.target,
        span,
        turns.filter(turn => turn.finished).length,
        settings,
        plan.span?.rawTokens,
        plan.projectedWorkingSet <= effective.budget.target,
        measurement.tokenScale,
      ),
      fixedFloor: this.floorBreakdown(session, measurement, turns),
    }
    const minReclaim = Math.max(1, Math.round(
      effective.budget.soft * settings.budget.minFoldReclaimRatio,
    ))
    // Minimum reclaim: a soft fold must land at least minFoldReclaimRatio
    // below soft. A fold that would end in the just-under-soft band is not
    // worth the cache break and refolds almost immediately (W92); wait for
    // more content or the hard emergency instead.
    const projectedAfter = measurement.totalTokens - planMeta.reclaimTokens
    const softCeiling = effective.budget.soft * (1 - settings.budget.minFoldReclaimRatio)
    const shallow = planMeta.reclaimTokens < minReclaim || projectedAfter > softCeiling
    if (options.toTarget === true && planMeta.reclaimTokens < minReclaim) return false
    if (!options.force && options.toTarget !== true && trigger === 'soft' && shallow) {
      // Fixed layers plus the protected tail leave no meaningful reclaim
      // below soft. Skip and wait until the surface has grown by at least one
      // meaningful reclaim (or the hard limit arrives) instead of re-folding
      // on every turn (W137).
      runtime.lastDominance = { ...planMeta, soft: effective.budget.soft, at: this.now() }
      runtime.skipBelowTokens = Math.max(
        measurement.totalTokens + minReclaim,
        effective.budget.soft + minReclaim,
      )
      runtime.skipAfterSeq = session.seq
      this.noteDominance(runtime, effective.budget.soft)
      return false
    }
    runtime.lastDominance = undefined
    runtime.skipBelowTokens = undefined
    runtime.skipAfterSeq = undefined
    runtime.planMeta = planMeta

    runtime.machine = foldReducer(runtime.machine, {
      type: 'beginPrepare',
      trigger,
    })
    runtime.budget = effective.budget
    runtime.settings = settings
    runtime.deterministic = new Map()
    runtime.keeper = new Map()
    runtime.keeperFailure = undefined
    runtime.keeperInFlight = undefined
    runtime.applied = undefined
    runtime.preparedAt = this.now()
    const abort = new AbortController()
    if (options.signal !== undefined) {
      if (options.signal.aborted) abort.abort()
      else options.signal.addEventListener('abort', () => abort.abort(), { once: true })
    }
    runtime.abort = abort

    runtime.keeperRoute = await resolveKeeperRoute(this.ctx, settings, session, options.signal)
    const memberWindow = await this.keeperWindow(runtime.keeperRoute?.links ?? [], options.signal)
    const windowBudget = keeperInputBudget(
      memberWindow > 0 ? memberWindow : Math.max(1, Math.floor(effective.budget.soft)),
      settings.keeper.inputBudgetRatio,
      1_000,
    )
    // Chunk by the configured target, never above the answering member's input
    // budget: a large span becomes several parallel small chunks instead of one
    // call that overruns the hold timer (W93).
    const chunkTarget = Math.max(1, Math.floor(settings.keeper.chunkTokens))
    const keeperBudget = memberWindow > 0
      ? Math.min(chunkTarget, windowBudget)
      : Math.min(chunkTarget, Math.max(1, Math.floor(effective.budget.soft)))
    const chunks: FoldChunk[] = []
    const deterministic = new Map<number, DeterministicCompartment>()
    const preparedChunks: ContextFoldPreparedChunk[] = []
    plannedSpans.forEach((plannedSpan, spanIndex) => {
      for (const local of chunkSpan(plannedSpan, keeperBudget)) {
        const chunk: FoldChunk = { ...local, index: chunks.length }
        chunks.push(chunk)
        const compartment = buildDeterministicCompartment(chunk.turns, {
          detReportChars: settings.compartments.detReportChars,
          pasteKeepChars: settings.compartments.pasteKeepChars,
          factsTokens: settings.compartments.factsTokens,
          id: `det-${String(chunk.fromSeq)}-${String(chunk.toSeq)}`,
        })
        deterministic.set(chunk.index, compartment)
        preparedChunks.push({
          index: chunk.index,
          spanIndex,
          fromSeq: chunk.fromSeq,
          toSeq: chunk.toSeq,
          seqs: [...chunk.seqs] as SessionSeq[],
          tokens: compartment.tokens,
          deterministic: { id: compartment.id, title: compartment.title, tokens: compartment.tokens },
        })
      }
    })
    runtime.deterministic = deterministic
    const payloadMeta: Omit<FoldPlanMeta, 'targetUnreachableReason'> = {
      fixedTokens: planMeta.fixedTokens,
      configuredTarget: planMeta.configuredTarget,
      targetReached: planMeta.targetReached,
      eligibleTurns: planMeta.eligibleTurns,
      reclaimTokens: planMeta.reclaimTokens,
      ...(planMeta.fixedFloor === undefined ? {} : { fixedFloor: planMeta.fixedFloor }),
    }
    const payload: ContextFoldPreparedEventData = {
      trigger: options.trigger ?? 'soft',
      window: effective.budget.window ?? effective.budget.hard,
      soft: effective.budget.soft,
      hard: effective.budget.hard,
      target: effective.budget.target,
      span: preparedSpanOf(session, span),
      spans: plannedSpans.map(plannedSpan => preparedSpanOf(session, plannedSpan)),
      chunks: preparedChunks,
      deterministic: true,
      attempt: runtime.machine.attempts,
      preparedAt: runtime.preparedAt,
      tail: effective.budget.tail,
      ...payloadMeta,
    }
    session.append('context/fold-prepared', { prepared: payload }, { ignorable: true })
    runtime.lastPayload = payload
    runtime.machine = foldReducer(runtime.machine, { type: 'prepared', payload, now: runtime.preparedAt })
    runtime.sessionId = session.id
    runtime.previousKeeperBlock = this.latestKeeperBlock(session)
    runtime.recentLedger = this.recentLedger(session)
    // Child sessions inherit the parent project but default to the
    // deterministic floor: their folds must not spend the root Keeper chain.
    const childUsesDeterministic = session.header.parentSession !== undefined
      && settings.subagents.keeper === 'deterministic'
    // `parameters.compaction.mode: mechanical` keeps every v2 fold on the
    // deterministic floor live, even when the Keeper seat is enabled.
    const mechanicalMode = readCompactionMode(this.ctx) === 'mechanical'
    runtime.keeperPending = settings.keeper.enabled && !childUsesDeterministic && !mechanicalMode
    if (runtime.holdTimer !== undefined) clearTimeout(runtime.holdTimer)
    runtime.holdTimer = undefined
    if (runtime.keeperPending) {
      // The turn-end wake waits for the Keeper to settle; this timer is the
      // hard stop that lands the deterministic floor if it never does.
      const holdMs = Math.max(0, settings.keeper.holdTimeoutSec) * 1_000
      runtime.holdTimer = setTimeout(() => {
        runtime.holdTimer = undefined
        try {
          this.maybeApply(agent)
        } catch (error: unknown) {
          this.ctx.logger?.debug(
            `context v2 fold: hold-timeout apply failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }, holdMs)
      runtime.holdTimer.unref?.()
    }
    runtime.preparing = (runtime.keeperPending
      ? this.runKeeper(session, runtime, chunks, settings, abort.signal)
      : Promise.resolve())
      .catch((error: unknown) => {
        process.stderr.write(`[context v2 keeper] preparation failed: ${error instanceof Error ? error.message : String(error)}\n`)
      })
      .finally(() => {
        runtime.preparing = undefined
        runtime.keeperPending = false
        if (runtime.holdTimer !== undefined) {
          clearTimeout(runtime.holdTimer)
          runtime.holdTimer = undefined
        }
        try {
          // A Keeper that finished after the deterministic floor landed still
          // upgrades that fold in place (or its knowledge is stored for
          // recall) instead of being discarded (W93).
          this.settleLateKeeper(session, runtime)
        } catch (error: unknown) {
          this.ctx.logger?.warn(
            `context v2 Keeper late upgrade failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      })
    if (options.awaitKeeper === true) await runtime.preparing
    return true
  }

  /** Keep one validated Keeper output per chunk, retrying once on invalid JSON. */
  private async runKeeper(
    session: Session,
    runtime: FoldRuntime,
    chunks: readonly FoldChunk[],
    settings: ContextSettings,
    signal: AbortSignal,
  ): Promise<void> {
    this.ctx.logger?.debug(`context v2 Keeper: start ${String(chunks.length)} chunk(s) chain=${settings.keeper.chain}`)
    if (readCompactionMode(this.ctx) === 'mechanical') return
    if (!settings.keeper.enabled) {
      runtime.machine = foldReducer(runtime.machine, {
        type: 'prepareFailed',
        reason: 'keeper disabled',
        now: this.now(),
      })
      return
    }
    const injectedRunner = this.keeperRunner
    const runner = injectedRunner ?? ((input, runSignal) => this.runKeeperViaLlm(input, runSignal, runtime))
    const firstLink = runtime.keeperRoute?.links[0]
    let firstFailure: { provider?: string; model?: string; reason: string } | undefined
    const concurrency = Math.max(1, Math.min(8, Math.floor(settings.keeper.concurrency)))
    let cursor = 0
    const runChunk = async (chunk: FoldChunk): Promise<void> => {
      if (signal.aborted) return
      const compartments = runtime.deterministic
      const compartment = compartments.get(chunk.index)
      if (compartment === undefined) return
      const facts = mergeRecorderFacts(chunk.turns.map(turn => collectRecorderFacts(turn.events ?? [])))
      const factsAppendix = renderRecorderFacts(facts, settings.compartments.factsTokens)
      const touchedLedger = runtime.recentLedger === undefined
        ? undefined
        : runtime.recentLedger
          .filter(entry => entry.seqs.some(seq => seq >= Number(chunk.fromSeq) && seq <= Number(chunk.toSeq)))
          .slice(-64)
      const prompt = buildKeeperPrompt({
        chunk,
        factsAppendix: factsAppendix.lines,
        ...(runtime.previousKeeperBlock === undefined ? {} : { previousKeeperBlock: runtime.previousKeeperBlock }),
        ...(touchedLedger === undefined ? {} : { touchedLedger }),
        lastCompartmentTitles: [...compartments.values()]
          .filter(other => other !== compartment)
          .slice(-2)
          .map(other => other.title),
      })
      runtime.keeperInFlight = firstLink === undefined
        ? undefined
        : { provider: firstLink.provider, model: firstLink.model }
      const runInput: KeeperRunInput = {
        chunk,
        prompt,
        settings,
        ...(runtime.sessionId === undefined ? {} : { sessionId: runtime.sessionId }),
        attempt: 0,
        appendix: compartment.body.appendix,
        factsAppendix: factsAppendix.lines,
      }
      const recordUsage = (outcome: KeeperChunkResult): void => {
        if (outcome.usage === undefined) return
        const provider = outcome.provider ?? firstLink?.provider
        const model = outcome.model ?? firstLink?.model
        try {
          session.append('llm/background-usage', {
            source: 'compaction-keeper',
            ...(provider === undefined ? {} : { provider }),
            ...(model === undefined ? {} : { model }),
            usage: outcome.usage,
            ref: `chunk-${String(chunk.index)}`,
          }, { ignorable: true })
        } catch { /* best-effort usage receipt */ }
      }
      if (readCompactionMode(this.ctx) === 'mechanical') return
      let result = await runner(runInput, signal)
      recordUsage(result)
      // Injected scripted runners keep their one external repair retry; the
      // shared runtime's validation-capable call already ran the local repair
      // itself, so a failed default run must not repeat it.
      if (injectedRunner !== undefined && !result.ok && result.errors !== undefined
        && result.errors.length > 0 && !signal.aborted) {
        result = await runner({ ...runInput, attempt: 1, repairErrors: result.errors }, signal)
        recordUsage(result)
      }
      if (result.ok) {
        runtime.keeper.set(chunk.index, {
          output: result.output,
          ...result.provider === undefined ? {} : { provider: result.provider },
          ...result.model === undefined ? {} : { model: result.model },
        })
      } else if (firstFailure === undefined) {
        firstFailure = {
          ...result.provider === undefined ? {} : { provider: result.provider },
          ...result.model === undefined ? {} : { model: result.model },
          reason: result.reason,
        }
      }
    }
    const worker = async (): Promise<void> => {
      for (;;) {
        if (signal.aborted) return
        const chunk = chunks[cursor]
        cursor += 1
        if (chunk === undefined) return
        await runChunk(chunk)
      }
    }
    const workers = Math.min(concurrency, chunks.length)
    if (workers > 0) {
      await Promise.all(Array.from({ length: workers }, () => worker()))
    }
    runtime.keeperInFlight = undefined
    if (signal.aborted) return
    // The deterministic floor became applyable in `prepare`; the Keeper only
    // upgrades individual chunks. A fully failed Keeper leaves the same
    // deterministic result, so record the cause for telemetry/card/status
    // (visible failure) while never blocking the fold.
    if (runtime.keeper.size === 0 && firstFailure !== undefined) {
      const firstLink = runtime.keeperRoute?.links[0]
      const provider = firstFailure.provider ?? firstLink?.provider
      const model = firstFailure.model ?? firstLink?.model
      runtime.keeperFailure = {
        ...(provider === undefined ? {} : { provider }),
        ...(model === undefined ? {} : { model }),
        reason: firstFailure.reason,
      }
      process.stderr.write(`[context v2 keeper] fell back to deterministic: ${firstFailure.reason}\n`)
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
    this.flushDeferredTelemetry(session)
    const budget = runtime.budget
    if (budget === undefined) return false
    const observation: ApplyObservation = {
      rootTurnEnded: !this.turnOpen(session),
      runningSubagents: this.runningSubagents(session),
      toolsInFlight: this.toolsInFlight(session),
      workingSetTokens: this.ctx.tokenMeter.measure(session).totalTokens,
      hard: budget.hard,
      now: this.now(),
      holdTimeoutSec: runtime.settings?.keeper.holdTimeoutSec ?? 600,
      keeperPending: runtime.keeperPending === true,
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
    trigger: ContextFoldPrepareTrigger,
    options: { toTarget?: boolean } = {},
  ): boolean {
    const session = agent.session
    const runtime = this.runtime(session)
    runtime.budget = budget
    runtime.settings = settings
    if (runtime.deterministic.size === 0 || runtime.lastPayload === undefined) {
      // Build the floor directly from the current surface, synchronously.
      const measurement = this.ctx.tokenMeter.measure(session)
      const turns = collectFoldTurns(session, this.foldPrices(session, measurement))
      const fixedTokens = this.fixedTokensOf(measurement, turns)
      const protectedTail = analyzeTail(turns, budget.tail).protectedTokens
      const effective = raiseBudgetForFixedLayers(
        budget, fixedTokens, settings.budget.minWorkingTokens, protectedTail,
      )
      // A forced recovery path below the effective soft never folds a healthy
      // surface away just because the fixed floor sits above the target.
      if (options.toTarget === true) {
        if (measurement.totalTokens <= effective.budget.target) return false
      } else if (measurement.totalTokens < effective.budget.soft) return false
      const planTail = effective.shrunkTailTokens > 0
        ? this.shrunkTailCap(turns, budget.tail, effective.protectedTailTokens)
        : effective.budget.tail
      const plan = planFold(turns, {
        target: Math.min(effective.budget.target, Math.max(1, effective.budget.soft)),
        tail: planTail,
        soft: effective.budget.soft,
        hard: effective.budget.hard,
        detReportChars: settings.compartments.detReportChars,
        pasteKeepChars: settings.compartments.pasteKeepChars,
        factsTokens: settings.compartments.factsTokens,
        tokenScale: measurement.tokenScale,
        overheadTokens: fixedTokens,
      })
      const plannedSpans = (plan.spans ?? (plan.span === undefined ? [] : [plan.span]))
        .flatMap(candidate => splitAtHardBarriers(session, candidate))
      const span = combineSpans(plannedSpans)
      if (span === undefined) return false
      runtime.planMeta = {
        ...this.metaForSpan(
          measurement.totalTokens,
          fixedTokens,
          budget.target,
          effective.budget.target,
          span,
          turns.filter(turn => turn.finished).length,
          settings,
          plan.span?.rawTokens,
          plan.projectedWorkingSet <= effective.budget.target,
          measurement.tokenScale,
        ),
        fixedFloor: this.floorBreakdown(session, measurement, turns),
      }
      if (options.toTarget === true && runtime.planMeta.reclaimTokens < Math.max(1, Math.round(
        effective.budget.soft * settings.budget.minFoldReclaimRatio,
      ))) return false
      runtime.skipBelowTokens = undefined
      runtime.skipAfterSeq = undefined
      runtime.lastDominance = undefined
      runtime.budget = effective.budget
      runtime.deterministic = new Map()
      runtime.keeper = new Map()
      let chunkIndex = 0
      for (const plannedSpan of plannedSpans) {
        for (const chunk of chunkSpan(plannedSpan, Math.max(1, Math.floor(budget.soft)))) {
          runtime.deterministic.set(chunkIndex, buildDeterministicCompartment(chunk.turns, {
            detReportChars: settings.compartments.detReportChars,
            pasteKeepChars: settings.compartments.pasteKeepChars,
            factsTokens: settings.compartments.factsTokens,
            id: `det-${String(chunk.fromSeq)}-${String(chunk.toSeq)}`,
          }))
          chunkIndex += 1
        }
      }
      this.storePrepared(
        session,
        runtime,
        span.seqs,
        span.fromTurn,
        span.toTurn,
        span.rawTokens,
        span.fromSeq,
        span.toSeq,
        trigger,
        plannedSpans,
      )
    }
    return this.applyNow(session, runtime, trigger, 'hard')
  }

  /** Validate and describe one span's positional replacement slice. */
  private prepareSpanApply(
    session: Session,
    span: ContextFoldPreparedSpan,
  ): { rangeStart: number; rangeEnd: number; shadowedSeqs: number[]; reAppend: SessionEvent[] } | undefined {
    // A surface replacement covers one seq range, so a live node whose seq
    // falls inside the span (an older compartment, a replayed runtime-context
    // block, a legacy checkpoint) is shadowed too even when it sits earlier in
    // surface order. Shadow it in lineage and re-append a copy after the
    // compartment so the live block never disappears from the surface.
    const spanSeqs = span.seqs.map(seq => Number(seq))
    const spanSet = new Set(spanSeqs)
    const rangeStart = Number(span.fromSeq)
    const rangeEnd = Number(span.toSeq)
    const surface = session.surface.nodes
    // The surface is not seq-ordered: a re-appended live node keeps its old
    // seq but sits at its new position. The replacement shadows the *index*
    // range between the two boundary seqs, so the interleaved set must be that
    // positional slice, not a numeric seq filter.
    const startIdx = surface.findIndex(seq => Number(seq) === rangeStart)
    const endIdx = surface.findIndex(seq => Number(seq) === rangeEnd)
    if (startIdx < 0 || endIdx < 0 || startIdx > endIdx) {
      return undefined
    }
    // Live nodes already present later in the surface need no re-append, and a
    // superseded injected block (runtime context, instructions, skill catalog,
    // recall hint, keeper snapshot) or a duplicated compartment must survive
    // only once: the newest positional instance wins (W92). Decide from the
    // tail backwards so a newer instance in the slice also supersedes an older
    // one, then re-append the kept survivors in their original order.
    const kindOf = (event: SessionEvent): string | undefined => event.type === 'user/message'
      ? (event.data.source.kind as string | undefined)
      : undefined
    const scopeKeyOf = (event: SessionEvent): string[] => {
      if (event.type !== 'user/message') return []
      const changes = (event.data.source as { changes?: readonly { scope?: string }[] }).changes
      if (!Array.isArray(changes)) return []
      return changes
        .map(change => change.scope)
        .filter((scope): scope is string => typeof scope === 'string' && scope.length > 0)
    }
    const presentKeys = new Set<string>()
    const seenKinds = new Set<string>()
    const seenScopes = new Set<string>()
    for (const seq of surface.slice(endIdx + 1)) {
      const event = session.eventAt(seq)
      if (event === undefined) continue
      presentKeys.add(surfaceNodeKey(event))
      const kind = kindOf(event)
      if (kind !== undefined && SUPERSEDED_CONTEXT_KINDS.has(kind)) {
        if (kind === 'agent-instructions') {
          for (const scope of scopeKeyOf(event)) seenScopes.add(scope)
        } else {
          seenKinds.add(kind)
        }
      }
    }
    const keep = new Map<number, SessionEvent>()
    for (let index = endIdx; index >= startIdx; index -= 1) {
      const seq = surface[index]
      if (seq === undefined) continue
      const value = Number(seq)
      if (spanSet.has(value)) continue
      const event = session.eventAt(seq)
      if (event === undefined) continue
      if (event.type !== 'user/message' && event.type !== 'developer/message' && event.type !== 'system/message') {
        // No safe re-emit path for this surface type: leave the surface alone
        // and let the next pre-step re-plan instead of shadowing it.
        return undefined
      }
      // `developer/message` and `system/message` are step-owned: the V4
      // relationships gate requires their turn/step to match the *open* step,
      // which a re-append at a fold boundary can never satisfy. Re-appending
      // one makes the whole log unloadable (W55). Only a free-standing
      // `user/message` may be re-emitted; the compartment still shadows the
      // developer/system content in lineage.
      if (event.type !== 'user/message') continue
      const kind = event.data.source.kind as string | undefined
      const derived = kind !== undefined && DERIVED_HISTORY_KINDS.has(kind)
      const superseded = kind !== undefined && SUPERSEDED_CONTEXT_KINDS.has(kind)
      // One-off notices are history, not live context: re-appending them on
      // every fold replays days-old notices into the surface (W122).
      if (isIgnorableNoticeEvent(event)) continue
      // The legacy checkpoint keeps its verbatim re-append path when it was
      // appended between turns (never attached to a turn).
      if (kind === 'compact-checkpoint') {
        const key = surfaceNodeKey(event)
        if (presentKeys.has(key)) continue
        presentKeys.add(key)
        keep.set(value, event)
        continue
      }
      // Derived history (digests, compartments) is foldable context that the
      // new compartment already replaces; re-appending old digests made them
      // multiply on every fold (W122).
      if (derived) continue
      if (superseded) {
        if (kind === 'agent-instructions') {
          const scopes = scopeKeyOf(event)
          if (scopes.length > 0) {
            if (scopes.every(scope => seenScopes.has(scope))) continue
            for (const scope of scopes) seenScopes.add(scope)
            keep.set(value, event)
            continue
          }
        }
        if (seenKinds.has(kind)) continue
        seenKinds.add(kind)
        keep.set(value, event)
        continue
      }
      const key = surfaceNodeKey(event)
      if (presentKeys.has(key)) continue
      presentKeys.add(key)
      keep.set(value, event)
    }
    const reAppend: SessionEvent[] = []
    for (let index = startIdx; index <= endIdx; index += 1) {
      const seq = surface[index]
      if (seq === undefined) continue
      const event = keep.get(Number(seq))
      if (event !== undefined) reAppend.push(event)
    }
    // The validated V4 span is the live *positional* surface slice between the
    // two boundary seqs, not a numeric seq range: pruner/checkpoint replacements
    // and re-appended interleaved nodes can leave the surface out of seq order.
    // Emitting a numerically sorted set makes the loader recompute a different
    // order and reject the whole log (W55). Derive the payload from the slice
    // the relationships validator recomputes, then self-check before appending.
    const shadowedSeqs = surface.slice(startIdx, endIdx + 1).map(seq => Number(seq))
    if (!foldSpanMatchesSurface(surface, rangeStart, rangeEnd, shadowedSeqs)) {
      return undefined
    }
    return { rangeStart, rangeEnd, shadowedSeqs, reAppend }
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
    // Validate the prepared span against the live surface before deriving the
    // replacement range: a stale span that is rebuilt inline supplies a new
    // range, and the shadow lineage/re-appends must be computed from the
    // payload that is actually applied.
    let currentPayload = payload
    const current = session.surface.nodes.filter((seq) => {
      const event = session.eventAt(seq)
      return event !== undefined && payload.span.seqs.includes(seq)
    })
    const stale = checkSpanStale(
      payload,
      current,
      undefined,
      payload.span.digest === undefined ? undefined : spanSurfaceDigest(session, payload.span.seqs),
    )
    if (stale.stale) {
      const measuredNow = this.ctx.tokenMeter.measure(session).totalTokens
      const pressureTrigger = trigger === 'hard' || trigger === 'modelSwitch'
        || trigger === 'overflow' || trigger === 'manual'
      if (measuredNow < payload.soft && !pressureTrigger) {
        // No pressure crossing exists to justify a fresh plan below soft.
        runtime.machine = foldReducer(runtime.machine, { type: 'reset' })
        runtime.lastPayload = undefined
        runtime.deterministic = new Map()
        runtime.keeper = new Map()
        runtime.preparedAt = undefined
        return false
      }
      // Re-prepare once inline (deterministic, no LLM); if the rebuilt span is
      // still stale or empty, discard and let the caller fall back. The
      // rebuilt payload keeps the original planning trigger, never an apply
      // reason such as holdTimeout.
      const rebuiltTrigger: ContextFoldPrepareTrigger = currentPayload.trigger === 'holdTimeout'
        ? 'soft'
        : currentPayload.trigger
      const rebuilt = runtime.machine.attempts < 1
        ? this.rebuildDeterministic(session, runtime, rebuiltTrigger)
        : undefined
      if (rebuilt === undefined) {
        runtime.machine = foldReducer(runtime.machine, { type: 'reset' })
        runtime.lastPayload = undefined
        runtime.deterministic = new Map()
        runtime.keeper = new Map()
        return false
      }
      currentPayload = rebuilt
    }


    const spans = payloadSpans(currentPayload)
    const spanInfos: {
      span: ContextFoldPreparedSpan
      info: { rangeStart: number; rangeEnd: number; shadowedSeqs: number[]; reAppend: SessionEvent[] }
    }[] = []
    for (const span of spans) {
      const info = this.prepareSpanApply(session, span)
      if (info === undefined) {
        runtime.machine = foldReducer(runtime.machine, { type: 'reset' })
        runtime.lastPayload = undefined
        runtime.deterministic = new Map()
        runtime.keeper = new Map()
        return false
      }
      spanInfos.push({ span, info })
    }
    const shadowedSeqs = spanInfos.flatMap(entry => entry.info.shadowedSeqs)
    assertNoActiveCompaction(session, 'context v2 fold')
    const startedAt = this.now()
    const settings = runtime.settings
    if (settings === undefined) return false
    const beforeMeasure = this.ctx.tokenMeter.measure(session)
    const measuredBefore = beforeMeasure.totalTokens
    const keeperPendingAtApply = runtime.keeperPending === true
    const holdTimeoutSec = runtime.settings?.keeper.holdTimeoutSec ?? 600
    const inFlight = runtime.keeperInFlight ?? runtime.keeperRoute?.links[0]
    const keeperFailure = keeperPendingAtApply
      ? {
        ...(inFlight?.provider === undefined ? {} : { provider: inFlight.provider }),
        ...(inFlight?.model === undefined ? {} : { model: inFlight.model }),
        reason: `Keeper did not finish within ${String(holdTimeoutSec)}s`,
      }
      : runtime.keeperFailure
    const compartments: DeterministicCompartment[] = []
    const rows = new Map<number, CompartmentRecord>()
    const keeperByIndex = runtime.keeper
    const epoch = (runtime.epoch ?? 0) + 1
    runtime.epoch = epoch
    const openTurn = this.openTurn(session)
    const compactionId = brandString<CompactionId>(randomUUID())
    const turn = openTurn ?? null
    const firstKeeper = orderedKeeperValues(runtime.keeper, currentPayload)[0]
    interface GroupPlan {
      spanIndex: number
      span: ContextFoldPreparedSpan
      info: { rangeStart: number; rangeEnd: number; shadowedSeqs: number[]; reAppend: SessionEvent[] }
      compartments: { compartment: DeterministicCompartment; chunk: ContextFoldPreparedChunk }[]
      rows: {
        chunkIndex: number
        deterministic: DeterministicCompartment
        body: string
        keeperOut: KeeperOutput | undefined
        provider: string | undefined
        model: string | undefined
      }[]
      keeperCount: number
      tierLabel: string
      text: string
    }
    const groupPlans: GroupPlan[] = []
    let keeperCount = 0
    let allKeeperCount = 0
    spanInfos.forEach(({ span, info }, spanIndex) => {
      const chunks = groupChunks(currentPayload.chunks, spanIndex)
      const groupCompartments: { compartment: DeterministicCompartment; chunk: ContextFoldPreparedChunk }[] = []
      const groupRows: GroupPlan['rows'] = []
      let groupKeeperCount = 0
      for (const chunk of chunks) {
        const deterministic = runtime.deterministic.get(chunk.index)
        if (deterministic === undefined) continue
        const keeper = keeperByIndex.get(chunk.index)
        compartments.push(deterministic)
        allKeeperCount += 1
        const keeperPresent = keeper !== undefined || chunk.keeper !== undefined
        if (keeperPresent) { keeperCount += 1; groupKeeperCount += 1 }
        groupCompartments.push({ compartment: deterministic, chunk })
        groupRows.push({
          chunkIndex: chunk.index,
          deterministic,
          body: compartmentText(deterministic, keeper?.output ?? chunk.keeper),
          keeperOut: keeper?.output ?? chunk.keeper,
          provider: keeper?.provider,
          model: keeper?.model,
        })
      }
      if (groupCompartments.length === 0) return
      const groupTier = groupKeeperCount === groupCompartments.length
        ? 'Keeper'
        : groupKeeperCount === 0 ? 'deterministic' : 'mixed'
      const header = `Folded turns ${String(span.fromTurn)}–${String(span.toTurn)} `
        + `into ${String(groupCompartments.length)} compartment(s) (${groupTier}, `
        + `${((this.now() - startedAt) / 1000).toFixed(1)}s) · expand`
      const text = [
        header,
        ...groupCompartments.map(({ compartment, chunk }) => {
          const keeper = runtime.keeper.get(chunk.index)
          return compartmentText(compartment, keeper?.output ?? chunk.keeper)
        }),
      ].join('\n\n')
      groupPlans.push({
        spanIndex, span, info, compartments: groupCompartments, rows: groupRows,
        keeperCount: groupKeeperCount, tierLabel: groupTier, text,
      })
    })
    if (compartments.length === 0) return false
    const tierLabel = allKeeperCount > 0 && keeperCount === allKeeperCount
      ? 'Keeper'
      : keeperCount === 0 ? 'deterministic' : 'mixed'
    // All checks that can refuse the fold run before the first append so a
    // refused fold never leaves orphan rows or a half-open transaction (W137).
    const surfaceNow = session.surface.nodes
    const firstGroup = groupPlans[0]
    const lastGroup = groupPlans[groupPlans.length - 1]
    if (firstGroup === undefined || lastGroup === undefined) return false
    const summaryStartPos = surfaceNow.findIndex(seq => Number(seq) === firstGroup.info.rangeStart)
    const summaryEndPos = surfaceNow.findIndex(seq => Number(seq) === lastGroup.info.rangeEnd)
    const firstSummaryPrune = firstGroup.info.shadowedSeqs[0]
    const firstSummaryEnd = firstGroup.info.shadowedSeqs[firstGroup.info.shadowedSeqs.length - 1]
    if (summaryStartPos < 0 || summaryEndPos < summaryStartPos
      || firstSummaryPrune === undefined || firstSummaryEnd === undefined) {
      runtime.machine = foldReducer(runtime.machine, { type: 'reset' })
      runtime.lastPayload = undefined
      runtime.deterministic = new Map()
      runtime.keeper = new Map()
      return false
    }
    const summaryShadowedSeqs = firstGroup.info.shadowedSeqs
    if (!foldSpanMatchesSurface(
      session.surface.nodes, firstGroup.info.rangeStart, firstGroup.info.rangeEnd, summaryShadowedSeqs,
    )) {
      runtime.machine = foldReducer(runtime.machine, { type: 'reset' })
      runtime.lastPayload = undefined
      runtime.deterministic = new Map()
      runtime.keeper = new Map()
      return false
    }
    for (const group of groupPlans.slice(1)) {
      if (!foldSpanMatchesSurface(
        session.surface.nodes, group.info.rangeStart, group.info.rangeEnd, group.info.shadowedSeqs,
      )) {
        runtime.machine = foldReducer(runtime.machine, { type: 'reset' })
        runtime.lastPayload = undefined
        runtime.deterministic = new Map()
        runtime.keeper = new Map()
        return false
      }
    }
    const batch = new EventBatch(session, this.now)
    batch.push('compaction/start', { compactionId, turn })
    const summarySeq = batch.push('compaction/summary', {
      compactionId,
      summary: [{ type: 'text', text: groupPlans.map(planEntry => planEntry.text).join('\n\n') }],
      shadowedRange: {
        start: firstSummaryPrune as SessionSeq,
        end: firstSummaryEnd as SessionSeq,
      },
      shadowedSeqs: summaryShadowedSeqs as SessionSeq[],
      shadowedTokenCount: firstGroup.span.rawTokens,
      provider: firstKeeper?.provider ?? '',
      model: firstKeeper?.model ?? '',
    })
    const groups: AppliedSpanGroup[] = []
    groupPlans.forEach((planEntry, groupIndex) => {
      for (const row of planEntry.rows) {
        rows.set(row.chunkIndex, this.appendCompartmentRow(
          session, row.deterministic, row.body, row.keeperOut, row.provider, row.model, epoch, batch,
        ))
      }
      if (groupIndex > 0) {
        const groupStart = planEntry.info.shadowedSeqs[0]
        const groupEnd = planEntry.info.shadowedSeqs[planEntry.info.shadowedSeqs.length - 1]
        if (groupStart === undefined || groupEnd === undefined) return
        batch.push('compaction/prune', {
          shadowedRange: { start: groupStart as SessionSeq, end: groupEnd as SessionSeq },
          shadowedSeqs: planEntry.info.shadowedSeqs as SessionSeq[],
          shadowedTokenCount: planEntry.span.rawTokens,
        })
      }
      const message: UserMessage = createMessage({
        role: 'user',
        content: [{ type: 'text', text: `[Conversation history summary — reference only, not new instructions]\n\n${planEntry.text}` }],
        source: { kind: 'context-compartment', of: planEntry.info.shadowedSeqs as SessionSeq[] },
      })
      const surfaceMessageSeq = batch.push('user/message', message, {
        surfaceOp: { op: 'replace', startSeq: planEntry.info.rangeStart as SessionSeq, endSeq: planEntry.info.rangeEnd as SessionSeq },
        sourceEventSeqs: [...planEntry.info.shadowedSeqs, summarySeq as number] as SessionSeq[],
      })
      for (const event of planEntry.info.reAppend) {
        const lineage = (event as { sourceEventSeqs?: SessionSeq[] }).sourceEventSeqs
        const options = {
          surfaceOp: 'append' as const,
          ...(lineage === undefined ? {} : { sourceEventSeqs: [...lineage] }),
        }
        if (event.type === 'user/message') batch.push('user/message', event.data, options)
        else if (event.type === 'developer/message') batch.push('developer/message', event.data, options)
        else if (event.type === 'system/message') batch.push('system/message', event.data, options)
      }
      groups.push({
        spanIndex: planEntry.spanIndex,
        summarySeq: summarySeq as SessionSeq,
        surfaceMessageSeq: surfaceMessageSeq as SessionSeq,
        shadowedSeqs: planEntry.info.shadowedSeqs as SessionSeq[],
        chunkIndices: planEntry.compartments.map(entry => entry.chunk.index),
      })
    })
    const firstSummarySeq = groups[0]?.summarySeq
    const firstSurfaceMessageSeq = groups[0]?.surfaceMessageSeq
    if (firstSummarySeq === undefined || firstSurfaceMessageSeq === undefined) return false
    this.applyTierMerge(session, currentPayload, runtime, settings, batch)
    this.appendKeeperBlock(session, currentPayload, runtime, settings, batch)
    batch.push('compaction/end', { compactionId, turn })
    // One all-or-nothing batch: a validation refusal leaves the log untouched.
    try {
      batch.commit()
    } catch (error: unknown) {
      // The same plan would be refused again on every step: drop it, and let a
      // soft fold retry only after the surface has grown by a useful amount.
      runtime.epoch = epoch - 1
      this.discard(session)
      runtime.skipBelowTokens = measuredBefore + Math.max(1, Math.round(
        budget.soft * settings.budget.minFoldReclaimRatio,
      ))
      throw error
    }
    const afterMeasure = this.ctx.tokenMeter.measure(session)
    const after = afterMeasure.totalTokens
    // Planned after-fold total in the same raw unit as `totalTokensBefore` and
    // `totalTokensAfter`; never re-scaled by a provider ratio (W137).
    const projectedTokensAfter = runtime.planMeta === undefined
      ? after
      : Math.max(0, measuredBefore - runtime.planMeta.reclaimTokens)
    const keeperStatus: 'finished' | 'failed' | 'skipped' | 'timed-out' = keeperPendingAtApply
      ? 'timed-out'
      : keeperCount > 0 ? 'finished' : keeperFailure !== undefined ? 'failed' : 'skipped'
    const keeperFailureTelemetry = keeperFailure === undefined ? {} : {
      ...(keeperFailure.provider === undefined ? {} : { requestedProvider: keeperFailure.provider }),
      ...(keeperFailure.model === undefined ? {} : { requestedModel: keeperFailure.model }),
      keeperFailure: {
        ...(keeperFailure.provider === undefined ? {} : { provider: keeperFailure.provider }),
        ...(keeperFailure.model === undefined ? {} : { model: keeperFailure.model }),
        reason: keeperFailure.reason,
      },
    }
    try {
      const telemetrySeq = session.append('compaction/telemetry', {
        compactionId,
        phase: 'end',
        trigger: telemetryTrigger(trigger),
        totalTokensBefore: measuredBefore,
        totalTokensAfter: after,
        projectedTokensAfter,
        contextWindow: budget.window ?? budget.hard,
        thresholdTokens: budget.soft,
        retainTokens: budget.target,
        durationMs: Math.max(0, this.now() - startedAt),
        foldTier: tierLabel,
        keeperStatus,
        ...runtime.planMeta === undefined ? {} : {
          fixedTokens: runtime.planMeta.fixedTokens,
          configuredTargetTokens: runtime.planMeta.configuredTarget,
          targetReached: after <= budget.target,
          ...(after <= budget.target ? {} : {
            targetUnreachableReason: runtime.planMeta.targetUnreachableReason ?? 'history',
          }),
          eligibleTurns: runtime.planMeta.eligibleTurns,
          reclaimTokens: Math.max(0, measuredBefore - after),
          ...runtime.planMeta.fixedFloor === undefined ? {} : { fixedFloor: runtime.planMeta.fixedFloor },
        },
        ...routeTelemetryFacts(orderedKeeperValues(runtime.keeper, currentPayload)),
        ...keeperFailureTelemetry,
        ...runtime.keeperRoute === undefined ? {} : {
          keeperRoute: {
            source: runtime.keeperRoute.source,
            ...(runtime.keeperRoute.chain === undefined ? {} : { chain: runtime.keeperRoute.chain }),
            ...(runtime.keeperRoute.links[0] === undefined ? {} : {
              provider: runtime.keeperRoute.links[0].provider,
              model: runtime.keeperRoute.links[0].model,
            }),
          },
        },
      }, { ignorable: true }).seq
      runtime.pendingTelemetry = {
        compactionId,
        trigger: telemetryTrigger(trigger),
        afterSeq: telemetrySeq as number,
      }
    } catch {
      // Telemetry is best-effort.
    }
    runtime.foldedThrough = currentPayload.span.toSeq
    runtime.lastFoldTurn = this.appliedTurn(session)
    runtime.machine = foldReducer(runtime.machine, { type: 'apply', now: this.now() })
    runtime.machine = foldReducer(runtime.machine, { type: 'applied' })
    runtime.machine = foldReducer(runtime.machine, { type: 'reset' })
    if (runtime.holdTimer !== undefined) {
      clearTimeout(runtime.holdTimer)
      runtime.holdTimer = undefined
    }
    if (keeperPendingAtApply) {
      // The deterministic floor landed while the Keeper is still working: keep
      // the Keeper running and remember what was applied so its late result can
      // replace this fold in place (one cache break) or be stored for recall.
      runtime.applied = {
        compactionId,
        payload: currentPayload,
        deterministic: new Map(runtime.deterministic),
        shadowedSeqs: shadowedSeqs as SessionSeq[],
        summarySeq: firstSummarySeq,
        surfaceMessageSeq: firstSurfaceMessageSeq,
        groups,
        epoch,
        appliedAt: this.now(),
        rows,
      }
      const line = `context v2 Keeper did not finish within ${String(holdTimeoutSec)}s `
        + `(${inFlight?.provider ?? 'unknown'}/${inFlight?.model ?? 'unknown'}); deterministic fold applied, Keeper continues for a late upgrade`
      try { this.ctx.logger?.info(line) } catch { /* logger is optional */ }
      process.stderr.write(`[context v2 keeper] ${line}\n`)
    } else {
      // The fold landed with the Keeper settled: stop any leftover work.
      runtime.abort?.abort()
      runtime.keeperPending = false
      runtime.deterministic = new Map()
      runtime.keeper = new Map()
      runtime.applied = undefined
    }
    runtime.lastPayload = undefined
    runtime.budget = undefined
    runtime.preparedAt = undefined
    runtime.skipBelowTokens = undefined
    runtime.skipAfterSeq = undefined
    this.ctx.logger?.info(
      `context v2 fold (${reason}, ${trigger}): ${String(compartments.length)} compartment(s) from seqs `
      + `${String(payload.span.fromSeq)}-${String(payload.span.toSeq)}, ${String(payload.span.rawTokens)} tokens`,
    )
    return true
  }

  /**
   * M5 live tier merge: when the L2 compartment block exceeds its budget,
   * merge the oldest adjacent eligible pair with the deterministic planner and
   * replace the two surface messages in the same fold transaction. One pair per
   * fold keeps the surface transaction small; the next fold merges further.
   */
  private applyTierMerge(
    session: Session,
    payload: ContextFoldPreparedEventData,
    runtime: FoldRuntime,
    settings: ContextSettings,
    batch?: EventBatch,
  ): void {
    const targetBatch = batch ?? new EventBatch(session, this.now)
    const budget = Math.max(1, Math.round(payload.soft * settings.compartments.budgetRatio))
    const nodes = targetBatch.surfaceNodes()
    const compartments = surfaceCompartmentsOf(nodes, seq => targetBatch.eventAt(seq))
    if (compartments.length < 2) return
    const total = compartments.reduce((sum, compartment) => sum + compartment.tokens, 0)
    if (total <= budget) return
    const plan = planTierMerge({
      compartments,
      compartmentBudget: budget,
      tierMinAgeEpochs: settings.compartments.tierMinAgeEpochs,
      tierMaxDepth: settings.compartments.tierMaxDepth,
      pasteKeepChars: settings.compartments.pasteKeepChars,
      currentEpoch: compartments.length,
    })
    const merge = plan.merges[0]
    if (merge === undefined) return
    const first = compartments.find(compartment => compartment.id === merge.mergedFrom[0])
    const second = compartments.find(compartment => compartment.id === merge.mergedFrom[1])
    if (first === undefined || second === undefined) return
    const surface = nodes.map(seq => Number(seq))
    const firstIndex = surface.indexOf(Number(first.seq))
    const secondIndex = surface.indexOf(Number(second.seq))
    if (firstIndex < 0 || secondIndex < 0) return
    const lo = Math.min(firstIndex, secondIndex)
    const hi = Math.max(firstIndex, secondIndex)
    const start = surface[lo]
    const end = surface[hi]
    if (start === undefined || end === undefined) return
    // The replacement range must be the positional surface slice the loader
    // recomputes. Numeric filtering is wrong once a pruner/checkpoint
    // replacement or a re-appended node puts the surface out of seq order: it
    // can drop a positionally-interleaved node from `sourceEventSeqs`, which the
    // V4 relationships validator rejects (W55).
    const range = surface.slice(lo, hi + 1)
    const target = new Set([Number(first.seq), Number(second.seq)])
    const interleaved: SessionEvent[] = []
    for (const seq of range) {
      if (target.has(seq)) continue
      const event = targetBatch.eventAt(seq as SessionSeq)
      if (event === undefined) continue
      if (event.type === 'user/message'
        && (event.data.source as { kind?: string }).kind === 'context-compartment') return
      if (event.type !== 'user/message' && event.type !== 'developer/message' && event.type !== 'system/message') return
      interleaved.push(event)
    }
    const presentLater = new Set<string>()
    for (const seq of surface.slice(hi + 1)) {
      const event = targetBatch.eventAt(seq as SessionSeq)
      if (event !== undefined) presentLater.add(surfaceNodeKey(event))
    }
    const reAppend: SessionEvent[] = []
    for (const event of interleaved) {
      // Step-owned types cannot be re-emitted outside their owning turn/step;
      // the merge compartment already shadows them in lineage (W55).
      if (event.type !== 'user/message') continue
      const key = surfaceNodeKey(event)
      if (presentLater.has(key)) continue
      presentLater.add(key)
      reAppend.push(event)
    }
    const text = renderMergedCompartment(merge)
    const message: UserMessage = createMessage({
      role: 'user',
      content: [{ type: 'text', text: `[Conversation history summary — reference only, not new instructions]\n\n${text}` }],
      source: { kind: 'context-compartment', of: [...first.of, ...second.of].sort((a, b) => a - b) },
    })
    targetBatch.push('user/message', message, {
      surfaceOp: { op: 'replace', startSeq: start as SessionSeq, endSeq: end as SessionSeq },
      sourceEventSeqs: range.map(seq => seq as SessionSeq),
    })
    for (const event of reAppend) {
      if (event.type !== 'user/message') continue
      // Preserve the re-appended node's durable lineage. A legacy checkpoint
      // carries `sourceEventSeqs` naming the span it shadows; dropping it on
      // re-append would make those original seqs unreachable from the surface.
      const lineage = (event as { sourceEventSeqs?: SessionSeq[] }).sourceEventSeqs
      const options = {
        surfaceOp: 'append' as const,
        ...(lineage === undefined ? {} : { sourceEventSeqs: [...lineage] }),
      }
      targetBatch.push('user/message', event.data, options)
    }
    const record: CompartmentRecord = {
      id: merge.id,
      projectId: `session-${String(session.id)}`,
      sessionId: String(session.id),
      seqFrom: merge.seqFrom as SessionSeq,
      seqTo: merge.seqTo as SessionSeq,
      createdAt: new Date(this.now()).toISOString(),
      epoch: runtime.epoch ?? 1,
      tier: merge.titleOnly ? 'tier-stub' : 'tier-merged',
      deterministic: true,
      title: merge.title,
      body: text,
    }
    targetBatch.push('context/compartment', { compartment: record }, { ignorable: true })
    if (batch === undefined) targetBatch.commit()
  }

  /** Whether a compartment row with this id was already appended to the log. */
  private compartmentRowExists(session: Session, id: string): boolean {
    for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
      const event = session.eventAt(seq as SessionSeq)
      if (event?.type === 'context/compartment' && event.data.compartment.id === id) return true
    }
    return false
  }

  private appendCompartmentRow(
    session: Session,
    compartment: DeterministicCompartment,
    body: string,
    keeper: KeeperOutput | undefined,
    provider: string | undefined,
    model: string | undefined,
    epoch: number,
    batch: EventBatch,
  ): CompartmentRecord {
    const record: CompartmentRecord = {
      id: `${keeper === undefined ? 'det' : 'keeper'}-${String(compartment.seqFrom)}-${String(compartment.seqTo)}`,
      projectId: `session-${String(session.id)}`,
      sessionId: String(session.id),
      seqFrom: compartment.seqFrom,
      seqTo: compartment.seqTo,
      createdAt: new Date(this.now()).toISOString(),
      epoch,
      tier: keeper === undefined ? 'deterministic' : 'keeper',
      deterministic: keeper === undefined,
      title: keeper?.title ?? compartment.title,
      body,
      ...provider === undefined ? {} : { sourceRoute: `${provider}/${model ?? ''}` },
    }
    batch.push('context/compartment', { compartment: record }, { ignorable: true })
    if (keeper === undefined) return record
    for (const entry of ledgerEntriesOf(session, keeper, compartment)) {
      batch.push('context/ledger', { entry }, { ignorable: true })
    }
    return record
  }

  private appendKeeperBlock(
    session: Session,
    payload: ContextFoldPreparedEventData,
    runtime: FoldRuntime,
    settings: ContextSettings,
    batch: EventBatch,
  ): void {
    const ledger = this.recentLedger(session, batch)
    const latest = orderedKeeperValues(runtime.keeper, payload).at(-1)?.output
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
    batch.push('context/keeper-block', { version }, { ignorable: true })
  }

  /**
   * A Keeper that settles after its deterministic floor landed either upgrades
   * that fold in place (still the latest, no newer fold covered it) or stores
   * its compartments and Keeper block for recall and the next fold (W93).
   */
  private settleLateKeeper(session: Session, runtime: FoldRuntime): void {
    const applied = runtime.applied
    if (applied === undefined) return
    if (this.runs.get(session) !== runtime) return
    if (readCompactionMode(this.ctx) === 'mechanical') {
      runtime.applied = undefined
      runtime.keeper = new Map()
      runtime.deterministic = new Map()
      return
    }
    runtime.applied = undefined
    const keepers = orderedKeeperValues(runtime.keeper, applied.payload)
    if (keepers.length === 0) {
      runtime.keeper = new Map()
      runtime.deterministic = new Map()
      return
    }
    const stillLatest = this.foldStillLatest(session, applied)
    if (stillLatest) {
      this.applyLateUpgrade(session, runtime, applied, keepers)
    } else {
      this.storeLateKeeperKnowledge(session, runtime, applied, keepers)
    }
    runtime.keeper = new Map()
    runtime.deterministic = new Map()
    if (runtime.machine.state === 'ready' || runtime.machine.state === 'deterministic-ready') {
      runtime.machine = initialFoldState()
      runtime.preparedAt = undefined
      runtime.lastPayload = undefined
    }
  }

  /** Whether the deterministic fold is still the latest on the surface. */
  private foldStillLatest(session: Session, applied: AppliedFold): boolean {
    if (applied.groups.length > 0) {
      if (!applied.groups.every(group => session.surface.nodes.includes(group.surfaceMessageSeq))) return false
    } else if (!session.surface.nodes.includes(applied.surfaceMessageSeq)) return false
    for (let seq = Number(applied.summarySeq) + 1; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq as SessionSeq)
      if (event?.type === 'compaction/summary' && event.data.compactionId !== applied.compactionId) {
        return false
      }
    }
    // A later tier-merge may have replaced the compartment even without a new
    // compaction/summary event (it runs inside the same fold transaction only,
    // but a stale surface check costs nothing).
    return session.surface.nodes.some((seq) => {
      const event = session.eventAt(seq)
      if (event?.type !== 'user/message') return false
      return (event.data.source as { kind?: string }).kind === 'context-compartment'
        && Number(seq) === Number(applied.surfaceMessageSeq)
    })
  }

  /** Late Keeper finished after a newer fold: keep its knowledge searchable. */
  private storeLateKeeperKnowledge(
    session: Session,
    runtime: FoldRuntime,
    applied: AppliedFold,
    keepers: readonly { output: KeeperOutput; provider?: string; model?: string }[],
  ): void {
    const settings = runtime.settings
    if (settings === undefined) return
    const keeperByIndex = new Map<number, { output: KeeperOutput; provider?: string; model?: string }>()
    for (const chunk of applied.payload.chunks) {
      const keeper = runtime.keeper.get(chunk.index)
      if (keeper !== undefined) keeperByIndex.set(chunk.index, keeper)
    }
    const epoch = applied.epoch + 1
    const pending: {
      deterministic: DeterministicCompartment
      keeper: { output: KeeperOutput; provider?: string; model?: string }
      body: string
      oldRow?: CompartmentRecord
      newId: string
    }[] = []
    for (const chunk of applied.payload.chunks) {
      const deterministic = applied.deterministic.get(chunk.index)
      const keeper = keeperByIndex.get(chunk.index)
      if (deterministic === undefined || keeper === undefined) continue
      const newId = `keeper-${String(deterministic.seqFrom)}-${String(deterministic.seqTo)}`
      if (this.compartmentRowExists(session, newId)) continue
      const oldRow = applied.rows.get(chunk.index)
      pending.push({
        deterministic,
        keeper,
        body: compartmentText(deterministic, keeper.output),
        newId,
        ...(oldRow === undefined || oldRow.id === newId ? {} : { oldRow }),
      })
    }
    if (pending.length > 0) {
      const batch = new EventBatch(session, this.now)
      for (const entry of pending) {
        if (entry.oldRow !== undefined) {
          batch.push('context/compartment', {
            compartment: { ...entry.oldRow, supersededBy: entry.newId },
          }, { ignorable: true })
        }
        this.appendCompartmentRow(
          session, entry.deterministic, entry.body, entry.keeper.output,
          entry.keeper.provider, entry.keeper.model, epoch, batch,
        )
      }
      batch.commit()
    }
    this.appendLateTelemetry(session, runtime, applied, keepers)
    const line = 'context v2 Keeper finished late after a newer fold; stored '
      + `${String(keepers.length)} Keeper compartment(s) for recall`
    try { this.ctx.logger?.info(line) } catch { /* logger is optional */ }
    process.stderr.write(`[context v2 keeper] ${line}\n`)
  }

  /** Late Keeper finished on the still-latest fold: replace it in place. */
  private applyLateUpgrade(
    session: Session,
    runtime: FoldRuntime,
    applied: AppliedFold,
    keepers: readonly { output: KeeperOutput; provider?: string; model?: string }[],
  ): void {
    const settings = runtime.settings
    if (settings === undefined) return
    if (applied.groups.length > 0
      ? !applied.groups.every(group => session.surface.nodes.includes(group.surfaceMessageSeq))
      : !session.surface.nodes.includes(applied.surfaceMessageSeq)) {
      this.storeLateKeeperKnowledge(session, runtime, applied, keepers)
      return
    }
    assertNoActiveCompaction(session, 'context v2 late upgrade')
    const startedAt = this.now()
    const keeperByIndex = new Map<number, { output: KeeperOutput; provider?: string; model?: string }>()
    for (const chunk of applied.payload.chunks) {
      const keeper = runtime.keeper.get(chunk.index)
      if (keeper !== undefined) keeperByIndex.set(chunk.index, keeper)
    }
    const epoch = applied.epoch + 1
    const groups = applied.groups.length > 0
      ? applied.groups
      : [{
        spanIndex: 0,
        summarySeq: applied.summarySeq,
        surfaceMessageSeq: applied.surfaceMessageSeq,
        shadowedSeqs: applied.shadowedSeqs,
        chunkIndices: applied.payload.chunks.map(chunk => chunk.index),
      }]
    const spanList = payloadSpans(applied.payload)
    const pendingRows = new Map<number, { oldRow: CompartmentRecord; newId: string }>()
    const newRows = new Map<number, {
      deterministic: DeterministicCompartment
      body: string
      keeperOut: KeeperOutput | undefined
      provider: string | undefined
      model: string | undefined
    }>()
    const groupsReady = groups.map((group) => {
      const compartments: DeterministicCompartment[] = []
      let keeperCount = 0
      for (const index of group.chunkIndices) {
        const deterministic = applied.deterministic.get(index)
        if (deterministic === undefined) continue
        compartments.push(deterministic)
        const chunk = applied.payload.chunks.find(candidate => candidate.index === index)
        const keeper = keeperByIndex.get(index)
        if (keeper !== undefined) keeperCount += 1
        const body = compartmentText(deterministic, keeper?.output ?? chunk?.keeper)
        const newId = `${keeper === undefined ? 'det' : 'keeper'}-${String(deterministic.seqFrom)}-${String(deterministic.seqTo)}`
        const oldRow = applied.rows.get(index)
        if (oldRow !== undefined && oldRow.id === newId) continue
        if (this.compartmentRowExists(session, newId)) continue
        if (oldRow !== undefined) pendingRows.set(index, { oldRow, newId })
        newRows.set(index, {
          deterministic,
          body,
          keeperOut: keeper?.output ?? chunk?.keeper,
          provider: keeper?.provider,
          model: keeper?.model,
        })
      }
      return { group, compartments, keeperCount }
    }).filter(entry => entry.compartments.length > 0)
    if (groupsReady.length === 0) return
    const totalCompartments = groupsReady.reduce((sum, entry) => sum + entry.compartments.length, 0)
    const totalKeeper = groupsReady.reduce((sum, entry) => sum + entry.keeperCount, 0)
    const tierLabel = totalKeeper === totalCompartments ? 'Keeper' : totalKeeper === 0 ? 'deterministic' : 'mixed'
    const compactionId = brandString<CompactionId>(randomUUID())
    const turn = this.openTurn(session) ?? null
    const firstKeeper = keepers[0]
    const groupTexts = groupsReady.map(({ group, compartments, keeperCount }) => {
      const span = spanList[group.spanIndex] ?? applied.payload.span
      const groupTier = keeperCount === compartments.length
        ? 'Keeper'
        : keeperCount === 0 ? 'deterministic' : 'mixed'
      const header = `Folded turns ${String(span.fromTurn)}–${String(span.toTurn)} `
        + `into ${String(compartments.length)} compartment(s) (${groupTier}, `
        + `${((startedAt - applied.appliedAt) / 1000).toFixed(1)}s) · late upgrade · expand`
      return [
        header,
        ...compartments.map((compartment) => {
          const chunkIndex = this.chunkIndexForCompartment(applied, compartment)
          const chunk = chunkIndex === undefined
            ? undefined
            : applied.payload.chunks.find(candidate => candidate.index === chunkIndex)
          const keeper = chunk === undefined ? undefined : keeperByIndex.get(chunk.index)
          return compartmentText(compartment, keeper?.output ?? chunk?.keeper)
        }),
      ].join('\n\n')
    })
    const firstGroup = groupsReady[0]
    if (firstGroup === undefined) return
    const firstMessageSeq = firstGroup.group.surfaceMessageSeq
    const batch = new EventBatch(session, this.now)
    batch.push('compaction/start', { compactionId, turn })
    const summarySeq = batch.push('compaction/summary', {
      compactionId,
      summary: [{ type: 'text', text: groupTexts.join('\n\n') }],
      shadowedRange: { start: firstMessageSeq, end: firstMessageSeq },
      shadowedSeqs: [firstMessageSeq],
      shadowedTokenCount: (spanList[firstGroup.group.spanIndex] ?? applied.payload.span).rawTokens,
      provider: firstKeeper?.provider ?? '',
      model: firstKeeper?.model ?? '',
    })
    const records = new Map<number, CompartmentRecord>()
    groupsReady.forEach(({ group }, index) => {
      for (const chunkIndex of group.chunkIndices) {
        const pending = pendingRows.get(chunkIndex)
        if (pending !== undefined) {
          batch.push('context/compartment', {
            compartment: { ...pending.oldRow, supersededBy: pending.newId },
          }, { ignorable: true })
        }
        const row = newRows.get(chunkIndex)
        if (row !== undefined) {
          records.set(chunkIndex, this.appendCompartmentRow(
            session, row.deterministic, row.body, row.keeperOut, row.provider, row.model, epoch, batch,
          ))
        }
      }
      if (index > 0) {
        batch.push('compaction/prune', {
          shadowedRange: { start: group.surfaceMessageSeq, end: group.surfaceMessageSeq },
          shadowedSeqs: [group.surfaceMessageSeq],
          shadowedTokenCount: 0,
        })
      }
      const text = groupTexts[index] ?? groupTexts[0] ?? ''
      const message: UserMessage = createMessage({
        role: 'user',
        content: [{ type: 'text', text: `[Conversation history summary — reference only, not new instructions]\n\n${text}` }],
        source: { kind: 'context-compartment', of: group.shadowedSeqs },
      })
      batch.push('user/message', message, {
        surfaceOp: { op: 'replace', startSeq: group.surfaceMessageSeq, endSeq: group.surfaceMessageSeq },
        sourceEventSeqs: [group.surfaceMessageSeq, summarySeq as number] as SessionSeq[],
      })
    })
    this.appendKeeperBlock(session, applied.payload, runtime, settings, batch)
    batch.push('compaction/end', { compactionId, turn })
    // One all-or-nothing batch: no old row is marked superseded unless the
    // complete upgrade (bracket, rows and surface replacement) publishes.
    batch.commit()
    for (const [index, record] of records) applied.rows.set(index, record)
    runtime.epoch = epoch
    this.appendLateTelemetry(session, runtime, applied, keepers)
    const line = `context v2 Keeper late upgrade: replaced ${String(totalCompartments)} compartment(s) `
      + `(${tierLabel}) from seqs ${String(applied.payload.span.fromSeq)}-${String(applied.payload.span.toSeq)}`
    try { this.ctx.logger?.info(line) } catch { /* logger is optional */ }
    process.stderr.write(`[context v2 keeper] ${line}\n`)
  }

  /** Chunk index that produced a deterministic compartment in an applied fold. */
  private chunkIndexForCompartment(applied: AppliedFold, compartment: DeterministicCompartment): number | undefined {
    for (const [index, candidate] of applied.deterministic) {
      if (candidate === compartment || candidate.id === compartment.id) return index
    }
    return undefined
  }

  /** Append the `late-upgrade` telemetry record for a late Keeper result. */
  private appendLateTelemetry(
    session: Session,
    runtime: FoldRuntime,
    applied: AppliedFold,
    keepers: readonly { output: KeeperOutput; provider?: string; model?: string }[],
  ): void {
    const firstKeeper = keepers[0]
    try {
      session.append('compaction/telemetry', {
        // A late Keeper upgrade is an in-place summary improvement on an
        // already applied fold, not a new fold: never report fold token
        // movement (totalTokensBefore/After) that suggests a second cut.
        compactionId: brandString<CompactionId>(randomUUID()),
        phase: 'end',
        trigger: 'pressure',
        retainTokens: applied.payload.target,
        thresholdTokens: applied.payload.soft,
        contextWindow: runtime.budget?.window ?? applied.payload.window,
        foldTier: 'Keeper',
        keeperStatus: 'late-upgrade',
        ...firstKeeper === undefined ? {} : {
          requestedProvider: firstKeeper.provider ?? '',
          requestedModel: firstKeeper.model ?? '',
          answeredProvider: firstKeeper.provider ?? '',
          answeredModel: firstKeeper.model ?? '',
        },
        ...runtime.keeperRoute === undefined ? {} : {
          keeperRoute: {
            source: runtime.keeperRoute.source,
            ...(runtime.keeperRoute.chain === undefined ? {} : { chain: runtime.keeperRoute.chain }),
            ...(runtime.keeperRoute.links[0] === undefined ? {} : {
              provider: runtime.keeperRoute.links[0].provider,
              model: runtime.keeperRoute.links[0].model,
            }),
          },
        },
      }, { ignorable: true })
    } catch {
      // Telemetry is best-effort.
    }
  }

  private latestKeeperBlock(session: Session): string | undefined {
    for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
      const event = session.eventAt(seq as SessionSeq)
      if (event?.type === 'context/keeper-block') return event.data.version.body
    }
    return undefined
  }

  private recentLedger(session: Session, batch?: EventBatch): LedgerEntry[] {
    const rows: LedgerEntry[] = []
    for (let seq = 0; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq as SessionSeq)
      if (event?.type === 'context/ledger') rows.push(event.data.entry)
    }
    if (batch !== undefined) {
      for (const event of batch.pendingEvents()) {
        if (event.type === 'context/ledger') rows.push(event.data.entry)
      }
    }
    return rows
  }

  /** Running subagent descendants of this session tree (settlement-aware). */
  private runningSubagents(session: Session): number {
    const registry = this.ctx.get('agents') as { list?: () => Agent[] } | undefined
    if (registry === undefined || typeof registry.list !== 'function') return 0
    let count = 0
    for (const agent of registry.list()) {
      if (agent.status !== 'running') continue
      if (String(agent.session.id) === String(session.id)) continue
      if (this.isDescendant(agent.session, session.id)) count += 1
    }
    return count
  }

  /** Whether `child` descends from `rootId` through `header.parentSession`. */
  private isDescendant(child: Session, rootId: string): boolean {
    const seen = new Set<string>()
    let parent = child.header.parentSession
    while (parent !== undefined && !seen.has(String(parent))) {
      if (String(parent) === String(rootId)) return true
      seen.add(String(parent))
      parent = this.ctx.agents?.get?.(parent)?.session.header.parentSession
    }
    return false
  }

  /** Tool calls in the log without a matching result (in flight). */
  private toolsInFlight(session: Session): number {
    const open = new Set<string>()
    for (let seq = 0; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq as SessionSeq)
      if (event?.type === 'tool/call') open.add(String(event.data.callId))
      else if (event?.type === 'tool/result') open.delete(String(event.data.message.toolCallId))
    }
    return open.size
  }

  /**
   * Close an orphaned `compaction/start` left by a crash mid-apply, so the next
   * restore can retry a fold instead of being blocked by the durable lock.
   */
  private repairOrphanCompaction(session: Session): void {
    let open: SessionEvent<'compaction/start'> | undefined
    for (let seq = 0; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq as SessionSeq)
      if (event?.type === 'compaction/start') open = event
      else if (event?.type === 'compaction/end' || event?.type === 'session/end-seed') open = undefined
    }
    if (open === undefined) return
    try {
      session.append('compaction/end', {
        compactionId: open.data.compactionId,
        turn: open.data.turn,
        error: 'orphaned fold apply repaired on restore',
      })
    } catch (error: unknown) {
      if (error instanceof Error && /cannot reenter/u.test(error.message)) {
        // restore runs inside a request/header publication on resume; defer the
        // repair to the next microtask, after the publication boundary closes.
        queueMicrotask(() => {
          try {
            this.repairOrphanCompaction(session)
          } catch (retryError: unknown) {
            this.ctx.logger?.warn(
              'context v2 fold: deferred orphan compaction repair failed: '
              + `${retryError instanceof Error ? retryError.message : String(retryError)}`,
            )
          }
        })
        return
      }
      throw error
    }
    this.ctx.logger?.warn(
      `context v2 fold: repaired orphaned compaction ${String(open.data.compactionId)} after a restart`,
    )
  }

  /**
   * Rebuild deterministic compartments from the current surface after a stale
   * span. Synchronous, so it can run inside the apply moment (spec: one
   * re-prepare, then deterministic).
   */
  private rebuildDeterministic(
    session: Session,
    runtime: FoldRuntime,
    trigger: ContextFoldPrepareTrigger,
  ): ContextFoldPreparedEventData | undefined {
    const settings = runtime.settings
    const budget = runtime.budget
    if (settings === undefined || budget === undefined) return undefined
    const measurement = this.ctx.tokenMeter.measure(session)
    const turns = collectFoldTurns(session, this.foldPrices(session, measurement))
    const fixedTokens = this.fixedTokensOf(measurement, turns)
    const protectedTail = analyzeTail(turns, budget.tail).protectedTokens
    const effective = raiseBudgetForFixedLayers(
      budget, fixedTokens, settings.budget.minWorkingTokens, protectedTail,
    )
    const planTail = effective.shrunkTailTokens > 0
      ? this.shrunkTailCap(turns, budget.tail, effective.protectedTailTokens)
      : effective.budget.tail
    const plan = planFold(turns, {
      target: effective.budget.target,
      tail: planTail,
      soft: effective.budget.soft,
      hard: effective.budget.hard,
      detReportChars: settings.compartments.detReportChars,
      pasteKeepChars: settings.compartments.pasteKeepChars,
      factsTokens: settings.compartments.factsTokens,
      tokenScale: measurement.tokenScale,
      overheadTokens: fixedTokens,
    })
    const plannedSpans = (plan.spans ?? (plan.span === undefined ? [] : [plan.span]))
      .flatMap(candidate => splitAtHardBarriers(session, candidate))
    const span = combineSpans(plannedSpans)
    if (span === undefined || plannedSpans.length === 0) return undefined
    runtime.planMeta = {
      ...this.metaForSpan(
        measurement.totalTokens,
        fixedTokens,
        budget.target,
        effective.budget.target,
        span,
        turns.filter(turn => turn.finished).length,
        settings,
        plan.span?.rawTokens,
        plan.projectedWorkingSet <= effective.budget.target,
        measurement.tokenScale,
      ),
      fixedFloor: this.floorBreakdown(session, measurement, turns),
    }
    runtime.deterministic = new Map()
    runtime.keeper = new Map()
    let rebuiltChunkIndex = 0
    for (const plannedSpan of plannedSpans) {
      for (const chunk of chunkSpan(plannedSpan, Math.max(1, Math.floor(effective.budget.soft)))) {
        runtime.deterministic.set(rebuiltChunkIndex, buildDeterministicCompartment(chunk.turns, {
          detReportChars: settings.compartments.detReportChars,
          pasteKeepChars: settings.compartments.pasteKeepChars,
          factsTokens: settings.compartments.factsTokens,
          id: `det-${String(chunk.fromSeq)}-${String(chunk.toSeq)}`,
        }))
        rebuiltChunkIndex += 1
      }
    }
    runtime.budget = effective.budget
    runtime.machine = { ...runtime.machine, attempts: runtime.machine.attempts + 1 }
    this.storePrepared(
      session,
      runtime,
      span.seqs,
      span.fromTurn,
      span.toTurn,
      span.rawTokens,
      span.fromSeq,
      span.toSeq,
      trigger,
      plannedSpans,
    )
    const rebuilt = runtime.lastPayload
    runtime.machine = {
      state: 'deterministic-ready',
      ...rebuilt === undefined ? {} : { prepared: rebuilt },
      readyAt: this.now(),
      attempts: runtime.machine.attempts,
    }
    return runtime.lastPayload
  }

  /**
   * Append the lazy `after` half of the last fold's telemetry once the first
   * request following the cut has reported provider cache counters. Idempotent:
   * an existing `after` record for the same compaction id wins (the engine's
   * own session listener may have written it).
   */
  flushDeferredTelemetry(session: Session): boolean {
    const runtime = this.runtime(session)
    const pending = runtime.pendingTelemetry
    if (pending === undefined) return false
    let usage: { cacheReadTokens?: number; cacheWriteTokens?: number } | undefined
    for (let seq = pending.afterSeq; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq as SessionSeq)
      if (event?.type === 'compaction/telemetry'
        && event.data.compactionId === pending.compactionId
        && event.data.phase === 'after') {
        runtime.pendingTelemetry = undefined
        return false
      }
      if (event?.type !== 'assistant/message' || event.data.usage === undefined) continue
      const candidate = event.data.usage
      if (candidate.cacheReadTokens !== undefined || candidate.cacheWriteTokens !== undefined) {
        usage = candidate
        break
      }
    }
    if (usage === undefined) return false
    appendCompactionTelemetry(session, {
      compactionId: pending.compactionId,
      phase: 'after',
      trigger: pending.trigger,
      ...usage.cacheReadTokens === undefined ? {} : { cacheReadAfter: usage.cacheReadTokens },
      ...usage.cacheWriteTokens === undefined ? {} : { cacheWriteAfter: usage.cacheWriteTokens },
    })
    runtime.pendingTelemetry = undefined
    return true
  }

  /**
   * Re-price a planned span after hard-barrier trimming. The planner projects
   * on the untrimmed prefix, so a barrier can leave a much smaller real span;
   * the target/reclaim facts must describe what will actually be applied (W59).
   */
  private metaForSpan(
    totalTokens: number,
    fixedTokens: number,
    configuredTarget: number,
    target: number,
    span: FoldSpan,
    eligibleTurns: number,
    settings: ContextSettings,
    trimmedFromRawTokens?: number,
    plannedReachedTarget?: boolean,
    tokenScale = 1,
  ): FoldPlanMeta {
    const options = {
      detReportChars: settings.compartments.detReportChars,
      pasteKeepChars: settings.compartments.pasteKeepChars,
      factsTokens: settings.compartments.factsTokens,
      tokenScale,
    }
    const projected = estimateCompartmentTokens(span.turns, options)
    const targetReached = totalTokens - span.rawTokens + projected <= target
    let targetUnreachableReason: CompactionTargetUnreachableReason | undefined
    if (!targetReached) {
      const unfolded = Math.max(0, totalTokens - fixedTokens - span.rawTokens)
      const trimmed = trimmedFromRawTokens !== undefined && trimmedFromRawTokens > span.rawTokens
      if (fixedTokens >= target) {
        targetUnreachableReason = 'fixed-layers'
      } else if (trimmed && plannedReachedTarget === true) {
        targetUnreachableReason = 'barrier'
      } else if (fixedTokens + unfolded >= target) {
        targetUnreachableReason = 'protected-tail'
      } else if (trimmed) {
        targetUnreachableReason = 'barrier'
      } else {
        targetUnreachableReason = 'history'
      }
    }
    return {
      fixedTokens,
      configuredTarget,
      targetReached,
      ...(targetUnreachableReason === undefined ? {} : { targetUnreachableReason }),
      eligibleTurns,
      reclaimTokens: Math.max(0, span.rawTokens - projected),
    }
  }

  /**
   * Log the one-time fixed-dominated diagnosis for a skipped soft fold.
   *
   * The fold itself is not applied: the oldest finished turns cannot reclaim
   * one meaningful share of the soft limit because fixed layers (system,
   * tools, Keeper/board, legacy checkpoints) already occupy the window. The
   * card for the next applied fold carries the same facts.
   */
  private noteDominance(runtime: FoldRuntime, soft: number): void {
    if (runtime.dominanceNoted === true) return
    runtime.dominanceNoted = true
    const meta = runtime.lastDominance
    if (meta === undefined) return
    const line = 'context v2 fold skipped: surface dominated by un-foldable content '
      + `(fixed ${String(meta.fixedTokens)} of soft ${String(soft)}, `
      + `${String(meta.eligibleTurns)} finished turn(s) reclaim ${String(meta.reclaimTokens)}, `
      + `target ${String(meta.configuredTarget)})`
    try { this.ctx.logger?.warn(line) } catch { /* logger is optional */ }
    process.stderr.write(`[context v2] ${line}\n`)
  }

  /** Last skipped fixed-dominated plan for diagnostics/tests. */
  dominanceOf(session: Session): (FoldPlanMeta & { soft: number; at: number }) | undefined {
    return this.runtime(session).lastDominance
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

  /** Turn number in which a fold is being applied (open turn, else latest turn). */
  private appliedTurn(session: Session): number | undefined {
    let open: number | undefined
    let last: number | undefined
    for (let seq = 0; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq as SessionSeq)
      if (event?.type === 'turn/start') { open = event.data.turn; last = event.data.turn }
      else if (event?.type === 'turn/end' && open === event.data.turn) open = undefined
    }
    return open ?? last
  }

  /** Turn in which the latest applied compaction happened, if any. */
  private lastAppliedFoldTurn(session: Session): number | undefined {
    let lastTurn: number | undefined
    let applied: number | undefined
    for (let seq = 0; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq as SessionSeq)
      if (event?.type === 'turn/start') lastTurn = event.data.turn
      else if (event?.type === 'compaction/summary') applied = lastTurn
    }
    return applied
  }

  /**
   * Resolve the smallest declared window among the Keeper chain members, so
   * chunking fits the member that answers. Falls back to 0 when the chain is
   * not resolvable in this composition. Every metadata probe is bounded so a
   * hung catalogue/provider cannot block fold preparation (and the hold timer).
   */
  private async keeperWindow(
    links: ReadonlyArray<{ readonly provider: string; readonly model: string }>,
    signal?: AbortSignal,
  ): Promise<number> {
    // Use the first member that discloses a window: it is the link the Keeper
    // tries first. A smaller member reached on failover re-chunks the chunk.
    // Probe concurrently so a chain of slow metadata calls stays bounded by one
    // probe timeout instead of N of them.
    const probes = await Promise.all(links.map(link =>
      withMetadataDeadline(
        this.ctx.llm.resolveModelInfo(link.provider, link.model, signal),
        KEEPER_ROUTE_PROBE_TIMEOUT_MS,
        signal,
      ).catch(() => undefined)))
    // Size chunks for the SMALLEST declared member: the shared chain runtime
    // may fail over to any member, so a chunk must fit all of them without a
    // per-link re-chunk pass.
    let smallest = 0
    for (const info of probes) {
      const window = info?.context?.contextWindow
      if (typeof window === 'number' && window > 0 && (smallest === 0 || window < smallest)) {
        smallest = window
      }
    }
    return smallest
  }

  /**
   * Default Keeper runner: one validation-capable call through the shared
   * chain runtime with the synthetic ordered Keeper link list (configured
   * chain members, summariser seat, session route) and the Keeper deadlines
   * passed as `chainDeadlines`. The runtime owns the per-member timers, the
   * shared route-health ledger, member failover, and the rounds cap; this
   * method keeps only the Keeper validation and its one local repair prompt.
   */
  private async runKeeperViaLlm(
    input: KeeperRunInput,
    signal: AbortSignal,
    runtime?: FoldRuntime,
  ): Promise<KeeperChunkResult> {
    if (readCompactionMode(this.ctx) === 'mechanical') {
      return { ok: false, reason: 'mechanical compaction mode', category: 'provider' }
    }
    const links = runtime?.keeperRoute?.links ?? []
    const firstLink = links[0]
    if (firstLink === undefined) {
      const chain = input.settings.keeper.chain
      process.stderr.write(`[context v2 keeper] no route is resolvable for chain "${chain}" (no configured, summariser, or session route)\n`)
      return { ok: false, reason: 'no keeper route is resolvable', category: 'provider' }
    }
    interface ValidatedOutcome {
      readonly ok: boolean
      readonly reason?: string
      readonly code?: string
      readonly errors?: readonly unknown[]
    }
    interface ValidatedCallConfig {
      readonly chainLinks?: readonly { provider: string; model: string; effort?: string }[]
      readonly chain?: string
      readonly repair?: (options: GenerateOptions, validation: ValidatedOutcome) => GenerateOptions | undefined
      readonly maxRepairs?: number
      readonly classifyFailure?: (failure: { message: string; code: string }) => { category: string; code?: string } | undefined
    }
    const llm = this.ctx.llm as unknown as {
      callValidated?: (
        options: GenerateOptions,
        validate: (text: string, finishKind: string) => ValidatedOutcome | Promise<ValidatedOutcome>,
        config: ValidatedCallConfig,
      ) => Promise<{
        ok: boolean
        text?: string
        provider?: string
        model?: string
        reason?: string
        category?: string
        errors?: readonly unknown[]
        usage?: TokenUsage
      }>
    }
    if (typeof llm.callValidated !== 'function') {
      return { ok: false, reason: 'the shared chain runtime lacks validation-capable calls', category: 'provider' }
    }
    const baseSystem = input.prompt.system
    const baseUser = input.prompt.user
    const messagesFor = (user: string): GenerateOptions['messages'] => [
      { role: 'user' as const, content: [{ type: 'text' as const, text: `${baseSystem}\n\n${user}` }] },
    ]
    const validationOptions = {
      chunk: input.chunk,
      appendix: input.appendix,
      outputFloorTokens: input.settings.keeper.outputFloorTokens,
    }
    let accepted: KeeperOutput | undefined
    const options: GenerateOptions = {
      provider: firstLink.provider,
      model: firstLink.model,
      messages: messagesFor(baseUser),
      ...(runtime?.keeperRoute?.operatorEffort === undefined
        ? {}
        : { operatorReasoningEffort: runtime.keeperRoute.operatorEffort as ReasoningEffortId }),
      maxTokens: Math.max(1, Math.floor(input.settings.keeper.maxOutputTokens)),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      purpose: 'compaction',
      signal,
      chain: input.settings.keeper.chain,
      chainDeadlines: {
        firstByteTimeoutMs: Math.max(0, input.settings.keeper.firstByteTimeoutSec) * 1_000,
        idleTimeoutMs: Math.max(0, input.settings.keeper.idleTimeoutSec) * 1_000,
        rounds: Math.max(1, Math.floor(input.settings.keeper.failoverRounds)),
      },
    }
    const result = await llm.callValidated(
      options,
      (text: string) => {
        const validation = validateKeeperOutput(text, validationOptions)
        if (validation.ok) {
          accepted = validation.value as KeeperOutput
          return { ok: true }
        }
        return {
          ok: false,
          reason: validation.errors.map(error => `${error.code}: ${error.message}`).join('; '),
          code: 'INVALID_RESPONSE',
          errors: validation.errors,
        }
      },
      {
        chainLinks: links.map(link => ({
          provider: link.provider,
          model: link.model,
          ...(link.effort === undefined ? {} : { effort: link.effort }),
        })),
        chain: input.settings.keeper.chain || 'keeper',
        maxRepairs: 1,
        classifyFailure: (failure) => {
          const category = classifyKeeperFailure(failure.message)
          switch (category) {
            case 'timeout': return { category: 'timeout', code: 'TIMEOUT' }
            case 'idle': return { category: 'idle', code: 'IDLE_TIMEOUT' }
            case 'auth': return { category: 'auth', code: 'AUTH' }
            case 'rate-limit': return { category: 'rate_limit', code: 'RATE_LIMIT' }
            case 'invalid': return { category: 'invalid', code: 'INVALID_RESPONSE' }
            default: return undefined
          }
        },
        repair: (request, validation) => {
          const errors = validation.errors as readonly KeeperValidationError[] | undefined
          if (errors === undefined || errors.length === 0) return undefined
          const repair = errors
            .map(error => `- ${error.code} at ${error.path}: ${error.message}`)
            .join('\n')
          const repairedUser = `${baseUser}\n\nYour previous reply failed validation:\n${repair} `
            + 'Return one corrected JSON object only; no markdown fences, no prose.'
          return { ...request, messages: messagesFor(repairedUser) }
        },
      },
    )
    if (result.ok) {
      if (accepted === undefined && result.text !== undefined) {
        const validation = validateKeeperOutput(result.text, validationOptions)
        if (validation.ok) accepted = validation.value as KeeperOutput
      }
      if (accepted === undefined) {
        return {
          ok: false,
          reason: 'accepted reply did not validate',
          ...(result.provider === undefined ? {} : { provider: result.provider }),
          ...(result.model === undefined ? {} : { model: result.model }),
          ...(result.usage === undefined ? {} : { usage: result.usage }),
          category: 'invalid',
        }
      }
      this.ctx.logger?.info(`context v2 Keeper: ${result.provider}/${result.model} answered`)
      return {
        ok: true,
        output: accepted,
        ...(result.provider === undefined ? {} : { provider: result.provider }),
        ...(result.model === undefined ? {} : { model: result.model }),
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      }
    }
    const reason = result.reason ?? 'all keeper members failed'
    process.stderr.write(`[context v2 keeper] all members failed: ${reason}\n`)
    const category = keeperCategoryOf(result.category, reason)
    return {
      ok: false,
      reason,
      category,
      ...(result.provider === undefined ? {} : { provider: result.provider }),
      ...(result.model === undefined ? {} : { model: result.model }),
      ...(result.errors === undefined ? {} : { errors: result.errors as readonly KeeperValidationError[] }),
      ...(result.usage === undefined ? {} : { usage: result.usage }),
    }
  }

  /** Resolve the configured keeper chain links. */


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
    trigger: ContextFoldPrepareTrigger,
    preparedSpans?: readonly FoldSpan[],
  ): void {
    const budget = runtime.budget
    const spanIndexFor = (seqs: readonly SessionSeq[]): number => {
      if (preparedSpans === undefined) return 0
      const wanted = new Set(seqs.map(Number))
      for (let index = 0; index < preparedSpans.length; index += 1) {
        const span = preparedSpans[index]
        if (span === undefined) continue
        if (span.seqs.some(seq => wanted.has(Number(seq)))) return index
      }
      return 0
    }
    const chunks: ContextFoldPreparedChunk[] = [...runtime.deterministic.entries()].map(([index, compartment]) => ({
      index,
      spanIndex: spanIndexFor(compartment.seqs),
      fromSeq: compartment.seqFrom,
      toSeq: compartment.seqTo,
      seqs: [...compartment.seqs],
      tokens: compartment.tokens,
      deterministic: { id: compartment.id, title: compartment.title, tokens: compartment.tokens },
    }))
    const combined = preparedSpans === undefined ? undefined : combineSpans(preparedSpans)
    const sourceMeta = runtime.planMeta
    const storedMeta: Partial<Omit<FoldPlanMeta, 'targetUnreachableReason'>> = sourceMeta === undefined ? {} : {
      fixedTokens: sourceMeta.fixedTokens,
      configuredTarget: sourceMeta.configuredTarget,
      targetReached: sourceMeta.targetReached,
      eligibleTurns: sourceMeta.eligibleTurns,
      reclaimTokens: sourceMeta.reclaimTokens,
      ...(sourceMeta.fixedFloor === undefined ? {} : { fixedFloor: sourceMeta.fixedFloor }),
    }
    const payload: ContextFoldPreparedEventData = {
      trigger,
      window: budget?.window ?? budget?.hard ?? 0,
      soft: budget?.soft ?? 0,
      hard: budget?.hard ?? 0,
      target: budget?.target ?? 0,
      span: {
        fromTurn: combined?.fromTurn ?? fromTurn,
        toTurn: combined?.toTurn ?? toTurn,
        fromSeq: (combined?.fromSeq ?? fromSeq) as SessionSeq,
        toSeq: (combined?.toSeq ?? toSeq) as SessionSeq,
        seqs: (combined?.seqs ?? seqs) as SessionSeq[],
        turns: combined === undefined ? [] : preparedSpanOf(session, combined).turns,
        rawTokens: combined?.rawTokens ?? rawTokens,
        digest: spanSurfaceDigest(session, combined?.seqs ?? seqs),
      },
      ...(preparedSpans === undefined ? {} : {
        spans: preparedSpans.map(span => preparedSpanOf(session, span)),
      }),
      chunks,
      deterministic: true,
      attempt: runtime.machine.attempts,
      preparedAt: this.now(),
      ...(budget?.tail === undefined ? {} : { tail: budget.tail }),
      ...storedMeta,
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

/**
 * Keeper outputs in chunk-index order. Parallel chunk calls settle out of
 * order, so completion order is not chronological chunk order.
 */
function orderedKeeperValues(
  keeper: ReadonlyMap<number, { output: KeeperOutput; provider?: string; model?: string }>,
  payload: ContextFoldPreparedEventData,
): { output: KeeperOutput; provider?: string; model?: string }[] {
  const out: { output: KeeperOutput; provider?: string; model?: string }[] = []
  for (const chunk of payload.chunks) {
    const entry = keeper.get(chunk.index)
    if (entry !== undefined) out.push(entry)
  }
  return out
}

/** Map a fold trigger onto the compaction-telemetry vocabulary. */
/** Route facts for telemetry: the first Keeper chunk with a usable route. */
function routeTelemetryFacts(
  keeper: Iterable<{ readonly provider?: string; readonly model?: string }>,
): Partial<Pick<CompactionTelemetryData, 'requestedProvider' | 'requestedModel' | 'answeredProvider' | 'answeredModel'>> {
  for (const candidate of keeper) {
    const provider = candidate.provider
    const model = candidate.model
    if (provider !== undefined && provider !== '' && model !== undefined && model !== '') {
      return {
        requestedProvider: provider,
        requestedModel: model,
        answeredProvider: provider,
        answeredModel: model,
      }
    }
  }
  return {}
}

function telemetryTrigger(trigger: ContextFoldTrigger): CompactionTelemetryTrigger {
  switch (trigger) {
    case 'modelSwitch': return 'modelSwitch'
    case 'overflow': return 'overflow'
    case 'manual': return 'manual'
    case 'soft': return 'soft'
    case 'hard': return 'hard'
    case 'holdTimeout': return 'pressure'
  }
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
