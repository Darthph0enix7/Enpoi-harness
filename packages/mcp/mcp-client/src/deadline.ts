/** Shared settlement deadline for the startup and probe budgets. */

import { McpLocalError } from './diagnostic.ts'

/**
 * Settle with `promise`, or reject with an `MCP_TIMEOUT` {@link McpLocalError}
 * carrying `timeoutMessage` once `remainingMs` elapses first. The timer never holds the process open, and a non-Error
 * rejection is wrapped so callers always observe an Error.
 * @param promise - operation the deadline bounds.
 * @param remainingMs - remaining budget in milliseconds (clamped to at least 1).
 * @param timeoutMessage - diagnostic carried by the deadline rejection.
 * @returns the operation's value; rejects with the deadline or the operation's failure.
 */
export function withDeadline<T>(promise: Promise<T>, remainingMs: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // `Math.max(1, NaN)` is NaN, which Node turns into a 1 ms timer and a
    // TimeoutNaNWarning (observed on MCP teardown with an unset close budget).
    // A missing/non-finite budget falls back to the minimum instead.
    const budget = Number.isFinite(remainingMs) ? Math.max(1, remainingMs) : 1
    const timer = setTimeout(() => {
      reject(new McpLocalError(timeoutMessage, 'MCP_TIMEOUT'))
    }, budget)
    timer.unref()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}
