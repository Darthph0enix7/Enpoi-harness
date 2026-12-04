import { describe, expect, it } from 'vitest'
import { decideWorkerAdmission, reconcileCapacity, workerSlotState } from '../src/capacity.ts'

describe('worker slot accounting', () => {
  it('holds live leases regardless of idleness', () => {
    expect(workerSlotState({ expiresAt: 200, quiescent: true }, 100)).toEqual({ held: true, awaitingReconciliation: false })
  })

  it('frees a closed lease only with authoritative quiescence', () => {
    expect(workerSlotState({ revoked: true, expiresAt: 200, quiescent: true }, 100))
      .toEqual({ held: false, awaitingReconciliation: false })
    expect(workerSlotState({ expiresAt: 50, quiescent: true }, 100))
      .toEqual({ held: false, awaitingReconciliation: false })
  })

  it('keeps a revoked or expired lease with running work awaiting reconciliation', () => {
    expect(workerSlotState({ revoked: true, expiresAt: 200, quiescent: false }, 100))
      .toEqual({ held: true, awaitingReconciliation: true })
    expect(workerSlotState({ expiresAt: 50, quiescent: false }, 100))
      .toEqual({ held: true, awaitingReconciliation: true })
  })

  it('never holds or awaits a settled lease, even without quiescence', () => {
    expect(workerSlotState({ settled: true, expiresAt: 50, quiescent: false }, 100))
      .toEqual({ held: false, awaitingReconciliation: false })
    expect(workerSlotState({ settled: true, revoked: true, expiresAt: 200, quiescent: false }, 100))
      .toEqual({ held: false, awaitingReconciliation: false })
  })
})


describe('atomic capacity reconciliation', () => {
  it('holds a new or changed root that appeared while observations were awaited', () => {
    const current = [
      { sessionId: 's1', expiresAt: 200 },
      { sessionId: 'new', expiresAt: 200 },
      { sessionId: 'changed', revoked: true, expiresAt: 200 },
    ]
    const observed = new Map([
      ['s1', { sessionId: 's1', expiresAt: 200, quiescent: true }],
      ['changed', { sessionId: 'changed', expiresAt: 200, quiescent: true }],
    ])
    const result = reconcileCapacity(current, observed, 100)
    expect([...result.held].sort()).toEqual(['changed', 'new', 's1'])
    expect(result.awaiting).toBe(2)
  })

  it('holds a missing observation and frees only a verified closed observation', () => {
    const current = [
      { sessionId: 'missing', expiresAt: 200 },
      { sessionId: 'closed', revoked: true, expiresAt: 200 },
    ]
    const observed = new Map([
      ['closed', { sessionId: 'closed', revoked: true, expiresAt: 200, quiescent: true }],
    ])
    const result = reconcileCapacity(current, observed, 100)
    expect([...result.held]).toEqual(['missing'])
    expect(result.awaiting).toBe(1)
  })

  it('keeps a closed busy root held and labels awaiting reconciliation at cap', () => {
    const busy = reconcileCapacity(
      [{ sessionId: 'busy', revoked: true, expiresAt: 50 }],
      new Map([['busy', { sessionId: 'busy', revoked: true, expiresAt: 50, quiescent: false }]]),
      100,
    )
    expect([...busy.held]).toEqual(['busy'])
    expect(decideWorkerAdmission({ cap: 3, reservations: 1, held: 2, awaiting: 1 }))
      .toEqual({ admit: false, used: 3, awaiting: 1, retryable: false })
    expect(decideWorkerAdmission({ cap: 3, reservations: 0, held: 2, awaiting: 0 }))
      .toEqual({ admit: true, used: 2 })
  })

  it('releases a revoked root only after the later observation is settled', () => {
    const current = [{ sessionId: 's1', revoked: true, expiresAt: 200 }]
    const busy = reconcileCapacity(current,
      new Map([['s1', { sessionId: 's1', revoked: true, expiresAt: 200, quiescent: false }]]), 100)
    expect([...busy.held]).toEqual(['s1'])
    const settled = reconcileCapacity(current,
      new Map([['s1', { sessionId: 's1', revoked: true, expiresAt: 200, quiescent: true }]]), 100)
    expect([...settled.held]).toEqual([])
  })

  it('omits a settled current root from held and awaiting', () => {
    const current = [
      { sessionId: 'settled', expiresAt: 50, settled: true },
      { sessionId: 'live', expiresAt: 200 },
    ]
    const observed = new Map([
      ['live', { sessionId: 'live', expiresAt: 200, quiescent: false }],
    ])
    const result = reconcileCapacity(current, observed, 100)
    expect([...result.held]).toEqual(['live'])
    expect(result.awaiting).toBe(0)
  })

  it('keeps an expired cold root held and admits only after a settled observation', () => {
    const current = [{ sessionId: 'cold', expiresAt: 50 }]
    const cold = reconcileCapacity(current,
      new Map([['cold', { sessionId: 'cold', expiresAt: 50, quiescent: false }]]), 100)
    expect([...cold.held]).toEqual(['cold'])
    expect(decideWorkerAdmission({ cap: 1, reservations: 0, held: 1, awaiting: 1 }))
      .toEqual({ admit: false, used: 1, awaiting: 1, retryable: false })
    const settled = reconcileCapacity(current,
      new Map([['cold', { sessionId: 'cold', expiresAt: 50, quiescent: true }]]), 100)
    expect([...settled.held]).toEqual([])
    expect(decideWorkerAdmission({ cap: 1, reservations: 0, held: 0, awaiting: 0 }))
      .toEqual({ admit: true, used: 0 })
  })
})
