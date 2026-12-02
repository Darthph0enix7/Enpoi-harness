import { describe, expect, it } from 'vitest'
import { classifyTerminal, finalAssistantOf, goalRestartState, presentedFilesOf, summarizeResultText, turnMetricsOf, turnUsageOf } from '../src/result.ts'
import type { PeerFoldEvent } from '../src/latch.ts'

function event(type: string, seq: number, data: Record<string, unknown>): PeerFoldEvent {
  return { type, seq, time: seq * 1000, data } as unknown as PeerFoldEvent
}
function assistant(turn: number, seq: number, text: string, provider = 'fixture', model = 'free-a'): PeerFoldEvent {
  return event('assistant/message', seq, {
    turn, step: 1, stream: [],
    message: { id: `m-${String(seq)}`, role: 'assistant', content: [{ type: 'text', text }], source: { provider, model } },
  })
}

describe('W7 result projection', () => {
  it('selects the correlated turn, never the newest assistant line', () => {
    const events = [
      event('turn/start', 1, { turn: 1 }),
      assistant(1, 2, 'first final'),
      event('turn/end', 3, { turn: 1, reason: { kind: 'completed' } }),
      event('turn/start', 4, { turn: 2 }),
      assistant(2, 5, 'later unrelated final'),
      event('turn/end', 6, { turn: 2, reason: { kind: 'completed' } }),
      // A child settlement record can be appended after the older turn.
      assistant(2, 7, 'child settlement text'),
    ]
    expect(finalAssistantOf(events, 1)?.text).toBe('first final')
    expect(finalAssistantOf(events, 2)?.text).toBe('child settlement text')
    expect(turnMetricsOf(events, 1).routes).toEqual(['fixture/free-a'])
    expect(turnMetricsOf(events, 1).hopCount).toBe(0)
  })

  it('includes multibyte text losslessly and summarizes separately', () => {
    const events = [
      event('turn/start', 1, { turn: 1 }),
      assistant(1, 2, 'W7 final: 42 € — café ✅\nLine two.'),
    ]
    const final = finalAssistantOf(events, 1)
    expect(final?.text).toBe('W7 final: 42 € — café ✅\nLine two.')
    const summary = summarizeResultText(final!.text)
    expect(summary.summary).toContain('42 €')
    expect(summary.truncated).toBe(false)
  })

  it('filters presented files and maps cancelled terminals honestly', () => {
    const events = [
      event('turn/start', 1, { turn: 1 }),
      event('deliverables/presented', 2, { turn: 1, callId: 'c1', files: [{ path: '/tmp/a.md', description: 'a' }] }),
      event('deliverables/presented', 3, { turn: 2, callId: 'c2', files: [{ path: '/tmp/b.md' }] }),
    ]
    expect(presentedFilesOf(events, 1).map(file => file.path)).toEqual(['/tmp/a.md'])
    expect(classifyTerminal('aborted', { turn: 1, reason: 'aborted', at: 1 })).toMatchObject({ status: 'cancelled' })
    expect(classifyTerminal('interrupted', { turn: 1, reason: 'interrupted', at: 1 })).toMatchObject({ status: 'cancelled' })
    expect(classifyTerminal('failed', { turn: 1, reason: 'error', at: 1, error: { code: 'X', message: 'boom' } }))
      .toMatchObject({ status: 'failed', failure: { code: 'X' } })
    expect(classifyTerminal('budget', { turn: 1, reason: 'aborted', at: 1, stop: 'budget' }))
      .toMatchObject({ status: 'blocked', blocked: { reason: 'budget' } })
  })
})


describe('W11 goal restart evidence', () => {
  it('reports restarted only for active/disarmed goal plus a previous binding owner', () => {
    const active = { phase: 'active', activation: 'disarmed' }
    expect(goalRestartState(active, 'host-old', 'host-new', 100, 200)).toEqual({
      restartObserved: true, restarted: true, previousHostInstance: 'host-old',
    })
    expect(goalRestartState(active, 'host-new', 'host-new', 100, 200)).toEqual({ restartObserved: false })
    expect(goalRestartState(active, undefined, 'host-new', 100, 200)).toEqual({ restartObserved: false })
    expect(goalRestartState({ phase: 'active', activation: 'armed' }, 'host-old', 'host-new', 100, 200))
      .toEqual({ restartObserved: false })
    expect(goalRestartState({ phase: 'blocked', activation: 'disarmed' }, 'host-old', 'host-new', 100, 200))
      .toEqual({ restartObserved: false })
    expect(goalRestartState(undefined, 'host-old', 'host-new', 100, 200)).toEqual({ restartObserved: false })
    // A goal created/updated in this host is not a restart, even with an old binding owner.
    expect(goalRestartState({ phase: 'active', activation: 'disarmed', updatedAt: 300 }, 'host-old', 'host-new', 300, 200))
      .toEqual({ restartObserved: false })
  })
})


describe('W12 turn token usage', () => {
  it('attributes usage to the correlated turn and keeps an incomplete second turn unavailable', () => {
    const turn = (n: number, usage?: Record<string, number>) => [
      event('turn/start', n * 10, { turn: n }),
      event('step/start', n * 10 + 1, { turn: n, step: 1 }),
      event('assistant/message', n * 10 + 2, {
        turn: n, step: 1, stream: [],
        message: { role: 'assistant', content: [{ type: 'text', text: 'x' }], source: { kind: 'model', provider: 'fixture', model: 'free-a' } },
        ...(usage === undefined ? {} : { usage }),
      }),
      event('step/end', n * 10 + 3, { turn: n, step: 1 }),
      event('turn/end', n * 10 + 4, { turn: n, reason: { kind: 'completed' } }),
    ]
    const events = [...turn(1, { inputTokens: 10, outputTokens: 2, totalTokens: 12 }), ...turn(2)]
    expect(turnUsageOf(events, 1)).toMatchObject({
      status: 'available', uncachedInputTokens: 10, outputTokens: 2, totalTokens: 12,
    })
    expect(turnUsageOf(events, 2)).toEqual({ status: 'unavailable', reason: 'incomplete-usage-evidence' })
    expect(turnUsageOf(events, undefined)).toEqual({ status: 'unavailable', reason: 'no-correlated-turn' })
  })
})
