/**
 * Detect that the USB stick was pulled out while the harness is running.
 *
 * The periodic check is asynchronous and bounded: a dying USB device can block
 * a synchronous stat on the main thread, so each check runs with its own time
 * limit and only one check runs at a time. A check that does not return counts
 * as a failure. A short I/O hiccup must not end a healthy session: removal is
 * reported only after several consecutive failures over a bounded window
 * (default three checks, at least two seconds).
 *
 * Inode numbers are not stable on every filesystem: the Linux exFAT driver
 * assigns them with `iunique()` when an inode is built, so they change after
 * cache eviction with the stick still in place. The watcher therefore treats a
 * changed device/inode as a hint only and confirms it with the content of
 * `key.json`, which the stick itself carries. A healthy session never ends
 * because of an inode change alone.
 *
 * @module @deepseek-ai/dsh-usb/stick-watch
 */

import { join } from 'node:path'
import { origFsp } from './vault/originals.ts'

/**
 * Error codes a vanished volume reports. Linux and macOS use ENOENT, ENODEV,
 * ENXIO, or EIO; Windows reports ENOENT, EIO, ENODEV, EACCES, or EPERM when a
 * drive letter disappears. The list is deliberately broad because the exact
 * code depends on the filesystem driver and the operation.
 */
export const REMOVAL_ERROR_CODES: ReadonlySet<string> = new Set([
  'ENOENT', 'ENODEV', 'ENXIO', 'EIO', 'ENOTDIR', 'EACCES', 'EPERM', 'EBADF', 'EINVAL',
])

/** Whether an error from a stat of the stick looks like a lost volume. */
export function isRemovalError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code !== undefined && REMOVAL_ERROR_CODES.has(code)
}

/** Identity of the mounted data folder and its key file. */
export interface StickIdentity {
  readonly dev: bigint
  readonly ino: bigint
  readonly keyDev: bigint
  readonly keyIno: bigint
  /** Content of `key.json` captured at start; confirms the same stick after an inode change. */
  readonly keyContent: string
}

/** Minimal stat result used by the watcher; tests inject their own. */
export interface StickStat {
  readonly dev: bigint
  readonly ino: bigint
}

/** Options for {@link StickWatcher}. */
export interface StickWatchOptions {
  /** The stick's data folder. */
  readonly dataDir: string
  /** Poll interval in milliseconds; default 1000. */
  readonly intervalMs?: number
  /** Consecutive failed checks before removal; default 3. */
  readonly failureThreshold?: number
  /** Minimum time from the first failure before removal; default 2000 ms. */
  readonly minFailureMs?: number
  /** Consecutive identity changes before removal; default 2. */
  readonly identityChangeThreshold?: number
  /** Minimum time from the first identity change before removal; default 1000 ms. */
  readonly identityChangeMinMs?: number
  /** Time limit for one asynchronous check; default 1500 ms. */
  readonly timeoutMs?: number
  /** Consecutive timed-out checks before removal; default 3. */
  readonly timeoutThreshold?: number
  /** Minimum time from the first timeout before removal; default 30000 ms. */
  readonly timeoutMinMs?: number
  /** Generous limit for the initial identity capture; default 15000 ms. */
  readonly startTimeoutMs?: number
  /** Called once when the stick is considered removed. */
  readonly onRemoved: (reason: string) => void
  /** Optional diagnostic sink for non-removal stat errors. */
  readonly onError?: (error: unknown) => void
  /** Async stat seam for tests; defaults to `node:fs/promises` stat. */
  readonly stat?: (path: string) => StickStat | Promise<StickStat>
  /** Async key-content seam for tests; defaults to reading `key.json` as UTF-8. */
  readonly readKey?: (path: string) => string | Promise<string>
  /** Clock seam for tests; defaults to `Date.now`. */
  readonly now?: () => number
}

async function defaultStat(path: string): Promise<StickStat> {
  const info = await origFsp.stat(path, { bigint: true })
  return { dev: info.dev, ino: info.ino }
}

async function defaultReadKey(path: string): Promise<string> {
  return await origFsp.readFile(path, 'utf8')
}

function timeoutError(label: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${label} timed out`), { code: 'ETIMEDOUT' })
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(timeoutError(label))
    }, ms)
    timer.unref()
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/** Capture the identity of the data folder and its key file. */
export async function captureStickIdentity(
  dataDir: string,
  stat: (path: string) => StickStat | Promise<StickStat> = defaultStat,
  readKey: (path: string) => string | Promise<string> = defaultReadKey,
): Promise<StickIdentity> {
  const folder = await stat(dataDir)
  const keyPath = join(dataDir, 'key.json')
  const key = await stat(keyPath)
  const keyContent = await readKey(keyPath)
  return { dev: folder.dev, ino: folder.ino, keyDev: key.dev, keyIno: key.ino, keyContent }
}

/**
 * Poll the stick's identity and report a removal once the failure threshold is
 * crossed. The timer is unref'd so it never keeps the process alive.
 */
export class StickWatcher {
  private readonly dataDir: string
  private readonly intervalMs: number
  private readonly failureThreshold: number
  private readonly minFailureMs: number
  private readonly identityChangeThreshold: number
  private readonly identityChangeMinMs: number
  private readonly timeoutMs: number
  private readonly timeoutThreshold: number
  private readonly timeoutMinMs: number
  private readonly startTimeoutMs: number
  private readonly onRemoved: (reason: string) => void
  private readonly onError: ((error: unknown) => void) | undefined
  private readonly stat: (path: string) => StickStat | Promise<StickStat>
  private readonly readKey: (path: string) => string | Promise<string>
  private readonly now: () => number
  private identity: StickIdentity | undefined
  private timer: NodeJS.Timeout | undefined
  private inFlight = false
  private failures = 0
  private firstFailureAt: number | undefined
  private identityFailures = 0
  private firstIdentityFailureAt: number | undefined
  private timeouts = 0
  private firstTimeoutAt: number | undefined
  private removed = false

  /**
   * @param options - data folder, thresholds, and callbacks.
   */
  constructor(options: StickWatchOptions) {
    this.dataDir = options.dataDir
    this.intervalMs = options.intervalMs ?? 1000
    this.failureThreshold = options.failureThreshold ?? 3
    this.minFailureMs = options.minFailureMs ?? 2000
    this.identityChangeThreshold = options.identityChangeThreshold ?? 2
    this.identityChangeMinMs = options.identityChangeMinMs ?? 1000
    this.timeoutMs = options.timeoutMs ?? 1500
    this.timeoutThreshold = options.timeoutThreshold ?? 3
    this.timeoutMinMs = options.timeoutMinMs ?? 30_000
    this.startTimeoutMs = options.startTimeoutMs ?? 15_000
    this.onRemoved = options.onRemoved
    this.onError = options.onError
    this.stat = options.stat ?? defaultStat
    this.readKey = options.readKey ?? defaultReadKey
    this.now = options.now ?? Date.now
  }

  /** Capture the initial identity and start polling. */
  async start(): Promise<void> {
    if (this.timer !== undefined || this.removed) return
    this.identity = await withTimeout(
      captureStickIdentity(this.dataDir, this.stat, this.readKey),
      this.startTimeoutMs,
      'stick identity',
    )
    this.timer = setInterval(() => { void this.checkNow() }, this.intervalMs)
    this.timer.unref()
  }

  /** Stop polling without reporting a removal. */
  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /** Run one asynchronous check; exposed for tests and for a final check. */
  async checkNow(): Promise<void> {
    if (this.removed || this.identity === undefined || this.inFlight) return
    this.inFlight = true
    try {
      await this.runCheck()
    } finally {
      this.inFlight = false
    }
  }

  private async runCheck(): Promise<void> {
    const identity = this.identity
    if (identity === undefined) return
    const now = this.now()
    const keyPath = join(this.dataDir, 'key.json')
    let folder: StickStat
    let key: StickStat
    try {
      folder = await withTimeout(Promise.resolve(this.stat(this.dataDir)), this.timeoutMs, 'stick stat')
      key = await withTimeout(Promise.resolve(this.stat(keyPath)), this.timeoutMs, 'stick key stat')
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ETIMEDOUT') {
        this.recordTimeout(now)
        return
      }
      if (!isRemovalError(error)) this.onError?.(error)
      this.recordFailure(now, error)
      return
    }
    if (folder.dev === identity.dev && folder.ino === identity.ino
      && key.dev === identity.keyDev && key.ino === identity.keyIno) {
      this.resetCounters()
      return
    }
    // The cheap check shows a difference. Confirm with the content of key.json
    // before treating it as another drive: exFAT inode numbers can change
    // while the same stick stays mounted.
    let content: string
    try {
      content = await withTimeout(Promise.resolve(this.readKey(keyPath)), this.timeoutMs, 'stick key read')
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ETIMEDOUT') {
        this.recordTimeout(now)
        return
      }
      if (!isRemovalError(error)) this.onError?.(error)
      this.recordFailure(now, error)
      return
    }
    if (content === identity.keyContent) {
      this.identity = { dev: folder.dev, ino: folder.ino, keyDev: key.dev, keyIno: key.ino, keyContent: content }
      this.resetCounters()
      return
    }
    this.recordIdentityFailure(now)
  }

  private recordFailure(now: number, error: unknown): void {
    this.failures += 1
    this.firstFailureAt ??= now
    if (this.failures >= this.failureThreshold && now - this.firstFailureAt >= this.minFailureMs) {
      const code = (error as NodeJS.ErrnoException | null)?.code ?? 'error'
      this.trigger(`data folder unavailable (${code})`)
    }
  }

  private recordTimeout(now: number): void {
    this.timeouts += 1
    this.firstTimeoutAt ??= now
    if (this.timeouts >= this.timeoutThreshold && now - this.firstTimeoutAt >= this.timeoutMinMs) {
      this.trigger('data folder check timed out')
    }
  }

  private recordIdentityFailure(now: number): void {
    this.identityFailures += 1
    this.firstIdentityFailureAt ??= now
    if (this.identityFailures >= this.identityChangeThreshold
      && now - this.firstIdentityFailureAt >= this.identityChangeMinMs) {
      this.trigger('data folder identity changed')
    }
  }

  private resetCounters(): void {
    this.failures = 0
    this.firstFailureAt = undefined
    this.identityFailures = 0
    this.firstIdentityFailureAt = undefined
    this.timeouts = 0
    this.firstTimeoutAt = undefined
  }

  private trigger(reason: string): void {
    if (this.removed) return
    this.removed = true
    this.stop()
    this.onRemoved(reason)
  }
}
