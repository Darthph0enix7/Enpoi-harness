/**
 * Active-version pointer: `harness/active.json` is authoritative.
 * A `harness/current` symlink/junction is a best-effort compatibility view for
 * legacy Unix installs and tools; it is never required as truth. Windows
 * junctions are attempted opportunistically and never fatal.
 */
import fs from 'node:fs'
import path from 'node:path'
import { mkdirp, readJson, rmWithRetry, writeJsonAtomic, renameWithRetry } from './adapters/fs.mjs'
import { normalizePlatform } from './adapters/env.mjs'

export const ACTIVE_POINTER_FILE = 'active.json'
export const CURRENT_LINK_NAME = 'current'

export function activePointerPath(prefix) {
  return path.join(prefix, 'harness', ACTIVE_POINTER_FILE)
}

export function currentLinkPath(prefix) {
  return path.join(prefix, 'harness', CURRENT_LINK_NAME)
}

/** Validate a tree directory name (no traversal, no separators, no dot dirs). */
export function validateTreeName(name) {
  return typeof name === 'string' && name !== '' && name !== '.' && name !== '..'
    && !name.startsWith('.') && !name.includes('/') && !name.includes('\\')
}

export function readActivePointer(prefix, options = {}) {
  const parsed = readJson(activePointerPath(prefix), options)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const dir = typeof parsed.dir === 'string' ? parsed.dir : typeof parsed.treeDirName === 'string' ? parsed.treeDirName : undefined
  const version = typeof parsed.version === 'string' ? parsed.version : dir
  if (version === undefined || !validateTreeName(version)) return undefined
  return {
    version,
    dir: dir !== undefined && validateTreeName(dir) ? dir : version,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
    previous: parsed.previous && typeof parsed.previous === 'object' ? parsed.previous : undefined,
  }
}

/** Read the legacy `harness/current` symlink/junction target's directory name. */
export function readCurrentLinkTarget(prefix, options = {}) {
  const fsImpl = options.fs ?? fs
  const link = currentLinkPath(prefix)
  try {
    const target = fsImpl.readlinkSync(link)
    const name = path.basename(String(target).replace(/[\\/]+$/, ''))
    return validateTreeName(name) ? name : undefined
  } catch {
    try {
      // A realpath on a junction/symlink gives the canonical target directory.
      const real = fsImpl.realpathSync(link)
      const name = path.basename(real)
      return validateTreeName(name) ? name : undefined
    } catch {
      return undefined
    }
  }
}

/**
 * Resolve the active tree from active.json first, then the legacy current link.
 * @returns {{version: string, dir: string, treePath: string, source: 'active.json'|'current'}|undefined}
 */
export function resolveActiveTree(prefix, options = {}) {
  const pointer = readActivePointer(prefix, options)
  if (pointer !== undefined) {
    return {
      version: pointer.version,
      dir: pointer.dir,
      treePath: path.join(prefix, 'harness', pointer.dir),
      source: 'active.json',
    }
  }
  const legacy = readCurrentLinkTarget(prefix, options)
  if (legacy !== undefined) {
    return { version: legacy, dir: legacy, treePath: path.join(prefix, 'harness', legacy), source: 'current' }
  }
  return undefined
}

/** Write the authoritative active.json atomically. */
export function writeActivePointer(prefix, fields, options = {}) {
  const dir = fields.dir ?? fields.version
  if (!validateTreeName(fields.version) || !validateTreeName(dir)) {
    throw new Error(`invalid active pointer tree name: ${JSON.stringify(fields.version)}`)
  }
  const payload = {
    schema: 1,
    version: fields.version,
    dir,
    updatedAt: new Date(options.now ?? Date.now()).toISOString(),
    ...(fields.previous === undefined ? {} : { previous: fields.previous }),
  }
  writeJsonAtomic(activePointerPath(prefix), payload, options)
  return payload
}

/**
 * Best-effort compatibility link `harness/current` -> `<dir>`.
 * POSIX: relative symlink swapped via temp symlink + rename (retried).
 * Windows: NTFS junction (no admin/Developer Mode needed); a failure is
 * returned but never fatal.
 */
export function updateCompatLink(prefix, dir, options = {}) {
  const platform = normalizePlatform(options.platform ?? process.platform)
  const fsImpl = options.fs ?? fs
  const link = options.linkPath ?? currentLinkPath(prefix)
  const harnessDir = path.dirname(link)
  mkdirp(harnessDir, { fs: fsImpl })
  const temporary = `${link}.tmp-${options.pid ?? process.pid}`
  try { fsImpl.rmSync(temporary, { force: true }) } catch { /* absent */ }
  try {
    if (platform === 'win32') {
      const absolute = path.resolve(harnessDir, dir)
      try {
        fsImpl.symlinkSync(absolute, temporary, 'junction')
      } catch (error) {
        // A directory link type mismatch on some Node versions: try plain dir.
        if (typeof fsImpl.symlinkSync === 'function') fsImpl.symlinkSync(absolute, temporary, 'dir')
        else throw error
      }
      try {
        fsImpl.renameSync(temporary, link)
      } catch {
        // Windows refuses rename over an existing junction: swap non-atomically.
        try { fsImpl.rmSync(link, { force: true, recursive: true }) } catch { /* best effort */ }
        fsImpl.renameSync(temporary, link)
      }
    } else {
      fsImpl.symlinkSync(dir, temporary, 'dir')
      renameWithRetry(temporary, link, { fs: fsImpl, ...options })
    }
    return { updated: true, path: link }
  } catch (error) {
    try { fsImpl.rmSync(temporary, { force: true }) } catch { /* best effort */ }
    if (options.required === true) throw error
    return { updated: false, path: link, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Atomically repoint the active version: active.json first (authoritative),
 * then the compatibility link (never fatal).
 */
export function switchActive(prefix, fields, options = {}) {
  const previous = options.previousVersion !== undefined
    ? options.previousVersion
    : resolveActiveTree(prefix, options)?.version
  const pointer = writeActivePointer(prefix, {
    version: fields.version,
    dir: fields.dir ?? fields.version,
    previous: previous === undefined ? undefined : { version: previous, dir: fields.previousDir ?? previous },
  }, options)
  const link = options.skipCompatLink === true
    ? { updated: false, skipped: true, path: currentLinkPath(prefix) }
    : updateCompatLink(prefix, pointer.dir, options)
  return { pointer, link }
}

/** Migrate a legacy current-only install by writing active.json from it. */
export function migrateLegacyPointer(prefix, options = {}) {
  if (readActivePointer(prefix, options) !== undefined) return readActivePointer(prefix, options)
  const legacy = readCurrentLinkTarget(prefix, options)
  if (legacy === undefined) return undefined
  return writeActivePointer(prefix, { version: legacy, dir: legacy }, options)
}

export { rmWithRetry }
