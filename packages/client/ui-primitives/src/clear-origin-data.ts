/**
 * Clear every piece of browser data this origin can reach: the host login
 * cookie (through the host's clear-site-data route), localStorage,
 * sessionStorage, IndexedDB databases, Cache Storage entries, service worker
 * registrations, and script-readable cookies. The portable stick edition calls
 * this from its "Finish and remove stick" action; every step is best-effort so
 * one unavailable API never blocks the rest.
 */

/** Host route that answers with `Clear-Site-Data` and expires the login cookie. */
export const CLEAR_SITE_DATA_PATH = '/__dsh/clear-site-data'

/** Options for {@link clearBrowserOriginData}. */
export interface ClearBrowserOriginDataOptions {
  /** Fetch implementation; defaults to the page's `fetch`. */
  readonly fetch?: typeof fetch | undefined
  /** Host route to call; defaults to {@link CLEAR_SITE_DATA_PATH}. */
  readonly hostPath?: string | undefined
}

/** Remove every key from one Web Storage object. */
function clearStorage(storage: Storage | undefined): void {
  if (storage === undefined) return
  try {
    const keys: string[] = []
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index)
      if (key !== null) keys.push(key)
    }
    for (const key of keys) storage.removeItem(key)
    storage.clear()
  } catch {
    // Storage unavailable or blocked: nothing else to clear here.
  }
}

/** Delete every IndexedDB database this origin exposes. */
async function clearIndexedDb(): Promise<void> {
  const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB
  if (factory === undefined || typeof factory.databases !== 'function') return
  try {
    const databases = await factory.databases()
    await Promise.all(databases.map(database => new Promise<void>((resolve) => {
      if (database.name === undefined) { resolve(); return }
      const request = factory.deleteDatabase(database.name)
      request.onsuccess = () => { resolve() }
      request.onerror = () => { resolve() }
      request.onblocked = () => { resolve() }
    })))
  } catch {
    // Enumeration or deletion unavailable: leave the rest of the cleanup running.
  }
}

/** Delete every Cache Storage entry for this origin. */
async function clearCaches(): Promise<void> {
  const storage = (globalThis as { caches?: CacheStorage }).caches
  if (storage === undefined) return
  try {
    const keys = await storage.keys()
    await Promise.all(keys.map(key => storage.delete(key)))
  } catch {
    // Cache Storage unavailable: leave the rest of the cleanup running.
  }
}

/** Unregister every service worker for this origin. */
async function clearServiceWorkers(): Promise<void> {
  const container = (globalThis as { navigator?: Navigator }).navigator?.serviceWorker
  if (container === undefined) return
  try {
    const registrations = await container.getRegistrations()
    await Promise.all(registrations.map(registration => registration.unregister()))
  } catch {
    // Service workers unavailable: leave the rest of the cleanup running.
  }
}

/** Expire every cookie script can read, at the root and the current path. */
function clearScriptCookies(): void {
  if (typeof document === 'undefined') return
  try {
    const names = document.cookie
      .split(';')
      .map(part => part.split('=', 1)[0]?.trim() ?? '')
      .filter(name => name !== '')
    const paths = new Set(['/', typeof location === 'undefined' ? '/' : location.pathname])
    for (const name of names) {
      for (const path of paths) {
        document.cookie = `${name}=; Max-Age=0; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=${path}`
      }
    }
  } catch {
    // Cookie access blocked: nothing script can clear.
  }
}

/**
 * Clear everything this origin can reach in the browser. The host route is
 * called first so the HttpOnly login cookie and the browser's HTTP cache are
 * cleared even when a later API is unavailable.
 * @param options - fetch and host-route overrides (tests).
 * @returns fulfillment after every best-effort cleanup step has run.
 */
export async function clearBrowserOriginData(options: ClearBrowserOriginDataOptions = {}): Promise<void> {
  const send = options.fetch ?? (typeof fetch === 'function' ? fetch : undefined)
  if (send !== undefined) {
    try {
      await send(options.hostPath ?? CLEAR_SITE_DATA_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
      })
    } catch {
      // The host may already be gone; the local cleanup below still runs.
    }
  }
  const globals = globalThis as { localStorage?: Storage; sessionStorage?: Storage }
  clearStorage(globals.localStorage)
  clearStorage(globals.sessionStorage)
  await clearIndexedDb()
  await clearCaches()
  await clearServiceWorkers()
  clearScriptCookies()
}
