/**
 * Synthetic closer events that balance a session log whose tail turn is open.
 * Three producers share the mechanism: crash recovery closes an interrupted
 * persisted log on reload, fork-seed construction closes a prefix cut inside
 * the source's open turn, and the live in-turn close answers a step's
 * unanswered calls before `step/end`. The first two preserve every fully
 * written event and close the unfinished step and turn; calls in already
 * closed steps remain unchanged, including any missing results. All three
 * share the recovery wording table and error codes.
 * @module @deepseek-ai/dsh-session/repair
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { MessageId, ToolCallId, ToolResultMessage } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { SessionSeq } from './types.ts'
import type { SessionEvent, SessionEventMap, SessionSeq as SessionSeqType, SurfaceIntent } from './types.ts'

/** Recovery code for an assistant tool request that never reached a recorded call start. */
export const TOOL_NOT_STARTED = 'TOOL_NOT_STARTED'

/** Recovery code for a recorded tool call whose completed outcome was not durably recorded. */
export const TOOL_OUTCOME_UNKNOWN = 'TOOL_OUTCOME_UNKNOWN'

/**
 * Recovery code for a recorded tool call that was still waiting on an
 * undecided approval when the log was cut. The approval gate precedes
 * execution, so the call never began: no outcome exists to be unknown.
 */
export const TOOL_APPROVAL_NOT_DECIDED = 'TOOL_APPROVAL_NOT_DECIDED'

/**
 * Recovery code for a recorded tool call whose approval was decided against
 * execution (`rejected`). The approval gate precedes execution, so the call
 * never began: no outcome exists to be unknown.
 */
export const TOOL_APPROVAL_DENIED = 'TOOL_APPROVAL_DENIED'

/**
 * Recovery code for a recorded tool call whose approval gate lapsed without a
 * decision (`cancelled` or `unavailable`). The approval gate precedes
 * execution, so the call never began: no outcome exists to be unknown.
 */
export const TOOL_APPROVAL_EXPIRED = 'TOOL_APPROVAL_EXPIRED'

/**
 * Why an open tail turn is closed with synthetic events: `interrupted` is
 * crash recovery over a persisted log; `forked` is a fork seed cut inside the
 * source's open turn. The cause selects the synthetic `turn/end` reason, the
 * model-visible wording of synthetic error tool results, and the
 * deterministic synthetic message-id prefix. The error codes
 * ({@link TOOL_NOT_STARTED} / {@link TOOL_OUTCOME_UNKNOWN} /
 * {@link TOOL_APPROVAL_NOT_DECIDED} / {@link TOOL_APPROVAL_DENIED} /
 * {@link TOOL_APPROVAL_EXPIRED}) are shared: both causes state the same fact
 * about the call's recorded lifecycle.
 */
export type OpenTurnCloseCause = { readonly kind: 'interrupted' } | { readonly kind: 'forked' }

/** Model-visible wording and error identity of one synthetic recovery result. */
export interface ToolRecoveryOutcome {
  /** Text the model sees in the synthetic result's content. */
  readonly text: string
  /** Failure identity stored beside the message (the synthetic-result marker). */
  readonly error: { readonly name: string; readonly code: string }
}

/** Model-visible wording of the synthetic error tool results, keyed by cause. */
const CLOSER_TEXT = {
  interrupted: {
    started: 'The tool call was interrupted after it was recorded, but no result was durably recorded. Its outcome is unknown. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.',
    notStarted: 'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.',
    approvalPending: 'The tool call was waiting for an approval that was never decided, so the tool was not executed. Retry it if it is still needed.',
    approvalDenied: 'The tool call\'s approval was rejected, so the tool was not executed. Do not retry it unless the user changes that decision.',
    approvalExpired: 'The tool call\'s approval gate lapsed without a decision, so the tool was not executed. Retry it if it is still needed.',
  },
  forked: {
    started: 'The history inherited by this branch records this tool call starting but does not include its result. The parent session may have completed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.',
    notStarted: 'The history inherited by this branch has no record of this tool call starting. The parent session may have executed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.',
    approvalPending: 'The history inherited by this branch records this tool call waiting for an approval that is not decided in the branch. The parent session may have decided it after the fork point; the tool was not executed before this branch was cut. Retry it if it is still needed, after verifying whether the action already ran.',
    approvalDenied: 'The history inherited by this branch records this tool call\'s approval being rejected before the fork point, so the tool was not executed. Do not retry it unless the user changes that decision.',
    approvalExpired: 'The history inherited by this branch records this tool call\'s approval gate lapsing without a decision before the fork point, so the tool was not executed. Retry it if it is still needed.',
  },
} as const

/**
 * Fold one approval audit event into the closers' approval-audit state.
 * The session package does not depend on the approval plugin's merged event
 * declarations, so the two audit types are read structurally: `callId` is the
 * exact tool call an ask belongs to, and only a matching `approval/decided`
 * resolves it.
 *
 * @param event - one log event, typed structurally by its `type` string.
 * @param asked - per-call ids of unanswered `approval/asked` events, mutated in place.
 * @param decided - approval ids answered by an `approval/decided` event mapped to
 *   their outcome, mutated in place. The outcome stays structurally read: the
 *   package does not depend on the approval plugin's outcome vocabulary.
 */
function observeApprovalEvent(
  event: { readonly type: string; readonly data: unknown },
  asked: Map<ToolCallId, Set<string>>,
  decided: Map<string, unknown>,
): void {
  if (typeof event.data !== 'object' || event.data === null) return
  if (!('id' in event.data) || typeof event.data.id !== 'string') return
  const id = event.data.id
  if (event.type === 'approval/decided') {
    decided.set(id, 'outcome' in event.data ? event.data.outcome : undefined)
    return
  }
  if (event.type !== 'approval/asked') return
  if (!('callId' in event.data) || typeof event.data.callId !== 'string') return
  const callId = brandString<ToolCallId>(event.data.callId)
  const pending = asked.get(callId)
  if (pending === undefined) asked.set(callId, new Set([id]))
  else pending.add(id)
}

/** One open compaction bracket observed while scanning a tail. */
interface OpenCompaction {
  readonly compactionId: unknown
  readonly sourceCommandId: unknown
  readonly turn: number | null
}

/**
 * Fold one compaction bracket event into the closers' open-compaction state.
 * The session package does not depend on the compaction plugin's merged event
 * declarations, so the bracket is read structurally: `compaction/start` opens
 * it, and `compaction/end` or `session/end-seed` closes it.
 *
 * @param event - one log event, typed structurally by its `type` string.
 * @param open - the currently open compaction, mutated in place.
 */
function observeCompactionEvent(
  event: { readonly type: string; readonly data: unknown },
  open: { value: OpenCompaction | undefined },
): void {
  if (typeof event.data !== 'object' || event.data === null) return
  const data = event.data as Record<string, unknown>
  if (event.type === 'compaction/start') {
    open.value = {
      compactionId: data['compactionId'],
      sourceCommandId: data['sourceCommandId'],
      turn: typeof data['turn'] === 'number' ? data['turn'] : null,
    }
  } else if (event.type === 'compaction/end' || event.type === 'session/end-seed') {
    open.value = undefined
  }
}

/** Build the error-bearing `compaction/end` that neutralises one open bracket. */
function compactionEndCloser(
  compaction: OpenCompaction,
  cause: OpenTurnCloseCause,
  seq: number,
  time: number,
): SessionEvent {
  return {
    type: 'compaction/end',
    seq: SessionSeq(seq),
    time,
    data: {
      compactionId: compaction.compactionId,
      ...compaction.sourceCommandId === undefined ? {} : { sourceCommandId: compaction.sourceCommandId },
      turn: compaction.turn,
      error: cause.kind === 'interrupted'
        ? 'compaction was interrupted before it closed'
        : 'compaction was cut by the fork before it closed',
    },
  } as unknown as SessionEvent
}

/**
 * How the recorded approval asks classify one call's recovery. `undecided`
 * means at least one ask has no decision; `denied` and `expired` mean every
 * ask was decided and none granted execution; `unknown` covers a granted or
 * unrecognized outcome (the call may have begun) and no recorded ask at all.
 */
type ApprovalRecovery = 'undecided' | 'denied' | 'expired' | 'unknown'

/**
 * Classify the approval asks recorded for one call. The approval gate runs
 * before the operation, so an ask that closed without a grant proves the call
 * never began. A granted outcome (`allowed-once`, `allowed-always`,
 * `allowed-always-broad`) or an outcome outside the known vocabulary leaves
 * the classification `unknown`: the call may have executed.
 *
 * @param callId - the recorded call to inspect.
 * @param asked - per-call approval ask ids collected from the log.
 * @param decided - approval ids mapped to the outcome read from the log.
 * @returns the call's approval recovery classification.
 */
function approvalRecovery(
  callId: ToolCallId,
  asked: ReadonlyMap<ToolCallId, ReadonlySet<string>>,
  decided: ReadonlyMap<string, unknown>,
): ApprovalRecovery {
  const pending = asked.get(callId)
  if (pending === undefined) return 'unknown'
  let denied = false
  let expired = false
  for (const id of pending) {
    if (!decided.has(id)) return 'undecided'
    const outcome = decided.get(id)
    if (outcome === 'rejected') denied = true
    else if (outcome === 'cancelled' || outcome === 'unavailable') expired = true
    else if (outcome !== 'allowed-once' && outcome !== 'allowed-always' && outcome !== 'allowed-always-broad') {
      // An unrecognized outcome may have granted execution; stay conservative.
      return 'unknown'
    }
  }
  if (denied) return 'denied'
  if (expired) return 'expired'
  return 'unknown'
}

/**
 * The `interrupted` cause's recovery outcome for one unanswered call. A call
 * with a durable `tool/call` may already have run, so its outcome is unknown; a
 * call with no start record never began. The live in-turn close and the
 * request-boundary backstop share this wording with the open-tail closers.
 *
 * @param started - whether the log records the call's `tool/call` start event.
 * @returns the model-visible text and the error identity that marks it synthetic.
 */
export function interruptedToolRecovery(started: boolean): ToolRecoveryOutcome {
  return started
    ? {
      text: CLOSER_TEXT.interrupted.started,
      error: { name: 'ToolOutcomeUnknownError', code: TOOL_OUTCOME_UNKNOWN },
    }
    : {
      text: CLOSER_TEXT.interrupted.notStarted,
      error: { name: 'ToolNotStartedError', code: TOOL_NOT_STARTED },
    }
}

/**
 * Build one synthetic recovery result message. The deterministic identity
 * `${causeKind}-tool-result-${callId}-${seq}` is how a projection tells a
 * synthetic result from one a tool produced.
 *
 * @param causeKind - cause naming the synthetic identity prefix.
 * @param callId - the call this result answers.
 * @param seq - the seq the appended event will occupy.
 * @param text - model-visible recovery text.
 * @returns the frozen tool-role message.
 */
function syntheticToolResultMessage(
  causeKind: OpenTurnCloseCause['kind'],
  callId: ToolCallId,
  seq: SessionSeqType,
  text: string,
): ToolResultMessage {
  return deepFreeze({
    id: brandString<MessageId>(`${causeKind}-tool-result-${callId}-${seq}`),
    role: 'tool',
    toolCallId: callId,
    isError: true,
    source: { kind: 'tool', callId },
    content: [{
      type: 'text',
      text,
    }],
  })
}

/** One assistant tool call the log recorded without a matching `tool/result`. */
export interface UnansweredToolCall {
  /** The call missing its result. */
  readonly callId: ToolCallId
  /** The recorded `tool/call` seq, absent when the start was never recorded. */
  readonly callSeq?: SessionSeqType
}

/**
 * Find assistant tool calls in step `step` of turn `turn` that the log never
 * answered, in assistant call order. The scan starts at that step's own
 * `step/start`, so earlier turns cost nothing and only calls inside the step
 * are considered.
 *
 * @param events - committed log prefix containing the step.
 * @param turn - the turn owning `step`.
 * @param step - the step to inspect.
 * @returns one entry per unanswered call; empty when every call has a result.
 */
export function unansweredToolCalls(
  events: readonly SessionEvent[],
  turn: number,
  step: number,
): UnansweredToolCall[] {
  let start = 0
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'step/start' && event.data.turn === turn && event.data.step === step) {
      start = index
      break
    }
  }
  const pending = new Map<ToolCallId, { callSeq?: SessionSeqType }>()
  for (let index = start; index < events.length; index += 1) {
    const event = events[index]
    if (event === undefined) continue
    switch (event.type) {
      case 'assistant/message':
        if (event.data.turn !== turn || event.data.step !== step) break
        for (const block of event.data.message.content) {
          if (block.type === 'tool-call') pending.set(block.id, {})
        }
        break
      case 'tool/call':
        if (event.data.turn !== turn || event.data.step !== step) break
        {
          const entry = pending.get(event.data.callId)
          if (entry) entry.callSeq = event.seq
        }
        break
      case 'tool/result':
        pending.delete(event.data.message.source.callId)
        break
      // Other event types do not move the pending-call cursor.
      default:
        break
    }
  }
  return [...pending].map(([callId, { callSeq }]) => ({ callId, ...callSeq === undefined ? {} : { callSeq } }))
}

/** One synthetic result to append for an unanswered call in a live open step. */
export interface UnansweredCallClose {
  /** The durable `tool/result` payload. */
  readonly data: SessionEventMap['tool/result']
  /** Surface placement: append, citing the recorded `tool/call` when one exists. */
  readonly intent: SurfaceIntent<'tool/result'>
}

/**
 * Synthetic `interrupted`-cause results for the calls {@link unansweredToolCalls}
 * finds, ready to append before `step/end`. The event shape matches the
 * open-tail closers: one error `tool/result` per call, in call order, with the
 * deterministic synthetic id and the shared wording table.
 *
 * Idempotence comes from the log: a call the log already answers is not
 * returned, so a second call over the log's new prefix appends nothing.
 *
 * @param events - committed log prefix ending inside the open step.
 * @param turn - the open turn owning `step`.
 * @param step - the open step to close.
 * @param nextSeq - the seq the first appended result will occupy.
 * @returns one close per unanswered call, in assistant call order.
 */
export function unansweredCallCloses(
  events: readonly SessionEvent[],
  turn: number,
  step: number,
  nextSeq: number,
): UnansweredCallClose[] {
  let seq = nextSeq
  return unansweredToolCalls(events, turn, step).map(({ callId, callSeq }) => {
    const outcome = interruptedToolRecovery(callSeq !== undefined)
    const message = syntheticToolResultMessage('interrupted', callId, SessionSeq(seq++), outcome.text)
    return {
      data: {
        turn,
        step,
        message,
        error: { name: outcome.error.name, code: outcome.error.code },
      },
      intent: { surfaceOp: 'append', ...callSeq === undefined ? {} : { sourceEventSeqs: [callSeq] } },
    }
  })
}

/**
 * Return deterministic synthetic events that close an open tail turn. Unmatched
 * calls in its open step receive error results, followed by `step/end` and a
 * `turn/end` carrying the cause's reason. Calls in closed steps remain unchanged.
 * Sequences continue the log and timestamps reuse the last real event. A balanced or empty log returns no
 * events.
 *
 * Package-internal: external callers reach the closers through
 * {@link interruptedTurnClosers} (persistence crash recovery) or
 * `buildForkSeed` in `./fork.ts` (fork seeds) instead of selecting a cause.
 * {@link unansweredCallCloses} reuses the `interrupted` cause's wording for the
 * live close without closing a turn.
 *
 * @param events - the log to scan: a valid committed prefix, possibly ending
 *   inside an open turn (a crash tail or a mid-turn fork cut).
 * @param cause - why the turn is being closed; selects the `turn/end` reason
 *   and the model-visible wording of synthetic error tool results.
 * @returns the synthetic closer events to append after `events`, in order; empty when the log is already balanced.
 */
export function openTurnClosers(events: readonly SessionEvent[], cause: OpenTurnCloseCause): SessionEvent[] {
  let openTurn: number | null = null
  let openStep: number | null = null
  // Reset at each turn boundary so earlier calls cannot leak into tail repair.
  // Assistant blocks register calls; later `tool/call` events add their seqs to `sourceEventSeqs`.
  const pendingCalls = new Map<ToolCallId, { step: number; callSeq?: SessionSeqType }>()
  // Approval audit state outlives turn boundaries: an ask belongs to one exact
  // call id, so only the open tail's pending calls are ever consulted.
  const askedApprovals = new Map<ToolCallId, Set<string>>()
  const decidedApprovals = new Map<string, unknown>()
  const openCompaction: { value: OpenCompaction | undefined } = { value: undefined }
  for (const event of events) {
    observeApprovalEvent(event, askedApprovals, decidedApprovals)
    observeCompactionEvent(event, openCompaction)
    switch (event.type) {
      case 'turn/start':
        openTurn = event.data.turn
        openStep = null
        pendingCalls.clear()
        break
      case 'turn/end':
        openTurn = null
        openStep = null
        pendingCalls.clear()
        break
      case 'step/start':
        openStep = event.data.step
        break
      case 'step/end':
        pendingCalls.clear()
        openStep = null
        break
      case 'assistant/message':
        // The assistant message carries the tool-call blocks; each is pending
        // until a tool/result event with the same callId is logged.
        for (const block of event.data.message.content) {
          if (block.type === 'tool-call') pendingCalls.set(block.id, { step: event.data.step })
        }
        break
      case 'tool/call':
        // Cite the `tool/call` seq from the synthetic result.
        {
          const entry = pendingCalls.get(event.data.callId)
          if (entry) {
            entry.callSeq = event.seq
          }
        }
        break
      case 'tool/result':
        pendingCalls.delete(event.data.message.source.callId)
        break
      // Other event types do not move the turn/step boundary cursor.
      default:
        break
    }
  }

  // Balanced log (no open tail turn): nothing to close unless a between-turn
  // compaction was left open by a crash, abort, or failed close. Neutralising
  // it lets the next turn start and the log reopen.
  const last = events.at(-1)
  if (last === undefined) return []
  if (openTurn === null) {
    return openCompaction.value === undefined
      ? []
      : [compactionEndCloser(openCompaction.value, cause, last.seq + 1, last.time)]
  }

  // The last real event supplies the seq base and the timestamp for the
  // synthetic closers (reusing the last timestamp keeps them deterministic and
  // never invents a "future" time).
  let seq = last.seq + 1
  const time = last.time
  const closers: SessionEvent[] = []

  // Close calls before their step; Map insertion order preserves transcript order.
  const text = CLOSER_TEXT[cause.kind]
  for (const [callId, { step, callSeq }] of pendingCalls) {
    const started = callSeq !== undefined
    const approval = started ? approvalRecovery(callId, askedApprovals, decidedApprovals) : 'unknown'
    let contentText: string
    let error: { name: string; code: string }
    if (approval === 'undecided') {
      contentText = text.approvalPending
      error = { name: 'ToolApprovalNotDecidedError', code: TOOL_APPROVAL_NOT_DECIDED }
    } else if (approval === 'denied') {
      contentText = text.approvalDenied
      error = { name: 'ToolApprovalDeniedError', code: TOOL_APPROVAL_DENIED }
    } else if (approval === 'expired') {
      contentText = text.approvalExpired
      error = { name: 'ToolApprovalExpiredError', code: TOOL_APPROVAL_EXPIRED }
    } else if (started) {
      contentText = text.started
      error = { name: 'ToolOutcomeUnknownError', code: TOOL_OUTCOME_UNKNOWN }
    } else {
      contentText = text.notStarted
      error = { name: 'ToolNotStartedError', code: TOOL_NOT_STARTED }
    }
    const message = syntheticToolResultMessage(cause.kind, callId, SessionSeq(seq), contentText)
    closers.push({
      type: 'tool/result',
      seq: SessionSeq(seq++),
      time,
      data: {
        turn: openTurn,
        step,
        message,
        error,
      },
      surfaceOp: 'append',
      ...started ? { sourceEventSeqs: [callSeq] } : {},
    })
  }

  // Close an open step next — a turn/end while a step is open is an invariant
  // violation, so the step's boundary must be synthesized before the turn's.
  if (openStep !== null) {
    closers.push({ type: 'step/end', seq: SessionSeq(seq++), time, data: { turn: openTurn, step: openStep } })
  }
  // A compaction still open in the interrupted turn must close before the
  // turn boundary; the loader refuses a turn/* event crossing an open bracket.
  if (openCompaction.value !== undefined) {
    closers.push(compactionEndCloser(openCompaction.value, cause, seq++, time))
  }
  closers.push({ type: 'turn/end', seq: SessionSeq(seq++), time, data: { turn: openTurn, reason: { kind: cause.kind } } })
  return closers
}

/**
 * Track unanswered assistant tool requests from one Session's committed events.
 * Observe from the start of the owned step or replay prefix, and recover before
 * its step closes. This state retains pending identities, not event history.
 */
export class ToolCallRecovery {
  private readonly pendingCalls = new Map<ToolCallId, { turn: number; step: number; callSeq?: SessionSeqType }>()
  private last: Pick<SessionEvent, 'seq' | 'time'> | undefined

  /** @param cause - defaults to interrupted live/crash recovery; fork-seed construction supplies its own cause. */
  constructor(private readonly cause: OpenTurnCloseCause = { kind: 'interrupted' }) {}

  /**
   * Consume the next committed event; closed steps and turn boundaries discard pending requests.
   * @param event - the next event from the same Session, in sequence order.
   */
  observe(event: SessionEvent): void {
    this.last = { seq: event.seq, time: event.time }
    switch (event.type) {
      case 'turn/start':
      case 'turn/end':
      case 'step/end':
        this.pendingCalls.clear()
        break
      case 'assistant/message':
        for (const block of event.data.message.content) {
          if (block.type === 'tool-call') {
            this.pendingCalls.set(block.id, { turn: event.data.turn, step: event.data.step })
          }
        }
        break
      case 'tool/call': {
        const entry = this.pendingCalls.get(event.data.callId)
        if (entry) entry.callSeq = event.seq
        break
      }
      case 'tool/result': {
        const callId = event.data.message.source.callId
        const entry = this.pendingCalls.get(callId)
        if (event.surfaceOp === 'append' && entry !== undefined
          && entry.turn === event.data.turn && entry.step === event.data.step) {
          this.pendingCalls.delete(callId)
        }
        break
      }
      // SessionEvent is merge-extensible; unrelated events retain pending requests.
      default:
        break
    }
  }

  /**
   * Build conservative error results in assistant order without changing tracked state.
   * Sequences follow the latest observed event and timestamps reuse its time.
   * Callers commit the results and observe those commits before recovering again.
   * @returns pending tool-result events, empty when no request remains unanswered.
   */
  results(): SessionEvent<'tool/result'>[] {
    if (this.last === undefined) return []
    let seq = this.last.seq + 1
    const time = this.last.time
    const results: SessionEvent<'tool/result'>[] = []

    const text = CLOSER_TEXT[this.cause.kind]
    // Close calls before their step: providers reject dangling assistant calls,
    // and Map insertion order preserves their transcript order.
    for (const [callId, { turn, step, callSeq }] of this.pendingCalls) {
      const started = callSeq !== undefined
      const message: ToolResultMessage = deepFreeze({
        id: brandString<MessageId>(`${this.cause.kind}-tool-result-${callId}-${seq}`),
        role: 'tool',
        toolCallId: callId,
        isError: true,
        source: { kind: 'tool', callId },
        content: [{
          type: 'text',
          text: started ? text.started : text.notStarted,
        }],
      })
      results.push({
        type: 'tool/result',
        seq: SessionSeq(seq++),
        time,
        data: {
          turn,
          step,
          message,
          error: started
            ? { name: 'ToolOutcomeUnknownError', code: TOOL_OUTCOME_UNKNOWN }
            : { name: 'ToolNotStartedError', code: TOOL_NOT_STARTED },
        },
        surfaceOp: 'append',
        ...started ? { sourceEventSeqs: [callSeq] } : {},
      })
    }

    return results
  }
}

/**
 * Crash-recovery entry point: synthetic closers that balance a persisted log
 * whose tail turn was interrupted. Used by crash-recovery callers; fork
 * seeds receive their `forked`-cause closers through `buildForkSeed` in
 * `./fork.ts`, and cause selection stays internal to those two owners.
 *
 * @param events - the persisted log to scan, possibly ending inside an open turn.
 * @returns the synthetic `interrupted` closer events to append after `events`; empty when the log is already balanced.
 */
export function interruptedTurnClosers(events: readonly SessionEvent[]): SessionEvent[] {
  return openTurnClosers(events, { kind: 'interrupted' })
}
