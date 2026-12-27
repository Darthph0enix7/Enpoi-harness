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

import { createHmac, hkdfSync, randomBytes } from 'node:crypto'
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
export function keyedName(nameKey: Buffer, logicalName: string): string {
  return createHmac('sha256', nameKey).update(logicalName.toLowerCase(), 'utf8').digest('hex')
}

/**
 * Physical project folder name: a raw 64-hex name that already exists is used
 * as-is so a damaged `.name` file still leaves the folder reachable.
 * @param nameKey - 32-byte name key.
 * @param project - logical project folder name.
 * @param homeRoot - canonical home root.
 * @returns the physical folder name.
 */
export function physicalProjectName(nameKey: Buffer, project: string, homeRoot: string): string {
  const raw = project.toLowerCase()
  if (/^[0-9a-f]{64}$/.test(raw)) {
    try {
      if (origFs.statSync(join(homeRoot, 'sessions', raw)).isDirectory()) return raw
    } catch {
      // Fall through to the keyed name.
    }
  }
  return keyedName(nameKey, project)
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
export function mapSuffix(suffix: string, nameKey: Buffer, homeRoot?: string): string {
  const segments = suffixSegments(suffix)
  const project = segments[1]
  if (segments.length >= 2 && segments[0] === 'sessions' && project !== undefined) {
    segments[1] = homeRoot === undefined ? keyedName(nameKey, project) : physicalProjectName(nameKey, project, homeRoot)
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
    const name = readFileData(join(physicalDir, NAME_FILE), dataKey).toString('utf8')
    return name.length === 0 ? undefined : name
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
function syncDirectory(dir: string): void {
  let fd: number | undefined
  try {
    fd = origFs.openSync(dir, 'r')
    origFs.fsyncSync(fd)
  } catch {
    // Best effort; unsupported on Windows and some removable filesystems.
  } finally {
    if (fd !== undefined) {
      try { origFs.closeSync(fd) } catch { /* ignore */ }
    }
  }
}

export function ensureLogicalName(physicalDir: string, dataKey: Buffer, logicalName: string): void {
  if (logicalName.length === 0) return
  const existing = readLogicalName(physicalDir, dataKey)
  if (existing === logicalName) return
  const target = join(physicalDir, NAME_FILE)
  const temp = join(physicalDir, `.name.${randomBytes(6).toString('hex')}.tmp`)
  try {
    writeFileData(temp, dataKey, Buffer.from(logicalName, 'utf8'), 0o600, true, true)
    origFs.renameSync(temp, target)
    syncDirectory(physicalDir)
  } catch (error) {
    try { origFs.rmSync(temp, { force: true }) } catch { /* ignore */ }
    throw error
  } finally {
    invalidateCache(temp)
    invalidateCache(target)
  }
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
