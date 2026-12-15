import { describe, expect, it } from 'vitest'
import { contextV2ProjectionDefinition } from '../src/v2-projection.ts'

/** Fold one event through the projection definition. */
function fold(state: ReturnType<typeof contextV2ProjectionDefinition.init>, event: { type: string; data?: unknown }) {
  return contextV2ProjectionDefinition.apply(state, event)
}

describe('contextV2 projection', () => {
  it('refreshes the shown limits from a prepared fold and keeps the digest/stub counts', () => {
    let state = contextV2ProjectionDefinition.init()
    state = fold(state, {
      type: 'context/digest',
      data: { digests: 1, digestedTurns: 3, stubs: 2, stubBatches: 1, soft: 250_000, hard: 800_000, target: 125_000 },
    })
    expect(state).toEqual({ soft: 250_000, hard: 800_000, target: 125_000, digests: 3, stubs: 2 })
    // A fold prepared under the current budget updates the limits shown by
    // Context Insights even when the pass wrote no digest record.
    state = fold(state, {
      type: 'context/fold-prepared',
      data: { prepared: { soft: 305_132, hard: 800_000, target: 152_566 } },
    })
    expect(state).toEqual({ soft: 305_132, hard: 800_000, target: 152_566, digests: 3, stubs: 2 })
    // An unrelated or malformed event leaves the state object untouched.
    expect(fold(state, { type: 'turn/end', data: {} })).toBe(state)
    expect(fold(state, { type: 'context/fold-prepared', data: { prepared: { soft: 'x' } } })).toBe(state)
  })
})
