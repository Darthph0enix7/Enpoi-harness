/**
 * The `toolGroups` Remote namespace: the seat-filtered catalogue read and the
 * dispatch into the same per-seat control handler the preset mount registers.
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolGroupsRemoteService } from '../src/remote.js'

function harness(handler?: (agent: unknown, selection: unknown) => Promise<{ attached: string[] } | undefined>, settingsValue: Record<string, unknown> = { toolGroups: {} }) {
  const ctx = new Context()
  const agent = {
    session: {
      id: 'sess-1',
      header: { agentPreset: 'orchestrator', cwd: '/workspace' },
      ownEvents: () => [],
    },
  }
  ctx.provide('agents', { get: (id: string) => (id === 'sess-1' ? agent : undefined) } as never)
  ctx.provide('settings', {
    get: (ns: string) => (ns === 'enpoi-orchestration' ? settingsValue : undefined),
  } as never)
  ctx.provide('sessionProjections', {
    stateOf: () => ({ attached: ['sessions'] }),
  } as never)
  const root = ((ctx as unknown as Record<symbol, object | undefined>)[Context.root] ?? ctx) as object
  if (handler !== undefined) {
    ;(globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoi.toolGroupControl')]
      = new WeakMap([[root, new Map([['orchestrator', handler]])]])
  }
  const service = new ToolGroupsRemoteService(ctx)
  return { ctx, service }
}

describe('toolGroups Remote', () => {
  it('lists every seat-visible group with its state and the durable attached set', async () => {
    const { service, ctx } = harness()
    try {
      const value = service.list({ sessionId: 'sess-1' })
      expect(value.attached).toEqual(['sessions'])
      expect(value.groups.length).toBeGreaterThan(0)
      expect(value.groups.find((group: { id: string; attached: boolean; mode: string }) => group.id === 'sessions')?.attached).toBe(true)
      // Static groups are always on and are not attachable; they now appear too.
      expect(value.groups.some((group: { mode: string }) => group.mode === 'static')).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('includes a disabled group with enabled:false so the settings surface can grey it', async () => {
    const { service, ctx } = harness(undefined, { toolGroups: { groups: { sessions: { enabled: false } } } })
    try {
      const value = service.list({ sessionId: 'sess-1' })
      const peer = value.groups.find((group: { id: string }) => group.id === 'sessions') as { enabled: boolean } | undefined
      expect(peer?.enabled).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('dispatches a set through the registered seat handler', async () => {
    const handler = vi.fn(async () => ({ attached: ['sessions', 'research'] }))
    const { service, ctx } = harness(handler)
    try {
      const value = await service.set({ sessionId: 'sess-1', attach: ['research'] })
      expect(value.attached).toEqual(['sessions', 'research'])
      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({ session: expect.objectContaining({ id: 'sess-1' }) }),
        { attach: ['research'] },
      )
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('refuses an unknown Session', async () => {
    const { service, ctx } = harness()
    try {
      await expect(async () => service.list({ sessionId: 'missing' })).rejects.toMatchObject({
        code: 'tool-groups/not-found',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
