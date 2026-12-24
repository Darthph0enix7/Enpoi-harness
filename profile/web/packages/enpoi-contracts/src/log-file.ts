/**
 * Bounded diagnostic-log and backup-directory retention helpers shared by the
 * profile plugins. Every operation is best-effort: a missing file, a read-only
 * directory, or a Windows sharing violation never throws into the caller.
 * @module dsh-enpoi-contracts/log-file
 */

import { appendFileSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Default active-log cap before rotation (2 MiB). */
export const DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024

/** Options for {@link appendCappedLog}. */
export interface CappedLogOptions {
  /** Maximum bytes kept in the active log before it rotates to `<file>.1`. */
  readonly maxBytes?: number
}

/**
 * Append one line to a diagnostic log, rotating the active file to one older
 * `<file>.1` when the next line would exceed the cap. Best-effort: failures
 * (missing directory, Windows lock) are swallowed and never break the caller.
 * @param file - absolute log path.
 * @param line - complete line including its trailing newline.
 * @param options - optional cap override.
 * @returns whether the line was appended.
 */
export function appendCappedLog(file: string, line: string, options: CappedLogOptions = {}): boolean {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES
    let size = 0
    try {
      size = statSync(file).size
    } catch {
      // An absent log starts at zero.
    }
    if (size > 0 && size + Buffer.byteLength(line, 'utf8') > maxBytes) rotateLog(file)
    appendFileSync(file, line)
    return true
  } catch {
    // Diagnostics must never break the caller.
    return false
  }
}

/** Move the active log to its single predecessor, tolerating a locked file. */
function rotateLog(file: string): void {
  const older = `${file}.1`
  try {
    // Windows rename fails when the destination exists; remove it first.
    try {
      unlinkSync(older)
    } catch {
      // No predecessor yet.
    }
    renameSync(file, older)
  } catch {
    // A locked active log keeps appending; the next write retries rotation.
  }
}

/** Options for {@link pruneDirectoryEntries}. */
export interface PruneDirectoryOptions {
  /** Number of newest entries to keep. */
  readonly keep: number
  /** Never remove an entry modified more recently than this many milliseconds ago. */
  readonly minAgeMs?: number
  /** Only entries whose name satisfies this predicate are candidates. */
  readonly match?: (name: string) => boolean
  /** Maximum entries examined (bounds the scan). */
  readonly maxEntries?: number
}

/**
 * Remove older entries from a directory, keeping the newest `keep` and never
 * removing an entry younger than `minAgeMs`. Best-effort and bounded: a
 * missing directory, an unreadable entry, or a locked file is skipped.
 * @param dir - directory whose entries are pruned.
 * @param options - retention policy.
 * @returns names of entries removed.
 */
export function pruneDirectoryEntries(dir: string, options: PruneDirectoryOptions): string[] {
  const removed: string[] = []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return removed
  }
  const maxEntries = options.maxEntries ?? 500
  const now = Date.now()
  const candidates: { name: string; path: string; mtimeMs: number }[] = []
  for (const entry of entries) {
    if (candidates.length >= maxEntries) break
    if (options.match !== undefined && !options.match(entry.name)) continue
    const path = join(dir, entry.name)
    try {
      const info = lstatSync(path)
      candidates.push({ name: entry.name, path, mtimeMs: info.mtimeMs })
    } catch {
      // Vanished or unreadable entry.
    }
  }
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs
    || (left.name < right.name ? 1 : left.name > right.name ? -1 : 0))
  const keep = Math.max(0, options.keep)
  for (let index = keep; index < candidates.length; index += 1) {
    const candidate = candidates[index]!
    if (options.minAgeMs !== undefined && now - candidate.mtimeMs < options.minAgeMs) continue
    try {
      rmSync(candidate.path, { recursive: true, force: true })
      removed.push(candidate.name)
    } catch {
      // Locked or vanished entry.
    }
  }
  return removed
}
