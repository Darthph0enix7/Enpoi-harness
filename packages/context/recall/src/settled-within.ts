/**
 * Bounded wait for optional work on a path that must not stall.
 *
 * @module
 */

/**
 * Wait for optional work up to a deadline. The work itself is not cancelled.
 * @param work - optional work; a rejection counts as no result.
 * @param waitMs - longest wait in milliseconds.
 * @param signal - ends the wait early when aborted.
 * @returns the result, or `undefined` on deadline, abort or failure.
 */
export async function settledWithin<T>(work: Promise<T>, waitMs: number, signal?: AbortSignal): Promise<T | undefined> {
  return await new Promise<T | undefined>((resolve) => {
    const finish = (value: T | undefined): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = (): void => { finish(undefined) }
    const timer = setTimeout(onAbort, waitMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) onAbort()
    work.then(finish, onAbort)
  })
}
