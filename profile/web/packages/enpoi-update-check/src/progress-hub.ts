/**
 * enpoi-update-check — change signal for the progress stream.
 *
 * The stream endpoint (`updateCheck/follow`) reacts to status/run changes
 * through this hub. Invalidation is a plain monotonic counter, so a stream
 * waiting on it can use a simple promise race without missing an update that
 * lands between reads.
 *
 * @module dsh-enpoi-update-check/progress-hub
 */

/** A monotonic invalidation counter with waiters. */
export class ProgressHub {
  private version = 0
  private readonly waiters = new Set<() => void>()

  /** The current change counter. */
  get current(): number {
    return this.version
  }

  /** Mark the progress snapshot dirty and wake every waiting stream. */
  invalidate(): void {
    this.version += 1
    for (const wake of [...this.waiters]) wake()
  }

  /**
   * Wait until the counter moves past `since`, or the timeout/abort fires.
   * @param since - last observed counter value.
   * @param signal - caller cancellation.
   * @param timeoutMs - bounded wait before the caller re-evaluates on its own.
   * @returns resolves on change, timeout, or abort (the caller re-checks).
   */
  wait(since: number, signal: AbortSignal, timeoutMs: number): Promise<void> {
    if (this.version !== since || signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer)
        this.waiters.delete(wake)
        signal.removeEventListener('abort', wake)
        resolve()
      }
      const wake = (): void => { finish() }
      const timer = setTimeout(finish, timeoutMs)
      timer.unref?.()
      this.waiters.add(wake)
      signal.addEventListener('abort', wake, { once: true })
    })
  }
}
