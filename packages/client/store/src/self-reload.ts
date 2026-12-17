/**
 * The per-tab self-reload handoff for an update the operator applied from this
 * browser tab.
 *
 * Pressing [Restart to update] marks this tab's `sessionStorage` with the
 * release the restart is landing (target version plus its short commit, which
 * the Host also publishes as its graph release). Once the restarted Host
 * answers with that release, the built-in release surface (HostReleasePrompt)
 * consumes the marker and reloads this tab once through
 * `reloadForNewRelease` — no prompt for the tab that pressed the button.
 * Every other tab/device has no marker and keeps the ordinary one-click
 * release prompt.
 *
 * The slot lives here (a narrow static owner) because the writer (ui-update)
 * and the reader (ui-settings-general) are sibling plugins that must not
 * import each other's values.
 */

/** `sessionStorage` key holding one tab's pending self-reload target. */
export const SELF_RELOAD_MARKER_KEY = 'dsh.update.selfReload.v1'

/** The release this tab's own update restart is expected to serve. */
export interface SelfReloadTarget {
  /** Target release version (e.g. `0.2.3-enpoi.2.54`). */
  readonly version: string
  /** Short commit of the target release when known. */
  readonly commit?: string
}

/** A served/client release identity compared against a marker. */
export interface SelfReloadRelease {
  readonly version?: string
  readonly commit?: string
}

/** Minimal storage face (the browser `sessionStorage` or a test map). */
export interface SelfReloadStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** How short a commit prefix may be and still identify one release. */
const MIN_COMMIT_PREFIX = 4

function defaultStorage(): SelfReloadStorage | undefined {
  try {
    return typeof sessionStorage === 'undefined' ? undefined : sessionStorage
  } catch {
    return undefined
  }
}

function parseTarget(raw: string | null): SelfReloadTarget | undefined {
  if (raw === null) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const record = parsed as Record<string, unknown>
    const version = typeof record.version === 'string' ? record.version : ''
    const commit = typeof record.commit === 'string' ? record.commit : ''
    if (version === '' && commit === '') return undefined
    return { version, ...(commit === '' ? {} : { commit }) }
  } catch {
    return undefined
  }
}

/** Whether two commit stamps name the same revision (short-prefix tolerant). */
function commitsAgree(left: string, right: string): boolean {
  if (left === '' || right === '') return false
  const shorter = left.length <= right.length ? left : right
  const longer = shorter === left ? right : left
  return shorter.length >= MIN_COMMIT_PREFIX && longer.startsWith(shorter)
}

/**
 * Whether a marker targets the served release: exact version equality (when
 * the Host publishes the release version) or a matching commit prefix (the
 * Host graph's release version is the tree base, so a rolling release is
 * identified by its commit).
 * @param release - the release the Host now serves.
 * @param target - the marker this tab wrote.
 * @returns true when this is the release the tab's own restart landed.
 */
export function selfReloadMatchesTarget(release: SelfReloadRelease | undefined, target: SelfReloadTarget | undefined): boolean {
  if (release === undefined || target === undefined) return false
  if (target.version !== '' && release.version === target.version) return true
  return commitsAgree(target.commit ?? '', release.commit ?? '')
}

/**
 * Mark this tab as the one that pressed [Restart to update] for `target`.
 * Fail-soft: an unavailable storage only loses the automatic reload.
 * @param target - expected release (version and optional short commit).
 * @param storage - storage seam (tests); defaults to `sessionStorage`.
 */
export function markSelfReloadTarget(target: SelfReloadTarget, storage?: SelfReloadStorage): void {
  if (target.version === '' && (target.commit ?? '') === '') return
  const store = storage ?? defaultStorage()
  if (store === undefined) return
  try {
    store.setItem(SELF_RELOAD_MARKER_KEY, JSON.stringify(target))
  } catch { /* private mode / quota: the release prompt still works */ }
}

/** Drop this tab's marker (the apply was refused or failed; no reload is owed). */
export function clearSelfReloadTarget(storage?: SelfReloadStorage): void {
  const store = storage ?? defaultStorage()
  if (store === undefined) return
  try {
    store.removeItem(SELF_RELOAD_MARKER_KEY)
  } catch { /* storage unavailable */ }
}

/** Read this tab's marker without consuming it. */
export function readSelfReloadTarget(storage?: SelfReloadStorage): SelfReloadTarget | undefined {
  const store = storage ?? defaultStorage()
  if (store === undefined) return undefined
  try {
    return parseTarget(store.getItem(SELF_RELOAD_MARKER_KEY))
  } catch {
    return undefined
  }
}

/**
 * Consume the marker when it targets `release`. Atomic: once true is
 * returned the marker is gone, so a second mount/render can never reload the
 * same tab twice.
 * @param release - the release the Host now serves.
 * @param storage - storage seam (tests); defaults to `sessionStorage`.
 * @returns true when this tab should reload itself for the new release.
 */
export function consumeSelfReloadTarget(release: SelfReloadRelease | undefined, storage?: SelfReloadStorage): boolean {
  const store = storage ?? defaultStorage()
  if (store === undefined) return false
  const target = readSelfReloadTarget(store)
  if (!selfReloadMatchesTarget(release, target)) return false
  clearSelfReloadTarget(store)
  return true
}
