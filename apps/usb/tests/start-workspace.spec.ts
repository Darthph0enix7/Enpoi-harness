import { describe, expect, it, vi } from 'vitest'
import { registerStartWorkspace } from '../src/start-workspace.ts'

type Context = Parameters<typeof registerStartWorkspace>[0]

function host(create: (path: string) => Promise<unknown>): { ctx: Context; services: string[][] } {
  const services: string[][] = []
  return {
    services,
    ctx: { inject: (names, callback) => { services.push(names); callback({ workspaceRegistry: { create } }) } },
  }
}

describe('registerStartWorkspace', () => {
  it('registers the start folder when the registry is ready', () => {
    const create = vi.fn(() => Promise.resolve({}))
    const { ctx, services } = host(create)
    registerStartWorkspace(ctx, '/home/user', () => {})
    expect(services).toEqual([['workspaceRegistry']])
    expect(create).toHaveBeenCalledExactlyOnceWith('/home/user')
  })

  it('reports a failure without throwing', async () => {
    const report = vi.fn()
    registerStartWorkspace(host(() => Promise.reject(new Error('no access'))).ctx, '/home/user', report)
    await vi.waitFor(() => { expect(report).toHaveBeenCalledOnce() })
    expect(report.mock.calls[0]?.[0]).toContain('no access')
  })
})
