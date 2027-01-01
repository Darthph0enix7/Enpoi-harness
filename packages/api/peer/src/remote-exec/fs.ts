/**
 * Filesystem primitives for `peer.exec.fs*`.
 *
 * Every entry point takes an already-containment-checked absolute path from
 * the service; these helpers never widen access themselves. Reads are
 * binary-safe (base64 mode), writes are atomic-enough single calls, and
 * glob/grep bound both the number of returned rows and the traversal.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/fs
 */

import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { constants } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { access, chmod, open, lstat, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { isWithinAny } from './policy.ts'
import type {
  PeerFsEntry, PeerFsGlobValue, PeerFsGrepMatch, PeerFsGrepValue, PeerFsListValue,
  PeerFsReadValue, PeerFsStatValue, PeerFsWriteValue,
} from './types.ts'

/** Default bytes returned by one read (128 KiB); the service clamps higher. */
export const DEFAULT_READ_BYTES = 131_072
/** Hard read ceiling (8 MiB). */
export const HARD_READ_BYTES = 8 * 1_048_576

/**
 * Read a byte range from a file.
 * @param path - absolute path.
 * @param options - offset, limit, and encoding.
 * @returns content plus the facts a caller needs to page the rest.
 */
export async function fsRead(
  path: string,
  options: { readonly offset?: number; readonly limit?: number; readonly encoding?: 'utf8' | 'base64'; readonly maxBytes?: number },
): Promise<PeerFsReadValue> {
  const encoding = options.encoding === 'base64' ? 'base64' : 'utf8'
  const offset = Number.isSafeInteger(options.offset) && (options.offset ?? 0) >= 0 ? (options.offset ?? 0) : 0
  const hardMax = Math.min(HARD_READ_BYTES, Math.max(1, options.maxBytes ?? HARD_READ_BYTES))
  const requested = Number.isSafeInteger(options.limit) && (options.limit ?? 0) > 0 ? (options.limit ?? 0) : DEFAULT_READ_BYTES
  const limit = Math.min(requested, hardMax)
  const info = await stat(path)
  if (!info.isFile()) throw new Error(`${path} is not a regular file`)
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(Math.max(0, Math.min(limit, Math.max(0, info.size - offset))))
    const { bytesRead } = buffer.length === 0
      ? { bytesRead: 0 }
      : await handle.read(buffer, 0, buffer.length, offset)
    const slice = buffer.subarray(0, bytesRead)
    return {
      path,
      size: info.size,
      offset,
      bytesRead,
      truncated: offset + bytesRead < info.size,
      encoding,
      content: encoding === 'base64' ? slice.toString('base64') : slice.toString('utf8'),
    }
  } finally {
    await handle.close()
  }
}

/** Raised when a write's expected-content precondition no longer holds. */
export class FsPreconditionError extends Error {
  readonly code = 'precondition-failed'
  constructor(message: string) {
    super(message)
    this.name = 'FsPreconditionError'
  }
}

/** SHA-256 hex of a file's current bytes, or undefined when the file is missing. */
export async function fileSha256(path: string): Promise<string | undefined> {
  try {
    const bytes = await readFile(path)
    return createHash('sha256').update(bytes).digest('hex')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Throw {@link FsPreconditionError} when the file's current content differs from expectedSha256. */
export async function assertExpectedSha256(path: string, expectedSha256: string): Promise<void> {
  const actual = await fileSha256(path)
  if (actual === undefined) throw new FsPreconditionError(`precondition failed: ${path} no longer exists`)
  if (actual !== expectedSha256.toLowerCase()) throw new FsPreconditionError(`precondition failed: ${path} changed since it was read`)
}

/** Rename with a short retry on Windows, where an open handle can refuse the replace. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  const attempts = process.platform === 'win32' ? 6 : 1
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt + 1 >= attempts || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error
      await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)))
    }
  }
}

/** Errors that mean a temp file cannot be used here, so an in-place write is tried. */
const TEMP_FALLBACK_CODES = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOTSUP', 'EOPNOTSUPP', 'EOWNERMISMATCH'])

/**
 * Write text or base64 bytes to a file inside a workspace root.
 *
 * The write is atomic when possible: the bytes go to a temporary file in the
 * same folder, the temp file is chmodded to the exact mode, and it is renamed
 * over the target. An existing file keeps its mode; a symlink is never
 * replaced. When the file has hard links, the temp file's real owner/group
 * differs from the existing file (for example in a setgid folder), or the temp
 * file cannot be created, the write falls back to an in-place write with the
 * same precondition check and reports `atomic: false`. When `expectedSha256`
 * is given, the current content is checked immediately before the write or
 * rename and a mismatch raises {@link FsPreconditionError}.
 * @param path - absolute path.
 * @param options - content, mode, parent creation, and optional content precondition.
 * @returns the write facts, including the real mode and whether the write was atomic.
 */
export async function fsWrite(
  path: string,
  options: {
    readonly content?: string
    readonly base64?: string
    readonly mode?: number
    readonly createParents?: boolean
    readonly expectedSha256?: string
  },
): Promise<PeerFsWriteValue> {
  const hasText = typeof options.content === 'string'
  const hasBase64 = typeof options.base64 === 'string'
  if (hasText === hasBase64) throw new Error('exactly one of content or base64 is required')
  const data = hasBase64
    ? Buffer.from(options.base64 as string, 'base64')
    : Buffer.from(options.content as string, 'utf8')
  const expected = typeof options.expectedSha256 === 'string' && options.expectedSha256 !== ''
    ? options.expectedSha256.toLowerCase()
    : undefined
  if (expected !== undefined && !/^[0-9a-f]{64}$/u.test(expected)) {
    throw new Error('expectedSha256 must be a 64-character hex SHA-256')
  }
  let existing
  try {
    existing = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (existing?.isSymbolicLink() === true) throw new Error(`refusing to replace symlink ${path}`)
  if (existing !== undefined && !existing.isFile()) throw new Error(`${path} is not a regular file`)
  if (existing !== undefined) {
    // Keep the old refusal for read-only files: a rename only needs folder
    // permission, so check write access to the file itself first. On Windows
    // this checks the read-only attribute.
    await access(path, constants.W_OK)
  }
  const created = existing === undefined
  if (created && options.createParents === true) {
    const { mkdir } = await import('node:fs/promises')
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  }
  const desiredMode = existing === undefined
    ? (Number.isInteger(options.mode) && (options.mode ?? 0) >= 0 ? options.mode as number : 0o644)
    : existing.mode & 0o7777
  if (expected !== undefined) await assertExpectedSha256(path, expected)
  const canAtomic = existing === undefined || existing.nlink === 1
  if (canAtomic) {
    const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`)
    try {
      await writeFile(temp, data, { mode: desiredMode, flag: 'wx' })
      if (existing !== undefined) await chmod(temp, desiredMode)
      const tempStat = await stat(temp)
      if (existing !== undefined && (tempStat.uid !== existing.uid || tempStat.gid !== existing.gid)) {
        // A setgid folder (or macOS default) can give the temp file a different
        // group; a rename would change the file's group, so use in-place.
        throw Object.assign(new Error('temp file owner/group differs from the existing file'), { code: 'EOWNERMISMATCH' })
      }
      const actualMode = tempStat.mode & 0o7777
      // Re-check immediately before the rename to narrow the race window.
      if (expected !== undefined) await assertExpectedSha256(path, expected)
      const current = await lstat(path).catch(() => undefined)
      if (current?.isSymbolicLink() === true) throw new Error(`refusing to replace symlink ${path}`)
      await renameWithRetry(temp, path)
      return { path, bytesWritten: data.byteLength, mode: actualMode, created, atomic: true }
    } catch (error) {
      await unlink(temp).catch(() => {})
      const code = (error as NodeJS.ErrnoException).code
      if (error instanceof FsPreconditionError || code === undefined || !TEMP_FALLBACK_CODES.has(code)) throw error
    }
  }
  // In-place fallback: keeps hard links, owner/group, ACLs and extended
  // attributes, but is not atomic.
  if (expected !== undefined) await assertExpectedSha256(path, expected)
  const current = await lstat(path).catch(() => undefined)
  if (current?.isSymbolicLink() === true) throw new Error(`refusing to replace symlink ${path}`)
  await writeFile(path, data, { mode: desiredMode })
  const actualMode = (await stat(path)).mode & 0o7777
  return { path, bytesWritten: data.byteLength, mode: actualMode, created, atomic: false }
}

/**
 * List one directory.
 * @param path - absolute directory path.
 * @param options - limit and hidden filtering.
 * @returns entries plus a truncation flag.
 */
export async function fsList(
  path: string,
  options: { readonly limit?: number; readonly includeHidden?: boolean; readonly excludePaths?: readonly string[] },
): Promise<PeerFsListValue> {
  const limit = Math.min(Math.max(1, options.limit ?? 500), 5_000)
  const includeHidden = options.includeHidden !== false
  const dirents = await readdir(path, { withFileTypes: true })
  const entries: PeerFsEntry[] = []
  let truncated = false
  for (const dirent of dirents) {
    if (!includeHidden && dirent.name.startsWith('.')) continue
    const entryPath = join(path, dirent.name)
    if (options.excludePaths !== undefined && isWithinAny(entryPath, options.excludePaths, true)) continue
    if (entries.length >= limit) { truncated = true; break }
    const type = dirent.isSymbolicLink() ? 'symlink' : dirent.isDirectory() ? 'dir' : dirent.isFile() ? 'file' : 'other'
    let size: number | undefined
    let mtimeMs: number | undefined
    try {
      const info = await lstat(entryPath)
      size = info.size
      mtimeMs = info.mtimeMs
    } catch {
      // Raced deletion; still list the name.
    }
    entries.push({
      name: dirent.name,
      path: entryPath,
      type,
      ...(size === undefined ? {} : { size }),
      ...(mtimeMs === undefined ? {} : { mtimeMs }),
    })
  }
  return { path, entries, truncated }
}

/**
 * Stat one path (no symlink following).
 * @param path - absolute path.
 * @returns existence and metadata.
 */
export async function fsStat(path: string): Promise<PeerFsStatValue> {
  try {
    const info = await lstat(path)
    const type = info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'dir' : info.isFile() ? 'file' : 'other'
    return {
      path, exists: true, type, size: info.size, mode: info.mode,
      mtimeMs: info.mtimeMs, atimeMs: info.atimeMs, ctimeMs: info.ctimeMs,
      isSymlink: info.isSymbolicLink(),
    }
  } catch {
    return {
      path, exists: false, type: 'missing', size: 0, mode: 0,
      mtimeMs: 0, atimeMs: 0, ctimeMs: 0, isSymlink: false,
    }
  }
}

/** Translate a glob (supporting `*`, `**`, `?`) to an anchored RegExp. */
export function globToRegExp(pattern: string): RegExp {
  let out = ''
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i] as string
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // `**/` spans zero or more directories; bare `**` spans anything.
        if (pattern[i + 2] === '/') { out += '(?:[^/]+/)*'; i += 3; continue }
        out += '.*'
        i += 2
        continue
      }
      out += '[^/]*'
      i += 1
      continue
    }
    if (ch === '?') { out += '[^/]'; i += 1; continue }
    out += ch.replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    i += 1
  }
  return new RegExp(`^${out}$`, 'u')
}

const GLOB_MAX_ENTRIES = 20_000
const GLOB_MAX_DEPTH = 24

/** Recursive walk collecting paths relative to `root` that match. */
async function walkGlob(
  root: string,
  matcher: RegExp,
  limit: number,
  excludePaths: readonly string[] = [],
): Promise<{ matches: string[]; truncated: boolean }> {
  const matches: string[] = []
  let scanned = 0
  let truncated = false
  const stack: string[] = [root]
  while (stack.length > 0) {
    const dir = stack.pop() as string
    let dirents
    try {
      dirents = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const dirent of dirents) {
      scanned += 1
      if (scanned > GLOB_MAX_ENTRIES) { truncated = true; break }
      const full = join(dir, dirent.name)
      if (excludePaths.length > 0 && isWithinAny(full, excludePaths, true)) continue
      const rel = relative(root, full).split(sep).join('/')
      const depth = rel.split('/').length
      if (dirent.isDirectory()) {
        if (depth < GLOB_MAX_DEPTH) stack.push(full)
        if (matcher.test(rel) || matcher.test(`${rel}/`)) {
          if (matches.length >= limit) { truncated = true; break }
          matches.push(full)
        }
        continue
      }
      if (matcher.test(rel)) {
        if (matches.length >= limit) { truncated = true; break }
        matches.push(full)
      }
    }
    if (truncated) break
  }
  return { matches, truncated }
}

/**
 * Glob under a directory.
 * @param cwd - resolved directory.
 * @param pattern - glob expression.
 * @param limit - maximum matches.
 */
export async function fsGlob(cwd: string, pattern: string, limit: number, excludePaths: readonly string[] = []): Promise<PeerFsGlobValue> {
  if (typeof pattern !== 'string' || pattern.length === 0) throw new Error('pattern must be a non-empty string')
  const matcher = globToRegExp(pattern)
  const { matches, truncated } = await walkGlob(cwd, matcher, Math.min(Math.max(1, limit), 5_000), excludePaths)
  return { pattern, cwd, matches, truncated }
}

/** Cached ripgrep availability probe. */
let ripgrepAvailable: boolean | undefined

/** Whether `rg` is on PATH. */
export function hasRipgrep(): boolean {
  if (ripgrepAvailable !== undefined) return ripgrepAvailable
  try {
    const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['rg'], { stdio: 'ignore' })
    ripgrepAvailable = probe.status === 0
  } catch {
    ripgrepAvailable = false
  }
  return ripgrepAvailable
}

/** Escape a literal string for use as a RegExp body. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** Try ripgrep first, then a JS walk. Returns the engine actually used. */
export async function fsGrep(
  cwd: string,
  options: {
    readonly pattern: string
    readonly glob?: string
    readonly ignoreCase?: boolean
    readonly fixed?: boolean
    readonly limit: number
    readonly excludePaths?: readonly string[]
    /** Wall-clock bound; a search that reaches it returns what it found, marked truncated. */
    readonly timeoutMs?: number
  },
): Promise<PeerFsGrepValue> {
  const timeoutMs = options.timeoutMs ?? GREP_TIMEOUT_MS
  if (typeof options.pattern !== 'string' || options.pattern.length === 0) throw new Error('pattern must be a non-empty string')
  const limit = Math.min(Math.max(1, options.limit), 5_000)
  if ((options.excludePaths?.length ?? 0) === 0 && hasRipgrep()) {
    const result = await ripgrepSearch(cwd, options, limit, timeoutMs)
    if (result !== undefined) return result
  }
  return jsGrep(cwd, options, limit, timeoutMs)
}

/**
 * Search `cwd` and nothing else. ripgrep runs as an async child: a synchronous
 * one would stop this whole Host for as long as the search takes.
 * @returns the matches, or undefined when ripgrep could not run the search.
 */
async function ripgrepSearch(
  cwd: string,
  options: { readonly pattern: string; readonly glob?: string; readonly ignoreCase?: boolean; readonly fixed?: boolean },
  limit: number,
  timeoutMs: number,
): Promise<PeerFsGrepValue | undefined> {
  const args = ['--json', '--line-number', '--no-heading', '--color', 'never']
  if (options.ignoreCase === true) args.push('--ignore-case')
  if (options.fixed === true) args.push('--fixed-strings')
  if (options.glob !== undefined && options.glob !== '') args.push('--glob', options.glob)
  args.push('--', options.pattern, cwd)
  const child = spawn('rg', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  const matches: PeerFsGrepMatch[] = []
  // ripgrep prints a summary even when some folders were unreadable (exit 2),
  // and none when it refused the pattern; only the latter needs the fallback.
  const state = { truncated: false, summarized: false }
  const stop = (): void => {
    state.truncated = true
    child.kill('SIGKILL')
  }
  const timer = setTimeout(stop, timeoutMs)
  const exited = new Promise<boolean>((resolve) => {
    child.once('error', () => { resolve(false) })
    child.once('close', () => { resolve(true) })
  })
  try {
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (state.truncated) break
      if (line.trim() === '') continue
      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (parsed.type === 'summary') state.summarized = true
      if (parsed.type !== 'match') continue
      const data = parsed.data as Record<string, unknown> | undefined
      if (data === undefined) continue
      if (matches.length >= limit) {
        stop()
        break
      }
      const pathField = data.path as { text?: string } | undefined
      const lineNumber = typeof data.line_number === 'number' ? data.line_number : 0
      const submatches = Array.isArray(data.submatches) ? data.submatches as Array<{ start?: number }> : []
      const start = submatches[0]?.start
      const column = typeof start === 'number' ? start + 1 : 1
      const textField = data.lines as { text?: string } | undefined
      const text = (textField?.text ?? '').replace(/\r?\n$/u, '').slice(0, 4_000)
      matches.push({ path: pathField?.text ?? '', line: lineNumber, column, text })
    }
    const ran = await exited
    if (!ran || (!state.summarized && !state.truncated)) return undefined
  } finally {
    clearTimeout(timer)
  }
  return { pattern: options.pattern, cwd, engine: 'ripgrep', matches, truncated: state.truncated }
}

/** Longest one remote search may run before it returns what it found. */
const GREP_TIMEOUT_MS = 30_000
const GREP_MAX_BYTES = 16 * 1_048_576
const GREP_MAX_FILES = 20_000

async function jsGrep(
  cwd: string,
  options: {
    readonly pattern: string
    readonly glob?: string
    readonly ignoreCase?: boolean
    readonly fixed?: boolean
    readonly excludePaths?: readonly string[]
  },
  limit: number,
  timeoutMs: number,
): Promise<PeerFsGrepValue> {
  const deadline = Date.now() + timeoutMs
  let regex: RegExp
  try {
    regex = options.fixed === true
      ? new RegExp(escapeRegExp(options.pattern), options.ignoreCase === true ? 'iu' : 'u')
      : new RegExp(options.pattern, options.ignoreCase === true ? 'iu' : 'u')
  } catch (error) {
    throw new Error(`invalid grep pattern: ${error instanceof Error ? error.message : String(error)}`)
  }
  const matcher = options.glob === undefined || options.glob === '' ? undefined : globToRegExp(options.glob)
  const matches: PeerFsGrepMatch[] = []
  let truncated = false
  let files = 0
  let bytes = 0
  const stack: string[] = [cwd]
  while (stack.length > 0 && !truncated) {
    const dir = stack.pop() as string
    let dirents
    try {
      dirents = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const dirent of dirents) {
      const full = join(dir, dirent.name)
      if (options.excludePaths !== undefined && isWithinAny(full, options.excludePaths, true)) continue
      if (dirent.isDirectory()) {
        if (dirent.name !== 'node_modules' && dirent.name !== '.git') stack.push(full)
        continue
      }
      if (!dirent.isFile()) continue
      const rel = relative(cwd, full).split(sep).join('/')
      if (matcher !== undefined && !matcher.test(rel) && !matcher.test(basename(full))) continue
      files += 1
      if (files > GREP_MAX_FILES || Date.now() > deadline) { truncated = true; break }
      let buffer: Buffer
      try {
        const info = await stat(full)
        if (info.size > GREP_MAX_BYTES) continue
        bytes += info.size
        if (bytes > GREP_MAX_BYTES * 4) { truncated = true; break }
        buffer = await readFile(full)
      } catch {
        continue
      }
      if (buffer.includes(0)) continue
      const text = buffer.toString('utf8')
      const lines = text.split('\n')
      for (let index = 0; index < lines.length; index += 1) {
        const lineText = lines[index] ?? ''
        const hit = regex.exec(lineText)
        if (hit === null) continue
        if (matches.length >= limit) { truncated = true; break }
        matches.push({ path: full, line: index + 1, column: hit.index + 1, text: lineText.slice(0, 4_000) })
      }
      if (truncated) break
    }
  }
  return { pattern: options.pattern, cwd, engine: 'js', matches, truncated }
}

/**
 * Resolve a glob/grep base directory under the first root (service-side path
 * policy already validated it). Exposed for tests.
 */
export function baseOf(cwd: string | undefined, roots: readonly string[]): string {
  return resolve(cwd ?? roots[0] ?? process.cwd())
}
