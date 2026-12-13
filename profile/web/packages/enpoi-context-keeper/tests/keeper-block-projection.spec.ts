import { describe, expect, it } from 'vitest'
import {
  foldKeeperBlock,
  keeperBlockProjectionDefinition,
  MAX_COMPARTMENT_BODY_CHARS,
  MAX_KEEPER_COMPARTMENTS,
  type KeeperBlockState,
} from '../src/keeper-block-projection.ts'

/** Fresh projection state. */
function fresh(): KeeperBlockState {
  return keeperBlockProjectionDefinition.init()
}

describe('keeperBlock projection', () => {
  it('publishes the newest block with its source, version and time', () => {
    const state = foldKeeperBlock(fresh(), {
      type: 'context/keeper-block',
      data: { version: { version: 3, body: '## Current state\n- ship it', createdAt: '2026-12-13T10:00:00.000Z', source: 'keeper' } },
    })
    expect(state.block).toMatchObject({ version: 3, text: '## Current state\n- ship it', source: 'keeper', createdAt: Date.parse('2026-12-13T10:00:00.000Z') })
  })

  it('folds compartments newest-last, keeps their route, and bounds the tail', () => {
    let state = fresh()
    for (let index = 0; index < MAX_KEEPER_COMPARTMENTS + 5; index += 1) {
      state = foldKeeperBlock(state, {
        type: 'context/compartment',
        data: {
          compartment: {
            id: `c${index}`,
            title: `Compartment ${index}`,
            tier: index % 2 === 0 ? 'keeper' : 'deterministic',
            deterministic: index % 2 === 1,
            seqFrom: index * 10,
            seqTo: index * 10 + 9,
            createdAt: '2026-12-13T10:00:00.000Z',
            body: 'x'.repeat(MAX_COMPARTMENT_BODY_CHARS + 10),
            ...(index % 2 === 0 ? { sourceRoute: 'opencode-go/deepseek-v4.1-flash' } : {}),
          },
        },
      })
    }
    expect(state.compartments).toHaveLength(MAX_KEEPER_COMPARTMENTS)
    expect(state.compartments[0]?.id).toBe('c5')
    expect(state.compartments.at(-1)?.id).toBe(`c${MAX_KEEPER_COMPARTMENTS + 4}`)
    expect(state.compartments.at(-1)?.body).toHaveLength(MAX_COMPARTMENT_BODY_CHARS)
    expect(state.route).toBe('opencode-go/deepseek-v4.1-flash')
  })

  it('ignores unrelated events and keeps the reference', () => {
    const state = fresh()
    expect(foldKeeperBlock(state, { type: 'user/message', data: {} })).toBe(state)
    expect(foldKeeperBlock(state, { type: 'context/keeper-block', data: { version: { body: 7 } } })).toBe(state)
  })
})
