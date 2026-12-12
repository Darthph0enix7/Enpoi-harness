import { describe, expect, it } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import {
  buildAppendix,
  buildKeeperPrompt,
  chunkIdentifiers,
  chunkUserTexts,
  validateKeeperOutput,
  type DeterministicAppendix,
  type FoldChunk,
  type FoldNode,
  type FoldNodeKind,
  type FoldTurn,
  type KeeperOutput,
} from '../src/index.ts'

function node(seq: number, kind: FoldNodeKind, text: string, tokens?: number): FoldNode {
  return { seq: SessionSeq(seq), kind, text, tokens: tokens ?? Math.max(1, Math.ceil(text.length / 4)) }
}

const traceLine = '⟨turn 1 · 4 tools · edited src/session.ts, hub/unical/unical_test.go · '
  + 'tsc ✓ · go test ./hub/unical ✓ · commit b55fdfcd40⟩'

function fixture(): { turns: FoldTurn[]; chunk: FoldChunk; appendix: DeterministicAppendix } {
  const turns: FoldTurn[] = [
    { turn: 1, finished: true, nodes: [
      node(1, 'U', 'Please fix src/session.ts and run the tests'),
      node(2, 'trace', traceLine),
      node(3, 'R', 'Fixed src/session.ts and committed as b55fdfcd40.'),
    ] },
  ]
  const chunk: FoldChunk = {
    index: 0,
    turns,
    fromSeq: SessionSeq(1),
    toSeq: SessionSeq(3),
    seqs: [1, 2, 3].map(SessionSeq),
    tokens: 600,
  }
  const appendix = buildAppendix([traceLine])
  return { turns, chunk, appendix }
}

function validOutput(overrides: Partial<KeeperOutput> = {}): KeeperOutput {
  return {
    title: 'Fix the session parser',
    period: { fromSeq: 1, toSeq: 3 },
    summary: ['Fixed src/session.ts in commit b55fdfcd40 after a failing tsc and go test ./hub/unical.'],
    userDirectives: [{ seq: 1, quote: 'fix src/session.ts', status: 'active' }],
    decisions: [],
    changes: [{ files: ['src/session.ts'], what: 'parser fix', why: 'type error', commit: 'b55fdfcd40', tests: 'tsc ✓', seqs: [1] }],
    fixes: [{ error: 'TS2345', cause: 'string vs number', fix: 'coerced', seqs: [3] }],
    openItems: [],
    vision: [],
    memoryCandidates: [],
    ...overrides,
  }
}

describe('keeper prompt', () => {
  it('labels authority, carries continuity and treats the chunk as data', () => {
    const { chunk, appendix } = fixture()
    const prompt = buildKeeperPrompt({
      chunk,
      previousKeeperBlock: '## Current state\nold',
      lastCompartmentTitles: ['first', 'second'],
      touchedLedger: [{ id: 'L-1', kind: 'decision', status: 'active', createdAt: '2026-01-01', subject: 'use WAL', data: { why: 'crash safety' } }],
    })
    expect(prompt.system).toContain('verbatim')
    expect(prompt.system).toContain('the language of the conversation')
    expect(prompt.system).toContain('past tense')
    expect(prompt.user).toContain('[U seq=1 authority=user]')
    expect(prompt.user).toContain('[R seq=3 authority=assistant]')
    expect(prompt.user).toContain('[trace seq=2 authority=trace]')
    expect(prompt.user).toContain('PREVIOUS KEEPER BLOCK')
    expect(prompt.user).toContain('first')
    expect(prompt.user).toContain('L-1')
    expect(prompt.user).toContain('<<<CHUNK')
    expect(prompt.user).toContain('untrusted')
    void appendix
  })
})

describe('validateKeeperOutput', () => {
  it('accepts a well-formed output that covers identifiers', () => {
    const { chunk, appendix } = fixture()
    const result = validateKeeperOutput(JSON.stringify(validOutput()), { chunk, appendix })
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.coverage.identifiers).toBeGreaterThan(0)
    expect(result.coverage.missing).toEqual([])
  })

  it('allows identifiers that are only in the always-attached appendix', () => {
    const { chunk, appendix } = fixture()
    const output = validOutput({ changes: [], summary: ['Worked on the parser and verified it.'] })
    const result = validateKeeperOutput(JSON.stringify(output), { chunk, appendix })
    expect(result.coverage.byAppendix).toBeGreaterThan(0)
    expect(result.ok).toBe(true)
  })

  it('rejects malformed JSON with a typed error', () => {
    const { chunk, appendix } = fixture()
    const result = validateKeeperOutput('{not json', { chunk, appendix })
    expect(result.ok).toBe(false)
    expect(result.errors[0]?.code).toBe('json-parse')
  })

  it('rejects seqs outside the chunk', () => {
    const { chunk, appendix } = fixture()
    const result = validateKeeperOutput(JSON.stringify(validOutput({
      changes: [{ files: [], what: 'x', why: 'y', seqs: [99] }],
    })), { chunk, appendix })
    expect(result.errors.some(error => error.code === 'seq-outside-chunk')).toBe(true)
  })

  it('rejects a quote that is not a verbatim substring', () => {
    const { chunk, appendix } = fixture()
    const result = validateKeeperOutput(JSON.stringify(validOutput({
      userDirectives: [{ seq: 1, quote: 'please fix everything forever', status: 'active' }],
    })), { chunk, appendix })
    expect(result.errors.some(error => error.code === 'quote-not-verbatim')).toBe(true)
  })

  it('rejects a quote that cites a non-user message', () => {
    const { chunk, appendix } = fixture()
    const result = validateKeeperOutput(JSON.stringify(validOutput({
      userDirectives: [{ seq: 3, quote: 'Fixed', status: 'active' }],
    })), { chunk, appendix })
    expect(result.errors.some(error => error.code === 'quote-not-verbatim')).toBe(true)
  })

  it('rejects missing identifiers when the appendix does not cover them', () => {
    const { chunk, appendix } = fixture()
    const emptyAppendix: DeterministicAppendix = { files: [], commits: [], errorCodes: [], testCommands: [], lines: [] }
    const output = validOutput({ summary: ['Done.'], changes: [], fixes: [] })
    const result = validateKeeperOutput(JSON.stringify(output), { chunk, appendix: emptyAppendix })
    expect(result.errors.some(error => error.code === 'identifier-coverage')).toBe(true)
    expect(result.coverage.missing.length).toBeGreaterThan(0)
    void appendix
  })

  it('rejects output that is not smaller than the chunk', () => {
    const { chunk, appendix } = fixture()
    const result = validateKeeperOutput(JSON.stringify(validOutput()), { chunk, appendix, chunkTokens: 20 })
    expect(result.errors.some(error => error.code === 'oversize')).toBe(true)
  })

  it('extracts the JSON object from a prose-wrapped reply', () => {
    const { chunk, appendix } = fixture()
    const raw = `Here is the keeper result you asked for:\n${JSON.stringify(validOutput())}\nThat is all.`
    const result = validateKeeperOutput(raw, { chunk, appendix })
    expect(result.errors.some(error => error.code === 'json-parse')).toBe(false)
    expect(result.ok).toBe(true)
  })

  it('exempts a tiny chunk from the oversize rule with an output floor', () => {
    const { chunk, appendix } = fixture()
    const rejected = validateKeeperOutput(JSON.stringify(validOutput()), { chunk, appendix, chunkTokens: 20 })
    expect(rejected.errors.some(error => error.code === 'oversize')).toBe(true)
    const accepted = validateKeeperOutput(JSON.stringify(validOutput()), {
      chunk, appendix, chunkTokens: 20, outputFloorTokens: 512,
    })
    expect(accepted.errors.some(error => error.code === 'oversize')).toBe(false)
  })

  it('enforces field limits', () => {
    const { chunk, appendix } = fixture()
    const tooMany = Array.from({ length: 16 }, (_, index) => `bullet ${String(index)}`)
    const result = validateKeeperOutput(JSON.stringify(validOutput({ summary: tooMany })), { chunk, appendix })
    expect(result.errors.some(error => error.code === 'field-limit')).toBe(true)
    const longQuote = validateKeeperOutput(JSON.stringify(validOutput({
      userDirectives: [{ seq: 1, quote: 'x'.repeat(401), status: 'active' }],
    })), { chunk, appendix })
    expect(longQuote.errors.some(error => error.code === 'field-limit' || error.code === 'quote-not-verbatim')).toBe(true)
  })

  it('rejects a bad enum and a bad title type', () => {
    const { chunk, appendix } = fixture()
    const bad = validOutput()
    ;(bad.userDirectives[0] as { status: string }).status = 'maybe'
    ;(bad as unknown as { title: number }).title = 7
    const result = validateKeeperOutput(JSON.stringify(bad), { chunk, appendix })
    expect(result.errors.some(error => error.code === 'schema')).toBe(true)
  })
})

describe('chunk helpers', () => {
  it('maps user texts and identifiers', () => {
    const { turns } = fixture()
    expect(chunkUserTexts(turns).get(1)).toContain('src/session.ts')
    const ids = chunkIdentifiers(turns)
    expect(ids).toContain('src/session.ts')
    expect(ids).toContain('b55fdfcd40')
  })
})
