/** Clean client re-init on a Host release change (the single reload surface). */
import { describe, expect, it, vi } from 'vitest'
import { RELEASE_SCOPED_STORAGE_PREFIXES, reloadForNewRelease } from '../src/client/clean-reload.ts'

function memoryStorage(initial: Record<string, string>): Storage & { values: Map<string, string> } {
  const values = new Map(Object.entries(initial))
  const storage = {
    values,
    get length() { return values.size },
    clear: () => { values.clear() },
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => { values.delete(key) },
    setItem: (key: string, value: string) => { values.set(key, value) },
  }
  return storage as Storage & { values: Map<string, string> }
}

describe('reloadForNewRelease', () => {
  it('drops release-scoped client state and session markers, keeps durable preferences, and reloads', () => {
    const local = memoryStorage({
      'dsh.sessions.current': '{"id":"s1"}',
      'dsh.workspace.view.v5': '{}',
      'dsh.conversation.s1': '{"draft":"x"}',
      'dsh.update.pending.v1': '{}',
      'dsh.keybindings.v1': '{"bindings":[]}',
      'dsh.models.hidden': '[]',
    })
    const session = memoryStorage({ 'dsh.update.pending.v1': '{}', other: '1' })
    const reload = vi.fn()
    vi.stubGlobal('localStorage', local)
    vi.stubGlobal('sessionStorage', session)
    try {
      reloadForNewRelease(reload)
      expect(reload).toHaveBeenCalledOnce()
      expect([...local.values.keys()].sort()).toEqual(['dsh.keybindings.v1', 'dsh.models.hidden'])
      expect([...session.values.keys()]).toEqual([])
      for (const prefix of RELEASE_SCOPED_STORAGE_PREFIXES) expect(prefix.startsWith('dsh.')).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('still reloads when storage throws', () => {
    const reload = vi.fn()
    vi.stubGlobal('localStorage', { get length(): number { throw new Error('denied') } })
    vi.stubGlobal('sessionStorage', { clear(): void { throw new Error('denied') } })
    try {
      reloadForNewRelease(reload)
      expect(reload).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
