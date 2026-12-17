import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

describe('job.result emit-once', () => {
  it('finish() never re-finishes a terminal job, including interrupted', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/core.ts', import.meta.url)), 'utf8')
    expect(src).toMatch(/if \(TERMINAL\.has\(job\.state\)\) return/)
    expect(src).not.toMatch(/TERMINAL\.has\(job\.state\) && job\.state !== 'interrupted'/)
  })
})
