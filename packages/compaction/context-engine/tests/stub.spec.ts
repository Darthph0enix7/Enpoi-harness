import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
  type Message,
} from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { DigestNode, DigestTurn } from '../src/digest.ts'
import type { RetentionClass } from '../src/classify.ts'
import { planTailStub, stubLine } from '../src/stub.ts'

function userText(text: string): Message {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function assistantText(text: string): Message {
  return createAssistantMessage({
    content: [{ type: 'text', text }],
    source: { provider: 'p', model: 'm' },
  })
}

function toolResult(_seq: number, callId: string, text: string, isError = false): Message {
  return createToolResultMessage({
    callId: ToolCallId(callId),
    content: [{ type: 'text', text }],
    isError,
  })
}

function toolCallEvent(seq: number, callId: string, name: string, args: string): SessionEvent {
  return {
    type: 'tool/call',
    seq,
    time: seq,
    data: { turn: 1, step: 1, callId: ToolCallId(callId), name, arguments: args },
  } as unknown as SessionEvent
}

function resultEvent(seq: number, callId: string, isError = false): SessionEvent {
  return {
    type: 'tool/result',
    seq,
    time: seq,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: toolResult(seq, callId, 'x', isError),
      ...isError ? { error: { reason: 'boom' } } : {},
    },
  } as unknown as SessionEvent
}

interface NodeOptions {
  class?: RetentionClass
  isError?: boolean
  event?: boolean
}

function toolNode(seq: number, callId: string, text: string, tokens: number, options: NodeOptions = {}): DigestNode {
  return {
    seq: SessionSeq(seq),
    class: options.class ?? 'T',
    message: toolResult(seq, callId, text, options.isError === true),
    tokens,
    ...options.event === false ? {} : { event: resultEvent(seq, callId, options.isError === true) },
  }
}

function textNode(seq: number, retention: RetentionClass, text: string): DigestNode {
  return {
    seq: SessionSeq(seq),
    class: retention,
    message: retention === 'R' ? assistantText(text) : userText(text),
    tokens: Math.ceil(text.length / 4),
  }
}

function turn(turnNumber: number, nodes: DigestNode[], events: readonly SessionEvent[] = []): DigestTurn {
  return { turn: turnNumber, nodes, finished: true, events }
}

function callsFor(count: number): SessionEvent[] {
  return Array.from({ length: count }, (_, index) => toolCallEvent(
    1_000 + index,
    `call-${String(index)}`,
    index % 2 === 0 ? 'bash' : 'read',
    index % 2 === 0 ? JSON.stringify({ command: `pnpm test -- ${String(index)}` }) : JSON.stringify({ path: `/src/f${String(index)}.ts` }),
  ))
}

function textsOf(plan: ReturnType<typeof planTailStub>): string[] {
  return plan.stubs.map(stub => stub.text)
}

describe('planTailStub', () => {
  const surface = [
    turn(1, [
      textNode(1, 'U', 'build the thing'),
      toolNode(2, 'call-0', 'a'.repeat(4_000), 1_000),
      toolNode(3, 'call-1', 'b'.repeat(4_000), 1_000),
      toolNode(4, 'call-2', 'c'.repeat(4_000), 1_000),
      toolNode(5, 'call-3', 'd'.repeat(4_000), 1_000),
      textNode(6, 'R', 'done'),
    ], callsFor(4)),
  ]

  it('keeps the newest tailToolKeep results and stubs the older ones with a pointer', () => {
    const plan = planTailStub(surface, { tailToolKeep: 2, digestBatch: 1 })
    expect(plan.applied).toBe(true)
    expect(plan.stubs.map(stub => Number(stub.seq))).toEqual([2, 3])
    expect(plan.kept).toBe(2)
    expect(textsOf(plan).every(text => text.includes('→ expand seq'))).toBe(true)
    expect(textsOf(plan)[0]).toContain('[tool bash · pnpm test -- 0 ·')
    expect(textsOf(plan)[1]).toContain('[tool read · /src/f1.ts ·')
  })

  it('does not stub below the digest batch threshold', () => {
    const plan = planTailStub(surface, { tailToolKeep: 2, digestBatch: 50_000 })
    expect(plan.applied).toBe(false)
    expect(plan.stubs).toHaveLength(0)
    expect(plan.surplusTokens).toBeGreaterThan(0)
  })

  it('never touches U, R, S, K, X or an unresolved error', () => {
    const mixed = [turn(1, [
      textNode(1, 'U', 'instruction'),
      textNode(2, 'R', 'report'),
      textNode(3, 'S', 'settlement'),
      textNode(4, 'K', 'keeper'),
      textNode(5, 'X', 'runtime'),
      toolNode(6, 'call-0', 'ok', 1_000),
      toolNode(7, 'call-1', 'fail', 1_000, { class: 'E', isError: true }),
      toolNode(8, 'call-2', 'ok', 1_000),
    ], callsFor(3))]
    const plan = planTailStub(mixed, { tailToolKeep: 1, digestBatch: 1 })
    const stubbed = plan.stubs.map(stub => Number(stub.seq))
    expect(stubbed).toEqual([6])
    expect(stubbed).not.toContain(7)
  })

  it('counts only pending surplus when earlier batch seqs are excluded', () => {
    const many = Array.from({ length: 8 }, (_, index) => toolNode(index, `call-${String(index)}`, 'x'.repeat(4_000), 1_000))
    const first = planTailStub([turn(1, many, callsFor(8))], { tailToolKeep: 2, digestBatch: 5_000 })
    expect(first.applied).toBe(true)
    const committed = new Set(first.stubs.map(stub => stub.seq))
    const again = planTailStub([turn(1, many, callsFor(8))], { tailToolKeep: 2, digestBatch: 5_000 }, {
      stubbedSeqs: committed,
    })
    expect(again.applied).toBe(false)
    expect(again.stubs).toHaveLength(0)
    expect(again.candidates).toBe(2)
  })

  it('may stub an error once it is resolved', () => {
    const withError = [turn(1, [
      toolNode(6, 'call-0', 'boom', 1_000, { class: 'E', isError: true }),
    ], callsFor(1))]
    expect(planTailStub(withError, { tailToolKeep: 0, digestBatch: 1 }).stubs).toHaveLength(0)
    expect(planTailStub(withError, { tailToolKeep: 0, digestBatch: 1 }, {
      resolvedErrorSeqs: new Set([SessionSeq(6)]),
    }).stubs.map(stub => Number(stub.seq))).toEqual([6])
  })

  it('is deterministic and idempotent after applying its own result', () => {
    const first = planTailStub(surface, { tailToolKeep: 2, digestBatch: 1 })
    const second = planTailStub(surface, { tailToolKeep: 2, digestBatch: 1 })
    // Message ids are fresh per construction; every policy field is stable.
    expect(second.stubs.map(stub => [stub.seq, stub.text, stub.tokensBefore, stub.tokensAfter]))
      .toEqual(first.stubs.map(stub => [stub.seq, stub.text, stub.tokensBefore, stub.tokensAfter]))
    expect(second.surplusTokens).toBe(first.surplusTokens)
    expect(second.kept).toBe(first.kept)

    const applied = [turn(1, surface[0]!.nodes.map((node) => {
      const stub = first.stubs.find(entry => entry.seq === node.seq)
      return stub === undefined
        ? node
        : { ...node, stubbed: true, message: stub.message, tokens: stub.tokensAfter }
    }), surface[0]!.events)]
    const again = planTailStub(applied, { tailToolKeep: 2, digestBatch: 1 })
    expect(again.stubs).toHaveLength(0)
  })
})

describe('stubLine', () => {
  it('renders a bounded, deterministic line', () => {
    const message = toolResult(9, 'call-x', 'one\ntwo\nthree', false)
    const line = stubLine(
      SessionSeq(9),
      message,
      1_234,
      { name: 'bash', arguments: JSON.stringify({ command: 'pnpm test\nsecond line' }) },
      false,
    )
    expect(line).toBe('[tool bash · pnpm test · 3 lines/1234 tok · ok · → expand seq 9]')
    expect(stubLine(
      SessionSeq(9),
      message,
      1_234,
      { name: 'bash', arguments: JSON.stringify({ command: 'pnpm test' }) },
      false,
    )).toBe(line)
  })

  it('marks an error result', () => {
    const line = stubLine(SessionSeq(2), toolResult(2, 'c', 'x', true), 10, { name: 'bash', arguments: '{}' }, true)
    expect(line).toContain('· error ·')
  })
})

describe('stub no-loss invariant', () => {
  it('covers every tool result by either the newest tail or a stub lineage', () => {
    fc.assert(fc.property(
      fc.array(fc.record({
        tokens: fc.integer({ min: 1, max: 2_000 }),
        text: fc.string({ maxLength: 200 }),
        klass: fc.constantFrom<RetentionClass>('T', 'E', 'U', 'R', 'S'),
      }), { minLength: 1, maxLength: 20 }),
      fc.integer({ min: 0, max: 10 }),
      (entries, keep) => {
        const calls = callsFor(entries.length)
        const nodes = entries.map((entry, index) => entry.klass === 'U' || entry.klass === 'R' || entry.klass === 'S'
          ? textNode(index, entry.klass, entry.text)
          : toolNode(index, `call-${String(index)}`, entry.text, entry.tokens, {
            class: entry.klass,
            isError: entry.klass === 'E',
          }))
        const resolved = new Set(nodes.filter(node => node.class === 'E').map(node => node.seq))
        const plan = planTailStub([turn(1, nodes, calls)], { tailToolKeep: keep, digestBatch: 0 }, {
          resolvedErrorSeqs: resolved,
        })
        const stubbed = new Set(plan.stubs.map(stub => Number(stub.seq)))
        const toolSeqs = nodes.filter(node => node.message?.role === 'tool').map(node => Number(node.seq))
        expect(stubbed.size).toBe(new Set(stubbed).size)
        for (const stub of plan.stubs) {
          expect(toolSeqs).toContain(Number(stub.seq))
          expect(stub.sourceEventSeqs).toEqual([stub.seq])
          expect(stub.text).toContain(`expand seq ${String(stub.seq)}`)
        }
        expect(toolSeqs.length - stubbed.size).toBe(Math.min(keep, toolSeqs.length))
      },
    ))
  })
})
