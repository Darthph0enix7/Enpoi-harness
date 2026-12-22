/**
 * Windows graceful-drain control file: the supervisor writes
 * `$DSH_HOME/state/drain.request` before terminating a child; the web surface
 * polls for it, runs its ordinary `drainOnTerm()` hook (step-boundary wait,
 * resume marker, disposal, process-lock release), writes
 * `$DSH_HOME/state/drain.done` with its pid, and exits 0.
 * @module @deepseek-ai/dsh/drain-control
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Poll cadence for `state/drain.request`. */
export const DRAIN_POLL_INTERVAL_MS = 250

/** Request location relative to `$DSH_HOME`. */
export const DRAIN_REQUEST_RELATIVE = join('state', 'drain.request')

/** Completion marker location relative to `$DSH_HOME`. */
export const DRAIN_DONE_RELATIVE = join('state', 'drain.done')

/** Absolute `state/drain.request` path for one harness home. */
export function drainRequestPath(home: string): string {
  return join(home, DRAIN_REQUEST_RELATIVE)
}

/** Absolute `state/drain.done` path for one harness home. */
export function drainDonePath(home: string): string {
  return join(home, DRAIN_DONE_RELATIVE)
}

/** Payload written by {@link startDrainRequestWatcher} once a drain completed. */
export interface DrainDonePayload {
  /** PID that drained. */
  readonly pid: number
  /** ISO timestamp when the drain completed. */
  readonly drainedAt: string
}

/** Options for {@link startDrainRequestWatcher}. */
export interface StartDrainWatcherOptions {
  /** Harness home containing `state/drain.request`. */
  readonly home: string
  /** The ordinary SIGTERM drain hook; awaited before the done marker is written. */
  readonly onDrain: () => void | Promise<void>
  /** Poll cadence override (tests). */
  readonly intervalMs?: number
  /** Watched process pid (default `process.pid`). */
  readonly pid?: number
  /** Clock override for tests. */
  readonly now?: () => number
  /** Exit hook once the done marker is written (default `process.exit`). */
  readonly exit?: (code: number) => void
  /** Optional observer for tests once the drain marker was written. */
  readonly onDone?: (payload: DrainDonePayload) => void
}

/**
 * Poll `state/drain.request` and run {@link StartDrainWatcherOptions.onDrain}
 * once when a matching request appears. The request is claimed atomically by
 * rename then unlinked; the interval is unref'd so it never keeps a CLI alive.
 * @param options - home, drain hook, and test seams.
 * @returns a stop function that clears the interval before any drain fires.
 */
export function startDrainRequestWatcher(options: StartDrainWatcherOptions): () => void {
  const home = options.home
  const pid = options.pid ?? process.pid
  const now = options.now ?? Date.now
  const exit = options.exit ?? ((code: number) => { process.exit(code) })
  const requestPath = drainRequestPath(home)
  let stopped = false
  let draining = false
  let timer: ReturnType<typeof setInterval> | undefined

  const clearTimer = (): void => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }

  const stop = (): void => {
    if (stopped) return
    stopped = true
    clearTimer()
  }

  const poll = (): void => {
    if (stopped || draining || !existsSync(requestPath)) return
    let payload: Record<string, unknown> | undefined
    try {
      const parsed: unknown = JSON.parse(readFileSync(requestPath, 'utf8'))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>
      }
    } catch {
      payload = undefined
    }
    if (typeof payload?.pid === 'number' && payload.pid !== pid) return
    const claimed = `${requestPath}.consumed-${pid}`
    try {
      rmSync(claimed, { force: true })
      renameSync(requestPath, claimed)
    } catch {
      return
    }
    try {
      rmSync(claimed, { force: true })
    } catch {
      // Best effort: the request was claimed, execution proceeds.
    }
    draining = true
    clearTimer()
    void (async () => {
      try {
        await options.onDrain()
      } catch {
        // Drain failures still release the supervisor wait through the done marker.
      }
      const done: DrainDonePayload = { pid, drainedAt: new Date(now()).toISOString() }
      try {
        const file = drainDonePath(home)
        mkdirSync(dirname(file), { recursive: true })
        const temporary = `${file}.tmp-${pid}`
        writeFileSync(temporary, `${JSON.stringify(done)}\n`, 'utf8')
        renameSync(temporary, file)
      } catch {
        // The supervisor falls back to its bounded kill on a missing done file.
      }
      options.onDone?.(done)
      exit(0)
    })()
  }

  timer = setInterval(poll, options.intervalMs ?? DRAIN_POLL_INTERVAL_MS)
  if (typeof timer.unref === 'function') timer.unref()
  return stop
}
