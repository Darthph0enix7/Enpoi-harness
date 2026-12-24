/**
 * Prune persisted Sessions that never received a turn.
 *
 * A web client opens a Workspace by resolving a blank Session, and a probe or
 * a worktree boot can create one before any user message lands. Those blank
 * Sessions are legitimate while open (the draft lives in the composer), but a
 * client that closes without sending leaves a header-only log that every device
 * lists as an untitled Session the operator never created.
 *
 * The sweep removes only logs whose every event is a permission/bootstrap
 * marker, older than a cutoff, not currently live, and with no child Session.
 * It copies the artifact under `$DSH_HOME/backups/pruned-sessions/<stamp>/`
 * before deleting, so the removal is reversible.
 *
 * @module @deepseek-ai/dsh-api-session-controller/empty-session-sweep
 */

import { copyFile, lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { readColdSessionLog } from '@deepseek-ai/dsh-session-query'

/** Event types a Session may carry and still count as "never started". */
const SEED_ONLY_EVENTS: ReadonlySet<string> = new Set([
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  'session/end-seed',
  'session/preset',
])

/** Default age before a blank Session is prunable. */
export const DEFAULT_EMPTY_SESSION_MIN_AGE_MS = 30 * 60_000

/** Options for {@link pruneEmptySessions}. */
export interface EmptySessionSweepOptions {
  /** A Session created more recently than this is kept (epoch millis cutoff). */
  readonly minAgeMs?: number
  /** Cap on Sessions examined; the boot sweep keeps this bounded. */
  readonly limit?: number
  /** Copy the artifact before deleting it (default true). */
  readonly backup?: boolean
  /** Observed for cancellation. */
  readonly signal?: AbortSignal
}

/** What one sweep did. */
export interface EmptySessionSweepReport {
  /** Sessions listed. */
  readonly examined: number
  /** Header-only candidates older than the cutoff. */
  readonly candidates: number
  /** Sessions moved to the backup and deleted. */
  readonly pruned: readonly string[]
  /** Candidates kept because they are live, have children, or hold content. */
  readonly kept: number
  /** Per-session failures; the sweep continues past them. */
  readonly failures: readonly { readonly sessionId: string; readonly reason: string }[]
  /** Backup directory used for this pass, when anything was pruned. */
  readonly backupDir?: string
}

/**
 * Prune never-started Sessions.
 * @param ctx - host context carrying `sessionPersistence` and `sessions`.
 * @param options - cutoff, cap, backup and cancellation.
 * @returns the sweep report.
 */
export async function pruneEmptySessions(
  ctx: Context,
  options: EmptySessionSweepOptions = {},
): Promise<EmptySessionSweepReport> {
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) throw new Error('empty-session sweep requires the sessionPersistence service')
  const sessions = ctx.get('sessions')
  const minAgeMs = options.minAgeMs ?? DEFAULT_EMPTY_SESSION_MIN_AGE_MS
  const cutoff = Date.now() - minAgeMs
  const limit = options.limit ?? 400
  const snapshots = await persistence.list(options.signal === undefined ? undefined : { signal: options.signal })
  const parents = new Set<string>()
  for (const snapshot of snapshots) {
    if (snapshot.header.parentSession !== undefined) parents.add(snapshot.header.parentSession)
  }
  const pruned: string[] = []
  const failures: { sessionId: string; reason: string }[] = []
  let candidates = 0
  let kept = 0
  let backupDir: string | undefined
  let examined = 0
  /**
   * Copy this Session's artifact into the pass backup directory.
   * @param id - Session to back up.
   * @param location - backend artifact path from the snapshot.
   * @returns the backup directory created for the pass.
   */
  const backUp = async (location: string): Promise<string> => {
    backupDir ??= join(dirname(dirname(dirname(location))), 'backups', 'pruned-sessions', new Date().toISOString().replaceAll(':', '-'))
    const target = join(backupDir, basename(dirname(location)))
    await mkdir(target, { recursive: true })
    await copyFile(location, join(target, basename(location)))
    return backupDir
  }
  for (const snapshot of snapshots) {
    if (examined >= limit) break
    if (options.signal?.aborted === true) break
    const id = snapshot.header.id as string
    // Cheap prefilter: a real conversation is far larger than a header + seeds.
    if ((snapshot.eventCount ?? 0) > SEED_ONLY_EVENTS.size + 1) continue
    if ((snapshot.sizeBytes ?? 0) > 4_096) continue
    if (snapshot.header.createdAt > cutoff) continue
    // Keep a Session that other Sessions descend from, and a child that holds
    // fork/subagent lineage: pruning either could orphan a listed row.
    if (parents.has(id) || snapshot.header.parentSession !== undefined) { kept += 1; continue }
    if (sessions?.get(id as never) !== undefined) { kept += 1; continue }
    candidates += 1
    examined += 1
    try {
      const log = await readColdSessionLog(persistence, id as never, options.signal)
      if (!log.events.every(event => SEED_ONLY_EVENTS.has(event.type))) { kept += 1; continue }
      const location = snapshot.location?.path
      if (location !== undefined && options.backup !== false) await backUp(location)
      await persistence.delete(id as never, options.signal)
      pruned.push(id)
    } catch (error: unknown) {
      failures.push({ sessionId: id, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  if (backupDir !== undefined) await prunePrunedSessionBackups(dirname(backupDir), backupDir)
  return {
    examined: snapshots.length,
    candidates,
    pruned,
    kept,
    failures,
    ...backupDir === undefined ? {} : { backupDir },
  }
}

/** Retained pruned-session backup directories; older ones beyond this are pruned. */
const PRUNED_SESSION_BACKUP_KEEP = 5
/** Minimum age before a pruned-session backup directory may be pruned. */
const PRUNED_SESSION_BACKUP_MIN_AGE_MS = 30 * 24 * 60 * 60 * 1000
/** Bound on backup directories examined per prune pass. */
const PRUNED_SESSION_BACKUP_SCAN_LIMIT = 500

/**
 * Remove old backup directories under `root`, keeping the newest
 * {@link PRUNED_SESSION_BACKUP_KEEP} and never removing one younger than
 * {@link PRUNED_SESSION_BACKUP_MIN_AGE_MS}. Best-effort and bounded: a missing
 * root, an unreadable entry, or a locked directory is skipped.
 * @param root - `backups/pruned-sessions` directory.
 * @param keepDirectory - the directory just created, always retained.
 * @returns names of the directories removed.
 */
export async function prunePrunedSessionBackups(root: string, keepDirectory?: string): Promise<string[]> {
  const removed: string[] = []
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return removed
  }
  const now = Date.now()
  const candidates: { name: string; path: string; mtimeMs: number }[] = []
  for (const entry of entries) {
    if (candidates.length >= PRUNED_SESSION_BACKUP_SCAN_LIMIT) break
    if (!entry.isDirectory()) continue
    const path = join(root, entry.name)
    try {
      const info = await lstat(path)
      if (!info.isDirectory() || info.isSymbolicLink()) continue
      candidates.push({ name: entry.name, path, mtimeMs: info.mtimeMs })
    } catch {
      // Vanished or unreadable entry.
    }
  }
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs
    || (left.name < right.name ? 1 : left.name > right.name ? -1 : 0))
  for (const candidate of candidates.slice(PRUNED_SESSION_BACKUP_KEEP)) {
    if (candidate.path === keepDirectory) continue
    if (now - candidate.mtimeMs < PRUNED_SESSION_BACKUP_MIN_AGE_MS) continue
    try {
      await rm(candidate.path, { recursive: true, force: true })
      removed.push(candidate.name)
    } catch {
      // Locked or vanished directory.
    }
  }
  return removed
}
