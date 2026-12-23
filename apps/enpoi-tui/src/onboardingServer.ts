/**
 * Server-side first-run completion marker shared with the Web wizard.
 *
 * The Web wizard stores `ui-settings-general.onboardingCompleted` in the
 * Host's settings document, so every browser and every terminal attached to
 * the same Host agrees on whether setup is done. The TUI keeps its local
 * `~/.dsh-tui/onboarding.json` only as a fallback for a build with no attached
 * Host; when a Host answers, the server marker is authoritative and both
 * Finish and Skip persist it so the guide never reopens on its own. `/setup`
 * still reopens it explicitly.
 * @module onboardingServer
 */
import { attachAvailable, describeNamespace, mutateFenced } from './adapter/enpoi-admin.js'
import { markOnboardingDone, readOnboardingPrefs, shouldOfferOnboarding } from './onboardingPrefs.js'

/** Settings namespace carrying the shared completion marker. */
export const SERVER_ONBOARDING_NAMESPACE = 'ui-settings-general'

/** Settings field storing the version of the setup flow completed. */
export const SERVER_ONBOARDING_FIELD = 'onboardingCompleted'

/** Marker version; kept equal to the Web wizard's `WIZARD_VERSION`. */
export const SERVER_ONBOARDING_VERSION = '2026-10-03.1'

/** Longest a boot waits on the Host marker before falling back to local state. */
const SERVER_MARKER_TIMEOUT_MS = 4_000

/** Whether a settings namespace value marks this setup revision complete. */
export function serverOnboardingCompleted(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  return (value as Record<string, unknown>)[SERVER_ONBOARDING_FIELD] === SERVER_ONBOARDING_VERSION
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(fallback)
    }, ms)
    timer.unref?.()
    void promise.then(
      (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value) } },
      () => { if (!settled) { settled = true; clearTimeout(timer); resolve(fallback) } },
    )
  })
}

/**
 * Read the Host's completion marker.
 * @returns true/false when the Host answered, undefined when no Host is
 *   attached or the namespace read failed (fall back to local state).
 */
export async function readServerOnboardingCompleted(): Promise<boolean | undefined> {
  if (!attachAvailable()) return undefined
  const view = await withTimeout(
    describeNamespace(SERVER_ONBOARDING_NAMESPACE).catch(() => undefined),
    SERVER_MARKER_TIMEOUT_MS,
    undefined,
  )
  if (view === undefined) return undefined
  return serverOnboardingCompleted(view.value)
}

/**
 * Decide whether to offer the boot guide. A reachable Host's shared marker
 * wins over the local file so both interfaces agree; without one, the local
 * per-install preference decides as before.
 * @returns whether to offer the guide and which source answered.
 */
export async function resolveOnboardingOffer(): Promise<{ offer: boolean; source: 'server' | 'local' }> {
  const server = await readServerOnboardingCompleted()
  if (server !== undefined) return { offer: !server, source: 'server' }
  return { offer: shouldOfferOnboarding(readOnboardingPrefs()), source: 'local' }
}

/** Write the shared marker (server first; never throws). */
export async function markServerOnboardingDone(): Promise<boolean> {
  try {
    await mutateFenced(SERVER_ONBOARDING_NAMESPACE, () => [{
      op: 'set',
      path: [SERVER_ONBOARDING_FIELD],
      value: SERVER_ONBOARDING_VERSION,
    }])
    return true
  } catch {
    return false
  }
}

/**
 * Persist completion for Finish and Skip: the Host marker when one is
 * attached, otherwise the local fallback file. A Host write that fails still
 * tries the local fallback and reports whether anything persisted.
 * @returns the persisted verdict and where it landed.
 */
export async function persistOnboardingCompletion(): Promise<{ persisted: boolean; target: 'server' | 'local' | 'none' }> {
  if (attachAvailable()) {
    if (await markServerOnboardingDone()) {
      // Cache the completion locally too: a later boot whose Host read times
      // out still knows this machine finished, while a reachable Host's own
      // marker stays authoritative (a fresh Host can still re-offer setup).
      markOnboardingDone()
      return { persisted: true, target: 'server' }
    }
    // An attached Host refused the write: report the failure instead of
    // masking it with a local-only marker the other interface cannot see.
    return { persisted: false, target: 'none' }
  }
  return markOnboardingDone() ? { persisted: true, target: 'local' } : { persisted: false, target: 'none' }
}
