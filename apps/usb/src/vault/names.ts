/**
 * Keyed names for the one sensitive folder level below `sessions/`.
 *
 * The session backend names each project directory after the PC's folder path
 * (`--home-anna-Documents--`). Those names are replaced on disk by a keyed
 * HMAC name, and the original logical name is kept in an encrypted `.name`
 * file inside the directory so listing can recover it. Only direct children of
 * `sessions/` are mapped.
 * @module @deepseek-ai/dsh-usb/vault/names
 */

import { createHmac, hkdfSync } from 'node:crypto'
import { join, sep } from 'node:path'
import { origFs } from './originals.ts'
import { invalidateCache, readFileData, writeFileData } from './record.ts'

/** Name of the encrypted metadata file inside a mapped project directory. */
export const NAME_FILE = '.name'

/**
 * Derive the key used for session project folder names.
 * @param dataKey - 32-byte data key.
 * @returns 32-byte name key.
 */
export function deriveNameKey(dataKey: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', dataKey, Buffer.from('dsh-vault-names-v1', 'utf8'), Buffer.from('sessions-project', 'utf8'), 32))
}

/**
 * Compute the on-disk keyed name for a logical project folder name.
 * @param nameKey - 32-byte name key.
 * @param logicalName - logical folder name.
 * @param caseInsensitive - whether the filesystem folds case.
 * @returns 64-character lowercase hex name.
 */
export function keyedName(nameKey: Buffer, logicalName: string, caseInsensitive: boolean): string {
  const normalized = caseInsensitive ? logicalName.toLowerCase() : logicalName
  return createHmac('sha256', nameKey).update(normalized, 'utf8').digest('hex')
}

/**
 * Split a home-relative suffix into segments.
 * @param suffix - path relative to the home root.
 * @returns path segments.
 */
export function suffixSegments(suffix: string): string[] {
  return suffix === '' ? [] : suffix.split(sep)
}

/**
 * Whether a home-relative suffix names the sessions root.
 * @param segments - suffix segments.
 * @returns true for `sessions`.
 */
export function isSessionsRoot(segments: readonly string[]): boolean {
  return segments.length === 1 && segments[0] === 'sessions'
}

/**
 * Logical project folder name when the suffix is below `sessions/<project>`.
 * @param segments - suffix segments.
 * @returns the project folder name, or undefined.
 */
export function sessionsProjectName(segments: readonly string[]): string | undefined {
  return segments.length >= 2 && segments[0] === 'sessions' ? segments[1] : undefined
}

/**
 * Map a home-relative suffix to its physical suffix, replacing the project
 * folder name below `sessions/` with its keyed name.
 * @param suffix - logical home-relative suffix.
 * @param nameKey - 32-byte name key.
 * @param caseInsensitive - whether the filesystem folds case.
 * @returns physical home-relative suffix.
 */
export function mapSuffix(suffix: string, nameKey: Buffer, caseInsensitive: boolean): string {
  const segments = suffixSegments(suffix)
  const project = segments[1]
  if (segments.length >= 2 && segments[0] === 'sessions' && project !== undefined) {
    segments[1] = keyedName(nameKey, project, caseInsensitive)
    return segments.join(sep)
  }
  return suffix
}

/**
 * Read the logical name stored in a mapped project directory.
 * @param physicalDir - physical project directory.
 * @param dataKey - 32-byte data key.
 * @returns the logical name, or undefined when the metadata file is absent or unreadable.
 */
export function readLogicalName(physicalDir: string, dataKey: Buffer): string | undefined {
  try {
    return readFileData(join(physicalDir, NAME_FILE), dataKey).toString('utf8')
  } catch {
    return undefined
  }
}

/**
 * Ensure a mapped project directory carries its encrypted logical name.
 * @param physicalDir - physical project directory.
 * @param dataKey - 32-byte data key.
 * @param logicalName - logical project folder name.
 */
export function ensureLogicalName(physicalDir: string, dataKey: Buffer, logicalName: string): void {
  const existing = readLogicalName(physicalDir, dataKey)
  if (existing === logicalName) return
  writeFileData(join(physicalDir, NAME_FILE), dataKey, Buffer.from(logicalName, 'utf8'), 0o600, false, false)
}

/**
 * Remove the encrypted logical-name metadata file from a directory.
 * @param physicalDir - physical directory.
 */
export function removeLogicalName(physicalDir: string): void {
  const path = join(physicalDir, NAME_FILE)
  try {
    origFs.rmSync(path, { force: true })
  } catch {
    // Best effort.
  }
  invalidateCache(path)
}
