// @vitest-environment jsdom
/** Origin cleanup helper: storage, IndexedDB, caches, service workers, cookies, host route. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearBrowserOriginData, CLEAR_SITE_DATA_PATH } from '../src/clear-origin-data.ts'

afterEach(() => {
  vi.restoreAllMocks()
  Reflect.deleteProperty(globalThis, 'indexedDB')
  Reflect.deleteProperty(globalThis, 'caches')
  Reflect.deleteProperty(navigator, 'serviceWorker')
})

describe('clearBrowserOriginData', () => {
  it('clears storage, IndexedDB, caches, service workers, cookies, and calls the host route', async () => {
    localStorage.setItem('draft', 'secret')
    sessionStorage.setItem('settings', 'secret')
    document.cookie = 'visible=1; path=/'

    const deleted: string[] = []
    const factory = {
      databases: vi.fn(async () => [{ name: 'db-one' }, { name: 'db-two' }]),
      deleteDatabase: vi.fn((name: string) => {
        deleted.push(name)
        const request = {} as IDBOpenDBRequest
        queueMicrotask(() => { request.onsuccess?.(new Event('success')) })
        return request
      }),
    }
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: factory })

    const cacheKeys = ['cache-one', 'cache-two']
    const cacheStorage = {
      keys: vi.fn(async () => cacheKeys),
      delete: vi.fn(async () => true),
    }
    Object.defineProperty(globalThis, 'caches', { configurable: true, value: cacheStorage })

    const unregister = vi.fn(async () => true)
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { getRegistrations: vi.fn(async () => [{ unregister }, { unregister }]) },
    })

    const fetchMock = vi.fn(async () => new Response('ok'))
    await clearBrowserOriginData({ fetch: fetchMock as unknown as typeof fetch })

    expect(fetchMock).toHaveBeenCalledWith(CLEAR_SITE_DATA_PATH, expect.objectContaining({
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
    }))
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
    expect(deleted).toEqual(['db-one', 'db-two'])
    expect(cacheStorage.delete).toHaveBeenCalledTimes(2)
    expect(unregister).toHaveBeenCalledTimes(2)
    expect(document.cookie).not.toContain('visible=1')
  })

  it('still clears local data when the host route fails', async () => {
    localStorage.setItem('draft', 'secret')
    const fetchMock = vi.fn(async () => { throw new Error('host gone') })
    await clearBrowserOriginData({ fetch: fetchMock as unknown as typeof fetch })
    expect(localStorage.length).toBe(0)
  })
})
