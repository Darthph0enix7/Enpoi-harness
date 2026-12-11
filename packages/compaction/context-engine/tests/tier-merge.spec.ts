import { describe, expect, it } from 'vitest'
import {
  buildTierMergeRequest,
  mergeCompartments,
  planTierMerge,
  type MergeableCompartment,
} from '../src/index.ts'

function compartment(index: number, overrides: Partial<MergeableCompartment> = {}): MergeableCompartment {
  return {
    id: `c${String(index)}`,
    epoch: 0,
    depth: 0,
    tier: 'keeper',
    title: `compartment ${String(index)}`,
    seqFrom: index * 10,
    seqTo: index * 10 + 9,
    createdAt: `2026-01-0${String(index + 1)}T00:00:00Z`,
    tokens: 10_000,
    directives: [{ seq: index * 10, quote: `directive ${String(index)}` }],
    files: [`src/f${String(index)}.ts`],
    commits: [`abc123${String(index)}`],
    originalIds: [`c${String(index)}`],
    ...overrides,
  }
}

describe('mergeCompartments', () => {
  it('keeps directives verbatim, unions seq ranges and original ids', () => {
    const merged = mergeCompartments(compartment(0), compartment(1), { currentEpoch: 5 })
    expect(merged.directives.map(directive => directive.quote)).toEqual(['directive 0', 'directive 1'])
    expect(merged.seqFrom).toBe(0)
    expect(merged.seqTo).toBe(19)
    expect(merged.originalIds).toEqual(expect.arrayContaining(['c0', 'c1']))
    expect(merged.merged).toBe(true)
    expect(merged.depth).toBe(1)
    expect(merged.files).toEqual(['src/f0.ts', 'src/f1.ts'])
  })

  it('degrades to a title-only stub beyond the depth limit', () => {
    const merged = mergeCompartments(
      compartment(0, { depth: 2 }),
      compartment(1, { depth: 2 }),
      { tierMaxDepth: 2 },
    )
    expect(merged.titleOnly).toBe(true)
    expect(merged.tier).toBe('tier-stub')
    expect(merged.directives).toHaveLength(2)
    expect(merged.title).toContain('tier stub')
  })
})

describe('planTierMerge', () => {
  it('does nothing when L2 is under budget', () => {
    const plan = planTierMerge({
      compartments: [compartment(0), compartment(1)],
      compartmentBudget: 100_000,
      currentEpoch: 10,
    })
    expect(plan.mergeCount).toBe(0)
    expect(plan.tokensAfter).toBe(plan.tokensBefore)
  })

  it('never merges younger than tierMinAgeEpochs', () => {
    const plan = planTierMerge({
      compartments: [compartment(0, { epoch: 9 }), compartment(1, { epoch: 9 })],
      compartmentBudget: 1,
      currentEpoch: 10,
      tierMinAgeEpochs: 3,
    })
    expect(plan.mergeCount).toBe(0)
  })

  it('merges oldest adjacent old compartments until the budget fits', () => {
    const items = Array.from({ length: 6 }, (_, index) => compartment(index, { epoch: 0 }))
    const plan = planTierMerge({
      compartments: items,
      compartmentBudget: 35_000,
      currentEpoch: 10,
      tierMinAgeEpochs: 3,
    })
    expect(plan.mergeCount).toBeGreaterThan(0)
    expect(plan.tokensAfter).toBeLessThanOrEqual(35_000)
    const ids = new Set(plan.resulting.flatMap(item => item.originalIds))
    for (const item of items) expect(ids.has(item.id)).toBe(true)
  })
})

describe('LLM-request variant', () => {
  it('renders a prompt and a deterministic fallback', () => {
    const request = buildTierMergeRequest({ a: compartment(0), b: compartment(1) })
    expect(request.system).toContain('verbatim')
    expect(request.user).toContain('COMPARTMENT A')
    expect(request.fallback.merged).toBe(true)
  })
})
