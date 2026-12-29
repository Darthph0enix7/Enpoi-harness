/**
 * Process-wide open/closed state of the vault filesystem layer. Closing the
 * vault makes every later read and write below the encrypted folder fail,
 * including through open handles and derived keys, before the data key is
 * zeroed.
 * @module @deepseek-ai/dsh-usb/vault/state
 */

import { fsError } from './errors.ts'

let closed = false
const closedFds = new Set<number>()
const placeholderFds = new Set<number>()

/** Whether the vault layer has been closed for this process. */
export function isVaultClosed(): boolean {
  return closed
}

/** Set the closed flag (install, uninstall, and close). */
export function setVaultClosed(value: boolean): void {
  closed = value
}

/** Remember a vault descriptor that closeVaultLayer already closed. */
export function markFdClosed(fd: number): void {
  closedFds.add(fd)
}

/** Consume a remembered closed descriptor; true means the caller must not close it again. */
export function takeClosedFd(fd: number): boolean {
  return closedFds.delete(fd)
}

/** A new open reused this descriptor number; it is live again. */
export function forgetClosedFd(fd: number): void {
  closedFds.delete(fd)
}

/** Remember a placeholder descriptor that reserves a closed vault fd number. */
export function markPlaceholderFd(fd: number): void {
  placeholderFds.add(fd)
}

/** Consume a placeholder descriptor; true means the caller should close it harmlessly. */
export function takePlaceholderFd(fd: number): boolean {
  return placeholderFds.delete(fd)
}

/** Drain every placeholder descriptor (uninstall). */
export function drainPlaceholderFds(): number[] {
  const fds = [...placeholderFds]
  placeholderFds.clear()
  return fds
}

/** Clear remembered closed descriptors (uninstall). */
export function clearClosedFds(): void {
  closedFds.clear()
}

/** Throw `EIO` when the vault layer is closed. */
export function assertVaultOpen(): void {
  if (closed) throw fsError('EIO', 'EIO: the encrypted folder is closed')
}
