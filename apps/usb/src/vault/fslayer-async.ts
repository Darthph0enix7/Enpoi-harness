/* oxlint-disable typescript/no-unnecessary-type-assertion -- dynamic fs delegation uses deliberate casts */
/**
 * Promise and callback `node:fs` implementations for the vault layer.
 * @module @deepseek-ai/dsh-usb/vault/fslayer-async
 */

import type * as fs from 'node:fs'
import { origFs, origFsp } from './originals.ts'
import { unsupported } from './errors.ts'
import {
  classify,
  clearDirCache,
  fdStateMap,
  handleStateMap,
  parseFlags,
  type Classification,
} from './fslayer-path.ts'
import {
  VaultFileHandle,
  openEncrypted,
} from './fslayer-handle.ts'
import { forgetClosedFd } from './state.ts'
import {
  accessSyncImpl,
  appendFileSyncImpl,
  chmodSyncImpl,
  chownSyncImpl,
  closeFd,
  copyFileSyncImpl,
  cpSyncImpl,
  createReadStreamImpl,
  existsSyncImpl,
  fstatSyncImpl,
  ftruncateSyncImpl,
  linkSyncImpl,
  lchownSyncImpl,
  lutimesSyncImpl,
  mkdirSyncImpl,
  mkdtempSyncImpl,
  openSyncImpl,
  opendirSyncImpl,
  readFileSyncImpl,
  readSyncImpl,
  readdirSyncImpl,
  readlinkSyncImpl,
  realpathSyncImpl,
  renameSyncImpl,
  rmSyncImpl,
  rmdirSyncImpl,
  statSyncImpl,
  statfsSyncImpl,
  symlinkSyncImpl,
  truncateSyncImpl,
  unlinkSyncImpl,
  utimesSyncImpl,
  watchFileImpl,
  watchImpl,
  writeFileSyncImpl,
  writeSyncImpl,
} from './fslayer-sync.ts'

function isEncrypted(classification: Classification): classification is Extract<Classification, { kind: 'encrypted' }> {
  return classification.kind === 'encrypted'
}

/** Promise readFile. */
export function readFileAsyncImpl(arg: unknown, options?: unknown): Promise<Buffer | string> {
  if (typeof arg === 'number' && fdStateMap().has(arg)) {
    return Promise.resolve().then(() => readFileSyncImpl(arg, options))
  }
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFsp.readFile(classification.original as never, options as never)
  if (classification.kind === 'plain') return origFsp.readFile(classification.physical, options as never)
  return Promise.resolve().then(() => readFileSyncImpl(arg, options))
}

/** Promise writeFile. */
export function writeFileAsyncImpl(arg: unknown, data: string | Uint8Array, options?: unknown): Promise<void> {
  if (typeof arg === 'number' && fdStateMap().has(arg)) {
    return Promise.resolve().then(() => { writeFileSyncImpl(arg, data, options) })
  }
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFsp.writeFile(classification.original as never, data as never, options as never)
  if (classification.kind === 'plain') return origFsp.writeFile(classification.physical, data as never, options as never)
  return Promise.resolve().then(() => { writeFileSyncImpl(arg, data, options) })
}

/** Promise appendFile. */
export function appendFileAsyncImpl(arg: unknown, data: string | Uint8Array, options?: unknown): Promise<void> {
  if (typeof arg === 'number' && fdStateMap().has(arg)) {
    return Promise.resolve().then(() => { appendFileSyncImpl(arg, data, options) })
  }
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFsp.appendFile(classification.original as never, data as never, options as never)
  if (classification.kind === 'plain') return origFsp.appendFile(classification.physical, data as never, options as never)
  return Promise.resolve().then(() => { appendFileSyncImpl(arg, data, options) })
}

/** Promise stat/lstat. */
export function statAsyncImpl(arg: unknown, options: unknown, follow: boolean): Promise<fs.Stats | fs.BigIntStats | undefined> {
  const classification = classify(arg, follow)
  if (classification.kind === 'outside') {
    return follow
      ? origFsp.stat(classification.original as never, options as never)
      : origFsp.lstat(classification.original as never, options as never)
  }
  if (classification.kind === 'plain') {
    return follow
      ? origFsp.stat(classification.physical, options as never)
      : origFsp.lstat(classification.physical, options as never)
  }
  return Promise.resolve().then(() => statSyncImpl(arg, options as never, follow))
}

/** Promise access. */
export function accessAsyncImpl(arg: unknown, mode?: number): Promise<void> {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFsp.access(classification.original as never, mode)
  return origFsp.access(classification.physical, mode)
}

/** Promise mkdir. */
export function mkdirAsyncImpl(arg: unknown, options?: unknown): Promise<string | undefined> {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') return origFsp.mkdir(classification.original as never, options as never)
  if (classification.kind === 'plain') return origFsp.mkdir(classification.physical, options as never)
  return Promise.resolve().then(() => mkdirSyncImpl(arg, options as never))
}

/** Promise rm. */
export function rmAsyncImpl(arg: unknown, options?: unknown): Promise<void> {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') return origFsp.rm(classification.original as never, options as never)
  return Promise.resolve().then(() => { rmSyncImpl(arg, options as never) })
}

/** Promise unlink. */
export function unlinkAsyncImpl(arg: unknown): Promise<void> {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') return origFsp.unlink(classification.original as never)
  return Promise.resolve().then(() => { unlinkSyncImpl(arg) })
}

/** Promise rmdir. */
export function rmdirAsyncImpl(arg: unknown, options?: unknown): Promise<void> {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') return origFsp.rmdir(classification.original as never, options as never)
  return Promise.resolve().then(() => { rmdirSyncImpl(arg, options as never) })
}

/** Promise rename. */
export function renameAsyncImpl(oldArg: unknown, newArg: unknown): Promise<void> {
  const src = classify(oldArg, false)
  const dst = classify(newArg, false)
  if (src.kind === 'outside' && dst.kind === 'outside') return origFsp.rename(src.original as never, dst.original as never)
  return Promise.resolve().then(() => { renameSyncImpl(oldArg, newArg) })
}

/** Promise copyFile. */
export function copyFileAsyncImpl(srcArg: unknown, dstArg: unknown, mode?: number): Promise<void> {
  const src = classify(srcArg, true)
  const dst = classify(dstArg, true)
  if (src.kind === 'outside' && dst.kind === 'outside') return origFsp.copyFile(src.original as never, dst.original as never, mode)
  return Promise.resolve().then(() => { copyFileSyncImpl(srcArg, dstArg, mode) })
}

/** Promise link. */
export function linkAsyncImpl(srcArg: unknown, dstArg: unknown): Promise<void> {
  const src = classify(srcArg, false)
  const dst = classify(dstArg, false)
  if (src.kind === 'outside' && dst.kind === 'outside') return origFsp.link(src.original as never, dst.original as never)
  return Promise.resolve().then(() => { linkSyncImpl(srcArg, dstArg) })
}

/** Promise truncate. */
export function truncateAsyncImpl(arg: unknown, length: number): Promise<void> {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFsp.truncate(classification.original as never, length)
  return Promise.resolve().then(() => { truncateSyncImpl(arg, length) })
}

/** Promise chmod. */
export function chmodAsyncImpl(arg: unknown, mode: number): Promise<void> {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFsp.chmod(classification.original as never, mode)
  return origFsp.chmod(classification.physical, mode)
}

/** Promise chown. */
export function chownAsyncImpl(arg: unknown, uid: number, gid: number): Promise<void> {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFsp.chown(classification.original as never, uid, gid)
  return origFsp.chown(classification.physical, uid, gid)
}

/** Promise lchown. */
export function lchownAsyncImpl(arg: unknown, uid: number, gid: number): Promise<void> {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') return origFsp.lchown(classification.original as never, uid, gid)
  return origFsp.lchown(classification.physical, uid, gid)
}

/** Promise utimes. */
export function utimesAsyncImpl(arg: unknown, atime: unknown, mtime: unknown): Promise<void> {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFsp.utimes(classification.original as never, atime as never, mtime as never)
  return origFsp.utimes(classification.physical, atime as never, mtime as never)
}

/** Promise lutimes. */
export function lutimesAsyncImpl(arg: unknown, atime: unknown, mtime: unknown): Promise<void> {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') return origFsp.lutimes(classification.original as never, atime as never, mtime as never)
  return origFsp.lutimes(classification.physical, atime as never, mtime as never)
}

/** Promise readlink. */
export function readlinkAsyncImpl(arg: unknown, options?: unknown): Promise<string | Buffer> {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') return origFsp.readlink(classification.original as never, options as never)
  return origFsp.readlink(classification.physical, options as never)
}

/** Promise realpath. */
export function realpathAsyncImpl(arg: unknown, options?: unknown): Promise<string | Buffer> {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFsp.realpath(classification.original as never, options as never)
  if (classification.kind === 'plain') return origFsp.realpath(classification.physical, options as never)
  return Promise.resolve().then(() => realpathSyncImpl(arg, options))
}

/** Promise statfs. */
export function statfsAsyncImpl(arg: unknown, options?: unknown): Promise<unknown> {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFsp.statfs(classification.original as never, options as never)
  return origFsp.statfs(classification.physical, options as never)
}

/** Promise mkdtemp. */
export function mkdtempAsyncImpl(prefix: unknown, options?: unknown): Promise<string | Buffer> {
  const classification = classify(prefix, true)
  if (classification.kind === 'outside') return origFsp.mkdtemp(classification.original as never, options as never)
  return Promise.resolve().then(() => mkdtempSyncImpl(prefix, options))
}

/** Promise readdir. */
export function readdirAsyncImpl(arg: unknown, options?: unknown): Promise<string[] | Buffer[] | fs.Dirent[]> {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFsp.readdir(classification.original as never, options as never)
  if (classification.kind === 'plain') return origFsp.readdir(classification.physical, options as never)
  return Promise.resolve().then(() => readdirSyncImpl(arg, options))
}

/** Promise opendir. */
export function opendirAsyncImpl(arg: unknown, options?: unknown): Promise<fs.Dir> {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFsp.opendir(classification.original as never, options as never)
  if (classification.kind === 'plain') return origFsp.opendir(classification.physical, options as never)
  return Promise.resolve().then(() => opendirSyncImpl(arg, options))
}

/** Promise cp. */
export function cpAsyncImpl(srcArg: unknown, dstArg: unknown, options?: unknown): Promise<void> {
  const src = classify(srcArg, true)
  const dst = classify(dstArg, true)
  if (isEncrypted(src) || isEncrypted(dst)) {
    return Promise.reject(unsupported('cp', isEncrypted(src) ? src.logical : isEncrypted(dst) ? dst.logical : String(srcArg)))
  }
  return origFsp.cp(
    src.kind === 'outside' ? src.original as never : src.physical,
    dst.kind === 'outside' ? dst.original as never : dst.physical,
    options as never,
  )
}

/** Promise symlink. */
export function symlinkAsyncImpl(target: unknown, pathArg: unknown, type?: unknown): Promise<void> {
  const dst = classify(pathArg, false)
  if (isEncrypted(dst)) return Promise.reject(unsupported('symlink', dst.logical))
  return origFsp.symlink(target as never, dst.kind === 'outside' ? dst.original as never : dst.physical, type as never).then(() => { clearDirCache() })
}

/** Promise open. */
export function openAsyncImpl(arg: unknown, flags?: string | number, mode?: number): Promise<unknown> {
  const parsed = parseFlags(flags)
  const classification = classify(arg, !parsed.nofollow)
  if (classification.kind === 'outside') {
    return origFsp.open(classification.original as never, flags as never, mode).then((handle) => {
      forgetClosedFd(handle.fd)
      return handle
    })
  }
  if (classification.kind === 'plain') {
    return origFsp.open(classification.physical, flags as never, mode).then((handle) => {
      forgetClosedFd(handle.fd)
      return handle
    })
  }
  return Promise.resolve().then((): unknown => {
    const opened = openEncrypted(classification, flags, mode)
    if ('directory' in opened) {
      origFs.closeSync(opened.fd)
      return origFsp.open(classification.physical, flags as never, mode).then((handle) => {
        forgetClosedFd(handle.fd)
        return handle
      })
    }
    const handle = new VaultFileHandle(opened.state)
    handleStateMap().set(handle, opened.state)
    fdStateMap().set(opened.state.fd, opened.state)
    return handle
  })
}

/** Promise openAsBlob. */
export function openAsBlobAsyncImpl(arg: unknown, options?: unknown): Promise<Blob> {
  const classification = classify(arg, true)
  if (isEncrypted(classification)) return Promise.reject(unsupported('openAsBlob', classification.logical))
  return origFs.openAsBlob(classification.kind === 'outside' ? classification.original as never : classification.physical, options as never)
}

/** Promise glob. */
export function globAsyncImpl(pattern: unknown, options?: unknown): unknown {
  const classification = classify(pattern, true)
  if (isEncrypted(classification)) return Promise.reject(unsupported('glob', classification.logical))
  return origFsp.glob(pattern as never, options as never)
}

/** Promise watch maps the path and delegates. */
export function watchAsyncImpl(arg: unknown, options?: unknown): unknown {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') return origFsp.watch(classification.original as never, options as never)
  return origFsp.watch(classification.physical, options as never)
}

// --- callback implementations ---

function callbackify(body: () => unknown, callback: (...args: unknown[]) => void, withResult = false): void {
  process.nextTick(() => {
    try {
      const result = body()
      if (withResult) callback(null, result)
      else callback(null)
    } catch (error) {
      callback(error)
    }
  })
}

/** Callback open. */
export function openImpl(arg: unknown, flags: unknown, mode: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof flags === 'function') {
    callback = flags as (...args: unknown[]) => void
    flags = undefined
    mode = undefined
  } else if (typeof mode === 'function') {
    callback = mode as (...args: unknown[]) => void
    mode = undefined
  }
  const parsed = parseFlags(flags as string | number | undefined)
  const classification = classify(arg, !parsed.nofollow)
  if (classification.kind === 'outside') {
    origFs.open(classification.original as never, flags as never, mode as never, (error: unknown, fd: number) => {
      if (error === null || error === undefined) forgetClosedFd(fd)
      callback(error, fd)
    })
    return
  }
  if (classification.kind === 'plain') {
    origFs.open(classification.physical, flags as never, mode as never, (error: unknown, fd: number) => {
      if (error === null || error === undefined) forgetClosedFd(fd)
      callback(error, fd)
    })
    return
  }
  callbackify(() => openSyncImpl(arg, flags as never, mode as never), callback, true)
}

/** Callback close. */
export function closeImpl(fd: number, callback: (...args: unknown[]) => void): void {
  // Same as closeSyncImpl: always go through closeFd so stale closes of closed
  // vault descriptors and reserved placeholders are handled.
  callbackify(() => { closeFd(fd) }, callback)
}

/** Callback fstat. */
export function fstatImpl(fd: number, options: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  if (!fdStateMap().has(fd)) {
    origFs.fstat(fd, options as never, callback as never)
    return
  }
  callbackify(() => fstatSyncImpl(fd, options as never), callback, true)
}

/** Callback ftruncate. */
export function ftruncateImpl(fd: number, length: number, callback: (...args: unknown[]) => void): void {
  if (!fdStateMap().has(fd)) {
    origFs.ftruncate(fd, length, callback as never)
    return
  }
  callbackify(() => { ftruncateSyncImpl(fd, length) }, callback)
}

/** Callback fchmod. */
export function fchmodImpl(fd: number, mode: number, callback: (...args: unknown[]) => void): void {
  origFs.fchmod(fd, mode, callback as never)
}

/** Callback fchown. */
export function fchownImpl(fd: number, uid: number, gid: number, callback: (...args: unknown[]) => void): void {
  origFs.fchown(fd, uid, gid, callback as never)
}

/** Callback futimes. */
export function futimesImpl(fd: number, atime: unknown, mtime: unknown, callback: (...args: unknown[]) => void): void {
  origFs.futimes(fd, atime as never, mtime as never, callback as never)
}

/** Callback fsync. */
export function fsyncImpl(fd: number, callback: (...args: unknown[]) => void): void {
  origFs.fsync(fd, callback as never)
}

/** Callback fdatasync. */
export function fdatasyncImpl(fd: number, callback: (...args: unknown[]) => void): void {
  origFs.fdatasync(fd, callback as never)
}

/** Callback read. */
export function readImpl(fd: number, ...args: unknown[]): void {
  if (!fdStateMap().has(fd)) {
    ;(origFs.read as (...a: unknown[]) => void)(fd, ...args)
    return
  }
  const callback = args[args.length - 1] as (...a: unknown[]) => void
  const rest = args.slice(0, -1)
  process.nextTick(() => {
    try {
      const buffer = rest[0] as Buffer
      const offset = typeof rest[1] === 'number' ? rest[1] : 0
      const length = typeof rest[2] === 'number' ? rest[2] : buffer.byteLength
      const position = typeof rest[3] === 'number' || rest[3] === null ? rest[3] as number | null : null
      const bytesRead = readSyncImpl(fd, buffer, offset, length, position)
      callback(null, bytesRead, buffer)
    } catch (error) {
      callback(error)
    }
  })
}

/** Callback write. */
export function writeImpl(fd: number, ...args: unknown[]): void {
  if (!fdStateMap().has(fd)) {
    ;(origFs.write as (...a: unknown[]) => void)(fd, ...args)
    return
  }
  const callback = args[args.length - 1] as (...a: unknown[]) => void
  const rest = args.slice(0, -1)
  process.nextTick(() => {
    try {
      const data = rest[0] as string | Uint8Array
      const bytesWritten = writeSyncImpl(fd, data, rest[1] as never, rest[2] as never, rest[3] as never)
      callback(null, bytesWritten, data)
    } catch (error) {
      callback(error)
    }
  })
}

/** Callback readv. */
export function readvImpl(
  fd: number,
  buffers: readonly ArrayBufferView[],
  position: number | null | undefined,
  callback: (...args: unknown[]) => void,
): void {
  if (fdStateMap().has(fd)) {
    process.nextTick(() => { callback(unsupported('readv', String(fd))) })
    return
  }
  origFs.readv(fd, buffers as never, position as never, callback as never)
}

/** Callback writev. */
export function writevImpl(
  fd: number,
  buffers: readonly ArrayBufferView[],
  position: number | null | undefined,
  callback: (...args: unknown[]) => void,
): void {
  if (fdStateMap().has(fd)) {
    process.nextTick(() => { callback(unsupported('writev', String(fd))) })
    return
  }
  origFs.writev(fd, buffers as never, position as never, callback as never)
}

/** Callback readFile. */
export function readFileImpl(arg: unknown, options: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  if (typeof arg === 'number' && fdStateMap().has(arg)) {
    callbackify(() => readFileSyncImpl(arg, options), callback, true)
    return
  }
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.readFile(classification.original as never, options as never, callback as never)
    return
  }
  if (classification.kind === 'plain') {
    origFs.readFile(classification.physical, options as never, callback as never)
    return
  }
  callbackify(() => readFileSyncImpl(arg, options), callback, true)
}

/** Callback writeFile. */
export function writeFileImpl(arg: unknown, data: string | Uint8Array, options: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  if (typeof arg === 'number' && fdStateMap().has(arg)) {
    callbackify(() => { writeFileSyncImpl(arg, data, options) }, callback)
    return
  }
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.writeFile(classification.original as never, data as never, options as never, callback as never)
    return
  }
  if (classification.kind === 'plain') {
    origFs.writeFile(classification.physical, data as never, options as never, callback as never)
    return
  }
  callbackify(() => { writeFileSyncImpl(arg, data, options) }, callback)
}

/** Callback appendFile. */
export function appendFileImpl(arg: unknown, data: string | Uint8Array, options: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  if (typeof arg === 'number' && fdStateMap().has(arg)) {
    callbackify(() => { appendFileSyncImpl(arg, data, options) }, callback)
    return
  }
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.appendFile(classification.original as never, data as never, options as never, callback as never)
    return
  }
  if (classification.kind === 'plain') {
    origFs.appendFile(classification.physical, data as never, options as never, callback as never)
    return
  }
  callbackify(() => { appendFileSyncImpl(arg, data, options) }, callback)
}

/** Callback stat/lstat. */
export function statImpl(arg: unknown, options: unknown, callback: (...args: unknown[]) => void, follow: boolean): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  const classification = classify(arg, follow)
  if (classification.kind === 'outside') {
    if (follow) origFs.stat(classification.original as never, options as never, callback as never)
    else origFs.lstat(classification.original as never, options as never, callback as never)
    return
  }
  if (classification.kind === 'plain') {
    if (follow) origFs.stat(classification.physical, options as never, callback as never)
    else origFs.lstat(classification.physical, options as never, callback as never)
    return
  }
  callbackify(() => statSyncImpl(arg, options as never, follow), callback, true)
}

/** Callback access. */
export function accessImpl(arg: unknown, mode: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof mode === 'function') {
    callback = mode as (...args: unknown[]) => void
    mode = undefined
  }
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.access(classification.original as never, mode as never, callback as never)
    return
  }
  origFs.access(classification.physical, mode as never, callback as never)
}

/** Callback mkdir. */
export function mkdirImpl(arg: unknown, options: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  const classification = classify(arg, false)
  if (classification.kind === 'outside') {
    origFs.mkdir(classification.original as never, options as never, callback as never)
    return
  }
  if (classification.kind === 'plain') {
    origFs.mkdir(classification.physical, options as never, callback as never)
    return
  }
  callbackify(() => mkdirSyncImpl(arg, options as never), callback, true)
}

/** Callback rm. */
export function rmImpl(arg: unknown, options: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  const classification = classify(arg, false)
  if (classification.kind === 'outside') {
    origFs.rm(classification.original as never, options as never, callback as never)
    return
  }
  callbackify(() => { rmSyncImpl(arg, options as never) }, callback)
}

/** Callback unlink. */
export function unlinkImpl(arg: unknown, callback: (...args: unknown[]) => void): void {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') {
    origFs.unlink(classification.original as never, callback as never)
    return
  }
  callbackify(() => { unlinkSyncImpl(arg) }, callback)
}

/** Callback rmdir. */
export function rmdirImpl(arg: unknown, options: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  const classification = classify(arg, false)
  if (classification.kind === 'outside') {
    origFs.rmdir(classification.original as never, options as never, callback as never)
    return
  }
  callbackify(() => { rmdirSyncImpl(arg, options as never) }, callback)
}

/** Callback rename. */
export function renameImpl(oldArg: unknown, newArg: unknown, callback: (...args: unknown[]) => void): void {
  const src = classify(oldArg, false)
  const dst = classify(newArg, false)
  if (src.kind === 'outside' && dst.kind === 'outside') {
    origFs.rename(src.original as never, dst.original as never, callback as never)
    return
  }
  callbackify(() => { renameSyncImpl(oldArg, newArg) }, callback)
}

/** Callback copyFile. */
export function copyFileImpl(srcArg: unknown, dstArg: unknown, mode: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof mode === 'function') {
    callback = mode as (...args: unknown[]) => void
    mode = undefined
  }
  const src = classify(srcArg, true)
  const dst = classify(dstArg, true)
  if (src.kind === 'outside' && dst.kind === 'outside') {
    origFs.copyFile(src.original as never, dst.original as never, mode as never, callback as never)
    return
  }
  callbackify(() => { copyFileSyncImpl(srcArg, dstArg, mode as never) }, callback)
}

/** Callback link. */
export function linkImpl(srcArg: unknown, dstArg: unknown, callback: (...args: unknown[]) => void): void {
  const src = classify(srcArg, false)
  const dst = classify(dstArg, false)
  if (src.kind === 'outside' && dst.kind === 'outside') {
    origFs.link(src.original as never, dst.original as never, callback as never)
    return
  }
  callbackify(() => { linkSyncImpl(srcArg, dstArg) }, callback)
}

/** Callback truncate. */
export function truncateImpl(arg: unknown, length: number, callback: (...args: unknown[]) => void): void {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.truncate(classification.original as never, length, callback as never)
    return
  }
  callbackify(() => { truncateSyncImpl(arg, length) }, callback)
}

/** Callback chmod. */
export function chmodImpl(arg: unknown, mode: number, callback: (...args: unknown[]) => void): void {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.chmod(classification.original as never, mode, callback as never)
    return
  }
  origFs.chmod(classification.physical, mode, callback as never)
}

/** Callback chown. */
export function chownImpl(arg: unknown, uid: number, gid: number, callback: (...args: unknown[]) => void): void {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.chown(classification.original as never, uid, gid, callback as never)
    return
  }
  origFs.chown(classification.physical, uid, gid, callback as never)
}

/** Callback lchown. */
export function lchownImpl(arg: unknown, uid: number, gid: number, callback: (...args: unknown[]) => void): void {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') {
    origFs.lchown(classification.original as never, uid, gid, callback as never)
    return
  }
  origFs.lchown(classification.physical, uid, gid, callback as never)
}

/** Callback utimes. */
export function utimesImpl(arg: unknown, atime: unknown, mtime: unknown, callback: (...args: unknown[]) => void): void {
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.utimes(classification.original as never, atime as never, mtime as never, callback as never)
    return
  }
  origFs.utimes(classification.physical, atime as never, mtime as never, callback as never)
}

/** Callback lutimes. */
export function lutimesImpl(arg: unknown, atime: unknown, mtime: unknown, callback: (...args: unknown[]) => void): void {
  const classification = classify(arg, false)
  if (classification.kind === 'outside') {
    origFs.lutimes(classification.original as never, atime as never, mtime as never, callback as never)
    return
  }
  origFs.lutimes(classification.physical, atime as never, mtime as never, callback as never)
}

/** Callback readlink. */
export function readlinkImpl(arg: unknown, options: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  const classification = classify(arg, false)
  if (classification.kind === 'outside') {
    origFs.readlink(classification.original as never, options as never, callback as never)
    return
  }
  origFs.readlink(classification.physical, options as never, callback as never)
}

/** Callback realpath. */
export function realpathImpl(arg: unknown, options: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.realpath(classification.original as never, options as never, callback as never)
    return
  }
  if (classification.kind === 'plain') {
    origFs.realpath(classification.physical, options as never, callback as never)
    return
  }
  callbackify(() => realpathSyncImpl(arg, options), callback, true)
}

/** Callback statfs. */
export function statfsImpl(arg: unknown, options: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.statfs(classification.original as never, options as never, callback as never)
    return
  }
  origFs.statfs(classification.physical, options as never, callback as never)
}

/** Callback mkdtemp. */
export function mkdtempImpl(prefix: unknown, options: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  const classification = classify(prefix, true)
  if (classification.kind === 'outside') {
    origFs.mkdtemp(classification.original as never, options as never, callback as never)
    return
  }
  callbackify(() => mkdtempSyncImpl(prefix, options), callback, true)
}

/** Callback readdir. */
export function readdirImpl(arg: unknown, options: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.readdir(classification.original as never, options as never, callback as never)
    return
  }
  if (classification.kind === 'plain') {
    origFs.readdir(classification.physical, options as never, callback as never)
    return
  }
  callbackify(() => readdirSyncImpl(arg, options), callback, true)
}

/** Callback opendir. */
export function opendirImpl(arg: unknown, options: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  const classification = classify(arg, true)
  if (classification.kind === 'outside') {
    origFs.opendir(classification.original as never, options as never, callback as never)
    return
  }
  if (classification.kind === 'plain') {
    origFs.opendir(classification.physical, options as never, callback as never)
    return
  }
  callbackify(() => opendirSyncImpl(arg, options), callback, true)
}

/** Callback cp. */
export function cpImpl(srcArg: unknown, dstArg: unknown, options: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  const src = classify(srcArg, true)
  const dst = classify(dstArg, true)
  if (isEncrypted(src) || isEncrypted(dst)) {
    process.nextTick(() => { callback(unsupported('cp', isEncrypted(src) ? src.logical : isEncrypted(dst) ? dst.logical : String(srcArg))) })
    return
  }
  origFs.cp(
    src.kind === 'outside' ? src.original as never : src.physical,
    dst.kind === 'outside' ? dst.original as never : dst.physical,
    options as never,
    callback as never,
  )
}

/** Callback symlink. */
export function symlinkImpl(target: unknown, pathArg: unknown, type: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof type === 'function') {
    callback = type as (...args: unknown[]) => void
    type = undefined
  }
  const dst = classify(pathArg, false)
  if (isEncrypted(dst)) {
    process.nextTick(() => { callback(unsupported('symlink', dst.logical)) })
    return
  }
  origFs.symlink(target as never, dst.kind === 'outside' ? dst.original as never : dst.physical, type as never, (error: unknown) => {
    if (error === null || error === undefined) clearDirCache()
    callback(error)
  })
}

/** Callback glob. */
export function globCallbackImpl(pattern: unknown, options: unknown, callback: (...args: unknown[]) => void): void {
  if (typeof options === 'function') {
    callback = options as (...args: unknown[]) => void
    options = undefined
  }
  const classification = classify(pattern, true)
  if (isEncrypted(classification)) {
    process.nextTick(() => { callback(unsupported('glob', classification.logical)) })
    return
  }
  origFs.glob(pattern as never, options as never, callback as never)
}

/** Callback watch maps the path and delegates. */
export function watchCallbackImpl(arg: unknown, options: unknown, listener: unknown): unknown {
  return watchImpl(arg, options, listener)
}

/** Callback exists. */
export function existsCallbackImpl(arg: unknown, callback: (exists: boolean) => void): void {
  process.nextTick(() => { callback(existsSyncImpl(arg)) })
}

/** Callback createReadStream. */
export function createReadStreamCallbackImpl(arg: unknown, options?: unknown): fs.ReadStream {
  return createReadStreamImpl(arg, options)
}

/** Callback watchFile. */
export function watchFileCallbackImpl(arg: unknown, options: unknown, listener: (...args: unknown[]) => void): unknown {
  return watchFileImpl(arg, options, listener)
}

/** Callback accessSync etc. are re-exported for the installer. */
export {
  accessSyncImpl,
  appendFileSyncImpl,
  chmodSyncImpl,
  chownSyncImpl,
  copyFileSyncImpl,
  cpSyncImpl,
  existsSyncImpl,
  fstatSyncImpl,
  ftruncateSyncImpl,
  linkSyncImpl,
  lchownSyncImpl,
  lutimesSyncImpl,
  mkdirSyncImpl,
  mkdtempSyncImpl,
  openSyncImpl,
  opendirSyncImpl,
  readFileSyncImpl,
  readdirSyncImpl,
  readlinkSyncImpl,
  realpathSyncImpl,
  renameSyncImpl,
  rmSyncImpl,
  rmdirSyncImpl,
  statSyncImpl,
  statfsSyncImpl,
  symlinkSyncImpl,
  truncateSyncImpl,
  unlinkSyncImpl,
  utimesSyncImpl,
  writeFileSyncImpl,
}
