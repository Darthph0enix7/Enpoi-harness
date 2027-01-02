import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConnectionsSyncController, type ConnectionsSyncApi } from '../src/client/sync-controller.ts'
import type { ConnectionsSyncStatus } from '@deepseek-ai/dsh-connections-contract'

function statusWithRun(phase: string): ConnectionsSyncStatus {
  return {
    deviceId: 'a',
    pins: [],
    log: [],
    pairs: [{
      deviceId: 'b', name: 'B',
      modes: {} as never, peerModes: {} as never, effective: {} as never,
      withKeys: false, withGrants: false, autoApplyDeletions: false, askOnSimultaneousEdits: false,
      pins: [], conflicts: 0, pending: 0,
      runState: { runId: 'r', deviceId: 'b', phase: phase as never, index: 1, total: 15, applied: 0, pushed: 0, conflicted: 0, pending: 0, blocked: 0, startedAt: 1, updatedAt: 1, deadline: 2 },
    }],
  }
}

function api(overrides: Partial<ConnectionsSyncApi> = {}): ConnectionsSyncApi {
  const ok = <T>(value: T) => async () => ({ ok: true as const, value })
  return {
    'sync.status': ok(statusWithRun('pull')),
    'sync.setMode': ok(statusWithRun('idle')),
    'sync.setKeys': ok(statusWithRun('idle')),
    'sync.setGrants': ok(statusWithRun('idle')),
    'sync.setAutoApplyDeletions': ok(statusWithRun('idle')),
    'sync.pin': ok([]),
    'sync.unpin': ok([]),
    'sync.pins': ok([]),
    'sync.conflicts': ok([]),
    'sync.resolve': ok(statusWithRun('idle')),
    'sync.pending': ok([]),
    'sync.pendingFor': ok([]),
    'sync.applyDeletion': ok(statusWithRun('idle')),
    'sync.keepDeletion': ok(statusWithRun('idle')),
    'sync.cancel': ok(statusWithRun('idle')),
    'sync.report': ok(null),
    'sync.now': ok(statusWithRun('idle')),
    'sync.log': ok([]),
    ...overrides,
  } as ConnectionsSyncApi
}

afterEach(() => { vi.useRealTimers() })

describe('ConnectionsSyncController', () => {
  it('start() installs a poll and polls faster while a run is active', async () => {
    vi.useFakeTimers()
    const controller = new ConnectionsSyncController(api())
    const load = vi.spyOn(controller, 'load')
    controller.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(load).toHaveBeenCalledTimes(1)
    // runState is 'pull' → the next poll is scheduled at 1s.
    await vi.advanceTimersByTimeAsync(1_000)
    expect(load.mock.calls.length).toBeGreaterThanOrEqual(2)
    controller.dispose()
  })

  it('consumes a forwarded sync-progress event without waiting for the poll', async () => {
    vi.useFakeTimers()
    const controller = new ConnectionsSyncController(api())
    await controller.load()
    const before = controller.store.getSnapshot().status!.pairs[0]!.runState!
    controller.consumeProgress({
      type: 'sync-progress',
      deviceId: 'b',
      run: { ...before, phase: 'apply', index: 3, applied: 2, updatedAt: 99 },
    })
    const after = controller.store.getSnapshot().status!.pairs[0]!.runState!
    expect(after.phase).toBe('apply')
    expect(after.index).toBe(3)
    expect(after.applied).toBe(2)
    controller.dispose()
  })

  it('falls back to per-category calls on an older Host without enabling provider keys in bulk', async () => {
    const setMode = vi.fn(async (_request: { deviceId: string; category: string; mode: string }) => ({ ok: true as const, value: statusWithRun('idle') }))
    const setKeys = vi.fn(async (_request: { deviceId: string; enabled: boolean }) => ({ ok: true as const, value: statusWithRun('idle') }))
    const setGrants = vi.fn(async (_request: { deviceId: string; enabled: boolean }) => ({ ok: true as const, value: statusWithRun('idle') }))
    const controller = new ConnectionsSyncController(api({
      'sync.setMode': setMode as never,
      'sync.setKeys': setKeys as never,
      'sync.setGrants': setGrants as never,
    }))
    await controller.load()
    const pair = controller.store.getSnapshot().status!.pairs[0]!
    await controller.setModes(pair, 'send')
    const categories = setMode.mock.calls.map(call => call[0].category)
    expect(categories).not.toContain('provider-keys')
    expect(categories).toContain('providers')
    expect(categories).toContain('permissions')
    expect(setKeys).not.toHaveBeenCalled()
    expect(setGrants).not.toHaveBeenCalled()

    setMode.mockClear()
    await controller.setModes(pair, 'off')
    const offCategories = setMode.mock.calls.map(call => call[0].category)
    expect(offCategories).toContain('provider-keys')
    expect(offCategories).toHaveLength(15)
    expect(setKeys).toHaveBeenCalledWith({ deviceId: 'b', enabled: false })
    expect(setGrants).toHaveBeenCalledWith({ deviceId: 'b', enabled: false })
    controller.dispose()
  })

  it('surfaces a resolve failure instead of a silent spinner reset', async () => {
    const controller = new ConnectionsSyncController(api({
      'sync.resolve': async () => ({ ok: false, error: { code: 'settings/conflict', message: 'boom' } }) as never,
    }))
    await controller.resolve('b', 'conflict-1', 'theirs')
    // The failure lands on that conflict's row; the row is actionable again.
    expect(controller.store.getSnapshot().itemErrors['conflict-1']).toContain('boom')
    expect(controller.store.getSnapshot().working['conflict-1']).toBeUndefined()
    expect(controller.store.getSnapshot().busy).toBe(false)
    controller.dispose()
  })
})
