/**
 * Password prompts for the USB vault.
 *
 * Prompts go to stderr. On a TTY the input is hidden (raw mode, no echo) and
 * Ctrl+C restores the terminal before cancelling. When stdin is not a TTY,
 * lines are read from stdin instead. Passwords are returned as Buffers so the
 * caller can overwrite them after use.
 * @module @deepseek-ai/dsh-usb/vault/prompt
 */

import { PromptCancelledError, WrongPasswordError } from './errors.ts'
import { normalizePassword, unwrapDataKey, type KeyFile } from './keyfile.ts'

const MIN_PASSWORD_LENGTH = 8
const MAX_TRIES = 3

function write(text: string): void {
  process.stderr.write(text)
}

/** Remove the last UTF-8 code point from a byte buffer. */
function dropLastCodePoint(bytes: Buffer): Buffer {
  if (bytes.length === 0) return bytes
  let index = bytes.length - 1
  while (index > 0 && ((bytes[index] ?? 0) & 0xc0) === 0x80) index--
  return bytes.subarray(0, index)
}

/** Read one hidden line from a TTY. */
function readTtyLine(promptText: string): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const stdin = process.stdin
    const previousRaw = stdin.isRaw
    const wasFlowing = stdin.readableFlowing === true
    let settled = false
    let bytes = Buffer.alloc(0)

    const cleanup = (): void => {
      stdin.removeListener('data', onData)
      stdin.removeListener('end', onEnd)
      stdin.removeListener('close', onEnd)
      process.removeListener('SIGINT', onSigint)
      try {
        stdin.setRawMode(previousRaw)
      } catch {
        // The terminal may already be gone.
      }
      if (wasFlowing) stdin.resume()
      else stdin.pause()
    }

    const finish = (error: Error | undefined, value?: Buffer): void => {
      if (settled) return
      settled = true
      cleanup()
      write('\n')
      if (error !== undefined) {
        bytes.fill(0)
        reject(error)
      } else {
        resolve(value ?? Buffer.alloc(0))
      }
    }

    const onSigint = (): void => {
      finish(new PromptCancelledError('Cancelled.', 'interrupt'))
    }

    const onEnd = (): void => {
      finish(new PromptCancelledError('No password given.', 'eof'))
    }

    const onData = (chunk: Buffer | string): void => {
      const data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      for (const byte of data) {
        if (byte === 0x03) {
          finish(new PromptCancelledError('Cancelled.', 'interrupt'))
          return
        }
        if (byte === 0x0a || byte === 0x0d) {
          const value = bytes
          bytes = Buffer.alloc(0)
          finish(undefined, value)
          return
        }
        if (byte === 0x7f || byte === 0x08) {
          bytes = Buffer.from(dropLastCodePoint(bytes))
          continue
        }
        if (byte === 0x04 && bytes.length === 0) {
          finish(new PromptCancelledError('No password given.', 'eof'))
          return
        }
        if (byte < 0x20 && byte !== 0x09) continue
        const next = Buffer.allocUnsafe(bytes.length + 1)
        bytes.copy(next)
        next[bytes.length] = byte
        bytes.fill(0)
        bytes = next
      }
    }

    write(promptText)
    process.once('SIGINT', onSigint)
    stdin.on('data', onData)
    stdin.once('end', onEnd)
    stdin.once('close', onEnd)
    try {
      stdin.setRawMode(true)
    } catch {
      // Fall through; data events still arrive.
    }
    stdin.resume()
  })
}

/** Line reader for non-TTY stdin. */
class StdinLines {
  private readonly queue: Buffer[] = []
  private partial: Buffer = Buffer.alloc(0)
  private ended = false
  private started = false
  private waiter: { resolve: (line: Buffer) => void; reject: (error: Error) => void } | undefined
  private onData: ((chunk: Buffer | string) => void) | undefined
  private onEnd: (() => void) | undefined
  private onError: ((error: Error) => void) | undefined

  private start(): void {
    if (this.started) return
    this.started = true
    const stdin = process.stdin
    this.onData = (chunk: Buffer | string) => {
      const data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      let start = 0
      for (let i = 0; i < data.length; i++) {
        if (data[i] === 0x0a) {
          let end = i
          if (end > start && data[end - 1] === 0x0d) end--
          const piece = Buffer.from(data.subarray(start, end))
          this.queue.push(piece)
          start = i + 1
        }
      }
      if (start < data.length) {
        const next = Buffer.concat([this.partial, Buffer.from(data.subarray(start))])
        this.partial.fill(0)
        this.partial = next
      }
      if (Buffer.isBuffer(chunk)) chunk.fill(0)
      this.flush()
    }
    this.onEnd = () => {
      this.ended = true
      if (this.partial.length > 0) {
        this.queue.push(this.partial)
        this.partial = Buffer.alloc(0)
      }
      this.flush()
    }
    this.onError = (error: Error) => {
      this.ended = true
      this.fail(error)
    }
    stdin.on('data', this.onData)
    stdin.on('end', this.onEnd)
    stdin.on('error', this.onError)
    stdin.resume()
  }

  private flush(): void {
    if (this.waiter === undefined) return
    const line = this.queue.shift()
    if (line !== undefined) {
      const waiter = this.waiter
      this.waiter = undefined
      waiter.resolve(line)
      return
    }
    if (this.ended) {
      const waiter = this.waiter
      this.waiter = undefined
      waiter.reject(new PromptCancelledError('No password given.', 'eof'))
    }
  }

  private fail(error: Error): void {
    if (this.waiter !== undefined) {
      const waiter = this.waiter
      this.waiter = undefined
      waiter.reject(error)
    }
  }

  readLine(): Promise<Buffer> {
    this.start()
    const line = this.queue.shift()
    if (line !== undefined) return Promise.resolve(line)
    if (this.ended) return Promise.reject(new PromptCancelledError('No password given.', 'eof'))
    return new Promise<Buffer>((resolve, reject) => {
      this.waiter = { resolve, reject }
    })
  }

  stop(): void {
    if (!this.started) return
    const stdin = process.stdin
    if (this.onData !== undefined) stdin.removeListener('data', this.onData)
    if (this.onEnd !== undefined) stdin.removeListener('end', this.onEnd)
    if (this.onError !== undefined) stdin.removeListener('error', this.onError)
    stdin.pause()
    this.started = false
    this.partial.fill(0)
    this.partial = Buffer.alloc(0)
    for (const line of this.queue) line.fill(0)
    this.queue.length = 0
  }
}

const lines = new StdinLines()

/**
 * Read one password line, hidden on a TTY and line-based otherwise.
 * @param promptText - prompt written to stderr.
 * @returns password bytes; the caller must overwrite them.
 */
export async function readPassword(promptText: string): Promise<Buffer> {
  write(promptText)
  if (process.stdin.isTTY) return readTtyLine('')
  const line = await lines.readLine()
  write('\n')
  return line
}

/**
 * Stop the non-TTY line reader after the password flow finishes.
 */
export function stopPrompts(): void {
  lines.stop()
}

/**
 * Ask for a new password twice, enforcing the minimum length.
 * @returns the confirmed password bytes.
 */
export async function promptNewPassword(): Promise<Buffer> {
  write('This stick\'s data is protected by a password. A forgotten password cannot be recovered.\n')
  for (;;) {
    const rawFirst = await readPassword('New password (at least 8 characters): ')
    const first = normalizePassword(rawFirst)
    rawFirst.fill(0)
    if (Array.from(first.toString('utf8')).length < MIN_PASSWORD_LENGTH) {
      first.fill(0)
      write('Password must be at least 8 characters.\n')
      continue
    }
    const rawSecond = await readPassword('Repeat password: ')
    const second = normalizePassword(rawSecond)
    rawSecond.fill(0)
    if (!first.equals(second)) {
      first.fill(0)
      second.fill(0)
      write('Passwords do not match.\n')
      continue
    }
    second.fill(0)
    return first
  }
}

/**
 * Ask for the password and unwrap the data key, allowing three tries.
 * @param keyFile - validated key file.
 * @param label - prompt label.
 * @returns the 32-byte data key.
 * @throws {WrongPasswordError} after three wrong passwords.
 */
export async function promptUnlock(keyFile: KeyFile, label = 'Password: '): Promise<Buffer> {
  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    const password = await readPassword(label)
    try {
      const dataKey = unwrapDataKey(keyFile, password)
      password.fill(0)
      return dataKey
    } catch (error) {
      password.fill(0)
      if (!(error instanceof WrongPasswordError)) throw error
      write('Wrong password.\n')
    }
  }
  throw new WrongPasswordError()
}
