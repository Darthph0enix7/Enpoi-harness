import { describe, expect, it } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { extractSessionEventIndexText, extractSessionEventText } from '../src/index.ts'

function userMessage(source: Record<string, unknown>): SessionEvent {
  return {
    type: 'user/message',
    seq: SessionSeq(0),
    time: 1,
    data: { role: 'user', content: [{ type: 'text', text: 'needle' }], source },
    surfaceOp: 'append',
  } as unknown as SessionEvent
}

describe('search index text', () => {
  it.each(['snapshot', 'catalog', 'instructions', 'recall'])('leaves injected %s context out of the index', (form) => {
    const event = userMessage({ kind: 'injected', form })
    expect(extractSessionEventIndexText(event)).toBe('')
    expect(extractSessionEventText(event)).toBe('needle')
  })

  it.each([
    { kind: 'user' },
    { kind: 'subagent-settled', form: 'notice', summary: 'done' },
    { kind: 'compact-checkpoint' },
  ])('keeps messages and results searchable: $kind', (source) => {
    expect(extractSessionEventIndexText(userMessage(source))).toBe('needle')
  })
})
