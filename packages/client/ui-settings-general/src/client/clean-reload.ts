/**
 * Clean client re-init on a Host release change: the single reload surface
 * (the built-in HostReleasePrompt) routes through here. Client-persisted
 * state that belongs to the previous release — session/workspace view state
 * and per-tab markers — is dropped before the full page reload, so the new
 * release boots from a clean state instead of rehydrating stale session lists
 * or counts. Durable user preferences (models, keybindings, themes) are kept.
 *
 * @module @deepseek-ai/dsh-client-ui-settings-general/client/clean-reload
 */

/** `localStorage` prefixes holding release-scoped client state. */
export const RELEASE_SCOPED_STORAGE_PREFIXES: readonly string[] = [
  'dsh.sessions.',
  'dsh.conversation',
  'dsh.workspace.',
  'dsh.session-panel.',
  'dsh.update.',
  'dsh.user-questions.drafts',
]

/**
 * Drop release-scoped client state, then perform a full page reload. Storage
 * access is best-effort: privacy modes or a non-browser environment only lose
 * the cleanup, never the reload.
 * @param reload - reload seam (tests); defaults to `location.reload()`.
 */
export function reloadForNewRelease(reload: () => void = defaultReload): void {
  try {
    const localStorageRef = (globalThis as { localStorage?: Storage }).localStorage
    if (localStorageRef !== undefined) {
      const keys: string[] = []
      for (let index = 0; index < localStorageRef.length; index += 1) {
        const key = localStorageRef.key(index)
        if (key !== null && RELEASE_SCOPED_STORAGE_PREFIXES.some(prefix => key.startsWith(prefix))) keys.push(key)
      }
      for (const key of keys) localStorageRef.removeItem(key)
    }
  } catch { /* storage unavailable: the reload still runs */ }
  try {
    const sessionStorageRef = (globalThis as { sessionStorage?: Storage }).sessionStorage
    sessionStorageRef?.clear()
  } catch { /* storage unavailable: the reload still runs */ }
  reload()
}

function defaultReload(): void {
  globalThis.location.reload()
}
