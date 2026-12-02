/**
 * Capture terminal input from the moment the TUI process starts, before the
 * first paint and before React has mounted a single `useInput` handler.
 *
 * Why: Ink enables raw mode in `useInput`'s layout effect but registers the
 * actual input listener in its passive effect. Any byte that arrives between
 * the composer's first frame and those listeners being live used to be parsed
 * and emitted into an empty listener set (dropped) — the user's first
 * Alt+M / keystroke on a cold launch. Raw mode + a buffer from process start
 * means the bytes are never left to the terminal's cooked line discipline and
 * are replayed once Ink owns stdin.
 *
 * The launcher process (`bin/dsh-tui.js`) only spawns the real entry, so the
 * capture is started by `dsh-adapter/host-entry.ts`, the first module whose
 * body runs in the process that becomes the TUI.
 */

let stdinRef: NodeJS.ReadStream | undefined
let dataListener: ((chunk: string | Buffer) => void) | undefined
let chunks: string[] = []
let started = false
let handedOff = false

function canCapture(stdin: NodeJS.ReadStream): boolean {
  return stdin.isTTY === true && typeof stdin.setRawMode === 'function'
}

/**
 * Start capturing stdin into a text buffer. No-op when stdin is not a TTY,
 * when capture already started, or after Ink took ownership. Enables raw mode
 * so the terminal does not echo or line-buffer what the user types during the
 * launch.
 */
export function startCapturingEarlyInput(stdin: NodeJS.ReadStream = process.stdin): void {
  if (started || handedOff || !canCapture(stdin)) return
  started = true
  stdinRef = stdin
  try {
    if (stdin.readableEncoding !== 'utf8') stdin.setEncoding('utf8')
    // Raw mode is per terminal device and survives into the child/Ink; Ink
    // re-asserts it, so leaving it on at handoff is safe and avoids a cooked
    // window where keystrokes would echo.
    if (stdin.isRaw !== true) stdin.setRawMode?.(true)
  } catch {
    // A revoked/closed TTY must not break the launch; the capture just ends.
    started = false
    stdinRef = undefined
    return
  }
  dataListener = (chunk: string | Buffer): void => {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
  }
  stdin.on('data', dataListener)
  stdin.resume()
}

/**
 * Stop capturing and return everything buffered so far (possibly ''). Callers
 * (Ink's App) must replay the text through their normal parser once their own
 * listener is attached — replaying never bypasses parsing, so escape sequences
 * and mouse reports still go through the same path as live input.
 */
export function stopCapturingEarlyInput(): string {
  if (!started) return ''
  started = false
  handedOff = true
  const stdin = stdinRef
  stdinRef = undefined
  if (stdin !== undefined && dataListener !== undefined) {
    stdin.removeListener('data', dataListener)
    dataListener = undefined
    // Do NOT pause the stream here. Capture switched it to flowing mode and
    // left its libuv read handle live; the App adds its own `readable`
    // listener synchronously right after this call (no event-loop turn in
    // between, so nothing can be read and discarded), and that listener
    // returns the stream to paused consumption. Calling pause() first stops
    // the read handle: when the session is quiet — notably over SSH, where
    // optional terminal queries are gated off and no query reply wakes the
    // tty — the later `readable` listener never fires, so the first keystroke
    // is buffered by the OS and never handled. A query reply used to mask
    // this in non-SSH sessions by coincidentally completing that read.
  }
  const text = chunks.join('')
  chunks = []
  return text
}

/** True while capture owns stdin (diagnostics/tests). */
export function isCapturingEarlyInput(): boolean {
  return started
}
