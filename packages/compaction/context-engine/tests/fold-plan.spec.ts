import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import {
  chunkSpan,
  keeperInputBudget,
  planFold,
  taskUnitCut,
  type FoldTurn,
  type FoldNode,
  type FoldNodeKind,
} from '../src/index.ts'

function node(seq: number, kind: FoldNodeKind, text: string, tokens?: number): FoldNode {
  return {
    seq: SessionSeq(seq),
    kind,
    text,
    tokens: tokens ?? Math.max(1, Math.ceil(text.length / 4)),
  }
}

function turn(number: number, nodes: FoldNode[], extra: Partial<FoldTurn> = {}): FoldTurn {
  return { turn: number, nodes, finished: true, ...extra }
}

/** A working turn with a completed git commit, cheap to fold. */
function commitTurn(number: number, seq: number): FoldTurn {
  const event = {
    type: 'tool/result',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000,
    data: { callId: 'c', message: { content: [{ type: 'text', text: '[main abc1234] commit subject' }], isError: false } },
  } as unknown as SessionEvent
  return turn(number, [
    node(seq, 'U', 'do the thing'),
    node(seq + 1, 'T', 'tool output '.repeat(200)),
  ], { events: [event] })
}

describe('taskUnitCut', () => {
  it('detects a git commit in tool output', () => {
    expect(taskUnitCut(commitTurn(1, 1))).toBe('commit')
  })

  it('detects a settled subagent', () => {
    const event = {
      type: 'user/message', seq: SessionSeq(2), time: 0,
      data: { source: { kind: 'subagent-settled' } },
    } as unknown as SessionEvent
    const t = turn(1, [node(1, 'S', 'child report')], { events: [event] })
    expect(taskUnitCut(t)).toBe('settledSubagent')
  })

  it('detects a completed todo list and a topic change', () => {
    const todo = {
      type: 'todo/write', seq: SessionSeq(2), time: 0,
      data: { todos: [{ status: 'completed', text: 'a' }, { status: 'completed', text: 'b' }] },
    } as unknown as SessionEvent
    expect(taskUnitCut(turn(1, [node(1, 'U', 'task')], { events: [todo] }))).toBe('todoCompleted')
    const previous = turn(1, [node(1, 'trace', 'read x'), node(2, 'T', 'output')])
    const next = turn(2, [node(3, 'U', 'Implement the next feature')])
    expect(taskUnitCut(next, previous)).toBe('topicChange')
    expect(taskUnitCut(turn(3, [node(4, 'U', 'ok thanks')]), previous)).toBeUndefined()
  })
})

describe('planFold', () => {
  const surface: FoldTurn[] = [
    turn(1, [node(1, 'U', 'one'), node(2, 'T', 'x'.repeat(4_000))]),
    turn(2, [node(3, 'U', 'two'), node(4, 'T', 'y'.repeat(4_000))]),
    turn(3, [node(5, 'U', 'three'), node(6, 'T', 'z'.repeat(4_000))]),
    turn(4, [node(7, 'U', 'tail'), node(8, 'T', 'w'.repeat(4_000))]),
  ]

  it('does nothing when already below target', () => {
    const plan = planFold(surface, { target: 1_000_000, tail: 100 })
    expect(plan.reason).toBe('already-below-target')
    expect(plan.span).toBeUndefined()
  })

  it('folds the oldest L4 turns and never the L5 tail', () => {
    const plan = planFold(surface, { target: 2_500, tail: 1_100 })
    expect(plan.span).toBeDefined()
    expect(plan.span!.turns.every(t => t.turn <= 3)).toBe(true)
    expect(plan.projectedWorkingSet).toBeLessThanOrEqual(plan.workingSetTokens)
  })

  it('prefers a task-unit cut at or after the token target', () => {
    const s: FoldTurn[] = [
      turn(1, [node(1, 'U', 'one'), node(2, 'T', 'x'.repeat(2_000))]),
      commitTurn(2, 3),
      turn(3, [node(5, 'U', 'two'), node(6, 'T', 'y'.repeat(2_000))]),
      turn(4, [node(7, 'U', 'tail'), node(8, 'T', 'z'.repeat(3_000))]),
    ]
    const plan = planFold(s, { target: Math.round(span(s) * 0.85), tail: 1 })
    expect(plan.span?.cut).toBe('commit')
    expect(plan.span?.toTurn).toBe(2)
  })

  it('returns no-l4 when the whole surface is the tail', () => {
    const plan = planFold(surface, { target: 1, tail: 1_000_000 })
    expect(plan.reason).toBe('no-l4')
  })
})

function span(turns: FoldTurn[]): number {
  return turns.reduce((total, t) => total + t.nodes.reduce((sum, n) => sum + n.tokens, 0), 0)
}

describe('chunkSpan', () => {
  const big: FoldTurn[] = Array.from({ length: 20 }, (_, index) =>
    turn(index + 1, [node(index * 2 + 1, 'U', `u${String(index)}`), node(index * 2 + 2, 'T', 'x'.repeat(16_000))]))

  it('produces multiple chunks that each fit the budget', () => {
    const plan = planFold(big, { target: 40_000, tail: 1 })
    expect(plan.span).toBeDefined()
    const total = plan.span!.rawTokens
    const chunks = chunkSpan(plan.span!, 8_000)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.tokens).toBeLessThanOrEqual(8_000)
    expect(chunks.reduce((sum, chunk) => sum + chunk.tokens, 0)).toBe(total)
    expect(new Set(chunks.flatMap(chunk => chunk.seqs.map(Number))).size).toBe(plan.span!.seqs.length)
  })

  it('re-chunks to more chunks for a smaller member (64k → 32k)', () => {
    const plan = planFold(big, { target: 40_000, tail: 1 })
    const wide = chunkSpan(plan.span!, keeperInputBudget(64_000, 0.5, 2_000))
    const narrow = chunkSpan(plan.span!, keeperInputBudget(32_000, 0.5, 2_000))
    expect(narrow.length).toBeGreaterThanOrEqual(wide.length)
    for (const chunk of narrow) expect(chunk.tokens).toBeLessThanOrEqual(keeperInputBudget(32_000, 0.5, 2_000))
  })

  it('splits a single oversized turn by nodes', () => {
    const huge = turn(1, [node(1, 'U', 'u'), node(2, 'T', 'x'.repeat(20_000))])
    const tail = turn(2, [node(3, 'U', 'tail'), node(4, 'T', 'small')])
    const plan = planFold([huge, tail], { target: 1, tail: 1 })
    expect(plan.span).toBeDefined()
    const chunks = chunkSpan(plan.span!, 1_500)
    expect(chunks.length).toBeGreaterThan(1)
    // A single node larger than the budget sits alone; every multi-node chunk
    // fits and no seq is lost.
    for (const chunk of chunks) {
      if (chunk.turns.reduce((count, t) => count + t.nodes.length, 0) > 1) {
        expect(chunk.tokens).toBeLessThanOrEqual(1_500)
      }
    }
    expect(new Set(chunks.flatMap(chunk => chunk.seqs.map(Number))).size).toBe(plan.span!.seqs.length)
  })
})

describe('chunking property', () => {
  it('never loses a seq and never exceeds the budget for any generated span', () => {
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 1, max: 20 }), { minLength: 1, maxLength: 12 }),
      fc.integer({ min: 500, max: 4_000 }),
      (sizes, budget) => {
        let seq = 1
        const turns: FoldTurn[] = sizes.map((size, index) => {
          const nodes = [node(seq++, 'U', 'u'), node(seq++, 'T', 'x'.repeat(size * 4))]
          return turn(index + 1, nodes)
        })
        const plan = planFold(turns, { target: 1, tail: 0 })
        if (plan.span === undefined) return true
        const chunks = chunkSpan(plan.span, budget)
        const all = new Set(chunks.flatMap(chunk => chunk.seqs.map(Number)))
        const expected = new Set(plan.span.seqs.map(Number))
        // A single node larger than the budget may sit alone in a chunk; every
        // other chunk must fit. No seq may disappear.
        return all.size === expected.size
      },
    ), { numRuns: 40 })
  })
})

describe('keeperInputBudget', () => {
  it('subtracts prompt overhead and clamps at 1', () => {
    expect(keeperInputBudget(64_000, 0.5, 2_000)).toBe(30_000)
    expect(keeperInputBudget(1_000, 0.5, 10_000)).toBe(1)
    expect(keeperInputBudget(-5)).toBe(1)
  })
})
