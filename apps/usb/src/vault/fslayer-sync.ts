/* oxlint-disable typescript/no-unnecessary-type-assertion -- dynamic fs delegation uses deliberate casts */
/**
 * Synchronous `node:fs` implementations for the vault layer.
 * @module @deepseek-ai/dsh-usb/vault/fslayer-sync
 */

import type * as fs from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { origFs } from './originals.ts'
import { fsError, unsupported } from './errors.ts'
import {
  appendFileData,
  indexForFd,
  invalidateCache,
  plainSizeForFd,
  plainSizeForPath,
  readFileData,
  readRange,
  truncateData,
  truncateFileData,
  writeFileData,
} from './record.ts'
import {
  clearDirCache,
  classify,
  directSessionsChild,
  fdStateMap,
  isUnder,
  ensureSessionsName,
  overrideSize,
  parseFlags,
  requireConfig,
  toBuffer,
  unmapRealPath,
  updateSessionsNameAfterRename,
  watchWrapperMap,
  type Classification,
  type FdState,
} from './fslayer-path.ts'
import {
  VaultDir,
  VaultReadStream,
  openEncrypted,
  readFromState,
  writeToState,
} from './fslayer-handle.ts'
import { isSessionsRoot, readLogicalName, suffixSegments } from './names.ts'
import { forgetClosedFd, takeClosedFd, takePlaceholderFd } from './state.ts'

type Encrypted = Extract<Classification, { kind: 'encrypted' }>

function rawReadFileSync(path: string, options?: unknown): Buffer | string {
  const opts = typeof options === 'string'
    ? { encoding: options }
    : (options as { encoding?: string | null; flag?: string; signal?: AbortSignal } | undefined)
  if (opts?.signal?.aborted === true) {
    const error = new Error('The operation was aborted') as NodeJS.ErrnoException
    error.name = 'AbortError'
    error.code = 'ABORT_ERR'
    throw error
  }
  const flag = opts?.flag ?? 'r'
  const fd = origFs.openSync(path, flag, 0o666)
  try {
    const stats = origFs.fstatSync(fd)
    let data: Buffer
    if (stats.isFile()) {
      const size = stats.size
      const buffer = Buffer.allocUnsafe(size)
      let offset = 0
      while (offset < size) {
        const read = origFs.readSync(fd, buffer, offset, size - offset, offset)
        if (read <= 0) break
        offset += read
      }
      data = offset === size ? buffer : buffer.subarray(0, offset)
    } else {
      const chunks: Buffer[] = []
      const buffer = Buffer.allocUnsafe(64 * 1024)
      for (;;) {
        const read = origFs.readSync(fd, buffer, 0, buffer.length, null)
        if (read <= 0) break
        chunks.push(Buffer.from(buffer.subarray(0, read)))
      }
      data = Buffer.concat(chunks)
    }
    const encoding = opts?.encoding
    return encoding === undefined || encoding === null ? data : data.toString(encoding as BufferEncoding)
  } finally {
    origFs.closeSync(fd)
  }
}

function rawWriteFileSync(path: string, data: string | Uint8Array, options?: unknown): void {
  const opts = typeof options === 'string'
    ? { encoding: options }
    : (options as { encoding?: string | null; mode?: number; flag?: string; flush?: boolean; signal?: AbortSignal } | undefined)
  if (opts?.signal?.aborted === true) {
    const error = new Error('The operation was aborted') as NodeJS.ErrnoException
    error.name = 'AbortError'
    error.code = 'ABORT_ERR'
    throw error
  }
  const flag = opts?.flag ?? 'w'
  const mode = opts?.mode ?? 0o666
  const buffer = toBuffer(data, opts?.encoding)
  const fd = origFs.openSync(path, flag, mode)
  try {
    let offset = 0
    while (offset < buffer.length) {
      const written = origFs.writeSync(fd, buffer, offset, buffer.length - offset, null)
      if (written <= 0) throw fsError('EIO', `EIO: short write to ${path}`, path, 'write')
      offset += written
    }
    if (opts?.flush === true) origFs.fsyncSync(fd)
  } finally {
    origFs.closeSync(fd)
  }
}

function rawAppendFileSync(path: string, data: string | Uint8Array, options?: unknown): void {
  const opts = typeof options === 'string'
    ? { encoding: options }
    : (options as { encoding?: string | null; mode?: number; flag?: string; flush?: boolean; signal?: AbortSignal } | undefined)
  rawWriteFileSync(path, data, { ...opts, flag: opts?.flag ?? 'a' })
}

function rawTruncateSync(path: string, length: number): void {
  const fd = origFs.openSync(path, 'r+')
  try {
    origFs.ftruncateSync(fd, length)
  } finally {
    origFs.closeSync(fd)
  }
}

function readFileEncrypted(classification: Encrypted, options: unknown): Buffer | string {
  const cfg = requireConfig()
  const opts = typeof options === 'string'
    ? { encoding: options }
    : (options as { encoding?: string | null; flag?: string; signal?: AbortSignal } | undefined)
  if (opts?.signal?.aborted === true) {
    const error = new Error('The operation was aborted') as NodeJS.ErrnoException
    error.name = 'AbortError'
    error.code = 'ABORT_ERR'
    throw error
  }
  const flag = opts?.flag ?? 'r'
  if (flag !== 'r' && flag !== 'rs') throw unsupported(`readFile flag ${flag}`, classification.logical)
  const data = readFileData(classification.physical, cfg.dataKey)
  const encoding = opts?.encoding
  return encoding === undefined || encoding === null ? data : data.toString(encoding as BufferEncoding)
}

function writeFileEncrypted(classification: Encrypted, data: string | Uint8Array, options: unknown): void {
  const cfg = requireConfig()
  const opts = typeof options === 'string'
    ? { encoding: options }
    : (options as { encoding?: string | null; mode?: number; flag?: string; flush?: boolean; signal?: AbortSignal } | undefined)
  if (opts?.signal?.aborted === true) {
    const error = new Error('The operation was aborted') as NodeJS.ErrnoException
    error.name = 'AbortError'
    error.code = 'ABORT_ERR'
    throw error
  }
  const flag = opts?.flag ?? 'w'
  const mode = opts?.mode ?? 0o666
  const buffer = toBuffer(data, opts?.encoding)
  if (flag === 'w' || flag === 'wx') {
    writeFileData(classification.physical, cfg.dataKey, buffer, mode, flag === 'wx', opts?.flush === true)
    return
  }
  if (flag === 'a' || flag === 'ax' || flag === 'as') {
    appendFileData(classification.physical, cfg.dataKey, buffer, mode, flag === 'ax', opts?.flush === true || flag === 'as')
    return
  }
  throw unsupported(`writeFile flag ${flag}`, classification.logical)
}

function appendFileEncrypted(classification: Encrypted, data: string | Uint8Array, options: unknown): void {
  const opts = typeof options === 'string'
    ? { encoding: options }
    : (options as { encoding?: string | null; mode?: number; flag?: string; flush?: boolean; signal?: AbortSignal } | undefined)
  const flag = opts?.flag ?? 'a'
  if (flag !== 'a' && flag !== 'ax' && flag !== 'as') throw unsupported(`appendFile flag ${flag}`, classification.logical)
  writeFileEncrypted(classification, data, { ...opts, flag })
}

/** Synchronous readFile. */
export function readFileSyncImpl(arg: unknown, options?: unknown): Buffer | string {
  if (typeof arg === 'number') {
    const state = fdState(arg)
    if (state === undefined) return origFs.readFileSync(arg, options as never)
    if (!state.readable) throw fsError('EBADF', 'EBADF: bad file descriptor, read', state.logicalPath, 'read')
    const cfg = requireConfig()
    const index = indexForFd(state.fd, state.path)
    const data = readRange(state.fd, index, state.path, cfg.dataKey, state.pos, index.plainSize - state.pos)
    state.pos = index.plainSize
    const opts = typeof options === 'string' ? { encoding: options } : (options as { encoding?: string | null } | undefined)
    const encoding = opts?.encoding
    return encoding === undefined || encoding === null ? data : data.toString(encoding as BufferEncoding)
  }
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return rawReadFileSync(classification.original as string, options)
  if (classification.kind === 'plain') return rawReadFileSync(classification.physical, options)
  return readFileEncrypted(classification, options)
}

/** Synchronous writeFile. */
export function writeFileSyncImpl(arg: unknown, data: string | Uint8Array, options?: unknown): void {
  if (typeof arg === 'number') {
    const state = fdState(arg)
    if (state === undefined) {
      origFs.writeFileSync(arg, data, options as never)
      return
    }
    writeToState(state, data, options, false)
    return
  }
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    rawWriteFileSync(classification.original as string, data, options)
    return
  }
  if (classification.kind === 'plain') {
    rawWriteFileSync(classification.physical, data, options)
    return
  }
  writeFileEncrypted(classification, data, options)
}

/** Synchronous appendFile. */
export function appendFileSyncImpl(arg: unknown, data: string | Uint8Array, options?: unknown): void {
  if (typeof arg === 'number') {
    const state = fdState(arg)
    if (state === undefined) {
      origFs.appendFileSync(arg, data, options as never)
      return
    }
    writeToState(state, data, options, true)
    return
  }
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    rawAppendFileSync(classification.original as string, data, options)
    return
  }
  if (classification.kind === 'plain') {
    rawAppendFileSync(classification.physical, data, options)
    return
  }
  appendFileEncrypted(classification, data, options)
}

function fdState(fd: number): FdState | undefined {
  return fdStateMap().get(fd)
}


/** Synchronous open. */
export function openSyncImpl(arg: unknown, flags?: string | number, mode?: number): number {
  const parsed = parseFlags(flags)
  const classification = classify(arg, !parsed.nofollow)
  if (classification.kind === 'outside') {
    const fd = origFs.openSync(classification.original as never, flags as never, mode)
    forgetClosedFd(fd)
    return fd
  }
  if (classification.kind === 'plain') {
    const fd = origFs.openSync(classification.physical, flags as never, mode)
    forgetClosedFd(fd)
    return fd
  }
  const opened = openEncrypted(classification, flags, mode)
  if ('directory' in opened) return opened.fd
  fdStateMap().set(opened.fd, opened.state)
  return opened.fd
}

/** Close a descriptor, dropping vault state when present. */
export function closeFd(fd: number): void {
  if (takePlaceholderFd(fd)) {
    try { origFs.closeSync(fd) } catch { /* ignore */ }
    return
  }
  if (takeClosedFd(fd)) return
  const state = fdStateMap().get(fd)
  if (state !== undefined) {
    fdStateMap().delete(fd)
    if (state.closed) return
    state.closed = true
  }
  origFs.closeSync(fd)
}

/** Synchronous fstat. */
export function fstatSyncImpl(fd: number, options?: { bigint?: boolean; throwIfNoEntry?: boolean }): fs.Stats | fs.BigIntStats {
  const state = fdState(fd)
  if (state === undefined) return origFs.fstatSync(fd, options as never)
  const bigint = options?.bigint === true
  const stats = origFs.fstatSync(fd, { bigint })
  if (stats.isFile()) {
    const bst = bigint ? stats as fs.BigIntStats : origFs.fstatSync(fd, { bigint: true })
    const plainSize = plainSizeForFd(fd, state.path, { dev: bst.dev, ino: bst.ino, size: bst.size })
    overrideSize(stats, plainSize, bigint)
  }
  return stats
}

/** Synchronous read. */
export function readSyncImpl(
  fd: number,
  buffer: Buffer | Uint8Array | DataView,
  offsetOrOptions?: number | { offset?: number; length?: number; position?: number | null },
  length?: number,
  position?: number | null,
): number {
  const state = fdState(fd)
  if (state === undefined) {
    return origFs.readSync(fd, buffer as never, offsetOrOptions as never, length as never, position as never)
  }
  if (typeof offsetOrOptions === 'object') {
    return readFromState(state, buffer, offsetOrOptions.offset ?? 0, offsetOrOptions.length ?? buffer.byteLength, offsetOrOptions.position)
  }
  return readFromState(state, buffer, offsetOrOptions ?? 0, length ?? buffer.byteLength, position)
}

/** Synchronous write. */
export function writeSyncImpl(
  fd: number,
  data: string | Uint8Array,
  offsetOrOptions?: number | { offset?: number; length?: number; position?: number | null; encoding?: string },
  length?: number,
  position?: number | null,
): number {
  const state = fdState(fd)
  if (state === undefined) {
    return origFs.writeSync(fd, data as never, offsetOrOptions as never, length as never, position as never)
  }
  if (typeof data === 'string') {
    const opts = typeof offsetOrOptions === 'object'
      ? offsetOrOptions
      : { position: offsetOrOptions as number | null | undefined }
    return writeToState(state, data, opts, false)
  }
  const opts = typeof offsetOrOptions === 'object'
    ? offsetOrOptions
    : { offset: offsetOrOptions ?? 0, length: length ?? data.byteLength, position }
  const view = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  const slice = view.subarray(opts.offset ?? 0, (opts.offset ?? 0) + (opts.length ?? view.length))
  return writeToState(state, slice, { position: opts.position }, false)
}

/** Synchronous ftruncate. */
export function ftruncateSyncImpl(fd: number, length: number): void {
  const state = fdState(fd)
  if (state === undefined) {
    origFs.ftruncateSync(fd, length)
    return
  }
  if (!state.writable) throw fsError('EBADF', 'EBADF: bad file descriptor, ftruncate', state.logicalPath, 'ftruncate')
  const cfg = requireConfig()
  const index = indexForFd(state.fd, state.path)
  truncateData(state.fd, index, state.path, cfg.dataKey, length, false)
}

function statEncrypted(
  classification: Encrypted,
  options: { bigint?: boolean; throwIfNoEntry?: boolean } | undefined,
  follow: boolean,
): fs.Stats | fs.BigIntStats | undefined {
  const bigint = options?.bigint === true
  const throwIfNoEntry = options?.throwIfNoEntry !== false
  let stats: fs.Stats | fs.BigIntStats
  try {
    stats = follow
      ? origFs.statSync(classification.physical, { bigint })
      : origFs.lstatSync(classification.physical, { bigint })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !throwIfNoEntry) return undefined
    throw error
  }
  if (stats.isFile() && (follow || !stats.isSymbolicLink())) {
    const bst = bigint ? stats as fs.BigIntStats : origFs.statSync(classification.physical, { bigint: true })
    const plainSize = plainSizeForPath(classification.physical, { dev: bst.dev, ino: bst.ino, size: bst.size })
    overrideSize(stats, plainSize, bigint)
  }
  return stats
}

/** Synchronous stat/lstat. */
export function statSyncImpl(
  arg: unknown,
  options: { bigint?: boolean; throwIfNoEntry?: boolean } | undefined,
  follow: boolean,
): fs.Stats | fs.BigIntStats | undefined {
  const classification = classify(arg, follow)
  if (classification.kind === 'outside') {
    return follow
      ? origFs.statSync(classification.original as never, options as never)
      : origFs.lstatSync(classification.original as never, options as never)
  }
  if (classification.kind === 'plain') {
    return follow
      ? origFs.statSync(classification.physical, options as never)
      : origFs.lstatSync(classification.physical, options as never)
  }
  return statEncrypted(classification, options, follow)
}

/** Synchronous existsSync. */
export function existsSyncImpl(arg: unknown): boolean {
  try {
    const classification = classify(arg, true)
    if (classification.kind === 'outside') return origFs.existsSync(classification.original as never)
    return origFs.existsSync(classification.physical)
  } catch {
    return false
  }
}

/** Synchronous accessSync. */
export function accessSyncImpl(arg: unknown, mode?: number): void {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.accessSync(classification.original as never, mode)
    return
  }
  origFs.accessSync(classification.physical, mode)
}

/** Synchronous mkdir. */
export function mkdirSyncImpl(arg: unknown, options?: fs.MakeDirectoryOptions | number): string | undefined {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') return origFs.mkdirSync(classification.original as never, options as never)
  if (classification.kind === 'plain') return origFs.mkdirSync(classification.physical, options as never)
  try {
    const result = origFs.mkdirSync(classification.physical, options as never)
    clearDirCache()
    ensureSessionsName(classification.suffix)
    return result
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') ensureSessionsName(classification.suffix)
    throw error
  }
}

/** Synchronous rm. */
export function rmSyncImpl(arg: unknown, options?: fs.RmOptions): void {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') {
    origFs.rmSync(classification.original as never, options as never)
    return
  }
  origFs.rmSync(classification.physical, options as never)
  invalidateCache(classification.physical)
  clearDirCache()
}

/** Synchronous unlink. */
export function unlinkSyncImpl(arg: unknown): void {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') {
    origFs.unlinkSync(classification.original as never)
    return
  }
  origFs.unlinkSync(classification.physical)
  invalidateCache(classification.physical)
  clearDirCache()
}

/** Synchronous rmdir. */
export function rmdirSyncImpl(arg: unknown, options?: fs.RmDirOptions): void {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') {
    origFs.rmdirSync(classification.original as never, options as never)
    return
  }
  try {
    origFs.rmdirSync(classification.physical, options as never)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTEMPTY'
      && classification.kind === 'encrypted'
      && directSessionsChild(classification.suffix) !== undefined) {
      const entries = origFs.readdirSync(classification.physical)
      if (entries.length === 1 && entries[0] === '.name') {
        const namePath = join(classification.physical, '.name')
        origFs.rmSync(namePath, { force: true })
        invalidateCache(namePath)
        origFs.rmdirSync(classification.physical, options as never)
      } else {
        throw error
      }
    } else {
      throw error
    }
  }
  invalidateCache(classification.physical)
  clearDirCache()
}

/** Synchronous rename. */
export function renameSyncImpl(oldArg: unknown, newArg: unknown): void {
  const src = classify(oldArg, false)
  const dst = classify(newArg, false)
  if (src.kind === 'outside' && dst.kind === 'outside') {
    origFs.renameSync(src.original as never, dst.original as never)
    clearDirCache()
    return
  }
  const srcEncrypted = src.kind === 'encrypted'
  const dstEncrypted = dst.kind === 'encrypted'
  if (srcEncrypted === dstEncrypted) {
    const srcPath = src.kind === 'outside' ? src.original as string : src.physical
    const dstPath = dst.kind === 'outside' ? dst.original as string : dst.physical
    origFs.renameSync(srcPath, dstPath)
    invalidateCache(srcPath)
    invalidateCache(dstPath)
    clearDirCache()
    updateSessionsNameAfterRename(src, dst)
    return
  }
  const cfg = requireConfig()
  const srcPath = src.kind === 'outside' ? src.original as string : src.physical
  const dstPath = dst.kind === 'outside' ? dst.original as string : dst.physical
  const srcStat = origFs.lstatSync(srcPath)
  if (srcStat.isSymbolicLink()) throw unsupported('rename of a symlink across the vault boundary', src.kind === 'outside' ? srcPath : src.logical)
  if (srcStat.isDirectory()) throw fsError('EXDEV', 'EXDEV: cannot rename a directory across the vault boundary', src.kind === 'outside' ? srcPath : src.logical, 'rename')
  if (!srcStat.isFile()) throw unsupported('rename of a special file across the vault boundary', src.kind === 'outside' ? srcPath : src.logical)
  const data = srcEncrypted ? readFileData(srcPath, cfg.dataKey) : origFs.readFileSync(srcPath)
  try {
    const existing = origFs.lstatSync(dstPath)
    if (existing.isDirectory()) throw fsError('EISDIR', 'EISDIR: illegal operation on a directory, rename', dst.kind === 'outside' ? dstPath : dst.logical, 'rename')
    origFs.unlinkSync(dstPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const mode = srcStat.mode & 0o777
  if (dstEncrypted) writeFileData(dstPath, cfg.dataKey, data, mode, true, false)
  else origFs.writeFileSync(dstPath, data, { flag: 'wx', mode })
  origFs.unlinkSync(srcPath)
  invalidateCache(srcPath)
  invalidateCache(dstPath)
  clearDirCache()
  updateSessionsNameAfterRename(src, dst)
}

/** Synchronous copyFile. */
export function copyFileSyncImpl(srcArg: unknown, dstArg: unknown, mode?: number): void {
  const src = classify(srcArg, true)
  const dst = classify(dstArg, true)
  if (src.kind === 'outside' && dst.kind === 'outside') {
    origFs.copyFileSync(src.original as never, dst.original as never, mode)
    return
  }
  const srcEncrypted = src.kind === 'encrypted'
  const dstEncrypted = dst.kind === 'encrypted'
  if (srcEncrypted === dstEncrypted) {
    const srcPath = src.kind === 'outside' ? src.original as string : src.physical
    const dstPath = dst.kind === 'outside' ? dst.original as string : dst.physical
    origFs.copyFileSync(srcPath, dstPath, mode)
    invalidateCache(dstPath)
    clearDirCache()
    return
  }
  const cfg = requireConfig()
  const srcPath = src.kind === 'outside' ? src.original as string : src.physical
  const dstPath = dst.kind === 'outside' ? dst.original as string : dst.physical
  const srcStat = origFs.statSync(srcPath)
  if (srcStat.isDirectory()) throw fsError('EISDIR', 'EISDIR: illegal operation on a directory, copyfile', src.kind === 'outside' ? srcPath : src.logical, 'copyfile')
  const data = srcEncrypted ? readFileData(srcPath, cfg.dataKey) : origFs.readFileSync(srcPath)
  const exclusive = ((mode ?? 0) & origFs.constants.COPYFILE_EXCL) !== 0
  const fileMode = srcStat.mode & 0o777
  if (dstEncrypted) writeFileData(dstPath, cfg.dataKey, data, fileMode, exclusive, false)
  else origFs.writeFileSync(dstPath, data, { flag: exclusive ? 'wx' : 'w', mode: fileMode })
  invalidateCache(dstPath)
  clearDirCache()
}

/** Synchronous link. */
export function linkSyncImpl(srcArg: unknown, dstArg: unknown): void {
  const src = classify(srcArg, false)
  const dst = classify(dstArg, false)
  if (src.kind === 'outside' && dst.kind === 'outside') {
    origFs.linkSync(src.original as never, dst.original as never)
    return
  }
  const srcEncrypted = src.kind === 'encrypted'
  const dstEncrypted = dst.kind === 'encrypted'
  if (srcEncrypted === dstEncrypted) {
    const srcPath = src.kind === 'outside' ? src.original as string : src.physical
    const dstPath = dst.kind === 'outside' ? dst.original as string : dst.physical
    origFs.linkSync(srcPath, dstPath)
    invalidateCache(dstPath)
    clearDirCache()
    return
  }
  const cfg = requireConfig()
  const srcPath = src.kind === 'outside' ? src.original as string : src.physical
  const dstPath = dst.kind === 'outside' ? dst.original as string : dst.physical
  const srcStat = origFs.lstatSync(srcPath)
  if (!srcStat.isFile()) throw fsError('EPERM', 'EPERM: operation not permitted, link', src.kind === 'outside' ? srcPath : src.logical, 'link')
  const data = srcEncrypted ? readFileData(srcPath, cfg.dataKey) : origFs.readFileSync(srcPath)
  const fileMode = srcStat.mode & 0o777
  if (dstEncrypted) writeFileData(dstPath, cfg.dataKey, data, fileMode, true, false)
  else origFs.writeFileSync(dstPath, data, { flag: 'wx', mode: fileMode })
  invalidateCache(dstPath)
  clearDirCache()
}

/** Synchronous truncate. */
export function truncateSyncImpl(arg: unknown, length: number): void {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    rawTruncateSync(classification.original as string, length)
    return
  }
  if (classification.kind === 'plain') {
    rawTruncateSync(classification.physical, length)
    return
  }
  truncateFileData(classification.physical, requireConfig().dataKey, length)
}

/** Synchronous chmod. */
export function chmodSyncImpl(arg: unknown, mode: number): void {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.chmodSync(classification.original as never, mode)
    return
  }
  origFs.chmodSync(classification.physical, mode)
}

/** Synchronous chown. */
export function chownSyncImpl(arg: unknown, uid: number, gid: number): void {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.chownSync(classification.original as never, uid, gid)
    return
  }
  origFs.chownSync(classification.physical, uid, gid)
}

/** Synchronous lchown. */
export function lchownSyncImpl(arg: unknown, uid: number, gid: number): void {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') {
    origFs.lchownSync(classification.original as never, uid, gid)
    return
  }
  origFs.lchownSync(classification.physical, uid, gid)
}

/** Synchronous utimes. */
export function utimesSyncImpl(arg: unknown, atime: number | string | Date, mtime: number | string | Date): void {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.utimesSync(classification.original as never, atime, mtime)
    return
  }
  origFs.utimesSync(classification.physical, atime, mtime)
}

/** Synchronous lutimes. */
export function lutimesSyncImpl(arg: unknown, atime: number | string | Date, mtime: number | string | Date): void {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') {
    origFs.lutimesSync(classification.original as never, atime, mtime)
    return
  }
  origFs.lutimesSync(classification.physical, atime, mtime)
}

/** Synchronous readlink. */
export function readlinkSyncImpl(arg: unknown, options?: unknown): string | Buffer {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') return origFs.readlinkSync(classification.original as never, options as never)
  return origFs.readlinkSync(classification.physical, options as never)
}

/** Synchronous realpath. */
export function realpathSyncImpl(arg: unknown, options?: unknown): string | Buffer {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFs.realpathSync(classification.original as never, options as never)
  if (classification.kind === 'plain') return origFs.realpathSync(classification.physical, options as never)
  const real = origFs.realpathSync(classification.physical, options as never) as string | Buffer
  const logical = unmapRealPath(typeof real === 'string' ? real : real.toString('utf8'))
  const encoding = typeof options === 'string' ? options : (options as { encoding?: string } | undefined)?.encoding
  return encoding === 'buffer' ? Buffer.from(logical) : logical
}

/** Synchronous statfs. */
export function statfsSyncImpl(arg: unknown, options?: unknown): unknown {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFs.statfsSync(classification.original as never, options as never)
  return origFs.statfsSync(classification.physical, options as never)
}

/** Synchronous mkdtemp. */
export function mkdtempSyncImpl(prefix: unknown, options?: unknown): string | Buffer {
  const classification = classify(prefix, true)
  if (classification.kind === 'outside') return origFs.mkdtempSync(classification.original as never, options as never)
  if (classification.kind === 'plain') return origFs.mkdtempSync(classification.physical, options as never)
  if (isSessionsRoot(suffixSegments(classification.suffix))) {
    throw unsupported('mkdtemp directly under sessions', classification.logical)
  }
  const result = origFs.mkdtempSync(classification.physical, options as never)
  clearDirCache()
  return result
}

function cloneDirent(entry: fs.Dirent, name: string | Buffer, parentPath: string): fs.Dirent {
  const clone = Object.create(Object.getPrototypeOf(entry) as object | null) as fs.Dirent
  Object.assign(clone, entry)
  ;(clone as { name: string | Buffer }).name = name
  ;(clone as { parentPath: string }).parentPath = parentPath
  return clone
}

function readdirEncrypted(
  classification: Encrypted,
  options: { withFileTypes?: boolean; recursive?: boolean; encoding?: BufferEncoding | 'buffer' } | undefined,
  parentPath: string,
): string[] | Buffer[] | fs.Dirent[] {
  const cfg = requireConfig()
  const withFileTypes = options?.withFileTypes === true
  const recursive = options?.recursive === true
  const asBuffer = options?.encoding === 'buffer'
  const segments = suffixSegments(classification.suffix)
  const sessionsRoot = isSessionsRoot(segments)
  const projectDir = segments.length === 2 && segments[0] === 'sessions'

  const mapName = (physicalDir: string, entry: fs.Dirent): string => {
    if (sessionsRoot && entry.isDirectory()) {
      return readLogicalName(join(physicalDir, entry.name), cfg.dataKey) ?? entry.name
    }
    return entry.name
  }

  if (!recursive) {
    const entries = origFs.readdirSync(classification.physical, { withFileTypes: true })
      .filter(entry => !(projectDir && entry.name === '.name'))
    if (withFileTypes) {
      return entries.map((entry) => {
        const name = mapName(classification.physical, entry)
        return cloneDirent(entry, asBuffer ? Buffer.from(name) : name, parentPath)
      }) as fs.Dirent[]
    }
    return entries.map((entry) => {
      const name = mapName(classification.physical, entry)
      return asBuffer ? Buffer.from(name) : name
    }) as string[] | Buffer[]
  }

  const results: Array<{ name: string; parentPath: string; entry: fs.Dirent }> = []
  const walk = (physicalDir: string, logicalDir: string, suffix: string): void => {
    const currentSegments = suffixSegments(suffix)
    const hideName = currentSegments.length === 2 && currentSegments[0] === 'sessions'
    const entries = origFs.readdirSync(physicalDir, { withFileTypes: true })
      .filter(entry => !(hideName && entry.name === '.name'))
    const isRoot = isSessionsRoot(currentSegments)
    for (const entry of entries) {
      const name = isRoot && entry.isDirectory()
        ? readLogicalName(join(physicalDir, entry.name), cfg.dataKey) ?? entry.name
        : entry.name
      results.push({ name, parentPath: logicalDir, entry })
      if (entry.isDirectory()) {
        const childSuffix = suffix === '' ? name : join(suffix, name)
        walk(join(physicalDir, entry.name), join(logicalDir, name), childSuffix)
      }
    }
  }
  walk(classification.physical, parentPath, classification.suffix)
  if (withFileTypes) {
    return results.map(({ name, parentPath: parent, entry }) =>
      cloneDirent(entry, asBuffer ? Buffer.from(name) : name, parent)) as fs.Dirent[]
  }
  return results.map(({ name, parentPath: parent }) => {
    const rel = relative(parentPath, join(parent, name))
    return asBuffer ? Buffer.from(rel) : rel
  }) as string[] | Buffer[]
}


/** Synchronous readdir. */
export function readdirSyncImpl(arg: unknown, options?: unknown): string[] | Buffer[] | fs.Dirent[] {
  const opts = (typeof options === 'string'
    ? { encoding: options }
    : options) as { withFileTypes?: boolean; recursive?: boolean; encoding?: BufferEncoding | 'buffer' } | undefined
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFs.readdirSync(classification.original as never, options as never)
  if (classification.kind === 'plain') return origFs.readdirSync(classification.physical, options as never)
  const parentPath = typeof arg === 'string' ? arg : classification.logical
  return readdirEncrypted(classification, opts, parentPath)
}

/** Synchronous opendir. */
export function opendirSyncImpl(arg: unknown, options?: unknown): fs.Dir {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFs.opendirSync(classification.original as never, options as never)
  if (classification.kind === 'plain') return origFs.opendirSync(classification.physical, options as never)
  const parentPath = typeof arg === 'string' ? arg : classification.logical
  const entries = readdirEncrypted(classification, { withFileTypes: true }, parentPath) as fs.Dirent[]
  return new VaultDir(entries, parentPath) as unknown as fs.Dir
}

/** watchFile with plaintext-size conversion. */
export function watchFileImpl(arg: unknown, options: unknown, listener: (...args: unknown[]) => void): unknown {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFs.watchFile(classification.original as never, options as never, listener as never)
  if (classification.kind === 'plain') return origFs.watchFile(classification.physical, options as never, listener as never)
  const physical = classification.physical
  const wrapped = (...args: unknown[]): void => {
    const curr = args[0] as fs.Stats
    const prev = args[1] as fs.Stats
    const convert = (stats: fs.Stats): fs.Stats => {
      if (!stats.isFile()) return stats
      const clone = Object.create(Object.getPrototypeOf(stats) as object | null) as fs.Stats
      Object.assign(clone, stats)
      try {
        clone.size = plainSizeForPath(physical)
      } catch {
        // Keep the underlying size when the file is unreadable.
      }
      return clone
    }
    listener(convert(curr), convert(prev))
  }
  let map = watchWrapperMap().get(physical)
  if (map === undefined) {
    map = new Map()
    watchWrapperMap().set(physical, map)
  }
  map.set(listener, wrapped)
  return origFs.watchFile(physical, options as never, wrapped as never)
}

/** unwatchFile matching watchFile wrappers. */
export function unwatchFileImpl(arg: unknown, listener?: (...args: unknown[]) => void): void {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.unwatchFile(classification.original as never, listener as never)
    return
  }
  if (classification.kind === 'plain') {
    origFs.unwatchFile(classification.physical, listener as never)
    return
  }
  const physical = classification.physical
  const map = watchWrapperMap().get(physical)
  if (listener === undefined) {
    origFs.unwatchFile(physical)
    watchWrapperMap().delete(physical)
    return
  }
  const wrapped = map?.get(listener)
  if (wrapped !== undefined) {
    origFs.unwatchFile(physical, wrapped as never)
    map?.delete(listener)
  } else {
    origFs.unwatchFile(physical, listener as never)
  }
}

/** createReadStream for encrypted files. */
export function createReadStreamImpl(arg: unknown, options?: unknown): fs.ReadStream {
  const opts = (options ?? {}) as {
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
  }
  if (opts.fd !== undefined) {
    const state = fdState(opts.fd)
    if (state === undefined) return origFs.createReadStream(arg as never, options as never)
    return new VaultReadStream(state.path, state.logicalPath, {
      ...opts,
      fd: opts.fd,
      readable: state.readable,
    }) as unknown as fs.ReadStream
  }
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFs.createReadStream(classification.original as never, options as never)
  if (classification.kind === 'plain') return origFs.createReadStream(classification.physical, options as never)
  const flag = opts.flags ?? 'r'
  if (flag !== 'r' && flag !== 'rs') throw unsupported(`createReadStream flag ${String(flag)}`, classification.logical)
  return new VaultReadStream(classification.physical, classification.logical, opts) as unknown as fs.ReadStream
}

/** createWriteStream refuses encrypted paths. */
export function createWriteStreamImpl(arg: unknown, options?: unknown): fs.WriteStream {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFs.createWriteStream(classification.original as never, options as never)
  if (classification.kind === 'plain') return origFs.createWriteStream(classification.physical, options as never)
  throw unsupported('createWriteStream', classification.logical)
}

/** cpSync refuses encrypted paths. */
export function cpSyncImpl(srcArg: unknown, dstArg: unknown, options?: unknown): void {
  const src = classify(srcArg, true)
  const dst = classify(dstArg, true)
  if (src.kind === 'encrypted' || dst.kind === 'encrypted') {
    throw unsupported('cp', src.kind === 'encrypted' ? src.logical : dst.kind === 'encrypted' ? dst.logical : String(srcArg))
  }
  origFs.cpSync(
    src.kind === 'outside' ? src.original as never : src.physical,
    dst.kind === 'outside' ? dst.original as never : dst.physical,
    options as never,
  )
}

/** symlinkSync refuses encrypted destinations. */
export function symlinkSyncImpl(target: unknown, pathArg: unknown, type?: unknown): void {
  const dst = classify(pathArg, false)
  if (dst.kind === 'encrypted') throw unsupported('symlink', dst.logical)
  origFs.symlinkSync(target as never, dst.kind === 'outside' ? dst.original as never : dst.physical, type as never)
  clearDirCache()
}

/** openAsBlob refuses encrypted paths. */
export function openAsBlobImpl(arg: unknown, options?: unknown): Promise<Blob> {
  const classification = classify(arg, true)
  if (classification.kind === 'encrypted') throw unsupported('openAsBlob', classification.logical)
  return origFs.openAsBlob(classification.kind === 'outside' ? classification.original as never : classification.physical, options as never)
}

/** globSync refuses patterns under the encrypted folder. */
export function globSyncImpl(pattern: unknown, options?: unknown): unknown {
  const str = typeof pattern === 'string' ? pattern : undefined
  if (str !== undefined) {
    const cfg = requireConfig()
    const abs = resolve(str)
    if (isUnder(abs, cfg.homeRoot, cfg.caseInsensitive)) throw unsupported('glob', abs)
  }
  return (origFs as unknown as { globSync: (p: unknown, o: unknown) => unknown }).globSync(pattern, options)
}

/** watch maps the path and delegates. */
export function watchImpl(arg: unknown, options?: unknown, listener?: unknown): unknown {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFs.watch(classification.original as never, options as never, listener as never)
  return origFs.watch(classification.physical, options as never, listener as never)
}

/** Deprecated exists callback. */
export function existsImpl(arg: unknown, callback: (exists: boolean) => void): void {
  process.nextTick(() => { callback(existsSyncImpl(arg)) })
}

/** readvSync refuses encrypted descriptors. */
export function readvSyncImpl(fd: number, buffers: readonly ArrayBufferView[], position?: number | null): number {
  if (fdStateMap().has(fd)) throw unsupported('readv', String(fd))
  return origFs.readvSync(fd, buffers as never, position as never)
}

/** writevSync refuses encrypted descriptors. */
export function writevSyncImpl(fd: number, buffers: readonly ArrayBufferView[], position?: number | null): number {
  if (fdStateMap().has(fd)) throw unsupported('writev', String(fd))
  return origFs.writevSync(fd, buffers as never, position as never)
}
