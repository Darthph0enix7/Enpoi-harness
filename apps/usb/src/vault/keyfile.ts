/**
 * Password-protected key file for the USB vault.
 *
 * `<data>/key.json` holds the scrypt parameters, a random salt, and the random
 * 32-byte data key wrapped with AES-256-GCM under the scrypt-derived key. The
 * format version and scrypt parameters are authenticated as AAD, so a tampered
 * parameter set cannot silently change the derivation. Parameters read back
 * are bounded before scrypt runs.
 * @module @deepseek-ai/dsh-usb/vault/keyfile
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { join } from 'node:path'
import { origFs } from './originals.ts'
import { VaultKeyError, WrongPasswordError } from './errors.ts'

/** Current key-file format version. */
export const KEY_FORMAT = 1

/** scrypt parameters used for new key files. */
export const DEFAULT_SCRYPT = { N: 1 << 17, r: 8, p: 1 } as const

/** Length of the random salt in bytes. */
export const SALT_BYTES = 32

/** Length of the data key in bytes. */
export const DATA_KEY_BYTES = 32

const NONCE_BYTES = 12
const TAG_BYTES = 16

const MIN_N = 1 << 14
const MAX_N = 1 << 20
const MAX_R = 32
const MAX_P = 16
const MAX_MEMORY_BYTES = 1 << 30

/** Bounded scrypt parameters. */
export interface ScryptParams {
  readonly N: number
  readonly r: number
  readonly p: number
}

/** Wrapped data key fields, base64 encoded. */
export interface WrappedKey {
  readonly nonce: string
  readonly ciphertext: string
  readonly tag: string
}

/** Parsed and validated key file. */
export interface KeyFile {
  readonly format: typeof KEY_FORMAT
  readonly kdf: 'scrypt'
  readonly scrypt: ScryptParams
  readonly salt: string
  readonly wrappedKey: WrappedKey
}

/**
 * Path of the key file inside the data folder.
 * @param dataDir - the stick's data folder.
 * @returns absolute key-file path.
 */
export function keyFilePath(dataDir: string): string {
  return join(dataDir, 'key.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function decodeBase64(value: unknown, expectedBytes: number, field: string): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new VaultKeyError(`key file field ${field} is not valid base64`)
  }
  const decoded = Buffer.from(value, 'base64')
  if (decoded.length !== expectedBytes) {
    throw new VaultKeyError(`key file field ${field} must be ${expectedBytes} bytes`)
  }
  return decoded
}

/**
 * Validate scrypt parameters read from disk before any memory is allocated.
 * @param value - untrusted parsed value.
 * @returns the validated parameters.
 * @throws {VaultKeyError} when a parameter is out of bounds or not an integer.
 */
export function validateScryptParams(value: unknown): ScryptParams {
  if (!isRecord(value)) throw new VaultKeyError('key file scrypt parameters are missing')
  const { N, r, p } = value
  if (typeof N !== 'number' || !Number.isInteger(N) || N < MIN_N || N > MAX_N || (N & (N - 1)) !== 0) {
    throw new VaultKeyError('key file scrypt N is out of bounds')
  }
  if (typeof r !== 'number' || !Number.isInteger(r) || r < 1 || r > MAX_R) {
    throw new VaultKeyError('key file scrypt r is out of bounds')
  }
  if (typeof p !== 'number' || !Number.isInteger(p) || p < 1 || p > MAX_P) {
    throw new VaultKeyError('key file scrypt p is out of bounds')
  }
  if (128 * N * r > MAX_MEMORY_BYTES) {
    throw new VaultKeyError('key file scrypt parameters exceed the memory bound')
  }
  return { N, r, p }
}

function keyAad(format: number, kdf: string, params: ScryptParams): Buffer {
  return Buffer.from(
    `dsh-vault-key|format=${format}|kdf=${kdf}|N=${params.N}|r=${params.r}|p=${params.p}`,
    'utf8',
  )
}

/**
 * Normalise password bytes to Unicode NFC so the same password typed on macOS
 * (NFD), Windows and Linux (NFC) derives the same key.
 * @param password - raw password bytes.
 * @returns a new NFC-normalised buffer; the caller must zero it.
 */
export function normalizePassword(password: Buffer): Buffer {
  return Buffer.from(password.toString('utf8').normalize('NFC'), 'utf8')
}

function deriveWrappingKey(password: Buffer, salt: Buffer, params: ScryptParams): Buffer {
  const maxmem = 128 * params.N * params.r + 64 * 1024 * 1024
  const normalized = normalizePassword(password)
  try {
    return scryptSync(normalized, salt, DATA_KEY_BYTES, {
      N: params.N,
      r: params.r,
      p: params.p,
      maxmem,
    })
  } finally {
    normalized.fill(0)
  }
}

/**
 * Create a fresh key file wrapping `dataKey` under `password`.
 * @param password - password bytes; the caller zeroes them afterwards.
 * @param dataKey - random 32-byte data key.
 * @returns the key file object ready to write.
 */
export function createKeyFile(password: Buffer, dataKey: Buffer): KeyFile {
  if (dataKey.length !== DATA_KEY_BYTES) throw new VaultKeyError('data key must be 32 bytes')
  const params: ScryptParams = { ...DEFAULT_SCRYPT }
  const salt = randomBytes(SALT_BYTES)
  const wrappingKey = deriveWrappingKey(password, salt, params)
  try {
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv('aes-256-gcm', wrappingKey, nonce)
    cipher.setAAD(keyAad(KEY_FORMAT, 'scrypt', params))
    const ciphertext = Buffer.concat([cipher.update(dataKey), cipher.final()])
    const tag = cipher.getAuthTag()
    return {
      format: KEY_FORMAT,
      kdf: 'scrypt',
      scrypt: params,
      salt: salt.toString('base64'),
      wrappedKey: {
        nonce: nonce.toString('base64'),
        ciphertext: ciphertext.toString('base64'),
        tag: tag.toString('base64'),
      },
    }
  } finally {
    wrappingKey.fill(0)
  }
}

/**
 * Parse and validate a key file's JSON text.
 * @param raw - file contents.
 * @returns the validated key file.
 * @throws {VaultKeyError} when the structure or parameters are invalid.
 */
export function parseKeyFile(raw: string): KeyFile {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new VaultKeyError('key file is not valid JSON')
  }
  if (!isRecord(parsed)) throw new VaultKeyError('key file must hold a JSON object')
  if (parsed.format !== KEY_FORMAT) throw new VaultKeyError('key file format version is not supported')
  if (parsed.kdf !== 'scrypt') throw new VaultKeyError('key file kdf is not supported')
  const scrypt = validateScryptParams(parsed.scrypt)
  decodeBase64(parsed.salt, SALT_BYTES, 'salt')
  if (!isRecord(parsed.wrappedKey)) throw new VaultKeyError('key file wrappedKey is missing')
  decodeBase64(parsed.wrappedKey.nonce, NONCE_BYTES, 'wrappedKey.nonce')
  decodeBase64(parsed.wrappedKey.ciphertext, DATA_KEY_BYTES, 'wrappedKey.ciphertext')
  decodeBase64(parsed.wrappedKey.tag, TAG_BYTES, 'wrappedKey.tag')
  return {
    format: KEY_FORMAT,
    kdf: 'scrypt',
    scrypt,
    salt: parsed.salt as string,
    wrappedKey: {
      nonce: parsed.wrappedKey.nonce as string,
      ciphertext: parsed.wrappedKey.ciphertext as string,
      tag: parsed.wrappedKey.tag as string,
    },
  }
}

/**
 * Read and validate `<data>/key.json`.
 * @param dataDir - the stick's data folder.
 * @returns the validated key file.
 * @throws {VaultKeyError} when the file is missing or invalid.
 */
export function readKeyFile(dataDir: string): KeyFile {
  let raw: string
  try {
    raw = origFs.readFileSync(keyFilePath(dataDir), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new VaultKeyError('no key file found in the data folder')
    }
    throw new VaultKeyError(`could not read the key file: ${(error as Error).message}`)
  }
  return parseKeyFile(raw)
}

function syncDirectory(dir: string): void {
  let fd: number | undefined
  try {
    fd = origFs.openSync(dir, 'r')
    origFs.fsyncSync(fd)
  } catch {
    // Directory fsync is unsupported on Windows and some removable filesystems.
  } finally {
    if (fd !== undefined) {
      try { origFs.closeSync(fd) } catch { /* ignore */ }
    }
  }
}

/**
 * Atomically replace `<data>/key.json`: write a sibling temp file, fsync it,
 * rename it over the target, then best-effort fsync the directory. Uses no
 * hard links, so it works on exFAT.
 * @param dataDir - the stick's data folder.
 * @param keyFile - validated key file to persist.
 */
export function writeKeyFile(dataDir: string, keyFile: KeyFile): void {
  origFs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const target = keyFilePath(dataDir)
  const temp = join(dataDir, `.key.json.${randomBytes(6).toString('hex')}.tmp`)
  const body = `${JSON.stringify(keyFile, null, 2)}\n`
  let fd: number | undefined
  try {
    fd = origFs.openSync(temp, 'wx', 0o600)
    origFs.writeFileSync(fd, body, 'utf8')
    origFs.fsyncSync(fd)
    origFs.closeSync(fd)
    fd = undefined
    origFs.renameSync(temp, target)
    syncDirectory(dataDir)
  } catch (error) {
    if (fd !== undefined) {
      try { origFs.closeSync(fd) } catch { /* ignore */ }
    }
    try { origFs.rmSync(temp, { force: true }) } catch { /* ignore */ }
    throw error
  }
}

/**
 * Unwrap the data key with a password.
 * @param keyFile - validated key file.
 * @param password - password bytes; the caller zeroes them afterwards.
 * @returns the 32-byte data key.
 * @throws {WrongPasswordError} when GCM authentication fails.
 */
export function unwrapDataKey(keyFile: KeyFile, password: Buffer): Buffer {
  const salt = decodeBase64(keyFile.salt, SALT_BYTES, 'salt')
  const nonce = decodeBase64(keyFile.wrappedKey.nonce, NONCE_BYTES, 'wrappedKey.nonce')
  const ciphertext = decodeBase64(keyFile.wrappedKey.ciphertext, DATA_KEY_BYTES, 'wrappedKey.ciphertext')
  const tag = decodeBase64(keyFile.wrappedKey.tag, TAG_BYTES, 'wrappedKey.tag')
  const wrappingKey = deriveWrappingKey(password, salt, keyFile.scrypt)
  try {
    const decipher = createDecipheriv('aes-256-gcm', wrappingKey, nonce)
    decipher.setAAD(keyAad(keyFile.format, keyFile.kdf, keyFile.scrypt))
    decipher.setAuthTag(tag)
    const dataKey = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    if (dataKey.length !== DATA_KEY_BYTES) throw new WrongPasswordError()
    return dataKey
  } catch (error) {
    if (error instanceof WrongPasswordError) throw error
    throw new WrongPasswordError()
  } finally {
    wrappingKey.fill(0)
  }
}

/**
 * Re-wrap the same data key under a new password and fresh salt.
 * @param keyFile - existing key file.
 * @param oldPassword - current password bytes.
 * @param newPassword - new password bytes.
 * @returns a new key file object.
 * @throws {WrongPasswordError} when the old password is wrong.
 */
export function rewrapKeyFile(keyFile: KeyFile, oldPassword: Buffer, newPassword: Buffer): KeyFile {
  const dataKey = unwrapDataKey(keyFile, oldPassword)
  try {
    return createKeyFile(newPassword, dataKey)
  } finally {
    dataKey.fill(0)
  }
}
