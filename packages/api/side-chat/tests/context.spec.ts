import { expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { buildSideChatContext } from '../src/context.ts'

const message = (text: string, kind = 'user') => ({
  type: 'user/message', data: createUserMessage({ content: [{ type: 'text', text }], source: { kind } as never }),
})

function log(filler: number): SessionEvent[] {
  const events = [
    { type: 'session/title', data: { title: 'Assistant rebuild' } },
    message('Please move the calendar to the new server.'),
    { type: 'context/board', data: { version: { text: '# Briefing\n\nThe hub is written in Go.' } } },
    { type: 'compaction/summary', data: { summary: [{ type: 'text', text: 'Earlier turns chose SQLite.' }] } },
    { type: 'todo/write', data: { todos: [{ status: 'in_progress', content: 'Repair calendar sync' }] } },
    ...Array.from({ length: filler }, (_, index) => message(`job ${String(index)} finished ${'x'.repeat(300)}`, 'tool-jobs')),
  ]
  return events.map((event, index) => ({ ...event, seq: index, time: 1000 + index })) as unknown as SessionEvent[]
}

it('carries the title, briefing, tasks, owner messages, and older summary of a long session', () => {
  const context = buildSideChatContext({ events: log(500), question: 'what is this about?', contextWindowTokens: 200_000 })
  for (const fact of ['Assistant rebuild', 'The hub is written in Go.', 'Earlier turns chose SQLite.', '[in_progress] Repair calendar sync']) {
    expect(context.summary).toContain(fact)
  }
  expect(context.summary).toContain('Last user message: Please move the calendar')
  expect(context.summary).toContain('1 user messages')
  // Blank lines separate the message's sections, so a briefing must not add any.
  expect(context.summary).not.toContain('\n\n')
  expect(context.user.endsWith('## Question\nwhat is this about?')).toBe(true)
})

it('leaves room for recent activity on a small window', () => {
  const events = log(60)
  const board = events[2] as unknown as { data: { version: { text: string } } }
  board.data.version.text = 'b'.repeat(50_000)
  const context = buildSideChatContext({ events, question: 'now?', contextWindowTokens: 8192 })
  expect(context.user.length).toBeLessThan(12_000)
  expect(context.recent).toContain('job 59 finished')
  expect(context.recent.length).toBeGreaterThan(3000)
})
