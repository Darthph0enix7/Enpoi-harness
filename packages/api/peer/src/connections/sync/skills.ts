/**
 * Skills file-tree category support.
 *
 * A skill is one directory (or one flat `.md`) under the receiver's user
 * skills root. The synced value carries every file with a SHA-256 of its raw
 * bytes; text is UTF-8 and anything else is base64 so binaries travel without
 * loss. Writes are atomic: the tree lands in a temporary sibling directory and
 * is renamed over the target only after every file has been written.
 *
 * Shipped profile skills are excluded unless the profile's
 * `.shipped-files.tsv` baseline says at least one of their files differs.
 * `$DSH_HOME/skills` is entirely operator-created and always included.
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
import { join, relative, sep } from 'node:path'
import { hashValue } from './vector.ts'

/** Per-file byte cap before base64 expansion. */
export const SKILL_FILE_MAX_BYTES = 1024 * 1024
/** Whole-tree byte cap. */
export const SKILL_TREE_MAX_BYTES = 4 * 1024 * 1024
/** File-count cap per skill. */
export const SKILL_TREE_MAX_FILES = 200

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
  /** Profile root holding shipped and user-added skills under `skills/`. */
  readonly profileRoot?: string | undefined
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

function safeRelative(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.startsWith('\\')) return false
  const parts = path.split('/')
  return parts.every(part => part !== '' && part !== '.' && part !== '..')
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

/**
 * Read every syncable skill from the configured roots.
 * @param roots - user and profile roots.
 * @returns skill name → value, plus names skipped (too large or shipped).
 */
export function readSkillTrees(roots: SkillRoots): SkillRead {
  const skills = new Map<string, SkillTreeValue>()
  const skipped: string[] = []
  const userRoot = roots.userRoot
  if (userRoot !== undefined && existsSync(userRoot)) {
    for (const entry of readdirSync(userRoot, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = join(userRoot, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        const files = listFiles(full)
        const tree = readTree(entry.name, full, files, false)
        if (tree === undefined) skipped.push(entry.name)
        else skills.set(entry.name, tree)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const name = entry.name.slice(0, -3)
        const tree = readTree(name, userRoot, [entry.name], true)
        if (tree === undefined) skipped.push(name)
        else skills.set(name, tree)
      }
    }
  }
  const profileRoot = roots.profileRoot
  if (profileRoot !== undefined) {
    const skillsRoot = join(profileRoot, 'skills')
    if (existsSync(skillsRoot)) {
      const baseline = shippedBaseline(profileRoot)
      for (const entry of readdirSync(skillsRoot, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || skills.has(entry.name)) continue
        const full = join(skillsRoot, entry.name)
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          const files = listFiles(full)
          if (baseline !== undefined && treeIsShipped(entry.name, full, files, baseline)) continue
          const tree = readTree(entry.name, full, files, false)
          if (tree === undefined) skipped.push(entry.name)
          else skills.set(entry.name, tree)
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          const name = entry.name.slice(0, -3)
          if (baseline !== undefined && treeIsShipped(name, skillsRoot, [entry.name], baseline)) continue
          const tree = readTree(name, skillsRoot, [entry.name], true)
          if (tree === undefined) skipped.push(name)
          else skills.set(name, tree)
        }
      }
    }
  }
  return { skills, skipped }
}

function safeName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/gu, '_') || 'skill'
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
    const target = join(userRoot, `${name}.md`)
    const temp = join(userRoot, `.sync-${name}-${stamp}.md`)
    const file = value.files[0]
    if (file === undefined || !safeRelative(file.path)) throw new Error('invalid flat skill file')
    writeFileSync(temp, decode(file), { mode: 0o600 })
    renameSync(temp, target)
    return
  }
  const target = join(userRoot, name)
  const temp = join(userRoot, `.sync-${name}-${stamp}`)
  mkdirSync(temp, { recursive: true, mode: 0o700 })
  let total = 0
  for (const file of value.files) {
    if (!safeRelative(file.path)) throw new Error(`invalid skill path ${file.path}`)
    const bytes = decode(file)
    total += bytes.byteLength
    if (bytes.byteLength > SKILL_FILE_MAX_BYTES || total > SKILL_TREE_MAX_BYTES) throw new Error('skill tree exceeds the size cap')
    const destination = join(temp, ...file.path.split('/'))
    mkdirSync(join(destination, '..'), { recursive: true, mode: 0o700 })
    writeFileSync(destination, bytes, { mode: 0o600 })
  }
  rmSync(target, { recursive: true, force: true })
  renameSync(temp, target)
}

function decode(file: SkillTreeFile): Buffer {
  return Buffer.from(file.data, file.encoding === 'base64' ? 'base64' : 'utf8')
}

/** Delete one skill tree from the receiver's user skills root. */
export function deleteSkillTree(userRoot: string, name: string): void {
  const safe = safeName(name)
  rmSync(join(userRoot, safe), { recursive: true, force: true })
  rmSync(join(userRoot, `${safe}.md`), { force: true })
}

/** Hash one skill value exactly as the engine hashes any category item. */
export function hashSkillTree(value: SkillTreeValue): string {
  return hashValue(value)
}
