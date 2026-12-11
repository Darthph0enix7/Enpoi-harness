import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  classifyEvent,
  classifySessionEvents,
  classifyUserSource,
  finalAssistantSeq,
  isErrorResult,
} from '../src/classify.ts'

let nextSeq = 0

function user(kind: string | undefined, text = 'hello'): SessionEvent {
  return {
    type: 'user/message',
    seq: nextSeq++,
    time: 1000 + nextSeq,
    data: { content: [{ type: 'text', text }], source: kind === undefined ? { kind: 'user' } : { kind } },
    surfaceOp: 'append',
  } as unknown as SessionEvent
}

function assistant(text: string, turn = 1): SessionEvent {
  return {
    type: 'assistant/message',
    seq: nextSeq++,
    time: 1000 + nextSeq,
    data: {
      turn,
      step: 1,
      message: { id: `m${String(nextSeq)}`, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'p', model: 'm' } },
      stream: [],
    },
    surfaceOp: 'append',
  } as unknown as SessionEvent
}

function toolResult(isError: boolean, text = 'ok'): SessionEvent {
  return {
    type: 'tool/result',
    seq: nextSeq++,
    time: 1000 + nextSeq,
    data: {
      turn: 1,
      step: 1,
      message: {
        id: `t${String(nextSeq)}`,
        role: 'tool',
        content: [{ type: 'text', text }],
        source: { kind: 'tool', callId: 'c1' },
        toolCallId: 'c1',
        ...isError ? { isError: true } : {},
      },
      ...isError ? { error: { name: 'E', code: 'FAIL' } } : {},
    },
    surfaceOp: 'append',
  } as unknown as SessionEvent
}

describe('retention classification', () => {
  it('classifies user source kinds', () => {
    expect(classifyUserSource('user')).toBe('U')
    expect(classifyUserSource(undefined)).toBe('U')
    expect(classifyUserSource('subagent-settled')).toBe('S')
    expect(classifyUserSource('enpoi-keeper')).toBe('K')
    expect(classifyUserSource('compact-checkpoint')).toBe('K')
    expect(classifyUserSource('runtime-context')).toBe('X')
    expect(classifyUserSource('skill-catalog')).toBe('X')
    expect(classifyUserSource('some-new-injection')).toBe('X')
  })

  it('classifies tool results as T or E', () => {
    expect(classifyEvent(toolResult(false))).toBe('T')
    expect(classifyEvent(toolResult(true))).toBe('E')
    expect(isErrorResult(toolResult(true) as Extract<SessionEvent, { type: 'tool/result' }>)).toBe(true)
  })

  it('marks only the last assistant text of a turn as R', () => {
    const events = [assistant('narration'), assistant('final report')]
    const final = finalAssistantSeq(events)!
    expect(final).toBe(events[1]!.seq)
    expect(classifyEvent(events[0]!, { finalAssistantSeq: final })).toBe('N')
    expect(classifyEvent(events[1]!, { finalAssistantSeq: final })).toBe('R')
  })

  it('ignores empty assistant messages for the final report', () => {
    const events = [assistant('real report'), assistant('')]
    expect(finalAssistantSeq(events)).toBe(events[0]!.seq)
  })

  it('classifies a whole session by turn', () => {
    const events: SessionEvent[] = [
      user('runtime-context'),
      { ...user('user', 'do it'), data: { content: [{ type: 'text', text: 'do it' }], source: { kind: 'user' } } } as unknown as SessionEvent,
      assistant('working'),
      toolResult(false),
      assistant('done'),
      user('subagent-settled', 'child report'),
      toolResult(true, 'boom'),
    ]
    const turns = classifySessionEvents(events)
    const classes = turns.flatMap(turn => turn.nodes.map(node => node.class))
    expect(classes).toContain('X')
    expect(classes).toContain('U')
    expect(classes).toContain('R')
    expect(classes).toContain('S')
    expect(classes).toContain('E')
  })
})
