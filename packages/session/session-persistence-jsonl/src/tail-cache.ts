/**
 * Sidecar validation witness for one current-generation JSONL log. A full
 * validated read records the exact compressed prefix it proved (frame count,
 * byte end, event count, and SHA-256 of those bytes). A later tail read trusts
 * that prefix only while the recorded bytes still hash to the same value; any
 * mismatch, missing file, or malformed record falls back to the full read.
 * @module dsh-session-persistence-jsonl/tail-cache
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** On-disk version of the tail validation witness. */
const TAIL_CACHE_VERSION = 1

/** One validated compressed prefix of a current-generation log. */
export interface TailCacheRecord {
  /** Witness format version. */
  readonly version: typeof TAIL_CACHE_VERSION
  /** Session format generation the prefix was validated under. */
  readonly formatVersion: number
  /** File revision observed when the prefix was validated. */
  readonly revision: string
  /** Complete frames covered by the validated prefix. */
  readonly frameCount: number
  /** Exclusive byte end of the last validated frame. */
  readonly frameEnd: number
  /** Logical events covered by the validated prefix. */
  readonly eventCount: number
  /** SHA-256 hex digest of the compressed bytes in `[0, frameEnd)`. */
  readonly prefixHash: string
}

/**
 * Cache path for one log artifact. The witness is derived data under
 * `$DSH_HOME/cache/session-tails`, keyed by the absolute log path, so it never
 * changes the session directory's generation listing. Caching is disabled
 * without an explicit `DSH_HOME` or with `DSH_PROFILE_CACHE=0`.
 * @param logPath - absolute current-generation log path.
 * @returns the validation-witness path, or undefined when caching is disabled.
 */
export function tailCachePath(logPath: string): string | undefined {
  if (process.env.DSH_PROFILE_CACHE === '0') return undefined
  const home = (process.env.DSH_HOME ?? '').trim()
  if (home === '') return undefined
  const key = createHash('sha256').update(logPath).digest('hex').slice(0, 32)
  return join(home, 'cache', 'session-tails', `${key}.json`)
}

/**
 * Hash one compressed prefix.
 * @param buffer - complete log bytes.
 * @param end - exclusive prefix end.
 * @returns lowercase SHA-256 hex digest.
 */
export function tailPrefixHash(buffer: Buffer, end: number): string {
  return createHash('sha256').update(buffer.subarray(0, end)).digest('hex')
}

/**
 * Read and structurally validate one sidecar witness. Missing, unreadable, or
 * malformed files read as absent so the caller falls back to the full read.
 * @param logPath - absolute current-generation log path.
 * @returns the validated witness, or undefined.
 */
export async function readTailCache(logPath: string): Promise<TailCacheRecord | undefined> {
  const path = tailCachePath(logPath)
  if (path === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  if (record['version'] !== TAIL_CACHE_VERSION) return undefined
  if (typeof record['formatVersion'] !== 'number' || !Number.isSafeInteger(record['formatVersion']) || record['formatVersion'] < 0) return undefined
  if (typeof record['revision'] !== 'string' || record['revision'].length === 0) return undefined
  if (typeof record['frameCount'] !== 'number' || !Number.isSafeInteger(record['frameCount']) || record['frameCount'] < 1) return undefined
  if (typeof record['frameEnd'] !== 'number' || !Number.isSafeInteger(record['frameEnd']) || record['frameEnd'] < 1) return undefined
  if (typeof record['eventCount'] !== 'number' || !Number.isSafeInteger(record['eventCount']) || record['eventCount'] < 0) return undefined
  if (typeof record['prefixHash'] !== 'string' || !/^[0-9a-f]{64}$/u.test(record['prefixHash'])) return undefined
  return {
    version: TAIL_CACHE_VERSION,
    formatVersion: record['formatVersion'],
    revision: record['revision'],
    frameCount: record['frameCount'],
    frameEnd: record['frameEnd'],
    eventCount: record['eventCount'],
    prefixHash: record['prefixHash'],
  }
}

/**
 * Atomically replace one sidecar witness. The caller owns failure handling:
 * a failed write only costs a full read on the next open.
 * @param logPath - absolute current-generation log path.
 * @param record - validated prefix witness to persist.
 */
export async function writeTailCache(logPath: string, record: TailCacheRecord): Promise<void> {
  const path = tailCachePath(logPath)
  if (path === undefined) return
  const temporary = `${path}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600 })
    await rename(temporary, path)
  } catch (error: unknown) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * Split one decompressed JSONL frame into its complete line buffers. The
 * returned subarrays alias `plaintext`; callers must keep it alive while they
 * read them.
 * @param plaintext - decompressed frame bytes.
 * @returns non-empty line buffers in file order.
 */
export function splitJsonlLines(plaintext: Buffer): Buffer[] {
  const lines: Buffer[] = []
  let start = 0
  for (let index = 0; index <= plaintext.length; index += 1) {
    if (index === plaintext.length || plaintext[index] === 0x0A) {
      if (index > start) lines.push(plaintext.subarray(start, index))
      start = index + 1
    }
  }
  return lines
}
