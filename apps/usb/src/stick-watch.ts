/**
 * Detect that the USB stick was pulled out while the harness is running.
 *
 * The check is a cheap `stat` of the data folder and its key file, not a read
 * of the stick's contents. It compares the device and inode identity captured
 * at unlock, so another drive that takes the same path or Windows drive letter
 * is not mistaken for the stick. A short I/O hiccup must not end a healthy
 * session: removal is reported only after several consecutive failures over a
 * bounded window (default three checks, at least two seconds).
 *
 * @module @deepseek-ai/dsh-usb/stick-watch
 */

import { join } from 'node:path'
import { origFs } from './vault/originals.ts'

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
  /** Called once when the stick is considered removed. */
  readonly onRemoved: (reason: string) => void
  /** Optional diagnostic sink for non-removal stat errors. */
  readonly onError?: (error: unknown) => void
  /** Stat seam for tests; defaults to the original `node:fs` statSync. */
  readonly stat?: (path: string) => StickStat
  /** Clock seam for tests; defaults to `Date.now`. */
  readonly now?: () => number
}

/** Capture the identity of the data folder and its key file. */
export function captureStickIdentity(dataDir: string, stat: (path: string) => StickStat = defaultStat): StickIdentity {
  const folder = stat(dataDir)
  const key = stat(join(dataDir, 'key.json'))
  return { dev: folder.dev, ino: folder.ino, keyDev: key.dev, keyIno: key.ino }
}

function defaultStat(path: string): StickStat {
  const info = origFs.statSync(path, { bigint: true })
  return { dev: info.dev, ino: info.ino }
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
  private readonly onRemoved: (reason: string) => void
  private readonly onError: ((error: unknown) => void) | undefined
  private readonly stat: (path: string) => StickStat
  private readonly now: () => number
  private readonly identity: StickIdentity
  private timer: NodeJS.Timeout | undefined
  private failures = 0
  private firstFailureAt: number | undefined
  private identityFailures = 0
  private firstIdentityFailureAt: number | undefined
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
    this.onRemoved = options.onRemoved
    this.onError = options.onError
    this.stat = options.stat ?? defaultStat
    this.now = options.now ?? Date.now
    this.identity = captureStickIdentity(this.dataDir, this.stat)
  }

  /** Start polling. */
  start(): void {
    if (this.timer !== undefined || this.removed) return
    this.timer = setInterval(() => { this.checkNow() }, this.intervalMs)
    this.timer.unref()
  }

  /** Stop polling without reporting a removal. */
  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /** Run one check immediately; exposed for tests and for a final check. */
  checkNow(): void {
    if (this.removed) return
    const now = this.now()
    let folder: StickStat | undefined
    let key: StickStat | undefined
    try {
      folder = this.stat(this.dataDir)
      key = this.stat(join(this.dataDir, 'key.json'))
    } catch (error) {
      if (!isRemovalError(error)) this.onError?.(error)
      this.failures += 1
      this.firstFailureAt ??= now
      if (this.failures >= this.failureThreshold && now - this.firstFailureAt >= this.minFailureMs) {
        this.trigger(`data folder unavailable (${(error as NodeJS.ErrnoException | null)?.code ?? 'error'})`)
      }
      return
    }
    if (folder.dev !== this.identity.dev || folder.ino !== this.identity.ino
      || key.dev !== this.identity.keyDev || key.ino !== this.identity.keyIno) {
      this.identityFailures += 1
      this.firstIdentityFailureAt ??= now
      if (this.identityFailures >= this.identityChangeThreshold
        && now - this.firstIdentityFailureAt >= this.identityChangeMinMs) {
        this.trigger('data folder identity changed')
      }
      return
    }
    this.failures = 0
    this.firstFailureAt = undefined
    this.identityFailures = 0
    this.firstIdentityFailureAt = undefined
  }

  private trigger(reason: string): void {
    if (this.removed) return
    this.removed = true
    this.stop()
    this.onRemoved(reason)
  }
}
