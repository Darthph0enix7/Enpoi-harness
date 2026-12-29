/**
 * Open handles, directory iterators, and read streams for encrypted files.
 * @module @deepseek-ai/dsh-usb/vault/fslayer-handle
 */

import type * as fs from 'node:fs'
import { Readable } from 'node:stream'
import { origFs } from './originals.ts'
import { fsError, unsupported } from './errors.ts'
import { assertVaultOpen, forgetClosedFd, takeClosedFd, takePlaceholderFd } from './state.ts'
import {
  appendData,
  indexForFd,
  plainSizeForFd,
  readRange,
  truncateData,
  type FileIndex,
} from './record.ts'
import {
  abortError,
  makeState,
  overrideSize,
  parseFlags,
  fdStateMap,
  requireConfig,
  toBuffer,
  type Classification,
  type FdState,
} from './fslayer-path.ts'

function upgradeFlags(flags: string | number | undefined): string | number | undefined {
  if (typeof flags === 'number') {
    const c = origFs.constants
    const access = flags & (c.O_RDONLY | c.O_WRONLY | c.O_RDWR)
    if (access === c.O_WRONLY) return (flags & ~(c.O_RDONLY | c.O_WRONLY | c.O_RDWR)) | c.O_RDWR
    return flags
  }
  const value = flags ?? 'r'
  if (value.includes('+')) return value
  if (value.includes('w') || value.includes('a')) return `${value}+`
  return value
}

/** Result of opening an encrypted path. */
export type OpenResult =
  | { readonly fd: number; readonly state: FdState }
  | { readonly fd: number; readonly directory: true }

/**
 * Open an encrypted path with the original fs and build its state.
 * @param classification - encrypted classification.
 * @param flags - open flags.
 * @param mode - file mode.
 * @returns the descriptor and state, or a directory marker.
 */
export function openEncrypted(
  classification: Extract<Classification, { kind: 'encrypted' }>,
  flags: string | number | undefined,
  mode: number | undefined,
): OpenResult {
  const openFlags = upgradeFlags(flags)
  const fd = origFs.openSync(classification.physical, openFlags as never, mode)
  forgetClosedFd(fd)
  try {
    const st = origFs.fstatSync(fd, { bigint: true })
    if (st.isDirectory()) return { fd, directory: true }
    const state = makeState(fd, classification.physical, classification.logical, flags ?? 'r', mode ?? 0o666, openFlags ?? 'r')
    return { fd, state }
  } catch (error) {
    try { origFs.closeSync(fd) } catch { /* ignore */ }
    throw error
  }
}

/**
 * Write bytes to an open encrypted descriptor.
 * @param state - descriptor state.
 * @param data - string or bytes.
 * @param options - encoding/position/flush options.
 * @param forceAppend - append regardless of the descriptor's flags.
 * @returns bytes written.
 */
export function writeToState(state: FdState, data: string | Uint8Array, options: unknown, forceAppend: boolean): number {
  assertVaultOpen()
  if (state.closed) throw fsError('EBADF', 'EBADF: bad file descriptor, write', state.logicalPath, 'write')
  if (!state.writable) throw fsError('EBADF', 'EBADF: bad file descriptor, write', state.logicalPath, 'write')
  const cfg = requireConfig()
  const opts = typeof options === 'string'
    ? { encoding: options }
    : (options as { encoding?: string | null; position?: number | null; flush?: boolean } | undefined)
  const buffer = toBuffer(data, opts?.encoding)
  let index = indexForFd(state.fd, state.path)
  const append = forceAppend || state.append
  if (!append) {
    const position = opts?.position
    if (position !== undefined && position !== null) {
      if (position < index.plainSize && buffer.length > 0) {
        throw unsupported('random overwrite write', state.logicalPath)
      }
      if (position > index.plainSize) {
        const zeros = Buffer.alloc(position - index.plainSize)
        index = appendData(state.fd, index, state.path, cfg.dataKey, zeros, false)
      }
    } else if (state.pos < index.plainSize && buffer.length > 0) {
      throw unsupported('random overwrite write', state.logicalPath)
    } else if (state.pos > index.plainSize) {
      const zeros = Buffer.alloc(state.pos - index.plainSize)
      index = appendData(state.fd, index, state.path, cfg.dataKey, zeros, false)
    }
  }
  index = appendData(state.fd, index, state.path, cfg.dataKey, buffer, append)
  state.pos = index.plainSize
  if (opts?.flush === true) origFs.fsyncSync(state.fd)
  return buffer.length
}

/**
 * Read bytes from an open encrypted descriptor into a caller buffer.
 * @param state - descriptor state.
 * @param buffer - destination buffer/view.
 * @param offset - destination offset.
 * @param length - maximum bytes.
 * @param position - explicit plaintext position, or null/undefined for the current position.
 * @returns bytes read.
 */
export function readFromState(
  state: FdState,
  buffer: Buffer | Uint8Array | DataView,
  offset: number,
  length: number,
  position: number | null | undefined,
): number {
  assertVaultOpen()
  if (state.closed) throw fsError('EBADF', 'EBADF: bad file descriptor, read', state.logicalPath, 'read')
  if (!state.readable) throw fsError('EBADF', 'EBADF: bad file descriptor, read', state.logicalPath, 'read')
  const cfg = requireConfig()
  const index = indexForFd(state.fd, state.path)
  const start = position === undefined || position === null ? state.pos : position
  if (start < 0) throw fsError('EINVAL', `EINVAL: negative read position for ${state.logicalPath}`, state.logicalPath, 'read')
  const data = readRange(state.fd, index, state.path, cfg.dataKey, start, length)
  const target = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  const copied = data.copy(target, offset)
  if (position === undefined || position === null) state.pos = start + copied
  return copied
}

/**
 * Truncate an open encrypted handle, adopting a replaced inode when needed.
 * @param state - descriptor state.
 * @param length - target plaintext length.
 */
function reopenFlags(flags: string | number): string | number {
  if (typeof flags === 'number') {
    const c = origFs.constants
    return (flags & ~(c.O_TRUNC | c.O_CREAT | c.O_EXCL)) | c.O_RDWR
  }
  if (flags.includes('a')) return 'a+'
  if (flags.includes('w')) return 'r+'
  if (flags.includes('+')) return 'r+'
  return 'r'
}

export function ftruncateHandle(state: FdState, length: number): void {
  assertVaultOpen()
  if (state.closed) throw fsError('EBADF', 'EBADF: bad file descriptor, ftruncate', state.logicalPath, 'ftruncate')
  if (!state.writable) throw fsError('EBADF', 'EBADF: bad file descriptor, ftruncate', state.logicalPath, 'ftruncate')
  const cfg = requireConfig()
  const index = indexForFd(state.fd, state.path)
  const result = truncateData(state.fd, index, state.path, cfg.dataKey, length, true)
  if (result.replaced) {
    const oldFd = state.fd
    const newFd = origFs.openSync(state.path, reopenFlags(state.flags), state.mode)
    try {
      const check = indexForFd(newFd, state.path)
      if (result.index.fileId !== undefined
        && (check.fileId === undefined || !check.fileId.equals(result.index.fileId))) {
        throw fsError('EIO', `EIO: file changed while truncating: ${state.path}`, state.path, 'truncate')
      }
    } catch (error) {
      try { origFs.closeSync(newFd) } catch { /* ignore */ }
      throw error
    }
    try { origFs.closeSync(oldFd) } catch { /* ignore */ }
    state.fd = newFd
    fdStateMap().delete(oldFd)
    fdStateMap().set(newFd, state)
  }
}

/** Directory iterator backed by a materialized entry list. */
export class VaultDir {
  private index = 0
  private closed = false

  constructor(private readonly entries: fs.Dirent[], readonly path: string) {}

  readSync(): fs.Dirent | null {
    if (this.closed) return null
    return this.entries[this.index++] ?? null
  }

  async read(): Promise<fs.Dirent | null> {
    await Promise.resolve()
    return this.readSync()
  }

  closeSync(): void {
    this.closed = true
  }

  async close(): Promise<void> {
    await Promise.resolve()
    this.closed = true
  }

  async *[Symbol.asyncIterator](): AsyncIterableIterator<fs.Dirent> {
    await Promise.resolve()
    for (const entry of this.entries) yield entry
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await Promise.resolve()
    this.closed = true
  }
}

/** Readable stream over an encrypted file. */
export class VaultReadStream extends Readable {
  private fd: number | undefined
  private ownsFd = false
  private position: number
  private readonly end: number
  private readonly autoClose: boolean
  private readonly physical: string
  private readonly logical: string
  private readonly flags: string | number
  private readonly mode: number
  private readonly canRead: boolean
  private opened = false
  private opening = false

  constructor(
    physical: string,
    logical: string,
    options: {
      flags?: string | number
      mode?: number
      encoding?: BufferEncoding
      start?: number
      end?: number
      highWaterMark?: number
      autoClose?: boolean
      emitClose?: boolean
      signal?: AbortSignal
      fd?: number
      readable?: boolean
    },
  ) {
    super({
      highWaterMark: options.highWaterMark,
      emitClose: options.emitClose,
      autoDestroy: true,
    })
    this.physical = physical
    this.logical = logical
    this.flags = options.flags ?? 'r'
    this.mode = options.mode ?? 0o666
    this.position = options.start ?? 0
    this.end = options.end ?? Number.POSITIVE_INFINITY
    this.autoClose = options.autoClose !== false
    this.canRead = options.readable !== false
    if (options.encoding !== undefined) this.setEncoding(options.encoding)
    if (options.fd !== undefined) {
      this.fd = options.fd
      this.ownsFd = false
      this.opened = true
    }
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        queueMicrotask(() => this.destroy(abortError()))
      } else {
        options.signal.addEventListener('abort', () => this.destroy(abortError()), { once: true })
      }
    }
  }

  private open(): void {
    if (this.opened || this.opening) return
    assertVaultOpen()
    this.opening = true
    try {
      const parsed = parseFlags(this.flags)
      if (!parsed.readable) throw fsError('EBADF', 'EBADF: bad file descriptor, read', this.logical, 'read')
      const fd = origFs.openSync(this.physical, this.flags, this.mode)
      forgetClosedFd(fd)
      this.fd = fd
      this.ownsFd = true
      this.opened = true
      process.nextTick(() => {
        if (this.destroyed) return
        this.emit('open', fd)
        this.emit('ready')
      })
    } catch (error) {
      this.destroy(error as Error)
    } finally {
      this.opening = false
    }
  }

  override _read(size: number): void {
    if (this.destroyed) return
    if (!this.canRead) {
      this.destroy(fsError('EBADF', 'EBADF: bad file descriptor, read', this.logical, 'read'))
      return
    }
    this.open()
    if (this.fd === undefined) return
    let index: FileIndex
    try {
      // Revalidate against the real file on every read so growth and a
      // replaced or renamed path are never served from a stale index.
      index = indexForFd(this.fd, this.physical)
    } catch (error) {
      this.destroy(error as Error)
      return
    }
    const cfg = requireConfig()
    const plainSize = index.plainSize
    const limit = Math.min(this.end, plainSize - 1)
    if (this.position > limit) {
      this.push(null)
      this.finish()
      return
    }
    const want = Math.min(size > 0 ? size : 65536, limit - this.position + 1)
    try {
      const chunk = readRange(this.fd, index, this.physical, cfg.dataKey, this.position, want)
      if (chunk.length === 0) {
        this.push(null)
        this.finish()
        return
      }
      this.position += chunk.length
      this.push(chunk)
      if (this.position > limit) {
        this.push(null)
        this.finish()
      }
    } catch (error) {
      this.destroy(error as Error)
    }
  }

  private finish(): void {
    if (this.autoClose) this.closeFd()
  }

  private closeFd(): void {
    if (this.fd !== undefined && this.ownsFd) {
      const fd = this.fd
      this.fd = undefined
      if (takePlaceholderFd(fd)) {
        try { origFs.closeSync(fd) } catch { /* ignore */ }
        return
      }
      if (takeClosedFd(fd)) return
      try { origFs.closeSync(fd) } catch { /* ignore */ }
    }
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (this.autoClose) this.closeFd()
    callback(error)
  }
}

/** FileHandle-compatible wrapper whose `fd` is the real descriptor. */
export class VaultFileHandle {
  private state: FdState

  constructor(state: FdState) {
    this.state = state
  }

  get fd(): number {
    return this.state.fd
  }

  async read(...args: unknown[]): Promise<{ bytesRead: number; buffer: Buffer }> {
    await Promise.resolve()
    assertVaultOpen()
    if (this.state.closed) throw fsError('EBADF', 'EBADF: bad file descriptor', this.state.logicalPath)
    let buffer: Buffer
    let offset = 0
    let length: number
    let position: number | null | undefined
    if (args.length === 0 || (typeof args[0] === 'object' && args[0] !== null && !ArrayBuffer.isView(args[0]))) {
      const opts = (args[0] ?? {}) as { buffer?: Buffer; offset?: number; length?: number; position?: number | null }
      buffer = opts.buffer ?? Buffer.alloc(16384)
      offset = opts.offset ?? 0
      length = opts.length ?? buffer.byteLength - offset
      position = opts.position
    } else {
      buffer = args[0] as Buffer
      offset = typeof args[1] === 'number' ? args[1] : 0
      length = typeof args[2] === 'number' ? args[2] : buffer.byteLength - offset
      position = args[3] as number | null | undefined
    }
    const bytesRead = readFromState(this.state, buffer, offset, length, position)
    return { bytesRead, buffer }
  }

  async write(...args: unknown[]): Promise<{ bytesWritten: number; buffer: string | Uint8Array }> {
    await Promise.resolve()
    assertVaultOpen()
    if (this.state.closed) throw fsError('EBADF', 'EBADF: bad file descriptor', this.state.logicalPath)
    const first = args[0]
    if (typeof first === 'string') {
      const second = args[1]
      const opts = typeof second === 'object' && second !== null
        ? second as { position?: number | null; encoding?: string }
        : { position: second as number | null | undefined, encoding: args[2] as string | undefined }
      const bytesWritten = writeToState(this.state, first, opts, false)
      return { bytesWritten, buffer: first }
    }
    const buffer = first as Uint8Array
    const second = args[1]
    let offset = 0
    let length = buffer.byteLength
    let position: number | null | undefined
    if (typeof second === 'object' && second !== null) {
      const opts = second as { offset?: number; length?: number; position?: number | null }
      offset = opts.offset ?? 0
      length = opts.length ?? buffer.byteLength - offset
      position = opts.position
    } else {
      offset = typeof second === 'number' ? second : 0
      length = typeof args[2] === 'number' ? args[2] : buffer.byteLength - offset
      position = args[3] as number | null | undefined
    }
    const view = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    const slice = view.subarray(offset, offset + length)
    const bytesWritten = writeToState(this.state, slice, { position }, false)
    return { bytesWritten, buffer }
  }

  async writeFile(data: string | Uint8Array, options?: unknown): Promise<void> {
    await Promise.resolve()
    assertVaultOpen()
    if (this.state.closed) throw fsError('EBADF', 'EBADF: bad file descriptor', this.state.logicalPath)
    writeToState(this.state, data, options, false)
  }

  async appendFile(data: string | Uint8Array, options?: unknown): Promise<void> {
    await Promise.resolve()
    assertVaultOpen()
    if (this.state.closed) throw fsError('EBADF', 'EBADF: bad file descriptor', this.state.logicalPath)
    writeToState(this.state, data, options, true)
  }

  async readFile(options?: unknown): Promise<Buffer | string> {
    await Promise.resolve()
    assertVaultOpen()
    if (this.state.closed) throw fsError('EBADF', 'EBADF: bad file descriptor', this.state.logicalPath)
    if (!this.state.readable) throw fsError('EBADF', 'EBADF: bad file descriptor, read', this.state.logicalPath, 'read')
    const cfg = requireConfig()
    const index = indexForFd(this.state.fd, this.state.path)
    const data = readRange(this.state.fd, index, this.state.path, cfg.dataKey, this.state.pos, index.plainSize - this.state.pos)
    this.state.pos = index.plainSize
    const opts = typeof options === 'string' ? { encoding: options } : (options as { encoding?: string | null } | undefined)
    const encoding = opts?.encoding
    return encoding === undefined || encoding === null ? data : data.toString(encoding as BufferEncoding)
  }

  async truncate(length: number): Promise<void> {
    await Promise.resolve()
    assertVaultOpen()
    if (this.state.closed) throw fsError('EBADF', 'EBADF: bad file descriptor', this.state.logicalPath)
    ftruncateHandle(this.state, length)
  }

  async stat(options?: { bigint?: boolean; throwIfNoEntry?: boolean }): Promise<fs.Stats | fs.BigIntStats> {
    await Promise.resolve()
    assertVaultOpen()
    if (this.state.closed) throw fsError('EBADF', 'EBADF: bad file descriptor', this.state.logicalPath)
    const bigint = options?.bigint === true
    const stats = origFs.fstatSync(this.state.fd, { bigint })
    if (stats.isFile()) {
      const bst = bigint ? stats as fs.BigIntStats : origFs.fstatSync(this.state.fd, { bigint: true })
      const plainSize = plainSizeForFd(this.state.fd, this.state.path, { dev: bst.dev, ino: bst.ino, size: bst.size })
      overrideSize(stats, plainSize, bigint)
    }
    return stats
  }

  async chmod(mode: number): Promise<void> {
    await Promise.resolve()
    assertVaultOpen()
    if (this.state.closed) throw fsError('EBADF', 'EBADF: bad file descriptor', this.state.logicalPath)
    origFs.fchmodSync(this.state.fd, mode)
  }

  async chown(uid: number, gid: number): Promise<void> {
    await Promise.resolve()
    assertVaultOpen()
    if (this.state.closed) throw fsError('EBADF', 'EBADF: bad file descriptor', this.state.logicalPath)
    origFs.fchownSync(this.state.fd, uid, gid)
  }

  async utimes(atime: number | string | Date, mtime: number | string | Date): Promise<void> {
    await Promise.resolve()
    assertVaultOpen()
    if (this.state.closed) throw fsError('EBADF', 'EBADF: bad file descriptor', this.state.logicalPath)
    origFs.futimesSync(this.state.fd, atime, mtime)
  }

  async sync(): Promise<void> {
    await Promise.resolve()
    assertVaultOpen()
    if (this.state.closed) throw fsError('EBADF', 'EBADF: bad file descriptor', this.state.logicalPath)
    origFs.fsyncSync(this.state.fd)
  }

  async datasync(): Promise<void> {
    await Promise.resolve()
    assertVaultOpen()
    if (this.state.closed) throw fsError('EBADF', 'EBADF: bad file descriptor', this.state.logicalPath)
    origFs.fdatasyncSync(this.state.fd)
  }

  async close(): Promise<void> {
    await Promise.resolve()
    if (this.state.closed) return
    this.state.closed = true
    fdStateMap().delete(this.state.fd)
    origFs.closeSync(this.state.fd)
  }

  createReadStream(options?: unknown): fs.ReadStream {
    return new VaultReadStream(this.state.path, this.state.logicalPath, {
      ...(options as object | undefined),
      fd: this.state.fd,
      readable: this.state.readable,
    }) as unknown as fs.ReadStream
  }

  readableWebStream(): never {
    throw unsupported('readableWebStream', this.state.logicalPath)
  }

  createWriteStream(): never {
    throw unsupported('createWriteStream', this.state.logicalPath)
  }

  async readv(): Promise<never> {
    await Promise.resolve()
    throw unsupported('readv', this.state.logicalPath)
  }

  async writev(): Promise<never> {
    await Promise.resolve()
    throw unsupported('writev', this.state.logicalPath)
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await Promise.resolve()
    await this.close()
  }
}
