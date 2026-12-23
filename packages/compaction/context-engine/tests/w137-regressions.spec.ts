import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import {
  analyzeTail,
  buildDeterministicCompartment,
  createCompartmentEstimator,
  estimateCompartmentTokens,
  planFold,
  raiseBudgetForFixedLayers,
  renderBody,
  resolveBudget,
  spanTokens,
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
    // Both pairs stay whole: the newest pair 4/5 exceeds the cap by itself, so
    // it is left foldable whole instead of breaking the cap or splitting a
    // call from its result; pair 2/3 is foldable too.
    expect(foldable.has(2)).toBe(foldable.has(3))
    expect(foldable.has(4)).toBe(foldable.has(5))
    expect(foldable.has(4)).toBe(true)
    expect(foldable.has(2)).toBe(true)
    // The current user message is never foldable.
    expect(foldable.has(6)).toBe(false)
    expect(analysis.tailTokens).toBeLessThanOrEqual(200)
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
    expect(analysis.tailTokens).toBeLessThanOrEqual(500)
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


function callNode(seq: number, ids: readonly string[], scope: { turn: number; step: number }): FoldNode {
  return node(seq, 'N', '', 10, {
    type: 'assistant/message',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: {
      turn: scope.turn,
      step: scope.step,
      message: {
        role: 'assistant',
        id: `a-${String(seq)}`,
        content: ids.map(id => ({ type: 'tool-call', id, name: 'read', arguments: '{}' })),
      },
    },
  } as unknown as SessionEvent)
}

function resultNode(seq: number, id: string, tokens: number, scope: { turn: number; step: number }): FoldNode {
  return node(seq, 'T', 'x'.repeat(tokens * 4), tokens, {
    type: 'tool/result',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: {
      turn: scope.turn,
      step: scope.step,
      message: {
        role: 'tool',
        id: `r-${String(seq)}`,
        toolCallId: id,
        isError: false,
        content: [{ type: 'text', text: 'x'.repeat(tokens * 4) }],
      },
    },
  } as unknown as SessionEvent)
}

describe('W137 review point 3: unresolved and replaced tool calls', () => {
  it('does not let one unanswered tool call protect everything after it', () => {
    const nodes: FoldNode[] = [
      node(1, 'U', 'old', 5, userEvent(1, 'old')),
      callNode(2, ['lost-call'], { turn: 1, step: 1 }),
      ...toolPair(3, 100),
      ...toolPair(5, 100),
      ...toolPair(7, 100),
    ]
    const surface: FoldTurn[] = [
      { turn: 1, finished: true, nodes, events: [] },
      { turn: 2, finished: true, nodes: [node(9, 'U', 'now', 5, userEvent(9, 'now'))], events: [] },
    ]
    const analysis = analyzeTail(surface, 150)
    const foldable = seqsOf(analysis.runs.flat())
    expect(foldable.size).toBeGreaterThan(1)
    // The later pairs are still splittable; the unfinished call only fences
    // itself, not every later node.
    expect(foldable.has(3)).toBe(foldable.has(4))
    expect(analysis.tailTokens).toBeLessThanOrEqual(150)
  })

  it('treats a replacement event that is not a tool/result as abandoning the open call', () => {
    const replacement = node(3, 'S', 'digest replaced the result', 120, {
      type: 'user/message',
      seq: SessionSeq(3),
      time: 1_700_000_000_003,
      data: {
        role: 'user',
        id: 'replacement',
        content: [{ type: 'text', text: 'digest replaced the result' }],
        source: { kind: 'context-digest', of: [3] },
      },
    } as unknown as SessionEvent)
    const surface: FoldTurn[] = [
      {
        turn: 1,
        finished: true,
        nodes: [
          node(1, 'U', 'old', 5, userEvent(1, 'old')),
          callNode(2, ['replaced-call'], { turn: 1, step: 1 }),
          replacement,
          ...toolPair(4, 100, 2),
          ...toolPair(6, 100, 3),
        ],
        events: [],
      },
      { turn: 2, finished: true, nodes: [node(8, 'U', 'now', 5, userEvent(8, 'now'))], events: [] },
    ]
    const analysis = analyzeTail(surface, 150)
    const foldable = seqsOf(analysis.runs.flat())
    expect(foldable.size).toBeGreaterThan(1)
    expect(foldable.has(4)).toBe(foldable.has(5))
    expect(analysis.tailTokens).toBeLessThanOrEqual(150)
  })

  it('keeps every result for a repeated call id in the same unit', () => {
    const ids = ['same-call', 'same-call']
    const surface: FoldTurn[] = [
      {
        turn: 1,
        finished: true,
        nodes: [
          node(1, 'U', 'old', 5, userEvent(1, 'old')),
          callNode(2, ids, { turn: 1, step: 1 }),
          resultNode(3, 'same-call', 200, { turn: 1, step: 1 }),
          resultNode(4, 'same-call', 200, { turn: 1, step: 1 }),
          ...toolPair(5, 100, 2),
        ],
        events: [],
      },
      { turn: 2, finished: true, nodes: [node(7, 'U', 'now', 5, userEvent(7, 'now'))], events: [] },
    ]
    const analysis = analyzeTail(surface, 150)
    const foldable = seqsOf(analysis.runs.flat())
    // The repeated-id call and both results stay on the same side of the tail.
    expect(foldable.has(2)).toBe(foldable.has(3))
    expect(foldable.has(2)).toBe(foldable.has(4))
    expect(analysis.tailTokens).toBeLessThanOrEqual(150)
  })
})

describe('W137 review point 6: incremental estimator parity', () => {
  it('matches the exhaustive estimate for every prefix on random surfaces', () => {
    fc.assert(fc.property(
      fc.array(fc.record({
        nodes: fc.array(fc.record({
          kind: fc.constantFrom<FoldNodeKind>('U', 'R', 'S', 'E', 'trace', 'T', 'N'),
          text: fc.string({ maxLength: 120 }),
          tokens: fc.integer({ min: 1, max: 200 }),
        }), { minLength: 1, maxLength: 6 }),
      }), { minLength: 1, maxLength: 8 }),
      fc.integer({ min: 0, max: 120 }),
      fc.integer({ min: 50, max: 800 }),
      fc.integer({ min: 1, max: 3 }),
      (turnsInput, pasteKeepChars, detReportChars, tokenScale) => {
        let seq = 1
        const turns: FoldTurn[] = turnsInput.map((entry, index) => ({
          turn: index + 1,
          finished: true,
          startedAt: 1_700_000_000_000 + index * 1000,
          endedAt: 1_700_000_000_500 + index * 1000,
          nodes: entry.nodes.map(input => node(seq++, input.kind, input.text, input.tokens)),
          events: [],
        }))
        const options = { pasteKeepChars, detReportChars, factsTokens: 200, tokenScale }
        const estimator = createCompartmentEstimator(options)
        const prefix: FoldTurn[] = []
        for (const turn of turns) {
          estimator.add(turn)
          prefix.push(turn)
          expect(estimator.tokens()).toBe(estimateCompartmentTokens(prefix, options))
        }
      },
    ), { numRuns: 60 })
  })
})


describe('W137 review point 2: retained tool pairs stay paired after a fold', () => {


  it('keeps every matched call/result pair on the same side of a fold (random surfaces)', () => {
    fc.assert(fc.property(
      fc.array(fc.record({
        steps: fc.array(fc.record({
          kind: fc.constantFrom<'call' | 'result' | 'notice' | 'user' | 'answer'>('call', 'result', 'notice', 'user', 'answer'),
          id: fc.constantFrom('a', 'b', 'c'),
          tokens: fc.integer({ min: 5, max: 400 }),
          real: fc.boolean(),
        }), { minLength: 1, maxLength: 12 }),
      }), { minLength: 1, maxLength: 6 }),
      fc.integer({ min: 0, max: 1_500 }),
      fc.integer({ min: 0, max: 1_200 }),
      (turnInput, target, tail) => {
        let seq = 1
        const turns: FoldTurn[] = turnInput.map((entry, index) => {
          const nodes: FoldNode[] = []
          for (const item of entry.steps) {
            const at = seq++
            if (item.kind === 'call') {
              nodes.push(node(at, 'N', '', item.tokens, {
                type: 'assistant/message',
                seq: SessionSeq(at),
                time: 1,
                data: { turn: index + 1, step: 1, message: { role: 'assistant', id: `a${String(at)}`, content: [{ type: 'tool-call', id: item.id, name: 'read', arguments: '{}' }] } },
              } as unknown as SessionEvent))
            } else if (item.kind === 'result') {
              if (!item.real) continue
              nodes.push(node(at, 'T', 'r'.repeat(item.tokens * 4), item.tokens, {
                type: 'tool/result',
                seq: SessionSeq(at),
                time: 1,
                data: { turn: index + 1, step: 1, message: { role: 'tool', id: `r${String(at)}`, toolCallId: item.id, isError: false, content: [{ type: 'text', text: 'r'.repeat(item.tokens * 4) }] } },
              } as unknown as SessionEvent))
            } else if (item.kind === 'notice') {
              nodes.push(node(at, 'X', 'notice', item.tokens, {
                type: 'user/message',
                seq: SessionSeq(at),
                time: 1,
                data: { role: 'user', id: `n${String(at)}`, content: [{ type: 'text', text: 'notice' }], source: { kind: 'time-context' } },
              } as unknown as SessionEvent))
            } else if (item.kind === 'user') {
              nodes.push(node(at, 'U', 'user', item.tokens, userEvent(at, 'user')))
            } else {
              nodes.push(node(at, 'R', 'answer', item.tokens, {
                type: 'assistant/message',
                seq: SessionSeq(at),
                time: 1,
                data: { turn: index + 1, step: 1, message: { role: 'assistant', id: `ans${String(at)}`, content: [{ type: 'text', text: 'answer' }] } },
              } as unknown as SessionEvent))
            }
          }
          return { turn: index + 1, finished: true, nodes, events: [] }
        })
        // Pair each result with an earlier unmatched call of the same id.
        const pending = new Map<string, number[]>()
        const pairs: { call: number; result: number }[] = []
        for (const turn of turns) {
          for (const entry of turn.nodes) {
            const event = entry.event
            if (event?.type === 'assistant/message') {
              for (const block of event.data.message.content) {
                if (block.type !== 'tool-call') continue
                const list = pending.get(block.id) ?? []
                list.push(Number(entry.seq))
                pending.set(block.id, list)
              }
            } else if (event?.type === 'tool/result') {
              const data = event.data as { message?: { toolCallId?: unknown } }
              const id = typeof data.message?.toolCallId === 'string' ? data.message.toolCallId : undefined
              if (id === undefined) continue
              const list = pending.get(id)
              const callSeq = list?.shift()
              if (callSeq !== undefined) {
                pairs.push({ call: callSeq, result: Number(entry.seq) })
                pending.set(id, list ?? [])
              }
            }
          }
        }
        const plan = planFold(turns, { target, tail, factsTokens: 100 })
        const removed = new Set<number>((plan.spans ?? []).flatMap(span => span.seqs.map(Number)))
        const kept = new Set<number>()
        for (const turn of turns) for (const entry of turn.nodes) {
          if (!removed.has(Number(entry.seq))) kept.add(Number(entry.seq))
        }
        // Every originally matched call/result pair stays together: a retained
        // result has its retained call and the reverse. Unpaired dangling calls
        // or orphan results (original log lacked the mate) are exempt.
        for (const pair of pairs) {
          const keptCall = kept.has(pair.call)
          const keptResult = kept.has(pair.result)
          expect(keptCall).toBe(keptResult)
        }
      },
    ), { numRuns: 80 })
  })
})

describe('W137 review point 3: newest answer and current step survive an oversized unit', () => {
  it('protects the newest answer even when its atomic unit exceeds the tail cap', () => {
    const surface: FoldTurn[] = [
      { turn: 1, finished: true, nodes: [node(1, 'U', 'old', 5, userEvent(1, 'old')), ...toolPair(2, 500)], events: [] },
      {
        turn: 2,
        finished: true,
        nodes: [
          node(7, 'U', 'current', 5, userEvent(7, 'current')),
          ...toolPair(8, 200),
          node(10, 'R', 'the final answer', 1_500, {
            type: 'assistant/message',
            seq: SessionSeq(10),
            time: 1,
            data: { turn: 2, step: 2, message: { role: 'assistant', id: 'ans', content: [{ type: 'text', text: 'the final answer' }] } },
          } as unknown as SessionEvent),
        ],
        events: [],
      },
    ]
    const analysis = analyzeTail(surface, 100)
    const foldable = seqsOf(analysis.runs.flat())
    expect(foldable.has(10)).toBe(false)
    expect(foldable.has(7)).toBe(false)
    // The cap cannot take the oversized newest answer unit, so the tail reports
    // the honest reason rather than silently leaving recent history empty.
    expect(analysis.tailBelowHalf).toBe(true)
    expect(analysis.tailBelowHalfReason).toBe('oversized-unit')
  })

  it('keeps an oversized current step protected while older completed steps stay foldable', () => {
    const surface: FoldTurn[] = [
      {
        turn: 1,
        finished: false,
        nodes: [
          node(1, 'U', 'task', 5, userEvent(1, 'task')),
          ...toolPair(2, 500, 1),
          ...toolPair(4, 700, 2),
        ],
        events: [],
      },
    ]
    const analysis = analyzeTail(surface, 100)
    const foldable = seqsOf(analysis.runs.flat())
    expect(foldable.has(4)).toBe(false)
    expect(foldable.has(5)).toBe(false)
    expect(foldable.has(2)).toBe(foldable.has(3))
  })
})


describe('W137 review point 1: one plan covers every needed foldable run', () => {
  it('selects several runs oldest first and never includes the protected user/answer', () => {
    const surface: FoldTurn[] = [
      { turn: 1, finished: true, nodes: [node(1, 'U', 'old 1', 5, userEvent(1, 'old 1')), ...toolPair(2, 700)], events: [] },
      { turn: 2, finished: true, nodes: [node(4, 'U', 'old 2', 5, userEvent(4, 'old 2')), ...toolPair(5, 700)], events: [] },
      {
        turn: 3,
        finished: false,
        nodes: [
          node(20, 'U', 'current directive', 5, userEvent(20, 'current directive')),
          ...toolPair(21, 700, 1),
          node(23, 'R', 'current answer', 800, {
            type: 'assistant/message',
            seq: SessionSeq(23),
            time: 1,
            data: { turn: 3, step: 2, message: { role: 'assistant', id: 'a23', content: [{ type: 'text', text: 'current answer' }] } },
          } as unknown as SessionEvent),
        ],
        events: [],
      },
    ]
    const total = spanTokens(surface)
    // Target requires removing both the older history run and the completed
    // step run before the current answer.
    const plan = planFold(surface, { target: Math.round(total * 0.4), tail: 100 })
    expect(plan.spans?.length).toBe(2)
    expect(plan.spans?.[0]?.turns.map(turn => turn.turn)).toEqual([1, 2])
    expect(plan.spans?.[1]?.turns.map(turn => turn.turn)).toEqual([3])
    const seqs = new Set((plan.spans ?? []).flatMap(span => span.seqs.map(Number)))
    for (const protectedSeq of [20, 23]) expect(seqs.has(protectedSeq)).toBe(false)
    expect(plan.reason).toBe('target')
    expect(plan.projectedWorkingSet).toBeLessThanOrEqual(Math.round(total * 0.4))
  })
})


describe('W137 review point 6: protected whole unit contributes its whole token price', () => {
  it('charges every node of a unit that contains a protected entry', () => {
    // The newest answer is inside a safe unit that also contains a tool call
    // and its large result; protecting the answer protects the whole unit, so
    // protectedTokens must include the call and result tokens too.
    const surface: FoldTurn[] = [
      { turn: 1, finished: true, nodes: [node(1, 'U', 'old', 5, userEvent(1, 'old')), ...toolPair(2, 100)], events: [] },
      {
        turn: 2,
        finished: true,
        nodes: [
          node(10, 'U', 'current', 5, userEvent(10, 'current')),
          ...toolPair(11, 500),
          node(13, 'R', 'final answer', 30, {
            type: 'assistant/message',
            seq: SessionSeq(13),
            time: 1,
            data: { turn: 2, step: 2, message: { role: 'assistant', id: 'ans', content: [{ type: 'text', text: 'final answer' }] } },
          } as unknown as SessionEvent),
        ],
        events: [],
      },
    ]
    const analysis = analyzeTail(surface, 100)
    // The protected unit includes node 13 and any paired unit members; at
    // minimum the answer's 30 tokens are inside protectedTokens.
    expect(analysis.protectedTokens).toBeGreaterThanOrEqual(30)
    // If the call/result pair is joined with the answer (same unit), all of
    // its tokens count as protected rather than only the answer's 30.
    const foldable = seqsOf(analysis.runs.flat())
    const callAndResultJoined = !foldable.has(11) && !foldable.has(12)
    if (callAndResultJoined) {
      expect(analysis.protectedTokens).toBeGreaterThanOrEqual(30 + 10 + 500)
    }
  })
})
