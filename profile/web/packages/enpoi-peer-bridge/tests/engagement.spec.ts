/**
 * Engagement windows: one settlement per failure class, silence after close,
 * and a fresh window when the caller asks again.
 */
import { describe, expect, it } from 'vitest'
import {
  appendEngagementNotice,
  classifyPeerSettlement,
  closeEngagement,
  engagementKey,
  engagementOpen,
  interimNoticeText,
  openEngagement,
  settlementNoticeText,
  type EngagementRecord,
  type PeerSettlement,
} from '../src/engagement.js'
import { recordTerminal } from '../src/follow.js'

const identity = { callerSessionId: 'caller-1', alias: 'peer-a', sessionId: 's-1', requestId: 'req-1' }

describe('settlement classification', () => {
  const cases: Array<[string, unknown, string]> = [
    ['completed', { settled: true, terminal: 'completed' }, 'completed'],
    ['human cancel', { settled: true, terminal: 'aborted' }, 'cancelled'],
    ['target restart', { settled: true, terminal: 'interrupted' }, 'interrupted'],
    ['budget stop', { settled: true, terminal: 'budget' }, 'budget'],
    ['max tokens', { settled: true, terminal: 'max-tokens' }, 'max-tokens'],
    ['provider/compaction failure', { settled: true, terminal: 'error', remoteError: { code: 'llm/stream-failed', message: 'boom' } }, 'failed'],
    ['host unreachable', { pending: true, status: 'host_unreachable' }, 'target-unreachable'],
    ['remote off', { ok: false, error: { code: 'peer/remote-off', message: 'off' } }, 'remote-off'],
    ['dispatch timeout', { pending: true }, 'timeout'],
    ['waiting approval keeps the window', { pending: true, status: 'waiting_approval' }, 'waiting-approval'],
  ]

  for (const [name, result, kind] of cases) {
    it(`classifies ${name} as ${kind}`, () => {
      const settlement = classifyPeerSettlement(result)
      expect(settlement.kind).toBe(kind)
      expect(settlement.summary.length).toBeGreaterThan(0)
    })
  }

  it('detects a budget stop from the durable cancel marker', () => {
    const terminal = recordTerminal({
      seq: 1, time: 1, type: 'turn/end',
      data: { turn: 3, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'peer/budget' } } },
    })
    expect(terminal).toMatchObject({ turn: 3, reason: 'budget', stop: 'budget' })
  })
})

describe('engagement windows', () => {
  it('delivers exactly one settlement notice per window and then stays silent', () => {
    const records = new Map<string, EngagementRecord>()
    const delivered: string[] = []
    const entry = openEngagement(records, identity, 'dispatch', 1000)
    const settle = (settlement: PeerSettlement): void => {
      if (closeEngagement(entry, settlement, 2000)) delivered.push(settlementNoticeText('peer-a', 's-1', settlement))
    }
    settle({ kind: 'interrupted', summary: 'restart' })
    settle({ kind: 'interrupted', summary: 'a second close must not notify' })
    // The human using the target after settlement produces no notice.
    expect(appendEngagementNotice(entry, { kind: 'steered', turn: 4 })).toBe(false)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('interrupted')
    expect(engagementOpen(entry)).toBe(false)
  })

  it('forwards interim notices only while open', () => {
    const records = new Map<string, EngagementRecord>()
    const entry = openEngagement(records, identity, 'ask', 1000)
    expect(appendEngagementNotice(entry, { kind: 'steered', turn: 1 })).toBe(true)
    expect(entry.notices).toHaveLength(1)
    closeEngagement(entry, { kind: 'cancelled', summary: 'operator stop' }, 1500)
    expect(appendEngagementNotice(entry, { kind: 'interrupted', turn: 2 })).toBe(false)
    expect(interimNoticeText('peer-a', 's-1', { kind: 'steered', turn: 1 })).toContain('steered')
  })

  it('reopens on a later ask and keeps the same caller+session key', () => {
    const records = new Map<string, EngagementRecord>()
    const first = openEngagement(records, identity, 'ask', 1000)
    closeEngagement(first, { kind: 'completed', summary: 'done' }, 1100)
    const second = openEngagement(records, { ...identity, requestId: 'req-2' }, 'ask', 1200)
    expect(engagementKey(identity)).toBe(engagementKey({ ...identity, requestId: 'req-2' }))
    expect(engagementOpen(second)).toBe(true)
    expect(appendEngagementNotice(second, { kind: 'steered', turn: 5 })).toBe(true)
    expect(records.get(engagementKey(identity))).toBe(second)
  })
})
