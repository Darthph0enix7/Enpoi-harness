/**
 * The start question after the password: "Web or terminal?" with web as the
 * default after five seconds. It is asked only on an interactive terminal;
 * `--terminal` and `--no-open` skip it.
 * @module @deepseek-ai/dsh-usb/web-or-terminal
 */

import { PromptCancelledError } from './vault/errors.ts'

/** Default wait before web is chosen. */
export const WEB_OR_TERMINAL_TIMEOUT_MS = 5_000

/** Options for {@link askWebOrTerminal}. */
export interface WebOrTerminalOptions {
  /** Wait before choosing web; defaults to 5 s. */
  readonly timeoutMs?: number
  /** Input stream; defaults to `process.stdin`. */
  readonly stdin?: NodeJS.ReadStream
  /** Output stream; defaults to `process.stderr`. */
  readonly stderr?: NodeJS.WriteStream
}

/**
 * Ask whether to start the web page or the terminal UI.
 * @param options - timeout and stream seams.
 * @returns `'web'` or `'terminal'`; non-interactive input always answers web.
 */
export function askWebOrTerminal(options: WebOrTerminalOptions = {}): Promise<'web' | 'terminal'> {
  const stdin = options.stdin ?? process.stdin
  const stderr = options.stderr ?? process.stderr
  const timeoutMs = options.timeoutMs ?? WEB_OR_TERMINAL_TIMEOUT_MS
  if (!stdin.isTTY) return Promise.resolve('web')
  return new Promise<'web' | 'terminal'>((resolve, reject) => {
    const previousRaw = stdin.isRaw
    const wasFlowing = stdin.readableFlowing === true
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timer)
      stdin.removeListener('data', onData)
      stdin.removeListener('end', onEnd)
      stdin.removeListener('close', onEnd)
      try { stdin.setRawMode(previousRaw) } catch { /* terminal may be gone */ }
      if (wasFlowing) stdin.resume()
      else stdin.pause()
    }
    const finish = (answer: 'web' | 'terminal' | Error): void => {
      if (settled) return
      settled = true
      cleanup()
      stderr.write('\n')
      if (answer instanceof Error) reject(answer)
      else resolve(answer)
    }
    const onEnd = (): void => { finish('web') }
    const onData = (chunk: Buffer | string): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      for (const char of text) {
        if (char === '\u0003') {
          finish(new PromptCancelledError('Cancelled.', 'interrupt'))
          return
        }
        if (char === 't' || char === 'T') {
          finish('terminal')
          return
        }
        if (char === 'w' || char === 'W' || char === '\r' || char === '\n') {
          finish('web')
          return
        }
      }
    }
    const timer = setTimeout(() => { finish('web') }, timeoutMs)
    timer.unref()
    stderr.write(`Start in web or terminal? [Web] (${String(Math.round(timeoutMs / 1000))} s): `)
    stdin.on('data', onData)
    stdin.once('end', onEnd)
    stdin.once('close', onEnd)
    try { stdin.setRawMode(true) } catch { /* data events still arrive */ }
    stdin.resume()
  })
}
