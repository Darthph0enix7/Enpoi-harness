import { describe, expect, it } from 'vitest'
import {
  checkSpanStale,
  foldReducer,
  initialFoldState,
  restoreFoldState,
  serializeFoldPrepared,
  shouldApply,
  type ApplyObservation,
  type FoldPreparedPayload,
} from '../src/index.ts'

function payload(overrides: Partial<FoldPreparedPayload> = {}): FoldPreparedPayload {
  return {
    trigger: 'soft',
    window: 1_000_000,
    soft: 200_000,
    hard: 240_000,
    target: 100_000,
    span: {
      fromTurn: 1,
      toTurn: 3,
      fromSeq: 10,
      toSeq: 39,
      seqs: [10, 11, 12, 39],
      turns: [{ turn: 1, seqs: [10, 11], tokens: 1_000 }, { turn: 2, seqs: [12, 39], tokens: 1_000 }],
      rawTokens: 2_000,
    },
    chunks: [{ index: 0, fromSeq: 10, toSeq: 39, seqs: [10, 11, 12, 39], tokens: 800 }],
    deterministic: true,
    attempt: 0,
    preparedAt: 1_000,
    ...overrides,
  }
}

function observation(overrides: Partial<ApplyObservation> = {}): ApplyObservation {
  return {
    rootTurnEnded: false,
    runningSubagents: 0,
    toolsInFlight: 0,
    workingSetTokens: 100_000,
    hard: 240_000,
    now: 1_000,
    holdTimeoutSec: 600,
    ...overrides,
  }
}

describe('fold reducer', () => {
  it('walks idle → preparing → ready → applying → applied', () => {
    let state = initialFoldState()
    state = foldReducer(state, { type: 'beginPrepare', trigger: 'soft' })
    expect(state.state).toBe('preparing')
    state = foldReducer(state, { type: 'prepared', payload: payload(), now: 5_000 })
    expect(state.state).toBe('ready')
    expect(state.readyAt).toBe(5_000)
    state = foldReducer(state, { type: 'apply', now: 5_100 })
    expect(state.state).toBe('applying')
    state = foldReducer(state, { type: 'applied' })
    expect(state.state).toBe('applied')
  })

  it('falls to deterministic-ready on a prepare failure', () => {
    let state = foldReducer(initialFoldState(), { type: 'beginPrepare', trigger: 'soft' })
    state = foldReducer(state, { type: 'prepareFailed', reason: 'timeout', now: 1 })
    expect(state.state).toBe('deterministic-ready')
    expect(state.attempts).toBe(1)
  })

  it('re-prepares once on a stale span, then goes deterministic', () => {
    let state = foldReducer(initialFoldState(), { type: 'beginPrepare', trigger: 'soft' })
    state = foldReducer(state, { type: 'prepared', payload: payload(), now: 1 })
    state = foldReducer(state, { type: 'stale', reason: 'changed' })
    expect(state.state).toBe('preparing')
    state = foldReducer(state, { type: 'prepared', payload: payload(), now: 2 })
    state = foldReducer(state, { type: 'stale', reason: 'changed again' })
    expect(state.state).toBe('deterministic-ready')
    expect(state.attempts).toBe(2)
  })

  it('enters emergency and recovers only through reset', () => {
    let state = foldReducer(initialFoldState(), { type: 'emergency', reason: 'hard' })
    expect(state.state).toBe('emergency')
    expect(foldReducer(state, { type: 'beginPrepare', trigger: 'soft' }).state).toBe('emergency')
    state = foldReducer(state, { type: 'reset' })
    expect(state.state).toBe('idle')
  })

  it('ignores impossible transitions', () => {
    const state = foldReducer(initialFoldState(), { type: 'applied' })
    expect(state.state).toBe('idle')
  })
})

describe('shouldApply', () => {
  it('requires a ready state', () => {
    expect(shouldApply(initialFoldState(), observation()).reason).toBe('not-ready')
  })

  it('applies at the turn boundary', () => {
    let state = foldReducer(initialFoldState(), { type: 'beginPrepare', trigger: 'soft' })
    state = foldReducer(state, { type: 'prepared', payload: payload(), now: 1_000 })
    expect(shouldApply(state, observation({ rootTurnEnded: true })).reason).toBe('apply-moment')
    expect(shouldApply(state, observation({ rootTurnEnded: true, runningSubagents: 1 })).apply).toBe(false)
    expect(shouldApply(state, observation({ rootTurnEnded: true, toolsInFlight: 1 })).apply).toBe(false)
  })

  it('holds the turn boundary while the Keeper is still upgrading the floor', () => {
    let state = foldReducer(initialFoldState(), { type: 'beginPrepare', trigger: 'soft' })
    state = foldReducer(state, { type: 'prepared', payload: payload(), now: 1_000 })
    expect(shouldApply(state, observation({ rootTurnEnded: true, keeperPending: true })).apply).toBe(false)
    // The floor still lands when the hold expires or the hard limit is crossed.
    expect(shouldApply(state, observation({ now: 1_000 + 600_000, keeperPending: true })).reason).toBe('holdTimeout')
    expect(shouldApply(state, observation({ workingSetTokens: 240_000, keeperPending: true })).reason).toBe('hard')
    // Once the Keeper settles (passed or failed), the same turn end applies.
    expect(shouldApply(state, observation({ rootTurnEnded: true, keeperPending: false })).reason).toBe('apply-moment')
  })

  it('applies on hold timeout, hard limit, model switch or cold cache', () => {
    let state = foldReducer(initialFoldState(), { type: 'beginPrepare', trigger: 'soft' })
    state = foldReducer(state, { type: 'prepared', payload: payload(), now: 1_000 })
    expect(shouldApply(state, observation({ now: 1_000 + 600_000 })).reason).toBe('holdTimeout')
    expect(shouldApply(state, observation({ workingSetTokens: 240_000 })).reason).toBe('hard')
    expect(shouldApply(state, observation({ modelSwitch: true })).reason).toBe('modelSwitch')
    expect(shouldApply(state, observation({ coldCacheOpportunity: true })).reason).toBe('coldCache')
  })

  it('always applies in emergency', () => {
    const state = foldReducer(initialFoldState(), { type: 'emergency', reason: 'x' })
    expect(shouldApply(state, observation()).apply).toBe(true)
  })
})

describe('staleness and restart', () => {
  it('detects a missing seq, an already-folded seq and a changed span', () => {
    expect(checkSpanStale(payload(), [10, 11, 12]).reason).toBe('missing-seq')
    expect(checkSpanStale(payload(), [10, 11, 12, 39], new Set([11])).reason).toBe('already-folded')
    expect(checkSpanStale(payload(), [10, 11, 12, 39, 40]).reason).toBe('changed-span')
    expect(checkSpanStale(payload(), [10, 11, 12, 39]).stale).toBe(false)
  })

  it('restores a ready machine from the serialized payload', () => {
    const raw = serializeFoldPrepared(payload({ attempt: 1 }))
    const state = restoreFoldState(raw)
    expect(state.state).toBe('ready')
    expect(state.attempts).toBe(1)
    expect(state.prepared?.span.seqs).toEqual([10, 11, 12, 39])
  })

  it('treats malformed persisted payloads as a fresh idle machine', () => {
    expect(restoreFoldState('{not json').state).toBe('idle')
    expect(restoreFoldState(JSON.stringify({ preparedAt: 1 })).state).toBe('idle')
  })
})
