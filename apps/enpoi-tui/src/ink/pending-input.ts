/**
 * Bridge between Ink's parsed-input choke point and `useInput`.
 *
 * The App buffers parsed keys while no `input` listener is registered (the
 * window between raw mode being enabled in a layout effect and the listeners
 * being attached in passive effects). When the first listener registers,
 * `flushPendingInput()` asks the App to emit the buffer — deferred to a
 * macrotask so every listener from the same commit is attached first.
 *
 * A WeakMap keeps the bridge per-App (tests mount several Ink roots in one
 * process) without adding public API to the emitter.
 */
import type { EventEmitter } from './events/emitter.js'

const flushers = new WeakMap<EventEmitter, () => void>()

/** Register the App instance that owns `emitter`'s pending-key buffer. */
export function registerPendingInputFlusher(emitter: EventEmitter, flush: () => void): void {
  flushers.set(emitter, flush)
}

/** Ask the owning App to flush keys buffered before handlers were mounted. */
export function flushPendingInput(emitter: EventEmitter | undefined): void {
  if (emitter === undefined) return
  flushers.get(emitter)?.()
}
