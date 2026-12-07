/**
 * The one client-readable release identity.
 *
 * The Host install record (`install-state.json`, surfaced by
 * `updateCheck.status.current`) is the authoritative release identity: the
 * build-embedded `DSH_CLIENT_VERSION` is only what the bundle was compiled
 * from and can lag a rolling install. The update controller publishes the
 * Host's value here, and every surface that shows the release (General
 * settings, future chrome badges) reads the same helper instead of parsing its
 * own source. A page without the update plugin falls back to the build stamp.
 *
 * The slot lives on `globalThis` because the writer (ui-update) and readers
 * (ui-settings-general) are sibling plugins that must not import each other.
 */

/** One release identity: version plus the optional installer qualifiers. */
export interface ClientReleaseIdentity {
  readonly version: string
  readonly commit?: string
  readonly channel?: string
}

/** Window event dispatched when the published identity changes. */
export const CLIENT_RELEASE_CHANGED_EVENT = 'dsh:release-identity-changed'

/** The `globalThis` slot holding the current identity. */
interface ReleaseHost {
  __dshReleaseIdentity?: ClientReleaseIdentity
}

function releaseHost(): ReleaseHost {
  return globalThis as unknown as ReleaseHost
}

/**
 * Publish the Host's release identity for every client reader. Publishing the
 * same identity again is a no-op, so a 60 s status poll cannot wake readers.
 * @param identity - version and optional commit/channel.
 */
export function publishClientReleaseIdentity(identity: ClientReleaseIdentity): void {
  const host = releaseHost()
  const previous = host.__dshReleaseIdentity
  if (previous?.version === identity.version
    && previous.commit === identity.commit
    && previous.channel === identity.channel) return
  host.__dshReleaseIdentity = identity
  try {
    globalThis.dispatchEvent(new CustomEvent(CLIENT_RELEASE_CHANGED_EVENT))
  } catch {
    // No DOM (unit tests / non-browser caller): the slot still serves readers.
  }
}

/** @returns the published release identity, or undefined before the Host answers. */
export function readClientReleaseIdentity(): ClientReleaseIdentity | undefined {
  return releaseHost().__dshReleaseIdentity
}

/**
 * Subscribe to identity changes.
 * @param listener - called after a new identity is published.
 * @returns unsubscribe.
 */
export function subscribeClientReleaseIdentity(listener: () => void): () => void {
  if (typeof globalThis.addEventListener !== 'function') return () => {}
  globalThis.addEventListener(CLIENT_RELEASE_CHANGED_EVENT, listener)
  return () => { globalThis.removeEventListener(CLIENT_RELEASE_CHANGED_EVENT, listener) }
}
