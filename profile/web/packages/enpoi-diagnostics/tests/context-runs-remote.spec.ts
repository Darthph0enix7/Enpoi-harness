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
