/**
 * Skills file-tree category support.
 *
 * A skill is one directory (or one flat `.md`) under an operator-owned skills
 * root. The synced value carries every file with a SHA-256 of its raw bytes;
 * text is UTF-8 and anything else is base64 so binaries travel without loss.
 * Writes are atomic: the tree lands in a temporary sibling directory and is
 * renamed over the target only after every file has been written.
 *
 * One discovery helper serves both the Skills page and selective sync so the
 * two never disagree about what exists:
 *
 * - `$DSH_HOME/skills` and `~/.agents/skills` are operator-owned: editable,
 *   deletable, and synced;
 * - a profile skill is shipped with the install: deactivatable, not deletable,
 *   and synced only once its files differ from `.shipped-files.tsv`;
 * - a bundled/plugin skill is read-only and never synced.
 *
 * `deleteSkillTree` resolves the real owning root across all of them and
 * refuses a non-owned tree so a deletion can never destroy a shipped default.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/sync/skills
 */

import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { hashValue } from './vector.ts'

/** Per-file byte cap before base64 expansion. */
export const SKILL_FILE_MAX_BYTES = 1024 * 1024
/** Whole-tree byte cap. */
export const SKILL_TREE_MAX_BYTES = 4 * 1024 * 1024
/** File-count cap per skill. */
export const SKILL_TREE_MAX_FILES = 200

/** Where a discovered skill lives, and what may be done to it. */
export type SkillSourceKind = 'user-dsh' | 'user-agents' | 'profile' | 'creator' | 'bundled'

/** One file inside a skill tree. */
export interface SkillTreeFile {
  /** POSIX relative path inside the tree (never absolute, never `..`). */
  readonly path: string
  readonly encoding: 'utf8' | 'base64'
  readonly data: string
  readonly hash: string
  readonly size: number
}

/** One skill's complete content. */
export interface SkillTreeValue {
  /** Skill name / directory entry name. */
  readonly name: string
  /** A flat `.md` skill lives at `<root>/<name>.md` instead of `<root>/<name>/`. */
  readonly flat: boolean
  readonly files: readonly SkillTreeFile[]
}

/** Where to read skills from. */
export interface SkillRoots {
  /** `$DSH_HOME/skills` — all operator-created skills. */
  readonly userRoot?: string
  /** `~/.agents/skills` — operator-created agent skills. */
  readonly agentsRoot?: string
  /** Profile root holding shipped and user-added skills under `skills/`. */
  readonly profileRoot?: string | undefined
}

/** One discovered skill and its ownership classification. */
export interface SkillLocation {
  readonly name: string
  readonly kind: SkillSourceKind
  /** Absolute directory (`<root>/<name>`) or flat file (`<root>/<name>.md`). */
  readonly targetPath: string
  readonly flat: boolean
  /** Whether the sync engine considers this skill. */
  readonly syncable: boolean
  /** Whether the Skills page may delete it. */
  readonly deletable: boolean
  /** Why it is not deletable/syncable, for the UI. */
  readonly reason?: string
}

/** One read result and the reason a tree was skipped. */
export interface SkillRead {
  readonly skills: Map<string, SkillTreeValue>
  readonly skipped: readonly string[]
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function isBinary(data: Buffer): boolean {
  return data.includes(0)
}

const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu
const WINDOWS_INVALID_SEGMENT = /[<>:"|?*\u0000-\u001f]/u

/** Whether one path segment is portable to Windows (reserved names, ADS, trailing dot/space). */
export function isPortableWindowsName(segment: string): boolean {
  if (segment === '' || segment === '.' || segment === '..') return false
  if (segment.includes('/') || segment.includes('\\')) return false
  if (WINDOWS_INVALID_SEGMENT.test(segment)) return false
  if (/[. ]$/u.test(segment)) return false
  return !WINDOWS_RESERVED_NAME.test(segment)
}

function safeRelative(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.startsWith('\\')) return false
  const parts = path.split('/')
  return parts.every(part => isPortableWindowsName(part))
}

function listFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) walk(full)
      else if (stat.isFile()) out.push(relative(root, full).split(sep).join('/'))
    }
  }
  walk(root)
  return out.sort()
}

function readTree(name: string, root: string, files: readonly string[], flat: boolean): SkillTreeValue | undefined {
  const out: SkillTreeFile[] = []
  let total = 0
  for (const path of files) {
    if (!safeRelative(path)) return undefined
    const bytes = readFileSync(join(root, path))
    if (bytes.byteLength > SKILL_FILE_MAX_BYTES) return undefined
    total += bytes.byteLength
    if (total > SKILL_TREE_MAX_BYTES || out.length >= SKILL_TREE_MAX_FILES) return undefined
    const binary = isBinary(bytes)
    out.push({
      path,
      encoding: binary ? 'base64' : 'utf8',
      data: bytes.toString(binary ? 'base64' : 'utf8'),
      hash: sha256(bytes),
      size: bytes.byteLength,
    })
  }
  return { name, flat, files: out }
}

function shippedBaseline(profileRoot: string): Map<string, string> | undefined {
  const path = join(profileRoot, '.shipped-files.tsv')
  if (!existsSync(path)) return undefined
  const map = new Map<string, string>()
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const [hash, rel] = line.split('\t')
    if (hash !== undefined && rel !== undefined && hash !== '' && rel !== '') map.set(rel, hash)
  }
  return map
}

function treeIsShipped(name: string, root: string, files: readonly string[], baseline: Map<string, string>): boolean {
  let seen = 0
  for (const path of files) {
    const rel = `skills/${name}/${path}`
    const recorded = baseline.get(rel)
    if (recorded === undefined) return false
    seen += 1
    if (recorded !== sha256(readFileSync(join(root, path)))) return false
  }
  return seen > 0
}

interface RawLocation {
  readonly name: string
  readonly kind: SkillSourceKind
  readonly root: string
  readonly entry: string
  readonly flat: boolean
  readonly syncable: boolean
  readonly deletable: boolean
  readonly reason?: string
}

function scanRoot(root: string, kind: SkillSourceKind, opts: {
  syncable: boolean
  deletable: boolean
  reason?: string
  profileBaseline?: Map<string, string>
}): RawLocation[] {
  if (!existsSync(root)) return []
  const out: RawLocation[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      if (opts.profileBaseline !== undefined) {
        const files = listFiles(join(root, entry.name))
        if (treeIsShipped(entry.name, join(root, entry.name), files, opts.profileBaseline)) continue
      }
      out.push({
        name: entry.name, kind, root, entry: entry.name, flat: false,
        syncable: opts.syncable, deletable: opts.deletable,
        ...opts.reason === undefined ? {} : { reason: opts.reason },
      })
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      const name = entry.name.slice(0, -3)
      if (name === '') continue
      if (opts.profileBaseline !== undefined && treeIsShipped(name, root, [entry.name], opts.profileBaseline)) continue
      out.push({
        name, kind, root, entry: entry.name, flat: true,
        syncable: opts.syncable, deletable: opts.deletable,
        ...opts.reason === undefined ? {} : { reason: opts.reason },
      })
    }
  }
  return out
}

/**
 * Discover every skill and classify its ownership, de-duplicated by name with
 * operator-owned roots winning over a shipped copy of the same name.
 * @param roots - user, agents, and profile roots.
 * @returns discovered locations in precedence order.
 */
export function discoverSkillLocations(roots: SkillRoots): SkillLocation[] {
  const raw = [
    ...(roots.userRoot === undefined ? [] : scanRoot(roots.userRoot, 'user-dsh', { syncable: true, deletable: true })),
    ...(roots.agentsRoot === undefined ? [] : scanRoot(roots.agentsRoot, 'user-agents', { syncable: true, deletable: true })),
    ...(roots.profileRoot === undefined ? [] : (() => {
      const baseline = shippedBaseline(roots.profileRoot)
      return scanRoot(join(roots.profileRoot, 'skills'), 'profile', {
        syncable: true, deletable: false,
        reason: 'shipped with the profile; deactivate instead of deleting',
        ...baseline === undefined ? {} : { profileBaseline: baseline },
      })
    })()),
  ]
  const seen = new Set<string>()
  const out: SkillLocation[] = []
  for (const location of raw) {
    if (seen.has(location.name)) continue
    seen.add(location.name)
    out.push({
      name: location.name,
      kind: location.kind,
      targetPath: join(location.root, location.entry),
      flat: location.flat,
      syncable: location.syncable,
      deletable: location.deletable,
      ...location.reason === undefined ? {} : { reason: location.reason },
    })
  }
  return out
}

/**
 * Read every syncable skill from the configured roots.
 *
 * Shipped profile trees are excluded (they arrive with the install), while an
 * edited profile tree is included; operator-owned roots are always included.
 * @param roots - user, agents, and profile roots.
 * @returns skill name → value, plus names skipped (too large or unreadable).
 */
export function readSkillTrees(roots: SkillRoots): SkillRead {
  const skills = new Map<string, SkillTreeValue>()
  const skipped: string[] = []
  for (const location of discoverSkillLocations(roots)) {
    if (!location.syncable) continue
    if (skills.has(location.name)) continue
    const root = location.flat ? dirname(location.targetPath) : location.targetPath
    const files = location.flat ? [basename(location.targetPath)] : listFiles(location.targetPath)
    const tree = readTree(location.name, root, files, location.flat)
    if (tree === undefined) skipped.push(location.name)
    else skills.set(location.name, tree)
  }
  return { skills, skipped }
}

function safeName(name: string): string {
  let safe = name.replace(/[^A-Za-z0-9._-]/gu, '_').replace(/[. ]+$/gu, '')
  if (safe === '' || safe === '.' || safe === '..') safe = 'skill'
  if (WINDOWS_RESERVED_NAME.test(safe)) safe = `_${safe}`
  return safe
}

/** Refuse a case-insensitive collision with a different-cased sibling already in `root`. */
function assertPortableTarget(userRoot: string, targetBase: string): void {
  let entries: string[]
  try {
    entries = readdirSync(userRoot)
  } catch {
    return
  }
  const folded = targetBase.toLowerCase()
  const collision = entries.find(entry => entry !== targetBase && entry.toLowerCase() === folded)
  if (collision !== undefined) {
    throw new Error(`skill name "${targetBase}" collides case-insensitively with existing "${collision}"`)
  }
}

/**
 * Write one skill tree into the receiver's user skills root atomically.
 * @param userRoot - `$DSH_HOME/skills`.
 * @param value - the incoming tree.
 */
export function writeSkillTree(userRoot: string, value: SkillTreeValue): void {
  if (typeof value.name !== 'string' || value.name === '') throw new Error('skill tree has no name')
  if (!Array.isArray(value.files) || value.files.length === 0) throw new Error('skill tree has no files')
  mkdirSync(userRoot, { recursive: true, mode: 0o700 })
  const name = safeName(value.name)
  const stamp = `${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`
  if (value.flat === true) {
    const targetBase = `${name}.md`
    assertPortableTarget(userRoot, targetBase)
    const target = join(userRoot, targetBase)
    const temp = join(userRoot, `.sync-${name}-${stamp}.md`)
    const file = value.files[0]
    if (file === undefined || !safeRelative(file.path)) throw new Error('invalid flat skill file')
    writeFileSync(temp, decode(file), { mode: 0o600 })
    renameSync(temp, target)
    return
  }
  assertPortableTarget(userRoot, name)
  const validated: { parts: string[]; bytes: Buffer }[] = []
  const filesSeen = new Set<string>()
  const dirsSeen = new Set<string>()
  let total = 0
  for (const file of value.files) {
    if (!safeRelative(file.path)) throw new Error(`invalid skill path ${file.path}`)
    const parts = file.path.split('/')
    const folded = file.path.toLowerCase()
    if (filesSeen.has(folded) || dirsSeen.has(folded)) {
      throw new Error(`skill path "${file.path}" collides case-insensitively inside the tree`)
    }
    for (let index = 1; index < parts.length; index += 1) {
      const prefix = parts.slice(0, index).join('/').toLowerCase()
      if (filesSeen.has(prefix)) throw new Error(`skill path "${file.path}" collides with a file used as a directory`)
      dirsSeen.add(prefix)
    }
    filesSeen.add(folded)
    const bytes = decode(file)
    total += bytes.byteLength
    if (bytes.byteLength > SKILL_FILE_MAX_BYTES || total > SKILL_TREE_MAX_BYTES) throw new Error('skill tree exceeds the size cap')
    validated.push({ parts, bytes })
  }
  const target = join(userRoot, name)
  const temp = join(userRoot, `.sync-${name}-${stamp}`)
  mkdirSync(temp, { recursive: true, mode: 0o700 })
  for (const { parts, bytes } of validated) {
    const destination = join(temp, ...parts)
    mkdirSync(join(destination, '..'), { recursive: true, mode: 0o700 })
    writeFileSync(destination, bytes, { mode: 0o600 })
  }
  rmSync(target, { recursive: true, force: true })
  renameSync(temp, target)
}

function decode(file: SkillTreeFile): Buffer {
  return Buffer.from(file.data, file.encoding === 'base64' ? 'base64' : 'utf8')
}

/** Result of attempting to delete a skill across its owning roots. */
export interface SkillDeleteResult {
  readonly deleted: boolean
  /** Why the tree was kept (non-owned or missing). */
  readonly reason?: 'not-owned' | 'missing'
}

/**
 * Delete one skill from whichever operator-owned root owns it. A profile or
 * bundled copy is never deleted; the caller keeps+pins it and tells the
 * operator why.
 * @param roots - user, agents, and profile roots (a bare string is the legacy user root).
 * @param name - skill name.
 * @returns whether a tree was removed and, when not, why.
 */
export function deleteSkillTree(roots: SkillRoots | string, name: string): SkillDeleteResult {
  if (typeof roots === 'string') {
    const safe = safeName(name)
    rmSync(join(roots, safe), { recursive: true, force: true })
    rmSync(join(roots, `${safe}.md`), { force: true })
    return { deleted: true }
  }
  const safe = safeName(name)
  const locations = discoverSkillLocations(roots).filter(location => location.name === name)
  const owned = locations.filter(location => location.kind === 'user-dsh' || location.kind === 'user-agents')
  if (owned.length === 0) {
    if (locations.length > 0) return { deleted: false, reason: 'not-owned' }
    // Not discovered (e.g. already removed): remove any stale copy in the
    // writable roots so a resurrection cannot happen.
    for (const root of [roots.userRoot, roots.agentsRoot]) {
      if (root === undefined) continue
      rmSync(join(root, safe), { recursive: true, force: true })
      rmSync(join(root, `${safe}.md`), { force: true })
    }
    return { deleted: true }
  }
  for (const location of owned) {
    if (location.flat) rmSync(location.targetPath, { force: true })
    else rmSync(location.targetPath, { recursive: true, force: true })
  }
  return { deleted: true }
}

/** Hash one skill value exactly as the engine hashes any category item. */
export function hashSkillTree(value: SkillTreeValue): string {
  return hashValue(value)
}
