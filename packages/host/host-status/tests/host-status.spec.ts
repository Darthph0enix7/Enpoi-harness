import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import HostStatusService from '@deepseek-ai/dsh-host-status'

const dirs: string[] = []

async function harness(options: { providerTimeoutMs?: number; refreshIntervalMs?: number } = {}): Promise<{ ctx: Context; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host-status-'))
  dirs.push(dir)
  const path = join(dir, 'status', 'host-status.json')
  process.env['DSH_HOST_STATUS_FILE'] = path
  const ctx = new Context()
  onTestFinished(() => { void ctx.fiber.dispose() })
  await ctx.plugin(HostStatusService, { refreshIntervalMs: 0, ...options })
  return { ctx, path }
}

afterEach(async () => {
  delete process.env['DSH_HOST_STATUS_FILE']
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('HostStatusService', () => {
  it('aggregates providers and isolates a failing one', async () => {
    const { ctx } = await harness()
    ctx.hostStatus.register({ id: 'ok', label: 'Worker', source: 'plugin:a', status: () => ({ jobs: 2 }) })
    ctx.hostStatus.register({ id: 'bad', label: 'Broken', source: 'plugin:b', status: () => { throw new Error('down') } })

    const rows = await ctx.hostStatus.list()

    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ id: 'ok', state: 'ok', status: { jobs: 2 } })
    expect(rows[1]).toMatchObject({ id: 'bad', state: 'error', error: 'down' })
  })

  it('bounds a slow provider without hiding the fast row', async () => {
    const { ctx } = await harness({ providerTimeoutMs: 10 })
    ctx.hostStatus.register({ id: 'fast', label: 'Fast', source: 'plugin:a', status: () => ({ ok: true }) })
    ctx.hostStatus.register({ id: 'slow', label: 'Slow', source: 'plugin:b', status: () => new Promise(() => {}) })

    const rows = await ctx.hostStatus.list()

    expect(rows[0]).toMatchObject({ id: 'fast', state: 'ok' })
    expect(rows[1]).toMatchObject({ id: 'slow', state: 'error' })
    expect(rows[1]?.error).toMatch(/timed out/)
  })

  it('publishes the out-of-process snapshot for dsh doctor', async () => {
    const { ctx, path } = await harness()
    ctx.hostStatus.register({ id: 'worker', label: 'Worker', source: 'plugin:jarvis', status: () => ({ queued: 0 }) })

    await vi.waitFor(async () => {
      const document = JSON.parse(await readFile(path, 'utf8')) as { version: number; providers: unknown[] }
      expect(document.version).toBe(1)
      expect(document.providers).toHaveLength(1)
    })
  })

  it('removes a provider on disposal', async () => {
    const { ctx } = await harness()
    const dispose = ctx.hostStatus.register({ id: 'worker', label: 'Worker', source: 'plugin:jarvis', status: () => ({}) })
    dispose()

    expect(await ctx.hostStatus.list()).toEqual([])
  })

  it('rejects a duplicate provider id from the same source', async () => {
    const { ctx } = await harness()
    ctx.hostStatus.register({ id: 'worker', label: 'Worker', source: 'plugin:jarvis', status: () => ({}) })
    expect(() => ctx.hostStatus.register({ id: 'worker', label: 'Again', source: 'plugin:jarvis', status: () => ({}) }))
      .toThrow(/already registered/)
  })
})
