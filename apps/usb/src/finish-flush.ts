/** Bounded flush of chats and projections during finish. */

/** Result of one bounded finish step. */
export type StepResult<T> = { ok: true; value: T } | { ok: false; error: string }

/** Result of flushing every store before the stick is closed. */
export interface FlushResult {
  readonly ok: boolean
  readonly error?: string
}

/** Inputs for {@link flushAll}. */
export interface FlushOptions {
  /** Absolute time by which every step must have finished. */
  readonly deadline: number
  /** Limit for one step, further bounded by the remaining total time. */
  readonly stepLimit: number
  /** Service lookup on the running host context. */
  readonly get: (key: string) => unknown
  /** Test harness: fail the flush immediately. */
  readonly testFailFlush?: boolean
  /** Test harness: hang the chat-store flush. */
  readonly testHangFlush?: boolean
  /** Test harness: hang every per-session flush. */
  readonly testHangSessionFlush?: boolean
  /** Clock; default `Date.now`. */
  readonly now?: () => number
}

/**
 * Run one asynchronous step with a time limit; a timeout or failure is
 * reported, never thrown.
 * @param label - step name used in the error message.
 * @param ms - time limit in milliseconds; zero or less skips the step.
 * @param run - the step body.
 * @returns the value or the failure message.
 */
export async function runStep<T>(
  label: string,
  ms: number,
  run: () => Promise<T>,
): Promise<StepResult<T>> {
  if (ms <= 0) return { ok: false, error: `${label} skipped: time limit reached` }
  let timer: NodeJS.Timeout | undefined
  try {
    const value = await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { reject(new Error(`${label} timed out after ${ms} ms`)) }, ms)
        timer.unref()
      }),
    ])
    return { ok: true, value }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Flush the chat store, every live session, and every projection cache. Every
 * step is bounded by the smaller of the per-step limit and the remaining total
 * deadline, so many sessions on a stalled stick cannot exceed the total.
 * @param options - deadline, step limit, service lookup, and test hooks.
 * @returns whether every step succeeded.
 */
export async function flushAll(options: FlushOptions): Promise<FlushResult> {
  const { deadline, stepLimit, get } = options
  const now = options.now ?? Date.now
  const remaining = (): number => Math.max(0, deadline - now())
  const step = <T>(label: string, run: () => Promise<T>): Promise<StepResult<T>> =>
    runStep(label, Math.min(stepLimit, remaining()), run)
  if (options.testFailFlush === true) return { ok: false, error: 'injected flush failure' }
  const errors: string[] = []
  const persistence = get('sessionPersistence') as { flush?: () => Promise<void> } | undefined
  const flushChats = persistence?.flush
  if (options.testHangFlush === true) {
    const result = await step('flush chats', () => new Promise<void>(() => {}))
    if (!result.ok) errors.push(result.error)
  } else if (typeof flushChats === 'function') {
    const result = await step('flush chats', () => flushChats.call(persistence))
    if (!result.ok) errors.push(result.error)
  }
  const sessions = get('sessions') as { list?: () => unknown[]; flush?: (session: unknown) => Promise<boolean> } | undefined
  const live = sessions?.list?.() ?? []
  const flushSession = sessions?.flush
  if (typeof flushSession === 'function') {
    for (const session of live) {
      const result = options.testHangSessionFlush === true
        ? await step('flush session', () => new Promise<boolean>(() => {}))
        : await step('flush session', () => flushSession.call(sessions, session))
      if (!result.ok) errors.push(result.error)
    }
  }
  const projection = get('sessionProjectionCache') as { write?: (session: unknown) => Promise<void> } | undefined
  const writeProjection = projection?.write
  if (typeof writeProjection === 'function') {
    for (const session of live) {
      const result = await step('save projection', () => writeProjection.call(projection, session))
      if (!result.ok) errors.push(result.error)
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, error: errors[0] ?? 'saving failed' }
}
