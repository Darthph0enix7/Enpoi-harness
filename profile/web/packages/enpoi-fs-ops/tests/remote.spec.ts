/**
 * The `sidebarFiles` Remote namespace mirrors the `/sidebar/fsops`
 * handlers: it forwards the same payload and maps an `FsOpsError` to a Remote
 * failure instead of leaking a route-shaped error.
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { FsOpsError } from '../src/index'
import { SidebarFilesService } from '../src/remote.js'

describe('sidebarFiles Remote', () => {
  it('forwards tree/read/stat/write to the handler table', async () => {
    const ctx = new Context()
    const dispatch = vi.fn(async (method: string, payload: unknown) => ({ method, payload }))
    const service = new SidebarFilesService(ctx, dispatch)
    try {
      const treeRequest = { sessionId: 's1', path: '/workspace' }
      await expect(service.tree(treeRequest)).resolves.toEqual({ method: 'fs.tree', payload: treeRequest })
      await expect(service.read({ sessionId: 's1', path: 'a.txt' }))
        .resolves.toEqual({ method: 'fs.read', payload: { sessionId: 's1', path: 'a.txt' } })
      await expect(service.stat({ sessionId: 's1', path: 'a.txt' }))
        .resolves.toEqual({ method: 'fs.stat', payload: { sessionId: 's1', path: 'a.txt' } })
      const writeRequest = { sessionId: 's1', path: 'a.txt', content: 'next', expectedSha: 'abc' }
      await expect(service.write(writeRequest))
        .resolves.toEqual({ method: 'fs.write', payload: writeRequest })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('maps FsOpsError status to typed Remote codes', async () => {
    const cases = [
      { status: 403, code: 'fs/forbidden', reason: 'fs-error' },
      { status: 404, code: 'fs/not-found', reason: 'not-found' },
      { status: 409, code: 'fs/conflict', reason: 'fs-error' },
    ] as const
    for (const entry of cases) {
      const ctx = new Context()
      const service = new SidebarFilesService(ctx, async () => {
        throw new FsOpsError(entry.reason, `status ${entry.status}`, entry.status)
      })
      try {
        await expect(service.tree({ sessionId: 's1' })).rejects.toMatchObject({
          code: entry.code,
          details: { reason: entry.reason },
        })
      } finally {
        await ctx.fiber.dispose()
      }
    }
    const ctx = new Context()
    const service = new SidebarFilesService(ctx, async () => {
      throw new FsOpsError('bad-request', 'bad payload', 400)
    })
    try {
      await expect(service.tree({ sessionId: 's1' })).rejects.toMatchObject({
        code: 'gateway/bad-request',
        message: 'bad payload',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
