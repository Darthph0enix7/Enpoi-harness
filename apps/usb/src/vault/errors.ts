/**
 * Error types and helpers for the USB vault.
 * @module @deepseek-ai/dsh-usb/vault/errors
 */

/** A filesystem-shaped error with a Node errno code. */
export interface VaultFsError extends Error {
  code: string
  syscall?: string
  path?: string
  dest?: string
}

/**
 * Build an errno-shaped error.
 * @param code - Node errno code such as `EIO` or `ENOTSUP`.
 * @param message - plain message; never contains key material.
 * @param path - offending path, when one exists.
 * @param syscall - operation name.
 * @returns the error object.
 */
export function fsError(code: string, message: string, path?: string, syscall?: string): VaultFsError {
  const error = new Error(message) as VaultFsError
  error.code = code
  if (path !== undefined) error.path = path
  if (syscall !== undefined) error.syscall = syscall
  return error
}

/**
 * Error for an unsupported operation or mode below the encrypted folder.
 * @param operation - fs function or mode name.
 * @param path - offending path.
 * @returns an `ENOTSUP` error.
 */
export function unsupported(operation: string, path: string): VaultFsError {
  return fsError('ENOTSUP', `ENOTSUP: vault does not support ${operation} for ${path}`, path, operation)
}

/**
 * Error for a complete record that failed authentication.
 * @param path - file whose record failed.
 * @returns an `EIO` error naming the file.
 */
export function authFailure(path: string): VaultFsError {
  return fsError('EIO', `EIO: encrypted file failed authentication: ${path}`, path, 'read')
}

/**
 * Error for a malformed encrypted file header or record framing.
 * @param path - file that is malformed.
 * @param detail - short reason.
 * @returns an `EIO` error naming the file.
 */
export function formatFailure(path: string, detail: string): VaultFsError {
  return fsError('EIO', `EIO: invalid encrypted file ${path}: ${detail}`, path, 'read')
}

/** Raised when the supplied password does not unwrap the data key. */
export class WrongPasswordError extends Error {
  readonly code = 'VAULT_WRONG_PASSWORD'

  constructor() {
    super('Wrong password.')
    this.name = 'WrongPasswordError'
  }
}

/** Raised when the key file is missing, malformed, or has unsafe parameters. */
export class VaultKeyError extends Error {
  readonly code = 'VAULT_KEY'

  constructor(message: string) {
    super(message)
    this.name = 'VaultKeyError'
  }
}

/** Raised when the user cancels a prompt (Ctrl+C or end of input). */
export class PromptCancelledError extends Error {
  readonly code = 'VAULT_PROMPT_CANCELLED'
  readonly reason: 'interrupt' | 'eof'

  constructor(message = 'Cancelled.', reason: 'interrupt' | 'eof' = 'interrupt') {
    super(message)
    this.name = 'PromptCancelledError'
    this.reason = reason
  }
}
