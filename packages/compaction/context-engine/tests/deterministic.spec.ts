import { describe, expect, it } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import {
  buildDeterministicCompartment,
  estimateCompartmentTokens,
  planEscalation,
  renderBody,
  type FoldNode,
  type FoldNodeKind,
  type FoldTurn,
} from '../src/index.ts'

function node(seq: number, kind: FoldNodeKind, text: string, tokens?: number): FoldNode {
  return { seq: SessionSeq(seq), kind, text, tokens: tokens ?? Math.max(1, Math.ceil(text.length / 4)) }
}

function turn(number: number, nodes: FoldNode[], extra: Partial<FoldTurn> = {}): FoldTurn {
  return { turn: number, nodes, finished: true, startedAt: 1_700_000_000_000, endedAt: 1_700_000_100_000, ...extra }
}

const trace = '⟨turn 1 · 3 tools · edited src/session.ts · tsc ✓ · commit b55fdfcd40⟩'

describe('buildDeterministicCompartment', () => {
  const turns: FoldTurn[] = [
    turn(1, [
      node(1, 'U', 'Fix src/session.ts. ' + 'context '.repeat(500)),
      node(2, 'trace', trace),
      node(3, 'E', 'src/session.ts:118:9 - error TS2345: bad type'),
      node(4, 'R', 'R'.repeat(4_000), 1_000),
      node(5, 'S', 'S'.repeat(4_000), 1_000),
    ]),
  ]

  it('is flagged deterministic and titled from the first user message plus dates', () => {
    const compartment = buildDeterministicCompartment(turns, { pasteKeepChars: 100 })
    expect(compartment.deterministic).toBe(true)
    expect(compartment.tier).toBe('deterministic')
    expect(compartment.title).toContain('Fix src/session.ts')
    expect(compartment.title).toContain('2023-11-14')
  })

  it('keeps every user message verbatim or as head + pointer', () => {
    const compartment = buildDeterministicCompartment(turns, { pasteKeepChars: 100 })
    expect(compartment.body.directives).toHaveLength(1)
    const quote = compartment.body.directives[0]!.quote
    expect(quote.startsWith('Fix src/session.ts.')).toBe(true)
    expect(quote).toContain('ctx_expand seq 1')
  })

  it('keeps trace and error lines, and cuts R/S with a pointer', () => {
    const compartment = buildDeterministicCompartment(turns, { detReportChars: 100 })
    expect(compartment.body.traces).toEqual([trace])
    expect(compartment.body.errors.join('\n')).toContain('TS2345')
    expect(compartment.body.reports).toHaveLength(2)
    for (const report of compartment.body.reports) {
      expect(report.truncated).toBe(true)
      expect(report.text).toContain(`ctx_expand seq ${String(report.seq)}`)
    }
  })

  it('always attaches an appendix with files, commits, codes and commands', () => {
    const compartment = buildDeterministicCompartment(turns)
    expect(compartment.body.appendix.files).toContain('src/session.ts')
    expect(compartment.body.appendix.commits).toContain('b55fdfcd40')
    expect(compartment.body.appendix.errorCodes).toContain('TS2345')
    expect(compartment.body.appendix.testCommands.length).toBeGreaterThan(0)
    expect(renderBody(compartment.body)).toContain('appendix:')
  })

  it('estimates a price close to the built body and monotone in span size', () => {
    const estimate = estimateCompartmentTokens(turns, { detReportChars: 100 })
    expect(estimate).toBeLessThan(compartmentSize(turns) * 1.5)
    const more = [...turns, turn(2, [node(6, 'U', 'second'), node(7, 'trace', 'other')])]
    expect(estimateCompartmentTokens(more)).toBeGreaterThanOrEqual(estimate)
  })

  it('prices the deterministic U floor at the paste head, not the whole paste', () => {
    const short = turn(1, [node(2, 'U', 'small instruction')])
    const long = turn(1, [node(2, 'U', 'x'.repeat(4_000))])
    const delta = estimateCompartmentTokens([long], { pasteKeepChars: 2_000 })
      - estimateCompartmentTokens([short], { pasteKeepChars: 2_000 })
    expect(delta).toBeGreaterThan(400)
  })

  function compartmentSize(input: FoldTurn[]): number {
    return buildDeterministicCompartment(input).tokens
  }
})

describe('escalation ladder', () => {
  const l5 = [
    { seq: 1, tokens: 5_000 },
    { seq: 2, tokens: 5_000 },
    { seq: 3, tokens: 5_000 },
    { seq: 4, tokens: 5_000 },
    { seq: 5, tokens: 100 },
    { seq: 6, tokens: 100 },
  ]
  const compartments = Array.from({ length: 4 }, (_, index) => ({
    id: `c${String(index)}`, epoch: 0, depth: 0, title: `title ${String(index)}`,
    seqFrom: index * 10, seqTo: index * 10 + 9, tokens: 10_000,
    directives: ['keep me verbatim'], files: ['a.ts'], commits: ['abc1234'], originalIds: [`c${String(index)}`],
  }))

  it('stubs L5 first and reaches the hard limit without overflow', () => {
    const plan = planEscalation({ workingSetTokens: 100_000, hard: 80_000, l5, compartments })
    expect(plan.overflow).toBe(false)
    expect(plan.steps[0]?.step).toBe('stub-l5')
    expect(plan.workingSetAfter).toBeLessThanOrEqual(80_000)
  })

  it('reaches the ladder bottom or reports the canonical overflow', () => {
    const plan = planEscalation({ workingSetTokens: 500_000, hard: 1, l5, compartments })
    expect(plan.workingSetAfter).toBeGreaterThanOrEqual(1)
    expect(plan.overflow).toBe(true)
    expect(plan.error?.code).toBe('CONTEXT_OVERFLOW')
    expect(plan.steps.map(step => step.step)).toContain('overflow')
  })

  it('does nothing when already under hard', () => {
    const plan = planEscalation({ workingSetTokens: 1_000, hard: 2_000, l5, compartments })
    expect(plan.overflow).toBe(false)
    expect(plan.steps).toHaveLength(0)
  })
})
