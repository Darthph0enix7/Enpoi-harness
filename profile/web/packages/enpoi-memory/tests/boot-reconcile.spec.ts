import { afterEach, describe, expect, it, vi } from 'vitest'

const failure = new Error('database is locked')

vi.mock('../src/db.js', async original => ({ ...await original<object>(), openMemoryDb: () => ({}) }))
vi.mock('../src/pipeline.js', async original => ({
  ...await original<object>(),
  makePipeline: () => ({ reconcileBoot: () => Promise.reject(failure) }),
}))
vi.mock('../src/tools.js', async original => ({ ...await original<object>(), registerMemoryTools: () => undefined }))

import { apply } from '../src/index.js'

describe('memory boot reconciliation', () => {
  const rejections: unknown[] = []
  const record = (reason: unknown): void => { rejections.push(reason) }
  afterEach(() => { process.off('unhandledRejection', record) })

  it('reports a failed reconciliation instead of ending the host', async () => {
    process.on('unhandledRejection', record)
    const warn = vi.fn()
    apply({ logger: { warn } } as never, { compactionFacts: false })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(rejections).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('database is locked'))
  })
})
