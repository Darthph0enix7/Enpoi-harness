import { describe, expect, it } from 'vitest'
import { applyContextRunEvent, contextRunsFromState, createContextRunsState, deriveContextRuns, type ContextRunEvent } from '../src/context-runs.ts'

function event(seq: number, type: string, data: unknown, time = seq * 1_000): ContextRunEvent {
  return { seq, time, type, data }
}

describe('deriveContextRuns', () => {
  it('groups a fold transaction into one run with its compartment count', () => {
    const runs = deriveContextRuns([
      event(1, 'compaction/start', { compactionId: 'c1', turn: 3 }),
      event(2, 'context/compartment', { compartment: { id: 'a' } }),
      event(3, 'context/compartment', { compartment: { id: 'b' } }),
      event(4, 'compaction/summary', {
        compactionId: 'c1', provider: 'kilo', model: 'free-group', shadowedSeqs: [1, 2],
      }),
      event(5, 'compaction/telemetry', {
        compactionId: 'c1', phase: 'end', trigger: 'soft', durationMs: 10_800,
        totalTokensBefore: 145_000, totalTokensAfter: 39_000,
      }),
      event(6, 'compaction/end', { compactionId: 'c1', turn: 3 }),
    ])
    expect(runs).toEqual([{
      compactionId: 'c1',
      seq: 4,
      time: 4_000,
      trigger: 'soft',
      provider: 'kilo',
      model: 'free-group',
      durationMs: 10_800,
      tokensBefore: 145_000,
      tokensAfter: 39_000,
      ok: true,
      compartments: 2,
      keeper: true,
    }])
  })

  it('counts v2 compartments appended before compaction/start and reports a Keeper run from its compartment tier', () => {
    const runs = deriveContextRuns([
      event(1, 'context/fold-prepared', { prepared: {} }),
      event(2, 'context/compartment', { compartment: { id: 'det-1', tier: 'deterministic', deterministic: true } }),
      event(3, 'compaction/start', { compactionId: 'c1' }),
      event(4, 'compaction/summary', { compactionId: 'c1', provider: '', model: '' }),
      event(5, 'compaction/telemetry', { compactionId: 'c1', phase: 'end', trigger: 'pressure', durationMs: 51 }),
      event(6, 'compaction/end', { compactionId: 'c1' }),
      event(10, 'context/compartment', {
        compartment: { id: 'keeper-7-9', tier: 'keeper', deterministic: false, sourceRoute: 'kilo/meta/muse-ember-1.1:free' },
      }),
      event(11, 'compaction/start', { compactionId: 'c2' }),
      event(12, 'compaction/summary', { compactionId: 'c2' }),
      event(13, 'compaction/end', { compactionId: 'c2' }),
    ])
    expect(runs.map(run => ({ id: run.compactionId, compartments: run.compartments, keeper: run.keeper, provider: run.provider, model: run.model }))).toEqual([
      { id: 'c2', compartments: 1, keeper: true, provider: 'kilo', model: 'meta/muse-ember-1.1:free' },
      { id: 'c1', compartments: 1, keeper: undefined, provider: undefined, model: undefined },
    ])
  })

  it('keeps the transaction facts when a lazy after-telemetry record follows', () => {
    const runs = deriveContextRuns([
      event(1, 'compaction/start', { compactionId: 'c1' }),
      event(2, 'compaction/summary', { compactionId: 'c1' }),
      event(3, 'compaction/telemetry', {
        compactionId: 'c1', phase: 'end', trigger: 'hard', durationMs: 4_000, totalTokensBefore: 200_000, totalTokensAfter: 50_000,
      }),
      event(4, 'compaction/telemetry', { compactionId: 'c1', phase: 'after', trigger: 'hard' }),
    ])
    expect(runs[0]).toMatchObject({ trigger: 'hard', durationMs: 4_000, tokensBefore: 200_000, tokensAfter: 50_000, seq: 2 })
  })

  it('marks a failed transaction and sorts newest first', () => {
    const runs = deriveContextRuns([
      event(1, 'compaction/start', { compactionId: 'old' }),
      event(2, 'compaction/summary', { compactionId: 'old' }),
      event(3, 'compaction/end', { compactionId: 'old', error: 'model failed' }),
      event(10, 'compaction/start', { compactionId: 'new' }),
      event(11, 'compaction/summary', { compactionId: 'new' }),
      event(12, 'compaction/end', { compactionId: 'new' }),
    ])
    expect(runs.map(run => run.compactionId)).toEqual(['new', 'old'])
    expect(runs[1]).toMatchObject({ ok: false, trigger: 'pressure' })
    expect(runs[0]).toMatchObject({ ok: true })
  })

  it('drops malformed or positionless records', () => {
    expect(deriveContextRuns([
      event(1, 'compaction/summary', { compactionId: '' }),
      event(2, 'compaction/telemetry', { compactionId: 'x' }),
      event(3, 'compaction/start', { compactionId: 'x' }),
    ])).toEqual([{
      compactionId: 'x', seq: 3, time: 3_000, trigger: 'pressure', ok: true, compartments: 0,
    }])
  })
})

it('exposes a visible Keeper failure and prefers the provider-equivalent post-fold size', () => {
    const runs = deriveContextRuns([
      event(1, 'context/compartment', { compartment: { id: 'det-1', tier: 'deterministic', deterministic: true } }),
      event(2, 'compaction/start', { compactionId: 'c1' }),
      event(3, 'compaction/summary', { compactionId: 'c1', provider: '', model: '' }),
      event(4, 'compaction/telemetry', {
        compactionId: 'c1', phase: 'end', trigger: 'soft', foldTier: 'deterministic', keeperStatus: 'failed',
        totalTokensBefore: 351_535, totalTokensAfter: 291_282, projectedTokensAfter: 150_000,
        keeperFailure: { provider: 'dead', model: 'seat', reason: 'AUTH 401: subscription ended' },
      }),
      event(5, 'compaction/end', { compactionId: 'c1' }),
    ])
    expect(runs[0]).toMatchObject({
      keeperFailed: true,
      keeperFailure: { provider: 'dead', model: 'seat', reason: 'AUTH 401: subscription ended' },
      tokensBefore: 351_535,
      tokensAfter: 150_000,
    })
})

describe('incremental context-run state', () => {
  it('folds an ordered live stream into the same runs as a full derive', () => {
    const events: ContextRunEvent[] = [
      event(1, 'compaction/start', { compactionId: 'c1' }),
      event(2, 'context/compartment', {}),
      event(3, 'compaction/summary', { compactionId: 'c1' }),
      event(4, 'compaction/telemetry', { compactionId: 'c1', phase: 'end', trigger: 'soft' }),
      event(5, 'compaction/end', { compactionId: 'c1' }),
    ]
    const state = createContextRunsState()
    for (const item of events) applyContextRunEvent(state, item)
    expect(contextRunsFromState(state)).toEqual(deriveContextRuns(events))
    // A replayed/duplicate seq never double-counts a compartment.
    applyContextRunEvent(state, events[1]!)
    expect(contextRunsFromState(state)[0]?.compartments).toBe(1)
  })
})
