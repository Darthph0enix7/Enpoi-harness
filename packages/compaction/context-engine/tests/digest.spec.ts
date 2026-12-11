import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { createAssistantMessage, createUserMessage, type Message } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { RetentionClass } from '../src/classify.ts'
import {
  pasteHead,
  planDigest,
  turnDigest,
  type DigestNode,
  type DigestTurn,
} from '../src/digest.ts'

function userText(text: string): Message {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function assistantText(text: string): Message {
  return createAssistantMessage({
    content: [{ type: 'text', text }],
    source: { provider: 'p', model: 'm' },
  })
}

function node(seq: number, retention: RetentionClass, text: string, tokens = Math.ceil(text.length / 4)): DigestNode {
  return {
    seq: SessionSeq(seq),
    class: retention,
    message: retention === 'R' ? assistantText(text) : userText(text),
    tokens,
  }
}

function turn(turnNumber: number, nodes: DigestNode[], finished = true): DigestTurn {
  return { turn: turnNumber, nodes, finished }
}

describe('paste rule', () => {
  it('keeps short user text verbatim', () => {
    expect(pasteHead('short', 2_000, SessionSeq(1))).toBe('short')
  })

  it('keeps the head and a deterministic seq pointer for a large paste', () => {
    const text = 'x'.repeat(10)
    const out = pasteHead(text, 4, SessionSeq(7))
    expect(out.startsWith('xxxx')).toBe(true)
    expect(out).toContain('6 chars omitted; ctx_expand seq 7')
  })
})

describe('turnDigest', () => {
  it('keeps U, S and R verbatim, adds a trace line, and only unresolved errors', () => {
    const digest = turnDigest(turn(4, [
      node(1, 'U', 'do the thing'),
      node(2, 'N', 'looking'),
      node(3, 'T', 'tool output'),
      node(4, 'E', 'failed check'),
      node(5, 'S', 'child report'),
      node(6, 'R', 'final report'),
      node(7, 'E', 'already fixed'),
      node(8, 'K', 'keeper'),
      node(9, 'X', 'runtime'),
    ]), { resolvedErrorSeqs: new Set([SessionSeq(7)]), traceLine: '⟨turn 4 · 2 tools⟩' })
    const texts = digest.messages.map(message => message.content.map(block => block.type === 'text' ? block.text : '').join(''))
    expect(texts).toContain('do the thing')
    expect(texts).toContain('child report')
    expect(texts).toContain('final report')
    expect(texts).toContain('⟨turn 4 · 2 tools⟩')
    expect(texts.join('\n')).toContain('failed check')
    expect(texts.join('\n')).not.toContain('already fixed')
    expect(digest.sourceEventSeqs).toEqual([1, 2, 3, 4, 5, 6, 7].map(SessionSeq))
    expect(digest.keptSeqs).toEqual([8, 9].map(SessionSeq))
  })

  it('emits a trace line even for an empty turn', () => {
    const digest = turnDigest(turn(2, []), { traceLine: '⟨turn 2 · 0 tools⟩' })
    expect(digest.messages).toHaveLength(1)
  })

  it('emits the recorder facts line so identifiers survive the trace bound', () => {
    const facts = 'commit b55fdfcd40 fix parser · file src/session.ts'
    const digest = turnDigest(turn(1, [node(1, 'U', 'do it')]), { traceLine: '⟨turn 1⟩', factsLine: facts })
    const texts = digest.messages.map(message => message.content.map(block => block.type === 'text' ? block.text : '').join(''))
    expect(texts).toContain(facts)
  })

  it('reports saved tokens after pricing the replacement', () => {
    const digest = turnDigest(turn(1, [node(1, 'T', 'x'.repeat(4_000), 1_000)]), { traceLine: '' })
    expect(digest.savedTokens).toBeGreaterThan(900)
  })
})

describe('planDigest', () => {
  const surface: DigestTurn[] = [
    turn(1, [node(1, 'U', 'one'), node(2, 'T', 'x'.repeat(400), 100)]),
    turn(2, [node(3, 'U', 'two'), node(4, 'N', 'y'.repeat(400), 100)]),
    turn(3, [node(5, 'U', 'three'), node(6, 'T', 'z'.repeat(400), 100)]),
  ]

  it('protects the raw tail', () => {
    const plan = planDigest(surface, { tail: 90, digestBatch: 1 })
    expect(plan.tailStartIndex).toBeGreaterThan(0)
    expect(plan.selected.every(t => t.turn < surface[plan.tailStartIndex]!.turn)).toBe(true)
  })

  it('requires the collapsible surplus to reach the batch size', () => {
    expect(planDigest(surface, { tail: 10, digestBatch: 10_000 }).selected).toHaveLength(0)
    expect(planDigest(surface, { tail: 10, digestBatch: 1 }).selected.length).toBeGreaterThan(0)
  })

  it('does not select unfinished turns', () => {
    const plan = planDigest([
      turn(1, [node(1, 'T', 'x', 100)]),
      turn(2, [node(2, 'T', 'y', 100)], false),
      turn(3, [node(3, 'U', 'tail', 100)]),
    ], { tail: 1, digestBatch: 1 })
    expect(plan.selected.every(item => item.finished)).toBe(true)
    expect(plan.selected.map(item => item.turn)).not.toContain(2)
  })
})

describe('digest no-loss invariant', () => {
  const classes: RetentionClass[] = ['U', 'R', 'S', 'E', 'N', 'T', 'K', 'X']

  it('puts every seq either in the digest map or in the live set', () => {
    fc.assert(fc.property(
      fc.array(fc.record({
        class: fc.constantFrom(...classes),
        text: fc.string({ maxLength: 40 }),
        tokens: fc.integer({ min: 0, max: 500 }),
      }), { minLength: 1, maxLength: 20 }),
      (entries) => {
        const nodes = entries.map((entry, index) => node(index, entry.class, entry.text, entry.tokens))
        const digest = turnDigest(turn(1, nodes))
        const covered = new Set([...digest.sourceEventSeqs, ...digest.keptSeqs].map(Number))
        for (const item of nodes) expect(covered.has(Number(item.seq))).toBe(true)
      },
    ))
  })

  it('preserves every short user message verbatim', () => {
    fc.assert(fc.property(fc.string({ maxLength: 2_000 }), (text) => {
      const digest = turnDigest(turn(1, [node(1, 'U', text)]), { traceLine: '' })
      const rendered = digest.messages.map(message => message.content.map(block => block.type === 'text' ? block.text : '').join('')).join('\n')
      expect(rendered).toContain(text)
    }))
  })
})
