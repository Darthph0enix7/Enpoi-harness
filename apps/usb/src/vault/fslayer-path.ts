/**
 * Shared state and path classification for the vault filesystem layer.
 * @module @deepseek-ai/dsh-usb/vault/fslayer-path
 */

import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { origFs } from './originals.ts'
import { fsError } from './errors.ts'
import { assertVaultOpen, isVaultClosed, setVaultClosed } from './state.ts'
import {
  deriveNameKey,
  ensureLogicalName,
  mapSuffix,
  physicalProjectName,
  readLogicalName,
  removeLogicalName,
  sessionsProjectName,
  suffixSegments,
} from './names.ts'

/** Plain files under `home` that Node's own loader reads without going through `fs`. */
export const PLAIN_FILES: readonly string[] = [
  'profiles/usb/package.json',
]


/** Configuration for one installed vault layer. */
export interface VaultConfig {
  /** 32-byte data key. */
  readonly dataKey: Buffer
  /** Canonical path of `<data>/home`. */
  readonly homeRoot: string
  /** Whether the filesystem folds case. */
  readonly caseInsensitive: boolean
}

/** Per-descriptor encryption state. */
export interface FdState {
  fd: number
  readonly path: string
  readonly logicalPath: string
  readonly flags: string | number
  readonly mode: number
  readonly readable: boolean
  readonly writable: boolean
  readonly append: boolean
  pos: number
  closed: boolean
}

/** Result of classifying one path argument. */
export type Classification =
  | { readonly kind: 'outside'; readonly original: unknown }
  | { readonly kind: 'plain'; readonly physical: string; readonly logical: string; readonly suffix: string }
  | { readonly kind: 'encrypted'; readonly physical: string; readonly logical: string; readonly suffix: string }

let config: VaultConfig | undefined
let nameKey: Buffer | undefined
let installed = false
let fdStates = new Map<number, FdState>()
let handleStates = new WeakMap<object, FdState>()
const dirRealCache = new Map<string, string>()
let lastDir = ''
let lastRealDir = ''
const symlinkCache = new Map<string, { isSymlink: boolean; expiresAt: number }>()
const outsideCache = new Map<string, { classification: Classification; expiresAt: number }>()
const SYMLINK_CACHE_TTL_MS = 100
const SYMLINK_CACHE_MAX = 1024
const watchWrappers = new Map<string, Map<(...args: unknown[]) => void, (...args: unknown[]) => void>>()
const patched: Array<{ target: Record<string, unknown>; key: string; original: unknown }> = []

/** Record a patched property so uninstall can restore it. */
export function patch(target: Record<string, unknown>, key: string, value: unknown): void {
  patched.push({ target, key, original: target[key] })
  target[key] = value
}

/** All recorded patches. */
export function patchedEntries(): typeof patched {
  return patched
}

/** Whether the layer is installed. */
export function isInstalled(): boolean {
  return installed
}

/** Mark the layer installed or not. */
export function setInstalled(value: boolean): void {
  installed = value
}

/** Install the configuration and derive the name key. */
export function setConfig(value: VaultConfig): void {
  config = value
  nameKey = deriveNameKey(value.dataKey)
  setVaultClosed(false)
}

/** Current configuration, or undefined. */
export function currentConfig(): VaultConfig | undefined {
  return config
}

/** Current name key, or undefined. */
export function currentNameKey(): Buffer | undefined {
  return nameKey
}

/** Current descriptor states. */
export function fdStateMap(): Map<number, FdState> {
  return fdStates
}

/** Current handle states. */
export function handleStateMap(): WeakMap<object, FdState> {
  return handleStates
}

/** Replace the handle-state map (used on uninstall). */
export function resetHandleStateMap(): void {
  handleStates = new WeakMap<object, FdState>()
}

/** Replace the descriptor-state map (used on uninstall). */
export function resetFdStateMap(): void {
  fdStates = new Map<number, FdState>()
}

/** Watch listener wrappers. */
export function watchWrapperMap(): typeof watchWrappers {
  return watchWrappers
}

/** Clear the directory realpath cache. */
export function clearDirCache(): void {
  dirRealCache.clear()
  symlinkCache.clear()
  outsideCache.clear()
  lastDir = ''
  lastRealDir = ''
}

/** Require an installed configuration. */
export function requireConfig(): VaultConfig {
  if (config === undefined || nameKey === undefined) throw new Error('vault layer is not installed')
  assertVaultOpen()
  return config
}

function requireNameKey(): Buffer {
  if (nameKey === undefined) throw new Error('vault layer is not installed')
  assertVaultOpen()
  return nameKey
}

/** Whether a home-relative suffix is on the plain-file allowlist. */
export function isPlainSuffix(suffix: string, caseInsensitive: boolean): boolean {
  const normalized = (caseInsensitive ? suffix.toLowerCase() : suffix).split(sep).join('/')
  return PLAIN_FILES.includes(normalized)
}

/** Whether `path` is `root` or below it. */
export function isUnder(path: string, root: string, caseInsensitive: boolean): boolean {
  const p = caseInsensitive ? path.toLowerCase() : path
  const r = caseInsensitive ? root.toLowerCase() : root
  if (p === r) return true
  const prefix = r.endsWith(sep) ? r : r + sep
  return p.startsWith(prefix)
}

/** Convert a path argument to a string, or undefined for non-file URLs/other values. */
export function toPathString(arg: unknown): string | undefined {
  if (typeof arg === 'string') return arg
  if (Buffer.isBuffer(arg)) return arg.toString('utf8')
  if (arg instanceof URL) {
    if (arg.protocol !== 'file:') return undefined
    try {
      return fileURLToPath(arg)
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Drop the Windows `\\\\?\\` spelling, which names the same file but compares as another path.
 * @param path - path as passed to `fs`.
 * @param windows - whether Windows path rules apply.
 * @returns the ordinary spelling.
 */
export function stripNamespace(path: string, windows = process.platform === 'win32'): string {
  if (!windows) return path
  if (/^\\\\\?\\UNC\\/i.test(path)) return `\\\\${path.slice(8)}`
  return /^\\\\\?\\[a-z]:/i.test(path) ? path.slice(4) : path
}

/**
 * Whether a path names a Windows pipe. A pipe is never inside the encrypted
 * folder, and even a stat opens it: that uses up its single connection, so the
 * terminal that owns the pipe then fails with EBUSY.
 */
export function isWindowsPipe(path: string, windows = process.platform === 'win32'): boolean {
  return windows && /^[\\/]{2}[.?][\\/]pipe(?![\s\S]*[\\/]\.\.(?:[\\/]|$))[\\/]/i.test(path)
}

function resolveRealDir(dir: string): string {
  if (dir === lastDir) return lastRealDir
  const cached = dirRealCache.get(dir)
  if (cached !== undefined) {
    lastDir = dir
    lastRealDir = cached
    return cached
  }
  try {
    const real = origFs.realpathSync(dir)
    dirRealCache.set(dir, real)
    lastDir = dir
    lastRealDir = real
    return real
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      const parent = dirname(dir)
      if (parent === dir) return dir
      const real = join(resolveRealDir(parent), basename(dir))
      dirRealCache.set(dir, real)
      lastDir = dir
      lastRealDir = real
      return real
    }
    return dir
  }
}

function resolveReal(abs: string, follow: boolean, cacheable: boolean): string {
  const parent = dirname(abs)
  const base = basename(abs)
  const realParent = resolveRealDir(parent)
  const candidate = base === '' ? realParent : join(realParent, base)
  if (!follow) return candidate
  const now = Date.now()
  if (cacheable) {
    const cached = symlinkCache.get(abs)
    if (cached !== undefined && cached.expiresAt > now) {
      if (!cached.isSymlink) return candidate
      try {
        return origFs.realpathSync(abs)
      } catch {
        return candidate
      }
    }
  }
  try {
    const stats = origFs.lstatSync(abs)
    const isSymlink = stats.isSymbolicLink()
    if (cacheable) {
      if (symlinkCache.size >= SYMLINK_CACHE_MAX) symlinkCache.clear()
      symlinkCache.set(abs, { isSymlink, expiresAt: now + SYMLINK_CACHE_TTL_MS })
    }
    if (!isSymlink) return candidate
    return origFs.realpathSync(abs)
  } catch {
    return candidate
  }
}

/** Classify a path argument as outside, plain, or encrypted. */
export function classify(arg: unknown, follow: boolean): Classification {
  const cfg = currentConfig()
  if (cfg === undefined || nameKey === undefined) throw new Error('vault layer is not installed')
  const str = toPathString(arg)
  if (str === undefined) return { kind: 'outside', original: arg }
  if (isWindowsPipe(str)) return { kind: 'outside', original: arg }
  const abs = resolve(stripNamespace(str))
  const lexicalInside = isUnder(abs, cfg.homeRoot, cfg.caseInsensitive)
  const cacheableOutside = !lexicalInside && typeof arg === 'string' && isAbsolute(arg)
  if (cacheableOutside) {
    const cached = outsideCache.get(abs)
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.classification
  }
  const real = resolveReal(abs, follow, true)
  const realInside = isUnder(real, cfg.homeRoot, cfg.caseInsensitive)
  if (isVaultClosed() && (lexicalInside || realInside)) {
    throw fsError('EIO', `EIO: the encrypted folder is closed: ${abs}`, abs, 'open')
  }
  if (realInside) {
    const suffix = relative(cfg.homeRoot, real)
    const physicalSuffix = mapSuffix(suffix, requireNameKey(), cfg.homeRoot)
    const physical = physicalSuffix === '' ? cfg.homeRoot : join(cfg.homeRoot, physicalSuffix)
    if (isPlainSuffix(suffix, cfg.caseInsensitive)) {
      return { kind: 'plain', physical, logical: abs, suffix }
    }
    return { kind: 'encrypted', physical, logical: abs, suffix }
  }
  if (lexicalInside) {
    if (follow) {
      throw fsError('EIO', `EIO: refusing to follow a symlink out of the encrypted folder: ${abs}`, abs, 'open')
    }
    const suffix = relative(cfg.homeRoot, abs)
    const physicalSuffix = mapSuffix(suffix, requireNameKey(), cfg.homeRoot)
    const physical = physicalSuffix === '' ? cfg.homeRoot : join(cfg.homeRoot, physicalSuffix)
    if (isPlainSuffix(suffix, cfg.caseInsensitive)) {
      return { kind: 'plain', physical, logical: abs, suffix }
    }
    return { kind: 'encrypted', physical, logical: abs, suffix }
  }
  const result: Classification = { kind: 'outside', original: arg }
  if (cacheableOutside) {
    if (outsideCache.size >= SYMLINK_CACHE_MAX) outsideCache.clear()
    outsideCache.set(abs, { classification: result, expiresAt: Date.now() + SYMLINK_CACHE_TTL_MS })
  }
  return result
}

/** Direct child name when the suffix is exactly `sessions/<name>`. */
export function directSessionsChild(suffix: string): string | undefined {
  const segments = suffixSegments(suffix)
  return segments.length === 2 && segments[0] === 'sessions' ? segments[1] : undefined
}

function sessionsProjectPhysical(suffix: string): { physical: string; logical: string } | undefined {
  const cfg = requireConfig()
  const segments = suffixSegments(suffix)
  const project = sessionsProjectName(segments)
  if (project === undefined) return undefined
  const physical = join(cfg.homeRoot, 'sessions', physicalProjectName(requireNameKey(), project, cfg.homeRoot))
  return { physical, logical: project }
}

/** Ensure a mapped project directory carries its encrypted logical name. */
export function ensureSessionsName(suffix: string): void {
  const cfg = requireConfig()
  const project = sessionsProjectPhysical(suffix)
  if (project === undefined) return
  try {
    if (!origFs.statSync(project.physical).isDirectory()) return
  } catch {
    return
  }
  ensureLogicalName(project.physical, cfg.dataKey, project.logical)
}

/** Update `.name` metadata after a rename between encrypted paths. */
export function updateSessionsNameAfterRename(src: Classification, dst: Classification): void {
  if (src.kind !== 'encrypted' || dst.kind !== 'encrypted') return
  const cfg = requireConfig()
  const srcDirect = directSessionsChild(src.suffix)
  const dstDirect = directSessionsChild(dst.suffix)
  if (srcDirect !== undefined && dstDirect !== undefined) {
    ensureLogicalName(dst.physical, cfg.dataKey, dstDirect)
  } else if (srcDirect !== undefined) {
    removeLogicalName(dst.physical)
  } else if (dstDirect !== undefined) {
    ensureLogicalName(dst.physical, cfg.dataKey, dstDirect)
  }
}

/** Map a physical real path back to its logical spelling. */
export function unmapRealPath(realPhysical: string): string {
  const cfg = requireConfig()
  if (!isUnder(realPhysical, cfg.homeRoot, cfg.caseInsensitive)) return realPhysical
  const suffix = relative(cfg.homeRoot, realPhysical)
  const segments = suffixSegments(suffix)
  const project = segments[1]
  if (segments.length >= 2 && segments[0] === 'sessions' && project !== undefined) {
    const projectPhysical = join(cfg.homeRoot, 'sessions', project)
    const logical = readLogicalName(projectPhysical, cfg.dataKey) ?? project
    segments[1] = logical
    return join(cfg.homeRoot, ...segments)
  }
  return realPhysical
}

/** Parsed open flags. */
export interface ParsedFlags {
  readable: boolean
  writable: boolean
  append: boolean
  truncate: boolean
  create: boolean
  exclusive: boolean
  nofollow: boolean
}

/** Parse string or numeric open flags. */
export function parseFlags(flags: string | number | undefined): ParsedFlags {
  const c = origFs.constants
  if (typeof flags === 'number') {
    const access = flags & (c.O_RDONLY | c.O_WRONLY | c.O_RDWR)
    return {
      readable: access === c.O_RDONLY || access === c.O_RDWR,
      writable: access === c.O_WRONLY || access === c.O_RDWR,
      append: (flags & c.O_APPEND) !== 0,
      truncate: (flags & c.O_TRUNC) !== 0,
      create: (flags & c.O_CREAT) !== 0,
      exclusive: (flags & c.O_EXCL) !== 0,
      nofollow: (flags & c.O_NOFOLLOW) !== 0,
    }
  }
  const value = flags ?? 'r'
  const plus = value.includes('+')
  const readable = value.includes('r') || plus
  const writable = value.includes('w') || value.includes('a') || plus
  return {
    readable,
    writable,
    append: value.includes('a'),
    truncate: value.includes('w'),
    create: value.includes('w') || value.includes('a'),
    exclusive: value.includes('x'),
    nofollow: false,
  }
}

/** Build descriptor state from open flags. */
export function makeState(
  fd: number,
  physical: string,
  logical: string,
  flags: string | number,
  mode: number,
  openFlags: string | number = flags,
): FdState {
  const parsed = parseFlags(flags)
  return {
    fd,
    path: physical,
    logicalPath: logical,
    flags: openFlags,
    mode,
    readable: parsed.readable,
    writable: parsed.writable,
    append: parsed.append,
    pos: 0,
    closed: false,
  }
}

/** Override a Stats object's size in place. */
export function overrideSize(stats: object, plainSize: number, bigint: boolean): void {
  if (bigint) {
    ;(stats as { size: bigint }).size = BigInt(plainSize)
  } else {
    ;(stats as { size: number }).size = plainSize
  }
}

/** Build an AbortError. */
export function abortError(): Error {
  const error = new Error('The operation was aborted') as NodeJS.ErrnoException
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  return error
}

/** Convert string or bytes to a Buffer. */
export function toBuffer(data: string | Uint8Array, encoding?: string | null): Buffer {
  return typeof data === 'string' ? Buffer.from(data, (encoding ?? 'utf8') as BufferEncoding) : Buffer.from(data)
}
