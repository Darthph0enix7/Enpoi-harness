import { describe, expect, it } from 'vitest'
import { resolveScopedEngine } from '../src/scopes.ts'

describe('resolveScopedEngine', () => {
  it('falls back to the global engine when no scope matched', () => {
    expect(resolveScopedEngine('legacy', [])).toBe('legacy')
    expect(resolveScopedEngine('v2', [])).toBe('v2')
  })

  it('prefers the highest-priority scope and keeps registration order on a tie', () => {
    expect(resolveScopedEngine('legacy', [{ engine: 'v2' }, { engine: 'legacy', priority: 5 }])).toBe('legacy')
    expect(resolveScopedEngine('legacy', [{ engine: 'legacy' }, { engine: 'v2' }])).toBe('v2')
  })
})
