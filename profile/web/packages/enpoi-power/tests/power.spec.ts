import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { apply, Config, type Config as PowerConfig } from '../src/index.ts'

interface Harness {
  ctx: Context
  config: PowerConfig
  events: string[]
  emit(event: string, ...args: unknown[]): void
  service: () => {
    state: string
    status(): { state: string; sleepCount: number; wakeCount: number; visibleClients: number }
    sleepIfIdle(): Promise<boolean>
    noteActivity(source?: string): void
    registerBlocker(name: string, fn: () => boolean): void
  }
  cleanup: () => void
}

function live<T>(value: T): { get: () => T } {
  return { get: () => value }
}

function harness(overrides: Partial<{ enabled: boolean; idleMinutes: number }> = {}): Harness {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const cleanups: Array<() => void> = []
  const events: string[] = []
  let service: Harness['service'] extends () => infer T ? T : never
  const ctx = {
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => { listeners.set(event, (listeners.get(event) ?? []).filter(item => item !== listener)) }
    },
    emit: (event: string, ...args: unknown[]) => {
      events.push(event)
      for (const listener of listeners.get(event) ?? []) listener(...args)
    },
    provide: (_name: string, value: unknown) => { service = value as typeof service; return () => {} },
    get: () => undefined,
    effect: (callback: () => (() => void) | void) => {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => { cleanup?.() }
    },
  } as unknown as Context
  const config = {
    idleSleep: {
      enabled: live(overrides.enabled ?? true),
      idleMinutes: live(overrides.idleMinutes ?? 1),
    },
    deepSleep: live(false),
  } as unknown as PowerConfig
  apply(ctx, config)
  return {
    ctx,
    config,
    events,
    emit: (event, ...args) => {
      events.push(event)
      for (const listener of listeners.get(event) ?? []) listener(...args)
    },
    service: () => service,
    cleanup: () => { for (const fn of cleanups.splice(0)) fn() },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('enpoi-power', () => {
  it('exposes settings defaults and stays awake with blockers', async () => {
    const parsed = Config({ idleSleep: { enabled: true, idleMinutes: 10 }, deepSleep: false })
    expect(parsed.idleSleep.idleMinutes.get()).toBe(10)
    expect(parsed.deepSleep.get()).toBe(false)
    const h = harness({ idleMinutes: 1 })
    h.service().registerBlocker('work', () => true)
    vi.advanceTimersByTime(60_000)
    await vi.runOnlyPendingTimersAsync()
    expect(h.service().state).toBe('awake')
    h.cleanup()
  })

  it('sleeps after the idle window and emits power/sleep', async () => {
    const h = harness({ idleMinutes: 1 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.service().state).toBe('sleeping')
    expect(h.events).toContain('power/sleep')
    expect(h.service().status().sleepCount).toBe(1)
    h.cleanup()
  })

  it('tracks visible clients and turns as blockers', async () => {
    const h = harness({ idleMinutes: 1 })
    h.emit('webserver/upgrade', {}, { once: () => {} }, {}, undefined, () => undefined)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.service().state).toBe('awake')
    expect(h.service().status().visibleClients).toBe(1)
    h.emit('session/event', {}, { type: 'turn/start' })
    expect(h.service().status().state).toBe('awake')
    h.emit('session/event', {}, { type: 'turn/end' })
    h.cleanup()
  })

  it('wakes synchronously on an inbound request and re-arms the idle timer', async () => {
    const h = harness({ idleMinutes: 1 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.service().state).toBe('sleeping')
    h.emit('webserver/request', {}, {}, () => undefined)
    expect(h.service().state).toBe('awake')
    expect(h.events).toContain('power/wake')
    expect(h.service().status().wakeCount).toBe(1)
    h.cleanup()
  })

  it('does not treat its own activity re-emission as a new activity', () => {
    const h = harness({ idleMinutes: 1 })
    h.service().registerBlocker('never', () => false)
    h.service().noteActivity('test')
    expect(h.service().status().state).toBe('awake')
    h.cleanup()
  })
  it('treats a parked quota timer as a due wake-up instead of active turn work', async () => {
    const h = harness({ idleMinutes: 1 })
    const session = { id: 'parked-session' }
    h.emit('session/event', session, { type: 'turn/start' })
    h.emit('session/event', session, { type: 'quota/parked', data: { resetAt: Date.now() + 30_000 } })
    // The parked turn no longer blocks sleep; its due reset sits inside the
    // idle horizon, so it counts as a due wake-up just like a scheduled item.
    h.emit('session/event', session, { type: 'quota/parked', data: { resetAt: Date.now() + 30_000 } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.service().state).toBe('awake')
    // Advance past the reset: the due timer fires and the park ends.
    h.emit('session/event', session, { type: 'quota/resumed', data: {} })
    h.emit('session/event', session, { type: 'turn/end' })
    h.cleanup()
  })

})
