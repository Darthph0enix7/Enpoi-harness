/**
 * Process-wide open/closed state of the vault filesystem layer. Closing the
 * vault makes every later read and write below the encrypted folder fail,
 * including through open handles and derived keys, before the data key is
 * zeroed.
 * @module @deepseek-ai/dsh-usb/vault/state
 */

import { fsError } from './errors.ts'

let closed = false

/** Whether the vault layer has been closed for this process. */
export function isVaultClosed(): boolean {
  return closed
}

/** Set the closed flag (install, uninstall, and close). */
export function setVaultClosed(value: boolean): void {
  closed = value
}

/** Throw `EIO` when the vault layer is closed. */
export function assertVaultOpen(): void {
  if (closed) throw fsError('EIO', 'EIO: the encrypted folder is closed')
}
