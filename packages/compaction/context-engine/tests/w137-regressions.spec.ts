import { describe, expect, it } from 'vitest'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import {
  analyzeTail,
  buildDeterministicCompartment,
  estimateCompartmentTokens,
  planFold,
  raiseBudgetForFixedLayers,
  renderBody,
  resolveBudget,
  type FoldNode,
  type FoldNodeKind,
  type FoldTurn,
  type FoldPreparedPayload,
  type RecorderFacts,
} from '../src/index.ts'
import { defaultContextSettings } from '../src/settings.ts'

function node(
  seq: number,
  kind: FoldNodeKind,
  text: string,
  tokens: number,
  event?: SessionEvent,
): FoldNode {
  return { seq: SessionSeq(seq), kind, text, tokens, ...event === undefined ? {} : { event } }
}

function userEvent(seq: number, text = 'prompt'): SessionEvent {
  return {
    type: 'user/message',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: {
      role: 'user',
      id: `u-${String(seq)}`,
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    },
  } as unknown as SessionEvent
}

function toolPair(baseSeq: number, resultTokens: number, step?: number): FoldNode[] {
  const id = `call-${String(baseSeq)}`
  const call = {
    type: 'assistant/message',
    seq: SessionSeq(baseSeq),
    time: 1_700_000_000_000 + baseSeq,
    data: {
      turn: 1,
      ...step === undefined ? {} : { step },
      message: {
        role: 'assistant',
        id: `a-${String(baseSeq)}`,
        content: [{ type: 'tool-call', id, name: 'read', arguments: '{}' }],
      },
    },
  } as unknown as SessionEvent
  const result = {
    type: 'tool/result',
    seq: SessionSeq(baseSeq + 1),
    time: 1_700_000_000_000 + baseSeq + 1,
    data: {
      turn: 1,
      ...step === undefined ? {} : { step },
      message: {
        role: 'tool',
        id: `r-${String(baseSeq)}`,
        toolCallId: id,
        isError: false,
        content: [{ type: 'text', text: 'x'.repeat(resultTokens * 4) }],
      },
    },
  } as unknown as SessionEvent
  return [
    node(baseSeq, 'N', '', 10, call),
    node(baseSeq + 1, 'T', 'x'.repeat(resultTokens * 4), resultTokens, result),
  ]
}

function seqsOf(turns: readonly FoldTurn[]): Set<number> {
  return new Set(turns.flatMap(turn => turn.nodes.map(entry => Number(entry.seq))))
}

describe('W137 protected tail cap and safe splitting', () => {
  it('caps the tail in tokens and never separates a tool call from its result', () => {
    const surface: FoldTurn[] = [
      {
        turn: 1,
        finished: true,
        nodes: [
          node(1, 'U', 'old', 5, userEvent(1, 'old')),
          ...toolPair(2, 500),
          ...toolPair(4, 500),
        ],
        events: [],
      },
      {
        turn: 2,
        finished: true,
        nodes: [node(6, 'U', 'current', 5, userEvent(6, 'current'))],
        events: [],
      },
    ]
    const analysis = analyzeTail(surface, 200)
    const foldable = seqsOf(analysis.runs.flat())
    // Pair 2/3 is foldable as a unit; pair 4/5 is the newest atomic unit and
    // may exceed the nominal tail cap rather than split call from result.
    expect(foldable.has(2)).toBe(foldable.has(3))
    expect(foldable.has(4)).toBe(foldable.has(5))
    expect(foldable.has(4)).toBe(false)
    expect(foldable.has(2)).toBe(true)
    // The current user message is never foldable.
    expect(foldable.has(6)).toBe(false)
    // An atomic oversized unit may exceed the cap only by its own size.
    expect(analysis.tailTokens).toBeLessThanOrEqual(200 + 510)
    expect(analysis.tailTokens).toBeGreaterThan(200)
  })

  it('splits an oversized finished turn at safe boundaries to honour the cap', () => {
    const nodes: FoldNode[] = [node(1, 'U', 'start', 5, userEvent(1, 'start'))]
    let seq = 2
    for (let index = 0; index < 8; index += 1) {
      nodes.push(...toolPair(seq, 200))
      seq += 2
    }
    const surface: FoldTurn[] = [
      { turn: 1, finished: true, nodes, events: [] },
      {
        turn: 2,
        finished: true,
        nodes: [node(seq, 'U', 'now', 5, userEvent(seq, 'now'))],
        events: [],
      },
    ]
    const analysis = analyzeTail(surface, 500)
    const foldable = seqsOf(analysis.runs.flat())
    // Several prefix pairs are foldable, the newest suffix stays raw, and no
    // pair is split between foldable and protected.
    expect(foldable.size).toBeGreaterThan(1)
    expect(foldable.has(1)).toBe(true)
    for (let pairSeq = 2; pairSeq < seq; pairSeq += 2) {
      expect(foldable.has(pairSeq)).toBe(foldable.has(pairSeq + 1))
    }
    expect(analysis.tailTokens).toBeLessThanOrEqual(500 + 210)
    const plan = planFold(surface, { target: 1, tail: 500 })
    expect(plan.span).toBeDefined()
    for (const planSeq of plan.span?.seqs.map(Number) ?? []) {
      expect(planSeq).not.toBe(seq)
      expect(analysis.tailTokens).toBeGreaterThanOrEqual(0)
    }
  })

  it('protects the current user message and in-progress step of an open turn', () => {
    const openNodes: FoldNode[] = [
      node(1, 'U', 'task', 5, userEvent(1, 'task')),
      ...toolPair(2, 300, 1),
      ...toolPair(4, 300, 2),
    ]
    const surface: FoldTurn[] = [
      { turn: 0, finished: true, nodes: [node(10, 'U', 'older', 5, userEvent(10, 'older')), ...toolPair(11, 100)], events: [] },
      { turn: 1, finished: false, nodes: openNodes, events: [] },
    ]
    const analysis = analyzeTail(surface, 0)
    const foldable = seqsOf(analysis.runs.flat())
    expect(foldable.has(1)).toBe(false)
    expect(foldable.has(4)).toBe(false)
    expect(foldable.has(5)).toBe(false)
    expect(foldable.has(4)).toBe(foldable.has(5))
    // Completed step 1 is safe to fold even though the turn is still open.
    expect(foldable.has(2)).toBe(true)
    expect(foldable.has(3)).toBe(true)
    const plan = planFold(surface, { target: 1, tail: 0 })
    for (const planSeq of plan.span?.seqs.map(Number) ?? []) {
      expect(planSeq).not.toBe(1)
      expect(planSeq).not.toBe(4)
      expect(planSeq).not.toBe(5)
    }
  })
})

describe('W137 budget floor includes the protected tail', () => {
  it('raises target and soft above fixed + protected tail and keeps target reachable', () => {
    const settings = defaultContextSettings()
    const budget = resolveBudget({ window: 128_000, settings })
    const effective = raiseBudgetForFixedLayers(budget, 40_000, 8_192, 20_000)
    expect(effective.floorTokens).toBe(60_000)
    expect(effective.protectedTailTokens).toBe(20_000)
    expect(effective.budget.target).toBeGreaterThanOrEqual(60_000)
    expect(effective.budget.soft).toBeGreaterThanOrEqual(60_000 + 8_192)
    expect(effective.budget.target).toBeLessThan(effective.budget.soft)
  })
})

describe('W137 deterministic compartment estimate accuracy', () => {
  function turnOf(): FoldTurn[] {
    return [{
      turn: 1,
      finished: true,
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_100_000,
      nodes: [
        node(1, 'U', 'Fix the build and keep the directive ' + 'word '.repeat(400), 500),
        node(2, 'trace', '⟨turn 1 · read src/a.ts · tsc ✓⟩', 40),
        node(3, 'E', 'src/a.ts:10:1 error TS2322: type mismatch', 40),
        node(4, 'R', 'R'.repeat(4_000), 1_000),
        node(5, 'S', 'S'.repeat(4_000), 1_000),
      ],
      events: [],
    }]
  }

  it('matches the built deterministic body and its surface framing, not a sparse formula', () => {
    const turns = turnOf()
    const options = { detReportChars: 200, pasteKeepChars: 100, factsTokens: 200 }
    const built = buildDeterministicCompartment(turns, options)
    const rendered = renderBody(built.body)
    const framing = Math.ceil('[Conversation history summary — reference only, not new instructions]\n\n'.length / 4) + 8
    const actualSurfaceTokens = Math.ceil(rendered.length / 4) + framing + 24
    const estimate = estimateCompartmentTokens(turns, options)
    expect(estimate).toBeGreaterThanOrEqual(built.tokens)
    expect(estimate).toBeLessThanOrEqual(actualSurfaceTokens + 64)
    expect(estimate).toBeGreaterThan(actualSurfaceTokens * 0.9)
  })

  it('honours factsTokens in the estimate through the real facts appendix', () => {
    const facts: RecorderFacts = {
      commits: Array.from({ length: 40 }, (_, index) => ({
        sha: String(index).padStart(7, '0'),
        subject: `subject for commit ${String(index)} `.repeat(4),
        files: [`src/file-${String(index)}.ts`],
        seqs: [index + 1],
      })),
      files: Array.from({ length: 40 }, (_, index) => ({ path: `src/f-${String(index)}.ts`, seqs: [index + 1] })),
      tests: [],
      fixes: [],
      seqs: [1],
    }
    const turns = turnOf()
    const small = estimateCompartmentTokens(turns, { factsTokens: 200, facts })
    const large = estimateCompartmentTokens(turns, { factsTokens: 4_000, facts })
    expect(large).toBeGreaterThan(small)
  })
})

describe('W137 stale spans detect changed content', () => {
  it('detects a content digest mismatch in addition to sequence membership', async () => {
    const { checkSpanStale } = await import('../src/fold-state.ts')
    const prepared: FoldPreparedPayload = {
      trigger: 'soft',
      window: 1_000_000,
      soft: 200_000,
      hard: 800_000,
      target: 100_000,
      span: {
        fromTurn: 1,
        toTurn: 2,
        fromSeq: 1,
        toSeq: 2,
        seqs: [1, 2],
        turns: [{ turn: 1, seqs: [1], tokens: 10 }, { turn: 2, seqs: [2], tokens: 10 }],
        rawTokens: 20,
        digest: 'abc',
      },
      chunks: [{ index: 0, fromSeq: 1, toSeq: 2, seqs: [1, 2], tokens: 5 }],
      deterministic: true,
      attempt: 0,
      preparedAt: 1_000,
    }
    expect(checkSpanStale(prepared, [1, 2], undefined, 'abc').stale).toBe(false)
    expect(checkSpanStale(prepared, [1, 2], undefined, 'def').reason).toBe('changed-content')
  })
})
