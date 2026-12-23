/**
 * Fold lifecycle state machine (D3 §4 M3, §16).
 *
 * ```
 * idle ──▶ preparing ──ok──▶ ready(held) ──apply moment──▶ applying ──▶ applied
 *            │  ▲                 │ stale                        │
 *            │  └──re-prepare─────┘                             ▼
 *            └──fail──▶ deterministic-ready ──apply moment──▶ applying
 * idle/preparing ──(≥hard and nothing ready)──▶ emergency
 * ```
 *
 * The reducer is pure and serializable. `context/fold-prepared` carries the
 * `FoldPreparedPayload` so a restart can restore and validate a held fold.
 *
 * @module @deepseek-ai/dsh-context-engine/fold-state
 */

import type { ContextFoldPreparedEventData, ContextFoldTrigger } from './events.ts'

/** Lifecycle state. */
export type FoldState =
  | 'idle'
  | 'preparing'
  | 'ready'
  | 'deterministic-ready'
  | 'applying'
  | 'applied'
  | 'emergency'

/** Serializable prepared payload. */
export type FoldPreparedPayload = ContextFoldPreparedEventData

/** Machine state carried between calls. */
export interface FoldMachineState {
  state: FoldState
  prepared?: FoldPreparedPayload
  /** Wall-clock time the result became ready. */
  readyAt?: number
  /** Failed preparations / stale discards; drives the one-retry rule. */
  attempts: number
  /** Last failure reason, for telemetry. */
  error?: string
}

/** A fresh machine. */
export function initialFoldState(): FoldMachineState {
  return { state: 'idle', attempts: 0 }
}

/** Events accepted by {@link foldReducer}. */
export type FoldEvent =
  | { type: 'beginPrepare'; trigger: ContextFoldTrigger }
  | { type: 'prepared'; payload: FoldPreparedPayload; now: number }
  | { type: 'prepareFailed'; reason: string; now: number; deterministic?: FoldPreparedPayload }
  | { type: 'apply'; now: number }
  | { type: 'applied' }
  | { type: 'stale'; reason: string }
  | { type: 'emergency'; reason: string }
  | { type: 'reset' }

/** Pure state transition. */
export function foldReducer(state: FoldMachineState, event: FoldEvent): FoldMachineState {
  switch (event.type) {
    case 'beginPrepare':
      if (state.state === 'emergency') return state
      return { state: 'preparing', attempts: state.attempts, ...state.prepared === undefined ? {} : { prepared: state.prepared } }
    case 'prepared':
      if (state.state !== 'preparing' && state.state !== 'deterministic-ready') return state
      return { state: 'ready', prepared: event.payload, readyAt: event.now, attempts: state.attempts }
    case 'prepareFailed':
      if (state.state !== 'preparing') return state
      return {
        state: 'deterministic-ready',
        readyAt: event.now,
        attempts: state.attempts + 1,
        error: event.reason,
        ...event.deterministic === undefined ? {} : { prepared: event.deterministic },
      }
    case 'apply':
      if (state.state !== 'ready' && state.state !== 'deterministic-ready') return state
      return { ...state, state: 'applying' }
    case 'applied':
      if (state.state !== 'applying') return state
      return { state: 'applied', attempts: state.attempts }
    case 'stale': {
      if (state.state !== 'ready' && state.state !== 'deterministic-ready') return state
      // One re-prepare after a stale span, then the deterministic tier.
      if (state.attempts < 1) {
        return { state: 'preparing', attempts: state.attempts + 1, error: event.reason }
      }
      return {
        state: 'deterministic-ready',
        ...state.readyAt === undefined ? {} : { readyAt: state.readyAt },
        attempts: state.attempts + 1,
        error: event.reason,
      }
    }
    case 'emergency':
      return { state: 'emergency', attempts: state.attempts, error: event.reason }
    case 'reset':
      return initialFoldState()
  }
}

/** Live observation used by the apply-moment predicate. */
export interface ApplyObservation {
  /** The root turn has ended. */
  rootTurnEnded: boolean
  /** Number of subagents of this session tree still running. */
  runningSubagents: number
  /** Number of tool calls in flight. */
  toolsInFlight: number
  /** Current working-set tokens. */
  workingSetTokens: number
  /** Resolved hard limit. */
  hard: number
  /** Wall-clock time. */
  now: number
  /** `context.keeper.holdTimeoutSec`. */
  holdTimeoutSec: number
  /**
   * A background Keeper is still running for the prepared fold. The
   * deterministic floor is applyable, but the Keeper upgrade may still land, so
   * an ordinary turn-end apply moment holds until it settles.
   */
  keeperPending?: boolean
  /** A model switch to a smaller window needs the fold now. */
  modelSwitch?: boolean
  /** A cold-cache transition makes this the cheapest moment to break. */
  coldCacheOpportunity?: boolean
}

/** Why the apply moment was (not) reached. */
export type ApplyReason =
  | 'not-ready'
  | 'apply-moment'
  | 'holdTimeout'
  | 'hard'
  | 'modelSwitch'
  | 'coldCache'

/** Result of the apply-moment predicate. */
export interface ApplyDecision {
  apply: boolean
  reason: ApplyReason
}

/**
 * Decide whether a held fold may be applied now.
 *
 * Order per D3 §4 M3: the root turn ended with no subagent or tool in flight,
 * then the hold timeout, then the hard limit, then a model switch, then a
 * cold-cache opportunity. An `emergency` state always applies deterministically.
 */
export function shouldApply(state: FoldMachineState, observation: ApplyObservation): ApplyDecision {
  if (state.state === 'emergency') return { apply: true, reason: 'hard' }
  if (state.state !== 'ready' && state.state !== 'deterministic-ready') {
    return { apply: false, reason: 'not-ready' }
  }
  if (observation.rootTurnEnded && observation.runningSubagents === 0 && observation.toolsInFlight === 0) {
    // Hold the ordinary turn-end moment while the Keeper is still upgrading the
    // deterministic floor; the hold timeout/hard paths below still land it.
    if (observation.keeperPending !== true) return { apply: true, reason: 'apply-moment' }
  }
  const readyAt = state.readyAt ?? observation.now
  if (observation.now - readyAt >= Math.max(0, observation.holdTimeoutSec) * 1_000) {
    return { apply: true, reason: 'holdTimeout' }
  }
  if (observation.workingSetTokens >= observation.hard) return { apply: true, reason: 'hard' }
  if (observation.modelSwitch === true) return { apply: true, reason: 'modelSwitch' }
  if (observation.coldCacheOpportunity === true) return { apply: true, reason: 'coldCache' }
  return { apply: false, reason: 'not-ready' }
}

/** Result of the stale-span check. */
export interface StaleCheck {
  stale: boolean
  reason?: 'missing-seq' | 'already-folded' | 'changed-span' | 'changed-content'
}

/**
 * Check a prepared span against the current surface.
 *
 * A prepared fold is stale when any span seq disappeared, when the span was
 * already folded, or when the current seqs no longer equal the prepared seqs.
 */
export function checkSpanStale(
  prepared: FoldPreparedPayload,
  currentSeqs: readonly number[],
  foldedSeqs?: ReadonlySet<number>,
  currentDigest?: string,
): StaleCheck {
  const current = new Set(currentSeqs)
  for (const seq of prepared.span.seqs) {
    if (!current.has(seq)) return { stale: true, reason: 'missing-seq' }
    if (foldedSeqs?.has(seq) === true) return { stale: true, reason: 'already-folded' }
  }
  if (currentSeqs.length !== prepared.span.seqs.length) {
    return { stale: true, reason: 'changed-span' }
  }
  if (prepared.span.digest !== undefined && currentDigest !== undefined
    && prepared.span.digest !== currentDigest) {
    return { stale: true, reason: 'changed-content' }
  }
  return { stale: false }
}

/** Serialize a prepared payload for `context/fold-prepared`. */
export function serializeFoldPrepared(payload: FoldPreparedPayload): string {
  return JSON.stringify(payload)
}

/**
 * Restore a machine from a persisted payload after a restart.
 *
 * The restored state is `ready`; the caller still runs {@link checkSpanStale}
 * before {@link shouldApply}.
 */
export function restoreFoldState(raw: string | FoldPreparedPayload): FoldMachineState {
  let payload: FoldPreparedPayload
  try {
    payload = typeof raw === 'string' ? JSON.parse(raw) as FoldPreparedPayload : raw
  } catch {
    return initialFoldState()
  }
  if (!isPrepared(payload)) return initialFoldState()
  return { state: 'ready', prepared: payload, readyAt: payload.preparedAt, attempts: payload.attempt }
}

function isPrepared(value: unknown): value is FoldPreparedPayload {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  const span = record['span']
  if (typeof span !== 'object' || span === null) return false
  const spanRecord = span as Record<string, unknown>
  return Array.isArray(spanRecord['seqs'])
    && typeof spanRecord['fromTurn'] === 'number'
    && typeof record['preparedAt'] === 'number'
    && Array.isArray(record['chunks'])
}
