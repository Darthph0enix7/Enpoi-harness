/**
 * End the shared-model lease on the stick's shared-model service when that
 * service exists. Another lane adds `endLease(reason)`; the launcher looks it
 * up at run time and tolerates its absence.
 * @module @deepseek-ai/dsh-usb/shared-lease
 */

/** Candidate service names the shared-model stick service may register under. */
export const SHARED_MODEL_SERVICE_NAMES = ['llmSharedStick', 'sharedModelStick', 'llmShared'] as const

/**
 * Call `endLease(reason)` on the first shared-model service that has it.
 * @param get - host context service lookup.
 * @param reason - short reason the sharing protocol knows.
 * @returns true when a service accepted the call.
 */
export function endSharedLease(get: (key: string) => unknown, reason: 'finish' | 'unplug'): boolean {
  for (const name of SHARED_MODEL_SERVICE_NAMES) {
    const service = get(name) as { endLease?: (reason: string) => void } | undefined
    if (typeof service?.endLease === 'function') {
      try {
        service.endLease(reason)
        return true
      } catch {
        return false
      }
    }
  }
  return false
}
