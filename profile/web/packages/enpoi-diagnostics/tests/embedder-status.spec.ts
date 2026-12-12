/**
 * `diagnostics.embedderStatus`: the Settings status line reads the optional
 * embedder service, answers `available: false` when the profile does not mount
 * it, and carries the cached hardware tier decision for the `auto` copy.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { DiagnosticsService } from '../src/remote.js'

function service(ctx: Context): DiagnosticsService {
  return new DiagnosticsService(ctx, { store: {} as never, bus: {} as never })
}

describe('diagnostics.embedderStatus', () => {
  it('reports unavailable when the profile mounts no embedder', async () => {
    const ctx = new Context()
    try {
      expect(await service(ctx).embedderStatus()).toEqual({ available: false })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('returns the lifecycle snapshot and the auto tier decision', async () => {
    const ctx = new Context()
    ctx.provide('embedder', {
      status: () => ({ state: 'ready', modelId: 'granite-97m-r2', rssMB: 96, crashCount: 0 }),
      resolve: async () => ({ decision: { tier: 'standard', modelId: 'granite-97m-r2', reason: '64 GB RAM' } }),
    } as never)
    try {
      expect(await service(ctx).embedderStatus()).toEqual({
        available: true,
        status: { state: 'ready', modelId: 'granite-97m-r2', rssMB: 96, crashCount: 0 },
        decision: { tier: 'standard', modelId: 'granite-97m-r2', reason: '64 GB RAM' },
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('diagnostics.backfillStatus', () => {
  it('reports unavailable when the recall service is absent', async () => {
    const ctx = new Context()
    try {
      expect(await service(ctx).backfillStatus()).toEqual({ available: false })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('forwards the recall backfill progress', async () => {
    const ctx = new Context()
    ctx.provide('contextRecall', {
      backfillStatus: async () => ({
        running: true,
        paused: false,
        sessionsTotal: 4,
        sessionsDone: 1,
        eventsDone: 1234,
        eventsTotal: 5000,
        message: 'indexing 1,234/5,000',
      }),
    } as never)
    try {
      expect(await service(ctx).backfillStatus()).toEqual({
        available: true,
        status: {
          running: true,
          paused: false,
          sessionsTotal: 4,
          sessionsDone: 1,
          eventsDone: 1234,
          eventsTotal: 5000,
          message: 'indexing 1,234/5,000',
        },
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
