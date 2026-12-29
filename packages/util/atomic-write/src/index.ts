/**
 * Atomic file replacement and writer coordination.
 * `writeFileAtomic` writes a random-suffix sibling with exclusive create and
 * the caller's permission bits, then renames it over the target, so readers
 * observe either the old or the new complete content and a replaced file ends
 * up with exactly the stated mode. `withFileLock` serializes cross-process
 * writers of one file through a `<file>.lock` sibling, so a read-modify-write
 * cycle can never resurrect a state another writer just replaced; readers stay
 * lock-free because the rename commit is atomic. A lock whose recorded holder
 * process no longer exists is taken over, and an incomplete record left by a
 * crash is reclaimed once it has been unchanged for a bounded grace window.
 * A call that acquires the same lock again while its async operation still
 * holds it is re-entrant: it runs directly under the existing acquisition
 * instead of waiting on itself, and a complete record naming this process is
 * reclaimed unless this process actually holds that lock.
 * @module @deepseek-ai/dsh-atomic-write
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes } from 'node:crypto'
import { copyFile, link, lstat, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { closeSync, fstatSync, openSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { HarnessError } from '@deepseek-ai/dsh-error'

const WINDOWS_TRANSIENT_RENAME_ERRORS: ReadonlySet<string> = new Set(['EACCES', 'EBUSY', 'EPERM'])
const WINDOWS_RENAME_RETRY_INITIAL_MS = 20
const WINDOWS_RENAME_RETRY_MAX_MS = 200
const WINDOWS_RENAME_RETRY_LIMIT = 8

/** Whether Windows reported temporary interference with an atomic replacement. */
function isTransientWindowsRenameError(error: unknown): boolean {
  if (process.platform !== 'win32') return false
  return WINDOWS_TRANSIENT_RENAME_ERRORS.has((error as NodeJS.ErrnoException | null)?.code ?? '')
}

/** Replace the target after bounded retries for transient Windows interference. */
async function renameAtomicTemp(temp: string, filename: string): Promise<void> {
  let delay = WINDOWS_RENAME_RETRY_INITIAL_MS
  for (let retries = 0;; retries += 1) {
    try {
      await rename(temp, filename)
      return
    } catch (error) {
      if (!isTransientWindowsRenameError(error)) throw error
      if (retries >= WINDOWS_RENAME_RETRY_LIMIT) throw error
    }
    await new Promise(resolve => setTimeout(resolve, delay))
    delay = Math.min(delay * 2, WINDOWS_RENAME_RETRY_MAX_MS)
  }
}

/**
 * Filesystem options for {@link writeFileAtomic}; `mode` is required so the
 * permission decision stays visible at every call site.
 */
export interface WriteFileAtomicOptions {
  /**
   * Permission bits stamped on the fresh temp inode and carried through the
   * rename (subject to the process umask, like every fresh inode).
   */
  mode: number
  /**
   * Permission bits for parent directories this call creates (subject to the
   * umask; existing directories keep their mode). Omission uses the mkdir
   * default — pass `0o700` when the tree holds user-private data.
   */
  dirMode?: number
}

/**
 * Replace `filename` with `content` in one atomic step, creating parent
 * directories. The content is first written to a random-suffix sibling opened
 * with exclusive create (`wx`): the open refuses to follow a symlink planted
 * at the temp path, and the fresh inode carries `options.mode` through the
 * rename, so replacing a wider-permission file narrows it without a chmod
 * race. The rename also replaces a symlinked target itself instead of writing
 * through to its referent, and the same-directory sibling keeps the rename on
 * one filesystem. Windows replacement retries transient `EACCES`, `EBUSY`,
 * and `EPERM` failures for a bounded interval while the complete temp file
 * remains the rename source. On any remaining failure the temp file is
 * removed and the failure rethrown. Crash durability (fsync) is out of scope.
 * @param filename - final path receiving the content.
 * @param content - complete next file content.
 * @param options - permission bits for the replacement inode.
 */
export async function writeFileAtomic(filename: string, content: string | Uint8Array, options: WriteFileAtomicOptions): Promise<void> {
  await mkdir(dirname(filename), {
    recursive: true,
    ...options.dirMode === undefined ? {} : { mode: options.dirMode },
  })
  // TODO(settings-atomic-durability): Use a replacement that fsyncs the file
  // and parent directory and preserves owner-only permissions on Windows.
  const temp = `${filename}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temp, content, { mode: options.mode, flag: 'wx' })
    await renameAtomicTemp(temp, filename)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

/** Whether an exclusive create found an existing lock. */
async function isLockContention(error: unknown, lockPath: string): Promise<boolean> {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'EEXIST') return true
  if (code !== 'EPERM') return false
  try {
    await lstat(lockPath)
    return true
  } catch {
    // Keep the original EPERM authoritative when lock existence is unproven.
    return false
  }
}

/**
 * How long an incomplete lock record must be unchanged before a contender may
 * treat it as the residue of a crash between creating the lock and recording
 * its holder. Atomic creation ({@link createLockRecord}) means a current
 * release never leaves one, so the window only protects an older writer and a
 * file copied from another host. It is a protocol invariant, not a deployment
 * tunable: waiting less would risk reclaiming a lock a slow writer is forming.
 */
const INCOMPLETE_LOCK_GRACE_MS = 30_000

/**
 * Lock paths this process currently holds on disk, across every async chain.
 * A complete record naming our PID is stale unless it appears here: a peer
 * writer in another process may reuse our PID after we restart, and the record
 * a previous incarnation left must not deadlock the new one.
 */
const heldByThisProcess = new Set<string>()

/**
 * Whether the OS proves a process is gone even though `kill(pid, 0)` still
 * succeeds: a zombie has exited and only its parent's wait remains. Linux
 * exposes the state as field 3 of `/proc/<pid>/stat`; other platforms answer
 * false and keep the signal probe as the only evidence.
 */
function processExited(pid: number): boolean {
  if (process.platform !== 'linux') return false
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
    // The command name is parenthesized and may contain spaces; the state is
    // the first field after the closing parenthesis.
    const close = stat.lastIndexOf(')')
    if (close < 0) return false
    const state = stat.slice(close + 2, close + 3)
    return state === 'Z' || state === 'X'
  } catch {
    return false
  }
}

/**
 * Remove every lock this process still owns, synchronously, so a graceful
 * process exit does not leave a stale record for the next boot to reclaim.
 * The normal release path remains {@link withFileLock}'s `finally`; this is the
 * last-resort hook for a signal-driven shutdown.
 */
export function releaseProcessLocksSync(): void {
  for (const lockPath of heldByThisProcess) {
    try {
      rmSync(lockPath, { force: true })
    } catch {
      void 0
    }
  }
  heldByThisProcess.clear()
}

// `exit` cannot be prevented and runs on normal completion and process.exit();
// the async finally block is skipped only when the process never gets there.
// Tests may replace the global `process` with a spread copy that drops the
// inherited EventEmitter methods, so register only when the hook exists.
if (typeof process.once === 'function') process.once('exit', releaseProcessLocksSync)

/**
 * Random per-process identity stamped into every lock record this incarnation
 * writes. A record naming our PID is ambiguous across a restart — the OS can
 * reuse the PID — so the nonce separates this process from a predecessor that
 * recorded the same PID. Older `<pid>\n` records carry no nonce and stay
 * readable; they are resolved by the {@link heldByThisProcess} set alone.
 */
const PROCESS_LOCK_NONCE = randomBytes(16).toString('hex')

/**
 * Explicit per-PC identity the USB launcher sets for the stick. Normal
 * installs leave it unset and keep the old lock-record format and rules.
 */
function stickPcIdentity(): string | undefined {
  const value = process.env.DSH_STICK_PC_IDENTITY
  return value !== undefined && value !== '' ? value : undefined
}

/** Lock paths the current async chain already acquired, for re-entrant calls. */
const heldByChain = new AsyncLocalStorage<ReadonlySet<string>>()

/** Lock paths already reported for a nested acquisition, so the warning is logged once each. */
const warnedNested = new Set<string>()

/** A complete lock record: `<pid> <nonce> <identity>\n` (stick), `<pid> <nonce>\n`, or `<pid>\n` (legacy). */
const COMPLETE_LOCK_RECORD = /^(\d+)(?: ([0-9a-f]+))?(?: ([a-z0-9_-]+))?\n$/i

/**
 * Parse a complete lock record, or undefined when the content is incomplete or
 * malformed (a write in progress, or the residue of a crash).
 * @param record - the lock file content.
 * @returns the recorded PID, optional nonce, and optional stick PC identity.
 */
function parseLockRecord(record: string): { pid: number; nonce?: string; identity?: string } | undefined {
  const match = COMPLETE_LOCK_RECORD.exec(record)
  if (match === null) return undefined
  const nonce = match[2]
  const identity = match[3]
  return {
    pid: Number(match[1]),
    ...nonce === undefined ? {} : { nonce: nonce.toLowerCase() },
    ...identity === undefined ? {} : { identity },
  }
}

/**
 * Whether the holder a complete record names is proven gone: our own retired
 * incarnation, a signal probe finding no such process, or our PID without our
 * nonce (a reused PID). A record naming this process with our nonce is stale
 * only when this process no longer holds that path.
 * @param record - the complete lock file content.
 * @param lockPath - the lock path being examined.
 * @returns true when a contender may reclaim the lock.
 */
function holderExited(record: string, lockPath: string): boolean {
  const parsed = parseLockRecord(record)
  // Incomplete or malformed content proves nothing about its holder.
  if (parsed === undefined) return false
  const { pid, nonce, identity } = parsed
  // Only the stick uses the explicit PC identity: a record written on another
  // PC names a PID that may exist here by chance. Normal installs ignore the
  // third field and keep their old behaviour.
  const currentIdentity = stickPcIdentity()
  if (identity !== undefined && currentIdentity !== undefined && identity !== currentIdentity) return true
  // PID 0 addresses the caller's process group, and the probe accepts only positive int32 PIDs.
  if (pid === 0 || pid > 0x7fffffff) return false
  if (pid === process.pid) {
    // A different nonce under our PID can only be a predecessor that recorded
    // this PID before we started: it is residue, never ourselves.
    if (nonce !== undefined && nonce !== PROCESS_LOCK_NONCE) return true
    // Without a matching nonce the record is ours (or a legacy record); it is
    // stale only when this process holds no such lock.
    return !heldByThisProcess.has(lockPath)
  }
  try {
    process.kill(pid, 0)
    // A zombie has exited; its PID is only waiting to be reaped, so a record
    // naming it is provably stale even though the probe succeeds.
    return processExited(pid)
  } catch (error) {
    // EPERM means the process exists under another user.
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/** The lock file's content, or undefined when it cannot be read. */
async function readLockRecord(lockPath: string): Promise<string | undefined> {
  try {
    return await readFile(lockPath, 'utf8')
  } catch (error) {
    // A lock that vanished, or that Windows is still deleting, proves nothing about a holder.
    void error
    return undefined
  }
}

/** Whether an incomplete lock record has been untouched for the reclaim grace. */
async function incompleteLockExpired(lockPath: string): Promise<boolean> {
  try {
    const info = await stat(lockPath)
    return Date.now() - info.mtimeMs >= INCOMPLETE_LOCK_GRACE_MS
  } catch {
    // A vanished lock has nothing left to reclaim; the next attempt re-reads it.
    return false
  }
}

/**
 * Whether one lock record is provably reclaimable. A complete `<pid> <nonce>\n`
 * or legacy `<pid>\n` record is reclaimable when its holder is proven gone. Any
 * other content is the
 * residue of a crash between creating the lock and writing its PID, but a
 * contender cannot tell it from a write in progress, so it is reclaimable only
 * once its mtime is older than {@link INCOMPLETE_LOCK_GRACE_MS}.
 */
async function lockRecordIsStale(lockPath: string, record: string): Promise<boolean> {
  return COMPLETE_LOCK_RECORD.test(record)
    ? holderExited(record, lockPath)
    : await incompleteLockExpired(lockPath)
}

/**
 * Remove the lock when its record is provably stale. Contenders that read the
 * same record serialize on a claim file named after it. Under the claim, the
 * claimant re-reads the lock and re-proves staleness, and removes it only when
 * it still holds that record and that record is still stale: the holder can no
 * longer release it, and no other contender can remove it without the claim,
 * so a removal never deletes a lock another contender acquired after the stale
 * one — including a fresh incomplete record whose content is identical but
 * whose mtime restarts the grace window.
 * @returns Whether this call removed the stale lock.
 */
async function takeOverStaleLock(lockPath: string): Promise<boolean> {
  const record = await readLockRecord(lockPath)
  if (record === undefined || !await lockRecordIsStale(lockPath, record)) return false
  const claim = `${lockPath}.takeover-${createHash('sha256').update(record).digest('hex').slice(0, 16)}`
  try {
    await writeFile(claim, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    // Another contender owns the claim for this record, or Windows still deletes the claim it released.
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST' || code === 'EPERM') return false
    throw error
  }
  try {
    if (await readLockRecord(lockPath) !== record || !await lockRecordIsStale(lockPath, record)) return false
    try {
      await rm(lockPath, { force: true })
    } catch (error) {
      // Windows can refuse the removal while other software briefly holds the file; the next attempt retries.
      void error
      return false
    }
    return true
  } finally {
    await rm(claim, { force: true }).catch((error: unknown) => {
      // A claim left behind names a record that is no longer the lock, so it blocks no later takeover.
      void error
    })
  }
}

/**
 * Retry cadence for a contended lock. These stay robustness invariants of the
 * cross-process write protocol rather than deployment tunables: they govern how
 * often a contender asks, which no caller has a reason to vary.
 */
const LOCK_RETRY_INITIAL_MS = 20
const LOCK_RETRY_MAX_MS = 200

/**
 * How long a contender waits when the caller states no limit — sized for the
 * render-and-rename cycle every call site had when this package was written.
 * Expiry fails the contender rather than guessing whether the existing lock
 * still has an owner. How long is *worth* waiting is a property of the
 * operation the lock holder runs, which is why {@link FileLockOptions.waitMs}
 * exists; the value here is the floor for an operation that does file work
 * alone.
 */
const DEFAULT_LOCK_WAIT_MS = 2_000

/** Options for one {@link withFileLock} acquisition. */
export interface FileLockOptions {
  /** Cancel acquisition and contention waits; the operation owns cancellation after it starts. */
  signal?: AbortSignal
  /**
   * Maximum time to wait for the lock, in milliseconds. State one when the
   * holder's operation legitimately runs longer than file work — a credential
   * mutation that refreshes a token performs a network round trip while
   * holding the lock, and leaving the default in place would fail every other
   * writer of the same file for the duration. Waiting is productive: a
   * contender that acquires the lock afterwards re-reads the committed state.
   */
  waitMs?: number
}

/**
 * A {@link withFileLock} acquisition failure. `FILE_LOCK_TIMEOUT`: another
 * writer still held the lock at the wait deadline and the operation did not
 * start, so the caller may retry after that writer finishes.
 */
/**
 * Publish the lock with its complete holder record in one step: the record is
 * written to a random-suffix sibling and hard-linked into place, so the lock
 * path is either absent or carries a full `<pid> <nonce>\n` record — never the empty
 * file a crash between exclusive-create and write used to leave. `link` fails
 * with `EEXIST` when another writer already owns the lock, which is the same
 * contention signal an exclusive create gave; the temp inode is removed on
 * both outcomes. A crash after writing the temp but before the link leaves only
 * an unused temp sibling, never a lock.
 * @param lockPath - the `<filename>.lock` path to publish.
 */
async function createLockRecord(lockPath: string): Promise<void> {
  const temp = `${lockPath}.${randomBytes(6).toString('hex')}.tmp`
  const identity = stickPcIdentity()
  const record = identity === undefined
    ? `${process.pid} ${PROCESS_LOCK_NONCE}\n`
    : `${process.pid} ${PROCESS_LOCK_NONCE} ${identity}\n`
  try {
    await writeFile(temp, record, { mode: 0o600, flag: 'wx' })
    try {
      await link(temp, lockPath)
    } catch (error) {
      // Filesystems without hard links (exFAT/FAT/removable/media shares) or
      // Windows link denials fall back to an exclusive create of the same
      // complete record. EEXIST from `wx` remains the contention signal.
      if (!isHardLinkUnsupported(error)) throw error
      await createExclusiveLockRecord(lockPath, record)
    }
    // Record ownership in the same continuation as the successful publish, so
    // a contender in this process never reads our fresh record as stale residue.
    heldByThisProcess.add(lockPath)
  } finally {
    await rm(temp, { force: true }).catch((error: unknown) => {
      // A temp this call could not create has nothing to remove.
      void error
    })
  }
}

/**
 * `link()` errors that mean the filesystem cannot publish a hard link, not
 * contention. Windows answers a hard link on exFAT with ERROR_INVALID_FUNCTION,
 * which Node reports as `EISDIR`.
 */
const LOCK_LINK_FALLBACK_ERRORS: ReadonlySet<string> = new Set(['EPERM', 'EXDEV', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EISDIR'])

/**
 * Whether a failed `link()` means the filesystem has no hard links.
 * @param error - the rejection of `link()`.
 * @returns `true` when the caller should publish without a hard link.
 */
export function isHardLinkUnsupported(error: unknown): boolean {
  return LOCK_LINK_FALLBACK_ERRORS.has((error as NodeJS.ErrnoException | null)?.code ?? '')
}

/**
 * Publish the lock with an exclusive create (`wx`) when hard links are
 * unavailable. Returns the same contention signal (`EEXIST`) and preserves the
 * complete `<pid> <nonce>\n` owner record so stale-lock reclaim works unchanged.
 */
async function createExclusiveLockRecord(lockPath: string, record: string): Promise<void> {
  const handle = await open(lockPath, 'wx', 0o600)
  let written = false
  try {
    await handle.writeFile(record, 'utf8')
    written = true
  } finally {
    await handle.close().catch(() => undefined)
    if (!written) await rm(lockPath, { force: true }).catch(() => undefined)
  }
}

export class FileLockError extends HarnessError {
  override readonly code: 'FILE_LOCK_TIMEOUT'
  /** The contended `<filename>.lock` path. */
  readonly lockPath: string

  constructor(lockPath: string) {
    super(`atomic-write: timed out waiting for the writer lock at ${lockPath}`, 'FILE_LOCK_TIMEOUT')
    this.name = 'FileLockError'
    this.code = 'FILE_LOCK_TIMEOUT'
    this.lockPath = lockPath
  }
}

/**
 * Hold the cross-process writer lock for `filename` around one operation. The
 * lock is a sibling (`<filename>.lock`) published with its complete PID record
 * through a temp + hard link, so a contender never observes it empty; paired
 * with the rename-based commit of {@link writeFileAtomic}, readers stay
 * lock-free and only writers contend. `EEXIST` is contention directly; an
 * `EPERM` is contention only when a fresh `lstat` confirms the lock path
 * exists, covering Windows link/exclusive-create behavior. Windows retries one
 * unconfirmed EPERM because the holder can release before the probe; a
 * repeated unconfirmed permission error is rethrown. A contender removes the
 * lock and retries at once when no process with its recorded PID exists
 * (`ESRCH`), and reclaims an incomplete record once it has been unchanged for
 * {@link INCOMPLETE_LOCK_GRACE_MS} — the residue of a crash between creating
 * the lock and writing the PID, which a boot must not turn into a fatal wait.
 * Any other lock, including one whose holder exists under another user
 * (`EPERM`) or whose record is fresh but incomplete, is waited for. Contention
 * backs off exponentially and times out after the deadline. A complete record
 * naming this process is reclaimed unless this process holds that lock; a
 * record naming our PID under a different nonce is a previous incarnation and
 * is reclaimed too, so a PID reused after a restart cannot deadlock the new
 * process. A record naming another live process keeps its lock. A call nested
 * inside the operation
 * holding the same lock runs directly, without acquiring it again. Takeover
 * proves only that the recorded process exited or its record is expired: an
 * operation that starts other writers must stop them with it or leave its
 * successor a way to find them.
 * PIDs are compared on the contender's host, so writers on other hosts or in
 * other PID namespaces sharing the file are unsupported and could both hold
 * the lock. The parent directory must exist.
 * @param filename - the file whose writers this lock serializes.
 * @param operation - the read-render-commit cycle to run while holding the lock.
 * @param options - acquisition options; omitted waits {@link DEFAULT_LOCK_WAIT_MS}.
 * @returns the operation's result; the lock releases on both outcomes.
 * @throws {FileLockError} `FILE_LOCK_TIMEOUT` when the lock is still held at the deadline.
 */
export async function withFileLock<T>(
  filename: string,
  operation: () => Promise<T>,
  options?: FileLockOptions,
): Promise<T> {
  const lockPath = `${filename}.lock`
  const chain = heldByChain.getStore()
  // Re-entrant acquisition: the operation already owns this lock through the
  // call chain that reached it. Waiting for the record would wait on itself.
  if (chain?.has(lockPath) === true) {
    // Re-entrancy keeps a legitimate nested read-modify-write from
    // self-deadlocking, but a nested profile/settings write can still lose the
    // outer edit's parsed snapshot. Surface every occurrence once so the
    // nesting is visible instead of silent.
    if (!warnedNested.has(lockPath)) {
      warnedNested.add(lockPath)
      const stack = process.env.DSH_LOCK_TRACE === undefined
        ? ''
        : `\n${new Error('atomic-write: nested lock acquisition').stack ?? ''}`
      process.stderr.write(`atomic-write: warning: ${lockPath} acquired again inside its own lock operation; the nested write runs under the outer acquisition${stack}\n`)
    }
    options?.signal?.throwIfAborted()
    return operation()
  }
  const deadline = Date.now() + (options?.waitMs ?? DEFAULT_LOCK_WAIT_MS)
  let delay = LOCK_RETRY_INITIAL_MS
  let retriedUnconfirmedPermissionError = false
  for (;;) {
    options?.signal?.throwIfAborted()
    try {
      await createLockRecord(lockPath)
      break
    } catch (error) {
      if (!await isLockContention(error, lockPath)) {
        // Windows can release the competing lock between the link attempt and lstat.
        if (process.platform !== 'win32'
          || (error as NodeJS.ErrnoException | null)?.code !== 'EPERM'
          || retriedUnconfirmedPermissionError) throw error
        retriedUnconfirmedPermissionError = true
      } else if (await takeOverStaleLock(lockPath)) continue
    }
    if (Date.now() >= deadline) {
      throw new FileLockError(lockPath)
    }
    await wait(delay, undefined, { signal: options?.signal })
    delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS)
  }
  const next = new Set(chain)
  next.add(lockPath)
  try {
    options?.signal?.throwIfAborted()
    return await heldByChain.run(next, operation)
  } finally {
    heldByThisProcess.delete(lockPath)
    await rm(lockPath, { force: true })
  }
}

/** Filesystem operations {@link publishNewFile} lets a caller replace. */
export interface PublishNewFileOptions {
  /** Hard-link primitive; defaults to `node:fs/promises` `link`. */
  readonly link?: (existingPath: string, newPath: string) => Promise<void>
}

/**
 * Publish a complete, already synced sibling under a name that must not exist
 * yet. A hard link does this in one step. Filesystems without hard links
 * (exFAT, FAT, some network shares) publish with a rename under the target's
 * writer lock instead: the content still appears complete or not at all, and
 * every harness process on that filesystem takes the same path, so two of them
 * cannot replace each other's file. The staged file may be gone afterwards;
 * the caller removes it with `force` and syncs the directory.
 * @param staged - complete file in the target's directory.
 * @param target - path to publish.
 * @param options - replaceable filesystem operations.
 * @throws an `EEXIST` error when the target already exists.
 */
export async function publishNewFile(staged: string, target: string, options: PublishNewFileOptions = {}): Promise<void> {
  try {
    await (options.link ?? link)(staged, target)
    return
  } catch (error) {
    if (!isHardLinkUnsupported(error)) throw error
  }
  await withFileLock(target, async () => {
    const existing = await lstat(target).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return undefined
      throw error
    })
    if (existing !== undefined) {
      throw Object.assign(new Error(`EEXIST: file already exists, publish '${staged}' -> '${target}'`), {
        code: 'EEXIST', syscall: 'link', path: staged, dest: target,
      })
    }
    await rename(staged, target)
  })
}

/**
 * Give an existing immutable file a second name that must not exist yet: a
 * hard link where the filesystem has them, otherwise a synced copy published
 * through {@link publishNewFile}. The source stays in place either way.
 * @param source - complete existing file.
 * @param target - new name on the same filesystem.
 * @throws an `EEXIST` error when the target already exists.
 */
export async function linkOrCopyNewFile(source: string, target: string): Promise<void> {
  try {
    await link(source, target)
    return
  } catch (error) {
    if (!isHardLinkUnsupported(error)) throw error
  }
  const staged = `${target}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await copyFile(source, staged)
    const handle = await open(staged, 'r+')
    try { await handle.sync() } finally { await handle.close() }
    await publishNewFile(staged, target)
  } finally {
    await rm(staged, { force: true })
  }
}

/** Probe results by filesystem device id. */
const privateModeSupport = new Map<number, boolean>()

/**
 * Whether the filesystem holding `directory` can keep a file private through
 * POSIX permission bits. exFAT and FAT report one fixed mode for every file,
 * so a check for owner-only bits there refuses files no `chmod` can fix; the
 * mount options decide who can read them. The answer comes from creating one
 * empty private file and reading its mode back, once per filesystem.
 * @param directory - existing directory on the filesystem in question.
 * @returns `false` on Windows and when a file created as 0600 is reported with
 * group or other bits; `true` otherwise, including when the probe cannot run,
 * so callers keep refusing.
 */
export function filesystemKeepsPrivateModes(directory: string): boolean {
  if (process.platform === 'win32') return false
  const probe = join(directory, `.mode-${randomBytes(6).toString('hex')}.tmp`)
  try {
    const device = statSync(directory).dev
    const known = privateModeSupport.get(device)
    if (known !== undefined) return known
    const fd = openSync(probe, 'wx', 0o600)
    try {
      const supported = (fstatSync(fd).mode & 0o077) === 0
      privateModeSupport.set(device, supported)
      return supported
    } finally {
      closeSync(fd)
      rmSync(probe, { force: true })
    }
  } catch (error) {
    // An unprovable filesystem keeps the strict check.
    void error
    return true
  }
}
