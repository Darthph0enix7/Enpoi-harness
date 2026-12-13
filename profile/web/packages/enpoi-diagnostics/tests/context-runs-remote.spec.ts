/**
 * `diagnostics.contextRuns`: one session's log is folded once and served from a
 * short cache; concurrent panel/header reads share the single in-flight fold
 * instead of each cloning the whole session log.
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { DiagnosticsService } from '../src/remote.js'

function service(ctx: Context): DiagnosticsService {
  return new DiagnosticsService(ctx, { store: {} as never, bus: {} as never })
}

const LOG = [
  { seq: 1, time: 1_000, type: 'compaction/start', data: { compactionId: 'c1' } },
  { seq: 2, time: 2_000, type: 'compaction/summary', data: { compactionId: 'c1', provider: 'kilo', model: 'free' } },
  { seq: 3, time: 3_000, type: 'compaction/end', data: { compactionId: 'c1' } },
]

describe('diagnostics.contextRuns', () => {
  it('folds once, shares the in-flight read, and serves the cached answer', async () => {
    const ctx = new Context()
    let release!: (value: { events: typeof LOG }) => void
    const readSession = vi.fn(() => new Promise<{ events: typeof LOG }>((resolve) => { release = resolve }))
    ctx.provide('sessionQuery', { readSession } as never)
    const svc = service(ctx)
    try {
      // Both calls arrive before the fold settles: one underlying read.
      const first = svc.contextRuns({ sessionId: 's1' })
      const second = svc.contextRuns({ sessionId: 's1' })
      await Promise.resolve()
      release({ events: LOG })
      const [a, b] = await Promise.all([first, second])
      expect(readSession).toHaveBeenCalledTimes(1)
      expect(a).toEqual(b)
      expect(a.available).toBe(true)
      expect(a.runs[0]).toMatchObject({ compactionId: 'c1', provider: 'kilo', model: 'free', ok: true })

      // A later read inside the TTL is served from the cache, not the log.
      const cached = await svc.contextRuns({ sessionId: 's1' })
      expect(readSession).toHaveBeenCalledTimes(1)
      expect(cached.runs[0]?.compactionId).toBe('c1')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('binds readSession to the session-query service instance (W59)', async () => {
    const ctx = new Context()
    const source = {
      _corpus: { ok: true },
      calls: 0,
      async readSession(_id: string) {
        // A detached call has `this === undefined` and would throw here, which is
        // what the real service did (reading `this._corpus`).
        if (this._corpus.ok !== true) throw new TypeError('lost this')
        this.calls += 1
        return { events: LOG }
      },
    }
    ctx.provide('sessionQuery', source as never)
    const svc = service(ctx)
    try {
      const value = await svc.contextRuns({ sessionId: 's1' })
      expect(value.available).toBe(true)
      expect(source.calls).toBe(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('folds live session events into the index without re-reading the log (W59)', async () => {
    const ctx = new Context()
    const readSession = vi.fn(async () => ({ events: LOG }))
    ctx.provide('sessionQuery', { readSession } as never)
    const svc = service(ctx)
    try {
      const first = await svc.contextRuns({ sessionId: 's1' })
      expect(readSession).toHaveBeenCalledTimes(1)
      expect(first.runs.map(run => run.compactionId)).toEqual(['c1'])

      const emit = (ctx as unknown as { emit: (name: string, ...args: unknown[]) => void }).emit
      emit('session/event', { id: 's1' }, { seq: 4, time: 4_000, type: 'compaction/start', data: { compactionId: 'c2' } })
      emit('session/event', { id: 's1' }, { seq: 5, time: 5_000, type: 'compaction/summary', data: { compactionId: 'c2', provider: 'kilo', model: 'free' } })
      emit('session/event', { id: 's1' }, { seq: 6, time: 6_000, type: 'compaction/end', data: { compactionId: 'c2' } })

      const live = await svc.contextRuns({ sessionId: 's1' })
      expect(readSession).toHaveBeenCalledTimes(1)
      expect(live.runs.map(run => run.compactionId)).toEqual(['c2', 'c1'])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('answers unavailable when the profile mounts no session-query service', async () => {
    const ctx = new Context()
    const svc = service(ctx)
    try {
      expect(await svc.contextRuns({ sessionId: 's1' })).toEqual({ available: false, runs: [] })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
