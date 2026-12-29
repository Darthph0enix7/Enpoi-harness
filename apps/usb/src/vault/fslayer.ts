/**
 * Install and remove the vault filesystem layer.
 * @module @deepseek-ai/dsh-usb/vault/fslayer
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { origFs } from './originals.ts'
import { devNull } from 'node:os'
import { clearClosedFds, drainPlaceholderFds, markFdClosed, markPlaceholderFd, setVaultClosed } from './state.ts'
import { clearCache, invalidateCache } from './record.ts'
import { installSqliteGuard, uninstallSqliteGuard } from './sqlite.ts'
import {
  classify,
  clearDirCache,
  currentNameKey,
  fdStateMap,
  isInstalled,
  patch,
  patchedEntries,
  resetFdStateMap,
  resetHandleStateMap,
  setConfig,
  setInstalled,
  watchWrapperMap,
  type VaultConfig,
} from './fslayer-path.ts'
import {
  closeFd,
  createReadStreamImpl,
  createWriteStreamImpl,
  existsImpl,
  existsSyncImpl,
  fstatSyncImpl,
  ftruncateSyncImpl,
  globSyncImpl,
  openAsBlobImpl,
  openSyncImpl,
  readFileSyncImpl,
  readSyncImpl,
  readvSyncImpl,
  realpathSyncImpl,
  statSyncImpl,
  unwatchFileImpl,
  watchFileImpl,
  writeFileSyncImpl,
  writeSyncImpl,
  writevSyncImpl,
  appendFileSyncImpl,
  accessSyncImpl,
  chmodSyncImpl,
  chownSyncImpl,
  copyFileSyncImpl,
  cpSyncImpl,
  linkSyncImpl,
  lchownSyncImpl,
  lutimesSyncImpl,
  mkdirSyncImpl,
  mkdtempSyncImpl,
  opendirSyncImpl,
  readdirSyncImpl,
  readlinkSyncImpl,
  renameSyncImpl,
  rmSyncImpl,
  rmdirSyncImpl,
  statfsSyncImpl,
  symlinkSyncImpl,
  truncateSyncImpl,
  unlinkSyncImpl,
  utimesSyncImpl,
} from './fslayer-sync.ts'
import {
  accessAsyncImpl,
  accessImpl,
  appendFileAsyncImpl,
  appendFileImpl,
  chmodAsyncImpl,
  chmodImpl,
  chownAsyncImpl,
  chownImpl,
  closeImpl,
  copyFileAsyncImpl,
  copyFileImpl,
  cpAsyncImpl,
  cpImpl,
  fchmodImpl,
  fchownImpl,
  fdatasyncImpl,
  fstatImpl,
  fsyncImpl,
  ftruncateImpl,
  futimesImpl,
  globAsyncImpl,
  globCallbackImpl,
  lchownAsyncImpl,
  lchownImpl,
  lutimesAsyncImpl,
  lutimesImpl,
  linkAsyncImpl,
  linkImpl,
  mkdirAsyncImpl,
  mkdirImpl,
  mkdtempAsyncImpl,
  mkdtempImpl,
  openAsBlobAsyncImpl,
  openAsyncImpl,
  openImpl,
  opendirAsyncImpl,
  opendirImpl,
  readFileAsyncImpl,
  readFileImpl,
  readImpl,
  readdirAsyncImpl,
  readdirImpl,
  readlinkAsyncImpl,
  readlinkImpl,
  readvImpl,
  realpathAsyncImpl,
  realpathImpl,
  renameAsyncImpl,
  renameImpl,
  rmAsyncImpl,
  rmImpl,
  rmdirAsyncImpl,
  rmdirImpl,
  statAsyncImpl,
  statImpl,
  statfsAsyncImpl,
  statfsImpl,
  symlinkAsyncImpl,
  symlinkImpl,
  truncateAsyncImpl,
  truncateImpl,
  unlinkAsyncImpl,
  unlinkImpl,
  utimesAsyncImpl,
  utimesImpl,
  watchAsyncImpl,
  watchCallbackImpl,
  writeFileAsyncImpl,
  writeFileImpl,
  writeImpl,
  writevImpl,
} from './fslayer-async.ts'

/** Process-wide marker that tells other packages the encrypted layer is active. */
const VAULT_INSTALLED = Symbol.for('dsh.vault.installed')

/** Process-wide function for packages that hand a path to the operating system without `fs`. */
const VAULT_NATIVE_PATH = Symbol.for('dsh.vault.nativePath')

/**
 * Real on-disk path for a direct system call. Forgets cached state of that path,
 * so the call must follow without waiting.
 * @param path - path as the harness knows it.
 * @returns the path on the stick, or the same path outside the encrypted folder.
 */
function nativePath(path: string): string {
  const found = classify(path, false)
  if (found.kind === 'outside') return path
  invalidateCache(found.physical)
  clearDirCache()
  return found.physical
}

function closeSyncImpl(fd: number): void {
  // Route every close through closeFd so a stale close of a descriptor that
  // closeVaultLayer already closed stays harmless even after the number was
  // reused, and a reserved placeholder is consumed exactly once.
  closeFd(fd)
}

function realpathSyncPatched(...args: unknown[]): string | Buffer {
  return realpathSyncImpl(args[0], args[1])
}

const realpathSyncNative = (...args: unknown[]): string | Buffer => realpathSyncImpl(args[0], args[1])
;(realpathSyncPatched as unknown as { native: typeof realpathSyncNative }).native = realpathSyncNative

const realpathCallbackPatched = (...args: unknown[]): void => {
  realpathImpl(args[0], args[1], args[2] as (...a: unknown[]) => void)
}
;(realpathCallbackPatched as unknown as { native: typeof realpathCallbackPatched }).native = realpathCallbackPatched

/**
 * Install the vault layer over `node:fs` and `node:fs/promises`.
 * @param config - data key, canonical home root, and case-folding flag.
 * @returns an uninstall function.
 */
export function installVault(config: VaultConfig): () => void {
  if (isInstalled()) throw new Error('vault layer is already installed')
  setConfig(config)
  const fsTarget = fs as unknown as Record<string, unknown>
  const fspTarget = fsp as unknown as Record<string, unknown>

  patch(fsTarget, 'readFile', readFileImpl)
  patch(fsTarget, 'writeFile', writeFileImpl)
  patch(fsTarget, 'appendFile', appendFileImpl)
  patch(fsTarget, 'open', openImpl)
  patch(fsTarget, 'close', closeImpl)
  patch(fsTarget, 'fstat', fstatImpl)
  patch(fsTarget, 'ftruncate', ftruncateImpl)
  patch(fsTarget, 'fchmod', fchmodImpl)
  patch(fsTarget, 'fchown', fchownImpl)
  patch(fsTarget, 'futimes', futimesImpl)
  patch(fsTarget, 'fsync', fsyncImpl)
  patch(fsTarget, 'fdatasync', fdatasyncImpl)
  patch(fsTarget, 'read', readImpl)
  patch(fsTarget, 'write', writeImpl)
  patch(fsTarget, 'readv', readvImpl)
  patch(fsTarget, 'writev', writevImpl)
  patch(fsTarget, 'readFileSync', readFileSyncImpl)
  patch(fsTarget, 'writeFileSync', writeFileSyncImpl)
  patch(fsTarget, 'appendFileSync', appendFileSyncImpl)
  patch(fsTarget, 'openSync', openSyncImpl)
  patch(fsTarget, 'closeSync', closeSyncImpl)
  patch(fsTarget, 'fstatSync', fstatSyncImpl)
  patch(fsTarget, 'ftruncateSync', ftruncateSyncImpl)
  patch(fsTarget, 'readSync', readSyncImpl)
  patch(fsTarget, 'writeSync', writeSyncImpl)
  patch(fsTarget, 'readvSync', readvSyncImpl)
  patch(fsTarget, 'writevSync', writevSyncImpl)
  patch(fsTarget, 'stat', (arg: unknown, options: unknown, callback: (...a: unknown[]) => void) => { statImpl(arg, options, callback, true) })
  patch(fsTarget, 'lstat', (arg: unknown, options: unknown, callback: (...a: unknown[]) => void) => { statImpl(arg, options, callback, false) })
  patch(fsTarget, 'statSync', (arg: unknown, options: unknown) => statSyncImpl(arg, options as never, true))
  patch(fsTarget, 'lstatSync', (arg: unknown, options: unknown) => statSyncImpl(arg, options as never, false))
  patch(fsTarget, 'existsSync', existsSyncImpl)
  patch(fsTarget, 'exists', existsImpl)
  patch(fsTarget, 'access', accessImpl)
  patch(fsTarget, 'accessSync', accessSyncImpl)
  patch(fsTarget, 'mkdir', mkdirImpl)
  patch(fsTarget, 'mkdirSync', mkdirSyncImpl)
  patch(fsTarget, 'rm', rmImpl)
  patch(fsTarget, 'rmSync', rmSyncImpl)
  patch(fsTarget, 'unlink', unlinkImpl)
  patch(fsTarget, 'unlinkSync', unlinkSyncImpl)
  patch(fsTarget, 'rmdir', rmdirImpl)
  patch(fsTarget, 'rmdirSync', rmdirSyncImpl)
  patch(fsTarget, 'rename', renameImpl)
  patch(fsTarget, 'renameSync', renameSyncImpl)
  patch(fsTarget, 'copyFile', copyFileImpl)
  patch(fsTarget, 'copyFileSync', copyFileSyncImpl)
  patch(fsTarget, 'link', linkImpl)
  patch(fsTarget, 'linkSync', linkSyncImpl)
  patch(fsTarget, 'truncate', truncateImpl)
  patch(fsTarget, 'truncateSync', truncateSyncImpl)
  patch(fsTarget, 'chmod', chmodImpl)
  patch(fsTarget, 'chmodSync', chmodSyncImpl)
  patch(fsTarget, 'chown', chownImpl)
  patch(fsTarget, 'chownSync', chownSyncImpl)
  patch(fsTarget, 'lchown', lchownImpl)
  patch(fsTarget, 'lchownSync', lchownSyncImpl)
  patch(fsTarget, 'lutimes', lutimesImpl)
  patch(fsTarget, 'lutimesSync', lutimesSyncImpl)
  patch(fsTarget, 'utimes', utimesImpl)
  patch(fsTarget, 'utimesSync', utimesSyncImpl)
  patch(fsTarget, 'readlink', readlinkImpl)
  patch(fsTarget, 'readlinkSync', readlinkSyncImpl)
  patch(fsTarget, 'realpath', realpathCallbackPatched)
  patch(fsTarget, 'realpathSync', realpathSyncPatched)
  patch(fsTarget, 'statfs', statfsImpl)
  patch(fsTarget, 'statfsSync', statfsSyncImpl)
  patch(fsTarget, 'mkdtemp', mkdtempImpl)
  patch(fsTarget, 'mkdtempSync', mkdtempSyncImpl)
  patch(fsTarget, 'readdir', readdirImpl)
  patch(fsTarget, 'readdirSync', readdirSyncImpl)
  patch(fsTarget, 'opendir', opendirImpl)
  patch(fsTarget, 'opendirSync', opendirSyncImpl)
  patch(fsTarget, 'watchFile', watchFileImpl)
  patch(fsTarget, 'unwatchFile', unwatchFileImpl)
  patch(fsTarget, 'createReadStream', createReadStreamImpl)
  patch(fsTarget, 'createWriteStream', createWriteStreamImpl)
  patch(fsTarget, 'cp', cpImpl)
  patch(fsTarget, 'cpSync', cpSyncImpl)
  patch(fsTarget, 'symlink', symlinkImpl)
  patch(fsTarget, 'symlinkSync', symlinkSyncImpl)
  patch(fsTarget, 'openAsBlob', openAsBlobImpl)
  patch(fsTarget, 'glob', globCallbackImpl)
  patch(fsTarget, 'globSync', globSyncImpl)
  patch(fsTarget, 'watch', watchCallbackImpl)

  patch(fspTarget, 'readFile', readFileAsyncImpl)
  patch(fspTarget, 'writeFile', writeFileAsyncImpl)
  patch(fspTarget, 'appendFile', appendFileAsyncImpl)
  patch(fspTarget, 'stat', (arg: unknown, options: unknown) => statAsyncImpl(arg, options, true))
  patch(fspTarget, 'lstat', (arg: unknown, options: unknown) => statAsyncImpl(arg, options, false))
  patch(fspTarget, 'access', accessAsyncImpl)
  patch(fspTarget, 'mkdir', mkdirAsyncImpl)
  patch(fspTarget, 'rm', rmAsyncImpl)
  patch(fspTarget, 'unlink', unlinkAsyncImpl)
  patch(fspTarget, 'rmdir', rmdirAsyncImpl)
  patch(fspTarget, 'rename', renameAsyncImpl)
  patch(fspTarget, 'copyFile', copyFileAsyncImpl)
  patch(fspTarget, 'link', linkAsyncImpl)
  patch(fspTarget, 'truncate', truncateAsyncImpl)
  patch(fspTarget, 'chmod', chmodAsyncImpl)
  patch(fspTarget, 'chown', chownAsyncImpl)
  patch(fspTarget, 'lchown', lchownAsyncImpl)
  patch(fspTarget, 'lutimes', lutimesAsyncImpl)
  patch(fspTarget, 'utimes', utimesAsyncImpl)
  patch(fspTarget, 'readlink', readlinkAsyncImpl)
  patch(fspTarget, 'realpath', realpathAsyncImpl)
  patch(fspTarget, 'statfs', statfsAsyncImpl)
  patch(fspTarget, 'mkdtemp', mkdtempAsyncImpl)
  patch(fspTarget, 'readdir', readdirAsyncImpl)
  patch(fspTarget, 'opendir', opendirAsyncImpl)
  patch(fspTarget, 'cp', cpAsyncImpl)
  patch(fspTarget, 'symlink', symlinkAsyncImpl)
  patch(fspTarget, 'open', openAsyncImpl)
  patch(fspTarget, 'openAsBlob', openAsBlobAsyncImpl)
  patch(fspTarget, 'glob', globAsyncImpl)
  patch(fspTarget, 'watch', watchAsyncImpl)

  installSqliteGuard()
  syncBuiltinESMExports()
  setInstalled(true)
  ;(globalThis as Record<symbol, unknown>)[VAULT_INSTALLED] = true
  ;(globalThis as Record<symbol, unknown>)[VAULT_NATIVE_PATH] = nativePath

  return () => {
    uninstallVault()
  }
}

/**
 * Close the vault for this process: every later read and write below the
 * encrypted folder fails, including through open handles and derived keys.
 * Open descriptors are closed so the stick's files are released. The caller
 * zeroes the data key afterwards.
 */
export function closeVaultLayer(): void {
  if (!isInstalled()) return
  setVaultClosed(true)
  clearCache()
  clearDirCache()
  for (const state of fdStateMap().values()) {
    if (state.closed) continue
    state.closed = true
    try { origFs.closeSync(state.fd) } catch { /* already closed */ }
    // Reserve the number so a later stale close cannot hit another file or
    // socket that reused it.
    try {
      const placeholder = origFs.openSync(devNull, 'r')
      if (placeholder === state.fd) markPlaceholderFd(placeholder)
      else {
        try { origFs.closeSync(placeholder) } catch { /* ignore */ }
        markFdClosed(state.fd)
      }
    } catch {
      markFdClosed(state.fd)
    }
  }
  fdStateMap().clear()
  resetHandleStateMap()
  const key = currentNameKey()
  if (key !== undefined) key.fill(0)
}

/** Remove the vault layer and restore the original builtins. */
export function uninstallVault(): void {
  if (!isInstalled()) return
  const entries = patchedEntries()
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry === undefined) continue
    entry.target[entry.key] = entry.original
  }
  entries.length = 0
  uninstallSqliteGuard()
  syncBuiltinESMExports()
  clearCache()
  clearDirCache()
  watchWrapperMap().clear()
  resetFdStateMap()
  resetHandleStateMap()
  const key = currentNameKey()
  if (key !== undefined) key.fill(0)
  for (const fd of drainPlaceholderFds()) {
    try { origFs.closeSync(fd) } catch { /* ignore */ }
  }
  setInstalled(false)
  setVaultClosed(false)
  clearClosedFds()
  ;(globalThis as Record<symbol, unknown>)[VAULT_INSTALLED] = false
  Reflect.deleteProperty(globalThis, VAULT_NATIVE_PATH)
}
