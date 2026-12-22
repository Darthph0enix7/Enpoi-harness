/**
 * Canonical JSON hashing and fail-closed durable audit storage (`0600` bounded
 * per-session JSONL files).
 *
 * @module dsh-enpoi-job-guard/audit
 */

import { createHash } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import { lstat, mkdir, open, opendir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { JobGuardAuditRecord, JobGuardBudgetStopRecord } from './types.ts'

/** Default maximum number of session audit files per directory. */
export const DEFAULT_AUDIT_MAX_FILES = 1_024
/** Default maximum total bytes in session audit files per directory (64 MiB). */
export const DEFAULT_AUDIT_MAX_TOTAL_BYTES = 67_108_864

interface AuditUsage {
  files: number
  bytes: number
}

interface AuditDirectory {
  tail: Promise<void>
  usage: AuditUsage | undefined
}

// All callers using the same resolved path share the inventory and append queue.
const auditDirectories = new Map<string, AuditDirectory>()
const auditFileName = /^(?:~empty|(?:[A-Za-z0-9._-]|~[0-9A-F]{4})+)\.jsonl$/u

/**
 * Serialize JSON with object keys ordered by UTF-16 code units, including numeric-looking keys.
 * @param value - JSON-compatible value.
 * @returns deterministic JSON text.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().flatMap(key => {
      const entry = record[key]
      return entry === undefined ? [] : [`${JSON.stringify(key)}:${canonicalJson(entry)}`]
    }).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * Compute lowercase hex SHA-256 of UTF-8 text.
 * @param text - input string.
 * @returns 64-character hex digest.
 */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Compute the canonical argument SHA-256 digest without retaining raw arguments.
 * @param args - parsed tool arguments.
 * @returns 64-character hex digest.
 */
export function hashArguments(args: unknown): string {
  return sha256Hex(canonicalJson(args))
}

/**
 * Injectively encode a session id into a single traversal-safe filename segment.
 * @param raw - session id string.
 * @returns encoded path segment.
 */
export function encodeAuditSegment(raw: string): string {
  if (raw.length === 0) return '~empty'
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch
    } else {
      out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
    }
  }
  return out
}

/**
 * Ensure `dir` exists as a real, non-symlink directory; POSIX additionally
 * requires mode `0o700`. Windows has no POSIX mode semantics, so it keeps only
 * the real-directory/non-symlink guard.
 */
async function ensurePrivateAuditDir(dir: string, platform: NodeJS.Platform): Promise<void> {
  const privateDir = (info: Stats): boolean =>
    info.isDirectory() && !info.isSymbolicLink() && (platform === 'win32' || (info.mode & 0o777) === 0o700)
  try {
    const info = await lstat(dir)
    if (!privateDir(info)) {
      throw new Error('audit directory is not a regular directory')
    }
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const created = await lstat(dir)
  /* v8 ignore next 3 -- mkdir created this directory immediately above */
  if (!privateDir(created)) {
    throw new Error('audit directory could not be verified')
  }
}

async function inventory(dir: string, platform: NodeJS.Platform): Promise<AuditUsage> {
  const usage = { files: 0, bytes: 0 }
  for await (const entry of await opendir(dir)) {
    if (!entry.isFile() || !auditFileName.test(entry.name)) continue
    const info = await lstat(join(dir, entry.name))
    // Count invalid-mode files too: an unsuccessful creation may leave one behind.
    if (info.isFile() && (platform === 'win32' || info.nlink === 1)) {
      usage.files += 1
      usage.bytes += info.size
    }
  }
  return usage
}

async function statAuditTarget(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function assertPrivateAuditFile(info: Stats, platform: NodeJS.Platform): void {
  if (!info.isFile()) throw new Error('audit file is not a regular file')
  if (platform === 'win32') return
  if ((info.mode & 0o777) !== 0o600 || info.nlink !== 1) throw new Error('audit file is not private')
}

async function appendPrivateAuditFile(
  filePath: string,
  line: string,
  existing: Stats | undefined,
  platform: NodeJS.Platform,
): Promise<void> {
  const create = existing === undefined ? fsConstants.O_CREAT | fsConstants.O_EXCL : 0
  /* v8 ignore next -- O_NOFOLLOW fallback only runs on platforms lacking the flag */
  const flags = fsConstants.O_WRONLY | create | fsConstants.O_APPEND | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW ?? 0)
  const handle = await open(filePath, flags, 0o600)
  try {
    if (platform === 'win32') {
      // Windows has no O_NOFOLLOW flag; reject a reparse point/symlink that
      // replaced the target between lstat and open.
      const link = await lstat(filePath)
      if (link.isSymbolicLink() || !link.isFile()) throw new Error('audit file is not a regular file')
    }
    const info = await handle.stat()
    assertPrivateAuditFile(info, platform)
    /* v8 ignore next 3 -- rejects external mutation between lstat and open */
    if (existing !== undefined && (info.size !== existing.size || info.ino !== existing.ino || info.dev !== existing.dev)) {
      throw new Error('audit file changed before append')
    }
    await handle.writeFile(line, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Append and sync a sanitized record without deleting or rotating existing logs.
 * Use one writer process and one resolved path per private audit directory.
 * @param options - audit directory, storage ceilings, and session key.
 * @param record - sanitized record (must contain no raw arguments or secrets).
 */
export async function writeDurableAudit(
  options: {
    auditDir: string
    auditMaxBytes: number
    auditMaxFiles?: number
    auditMaxTotalBytes?: number
    sessionKey: string
    /** Platform whose filesystem semantics apply (defaults to `process.platform`). */
    platform?: NodeJS.Platform
  },
  record: JobGuardAuditRecord | JobGuardBudgetStopRecord,
): Promise<void> {
  const platform = options.platform ?? process.platform
  const { auditMaxBytes, auditMaxFiles = DEFAULT_AUDIT_MAX_FILES, auditMaxTotalBytes = DEFAULT_AUDIT_MAX_TOTAL_BYTES, sessionKey } = options
  const dir = resolve(options.auditDir)
  let directory = auditDirectories.get(dir)
  if (directory === undefined) {
    directory = { tail: Promise.resolve(), usage: undefined }
    auditDirectories.set(dir, directory)
  }
  const state = directory
  const next = state.tail.then(async () => {
    await ensurePrivateAuditDir(dir, platform)
    const usage = state.usage ??= await inventory(dir, platform)
    const filePath = join(dir, `${encodeAuditSegment(sessionKey)}.jsonl`)
    const existing = await statAuditTarget(filePath)
    if (existing !== undefined) assertPrivateAuditFile(existing, platform)
    const line = `${JSON.stringify(record)}\n`
    const lineBytes = Buffer.byteLength(line, 'utf8')
    if (lineBytes > auditMaxBytes - (existing?.size ?? 0)) {
      throw new Error('session audit file byte limit exceeded')
    }
    const files = usage.files + (existing === undefined ? 1 : 0)
    if (files > auditMaxFiles) throw new Error('audit directory file count limit exceeded')
    if (lineBytes > auditMaxTotalBytes - usage.bytes) throw new Error('audit directory byte limit exceeded')

    try {
      await appendPrivateAuditFile(filePath, line, existing, platform)
    } catch (error) {
      // A failed append may have created the file or written bytes before failing.
      state.usage = undefined
      throw error
    }
    usage.files = files
    usage.bytes += lineBytes
  })
  state.tail = next.catch(() => undefined)
  await next
}
