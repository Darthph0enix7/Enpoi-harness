/**
 * Per-session exclusive apply lock.
 *
 * Only the mutation/revalidation step of an optimization run takes this lock;
 * planner model calls run outside it. Waiters can be cancelled by session
 * disposal or an abort signal, and every holder releases in `finally`, so a
 * thrown error, timeout or disposal cannot leave the session wedged.
 *
 * @module dsh-enpoi-tool-optimization/apply-lock
 */

interface Waiter {
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
  readonly signal?: AbortSignal | undefined
  onAbort?: (() => void) | undefined
}

interface LockState {
  locked: boolean
  readonly waiters: Waiter[]
}

/** One per-plugin-instance lock table keyed by session object identity. */
export class ApplyLock {
  private readonly states = new WeakMap<object, LockState>()

  /**
   * Acquire the exclusive apply turn for one session object.
   * @param session - session object identity (not its id: a resumed session gets a fresh lock).
   * @param options - optional abort signal and disposed check.
   * @returns idempotent release callback; must be called in `finally`.
   */
  acquire(session: object, options: { readonly signal?: AbortSignal | undefined; readonly isDisposed?: () => boolean } = {}): Promise<() => void> {
    if (options.isDisposed?.() === true) return Promise.reject(new Error('session was disposed before apply'))
    if (options.signal?.aborted === true) return Promise.reject(new Error('tool optimization apply was aborted'))
    const state = this.stateOf(session)
    if (!state.locked) {
      state.locked = true
      return Promise.resolve(this.releaser(state))
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal: options.signal }
      if (options.signal !== undefined) {
        const onAbort = (): void => {
          const index = state.waiters.indexOf(waiter)
          if (index >= 0) state.waiters.splice(index, 1)
          reject(new Error('tool optimization apply was aborted'))
        }
        waiter.onAbort = onAbort
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
      state.waiters.push(waiter)
    }).then(() => this.releaser(state))
  }

  /** Cancel every queued waiter for one disposed session object. */
  cancelWaiters(session: object, error: unknown): void {
    const state = this.states.get(session)
    if (state === undefined) return
    const waiters = state.waiters.splice(0)
    for (const waiter of waiters) {
      this.cleanup(waiter)
      try { waiter.reject(error) } catch { /* caller already gone */ }
    }
  }

  private stateOf(session: object): LockState {
    let state = this.states.get(session)
    if (state === undefined) {
      state = { locked: false, waiters: [] }
      this.states.set(session, state)
    }
    return state
  }

  private cleanup(waiter: Waiter): void {
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
      waiter.signal.removeEventListener('abort', waiter.onAbort)
      waiter.onAbort = undefined
    }
  }

  private releaser(state: LockState): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      for (;;) {
        const next = state.waiters.shift()
        if (next === undefined) {
          state.locked = false
          return
        }
        this.cleanup(next)
        if (next.signal?.aborted === true) continue
        // Hand the lock straight to the next waiter; it stays locked.
        next.resolve()
        return
      }
    }
  }
}
