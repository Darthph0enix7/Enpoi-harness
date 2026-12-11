import { describe, expect, it } from 'vitest'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import {
  collectRecorderFacts,
  mergeRecorderFacts,
  renderRecorderFacts,
} from '../src/recorder-facts.ts'

function call(seq: number, turn: number, callId: string, name: string, args: Record<string, unknown>): SessionEvent {
  return {
    type: 'tool/call', seq: SessionSeq(seq), time: 1_700_000_000_000 + seq,
    data: { turn, step: 0, callId, name, arguments: JSON.stringify(args) },
  } as unknown as SessionEvent
}

function result(
  seq: number,
  turn: number,
  callId: string,
  text: string,
  isError = false,
): SessionEvent {
  return {
    type: 'tool/result', seq: SessionSeq(seq), time: 1_700_000_000_000 + seq,
    data: { turn, step: 0, message: { toolCallId: callId, content: [{ type: 'text', text }], isError } },
  } as unknown as SessionEvent
}

describe('collectRecorderFacts', () => {
  const events: SessionEvent[] = [
    call(1, 1, 'c1', 'bash', { command: 'git commit -m "fix parser"' }),
    result(2, 1, 'c1', '[main b55fdfcd40] fix parser\n 2 files changed\n create mode 100644 src/session.ts'),
    call(3, 1, 'c2', 'edit', { file_path: '/home/adam/hub/unical/unical_test.go' }),
    result(4, 1, 'c2', 'ok'),
    call(5, 1, 'c3', 'bash', { command: 'pnpm test' }),
    result(6, 1, 'c3', 'Tests: 412 passed, 0 failed'),
    call(7, 1, 'c4', 'bash', { command: 'tsc' }),
    result(8, 1, 'c4', 'src/session.ts:1:1 - error TS2345: bad', true),
    call(9, 1, 'c5', 'bash', { command: 'tsc' }),
    result(10, 1, 'c5', 'no errors'),
  ]

  it('extracts commits with subjects and files', () => {
    const facts = collectRecorderFacts(events)
    const commit = facts.commits.find(item => item.sha === 'b55fdfcd40')
    expect(commit?.subject).toBe('fix parser')
    expect(commit?.files).toContain('src/session.ts')
  })

  it('extracts written files, tests, and error→fix pairs', () => {
    const facts = collectRecorderFacts(events)
    expect(facts.files.map(file => file.path)).toContain('/home/adam/hub/unical/unical_test.go')
    expect(facts.tests[0]).toMatchObject({ command: 'pnpm test', status: 'pass', summary: '412 passed, 0 failed' })
    expect(facts.fixes.some(fix => fix.resolved && fix.error.includes('TS2345'))).toBe(true)
  })

  it('renders a bounded appendix with a deterministic overflow pointer', () => {
    const facts = collectRecorderFacts(events)
    const wide = renderRecorderFacts(facts, 10_000)
    expect(wide.lines.join('\n')).toContain('b55fdfcd40')
    const tight = renderRecorderFacts(facts, 1)
    expect(tight.omitted).toBeGreaterThan(0)
    expect(tight.lines.at(-1)).toMatch(/^\+\d+ more → ledger_get$/)
  })

  it('merges adjacent chunk facts without duplicates', () => {
    const a = collectRecorderFacts(events.slice(0, 4))
    const b = collectRecorderFacts(events.slice(4))
    const merged = mergeRecorderFacts([a, b])
    expect(merged.commits.filter(commit => commit.sha.length > 0)).toHaveLength(1)
    expect(new Set(merged.files.map(file => file.path)).size).toBe(merged.files.length)
  })
})
