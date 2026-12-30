/**
 * Keep the app's fatal-error handlers from ending the program while the stick
 * is missing. Background work fails as soon as the stick is pulled, but the
 * watcher needs a few seconds to tell a removal from a short hiccup. Ending in
 * between would leave the page without an explanation.
 * @module @deepseek-ai/dsh-usb/fatal-gate
 */

type FatalEvent = 'unhandledRejection' | 'uncaughtException'
type FatalListener = (...args: unknown[]) => void

/** The process slice the gate needs; tests inject an event emitter. */
export interface FatalGateProcess {
  listeners(event: string): unknown[]
  removeAllListeners(event: string): unknown
  on(event: string, listener: FatalListener): unknown
}

/**
 * Put a stick check in front of the installed fatal handlers. An error that
 * arrives while the stick is missing is only logged and the watcher decides;
 * any other error reaches the original handlers unchanged.
 * @param stickPresent - whether the stick can be read right now; must be bounded in time.
 * @param log - sink for errors held back because the stick is missing.
 * @param proc - process to register on.
 */
export function gateFatalHandlers(
  stickPresent: () => Promise<boolean>,
  log: (error: unknown) => void,
  proc: FatalGateProcess = process as unknown as FatalGateProcess,
): void {
  for (const event of ['unhandledRejection', 'uncaughtException'] as const satisfies readonly FatalEvent[]) {
    const original = proc.listeners(event) as FatalListener[]
    // Without a handler Node ends the program itself; keep that behaviour.
    if (original.length === 0) continue
    proc.removeAllListeners(event)
    proc.on(event, (...args) => {
      void stickPresent().catch(() => false).then((present) => {
        if (!present) {
          log(args[0])
          return
        }
        for (const listener of original) listener(...args)
      })
    })
  }
}
