import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index.js'
import { UpdateRunController } from '../src/run-service.js'

describe('update-check boot probe', () => {
  const rejections: unknown[] = []
  const record = (reason: unknown): void => { rejections.push(reason) }
  const home = mkdtempSync(join(tmpdir(), 'enpoi-update-check-boot-'))
  const disposers: Array<() => void> = []
  afterEach(() => {
    process.off('unhandledRejection', record)
    for (const dispose of disposers) dispose()
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
  })

  it('logs a failed capability probe instead of ending the host', async () => {
    process.on('unhandledRejection', record)
    vi.spyOn(UpdateRunController.prototype, 'probe').mockRejectedValue(new Error('shim lookup failed'))
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    apply({
      logger,
      get: (name: string) => name === 'dshHomePath' ? (...parts: string[]) => join(home, ...parts) : undefined,
      effect: (run: () => unknown) => { const dispose = run(); if (typeof dispose === 'function') disposers.push(dispose as () => void) },
      plugin: () => undefined,
    } as never, { enabled: false } as never)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(rejections).toEqual([])
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('shim lookup failed'))
  })
})
