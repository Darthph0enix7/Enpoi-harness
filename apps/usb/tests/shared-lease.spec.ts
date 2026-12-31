import { describe, expect, it } from 'vitest'
import { endSharedLease } from '../src/shared-lease.ts'

describe('shared-model lease end', () => {
  it('calls endLease on the shared-model stick service when present', () => {
    const calls: string[] = []
    const services: Record<string, unknown> = {
      llmSharedStick: { endLease: (reason: string) => { calls.push(reason) } },
    }
    expect(endSharedLease(key => services[key], 'finish')).toBe(true)
    expect(calls).toEqual(['finish'])
  })

  it('tolerates a missing service and a throwing one', () => {
    expect(endSharedLease(() => undefined, 'removed')).toBe(false)
    expect(endSharedLease(() => ({ endLease: () => { throw new Error('boom') } }), 'removed')).toBe(false)
    expect(endSharedLease(() => ({ endLease: 'not a function' }), 'removed')).toBe(false)
  })
})
