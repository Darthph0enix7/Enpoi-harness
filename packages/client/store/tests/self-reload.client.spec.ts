/** Per-tab self-reload marker for the tab that pressed [Restart to update]. */
import { describe, expect, it } from 'vitest'
import {
  clearSelfReloadTarget,
  consumeSelfReloadTarget,
  markSelfReloadTarget,
  readSelfReloadTarget,
  selfReloadMatchesTarget,
  SELF_RELOAD_MARKER_KEY,
  type SelfReloadStorage,
} from '../src/self-reload.ts'

function memoryStorage(): SelfReloadStorage & { values: Map<string, string> } {
  const values = new Map<string, string>()
  return {
    values,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value) },
    removeItem: (key) => { values.delete(key) },
  }
}

describe('self-reload marker', () => {
  it('marks the target version and commit, and consumes it only for that release', () => {
    const storage = memoryStorage()
    markSelfReloadTarget({ version: '0.2.3-enpoi.2.54', commit: 'abc1234' }, storage)
    expect(JSON.parse(storage.values.get(SELF_RELOAD_MARKER_KEY)!)).toEqual({ version: '0.2.3-enpoi.2.54', commit: 'abc1234' })
    expect(consumeSelfReloadTarget({ version: '0.2.3-enpoi.2', commit: 'fff9999' }, storage)).toBe(false)
    expect(readSelfReloadTarget(storage)).toBeDefined()
    expect(consumeSelfReloadTarget({ version: '0.2.3-enpoi.2.54', commit: 'abc1234' }, storage)).toBe(true)
    // Consumed atomically: a second reader never reloads the same tab twice.
    expect(consumeSelfReloadTarget({ version: '0.2.3-enpoi.2.54', commit: 'abc1234' }, storage)).toBe(false)
    expect(storage.values.has(SELF_RELOAD_MARKER_KEY)).toBe(false)
  })

  it('matches the Host graph release by commit prefix even when its version is the tree base', () => {
    const target = { version: '0.2.3-enpoi.2.54', commit: 'abc1234' }
    expect(selfReloadMatchesTarget({ version: '0.2.3-enpoi.2', commit: 'abc1234' }, target)).toBe(true)
    expect(selfReloadMatchesTarget({ version: '0.2.3-enpoi.2', commit: 'abc123' }, target)).toBe(true)
    expect(selfReloadMatchesTarget({ version: '0.2.3-enpoi.2', commit: 'abc' }, target)).toBe(false)
    expect(selfReloadMatchesTarget({ version: '0.2.3-enpoi.2.54' }, target)).toBe(true)
    expect(selfReloadMatchesTarget(undefined, target)).toBe(false)
  })

  it('clears fail-soft and ignores malformed or empty markers', () => {
    const storage = memoryStorage()
    markSelfReloadTarget({ version: '' }, storage)
    expect(storage.values.size).toBe(0)
    storage.values.set(SELF_RELOAD_MARKER_KEY, 'not json')
    expect(readSelfReloadTarget(storage)).toBeUndefined()
    expect(consumeSelfReloadTarget({ version: 'x' }, storage)).toBe(false)
    markSelfReloadTarget({ version: '0.2.3-enpoi.2.54' }, storage)
    clearSelfReloadTarget(storage)
    expect(storage.values.size).toBe(0)
    const throwing: SelfReloadStorage = {
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('denied') },
      removeItem: () => { throw new Error('denied') },
    }
    expect(() => { markSelfReloadTarget({ version: '1' }, throwing) }).not.toThrow()
    expect(readSelfReloadTarget(throwing)).toBeUndefined()
    expect(consumeSelfReloadTarget({ version: '1' }, throwing)).toBe(false)
    expect(() => { clearSelfReloadTarget(throwing) }).not.toThrow()
  })

  it('uses sessionStorage by default when present and is a no-op without it', () => {
    const values = new Map<string, string>()
    const storage: SelfReloadStorage = {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => { values.set(key, value) },
      removeItem: (key) => { values.delete(key) },
    }
    const original = (globalThis as { sessionStorage?: unknown }).sessionStorage
    try {
      Object.defineProperty(globalThis, 'sessionStorage', { value: storage, configurable: true })
      markSelfReloadTarget({ version: 'v2' })
      expect(readSelfReloadTarget()).toEqual({ version: 'v2' })
      expect(consumeSelfReloadTarget({ version: 'v2' })).toBe(true)
      Object.defineProperty(globalThis, 'sessionStorage', { value: undefined, configurable: true })
      markSelfReloadTarget({ version: 'v2' })
      expect(readSelfReloadTarget()).toBeUndefined()
      expect(() => { clearSelfReloadTarget() }).not.toThrow()
    } finally {
      Object.defineProperty(globalThis, 'sessionStorage', { value: original, configurable: true })
    }
  })
})
