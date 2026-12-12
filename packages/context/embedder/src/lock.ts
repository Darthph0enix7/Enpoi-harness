/**
 * Single-writer lock for one model download (D3 §10, D4 Phase 4b).
 *
 * Two hosts (or one host and a background updater) can race to download the
 * same model. The lock is an atomically-created file holding the owner PID and
 * start time. A lock whose owner process is gone is stale and is reclaimed;
 * a live owner makes the caller fail fast instead of corrupting `.part` files.
 *
 * @module @deepseek-ai/dsh-embedder/lock
 */

import { readFile, rm, writeFile } from 'node:fs/promises'

/** A held lock. */
export interface LockHandle {
  readonly path: string
  release: () => Promise<void>
}

/** Raised when a live process already owns the lock. */
export class LockBusyError extends Error {
  override readonly name = 'LockBusyError'
  /** @param path - lock file path. @param owner - PID recorded by the owner. */
  constructor(readonly path: string, readonly owner: number | undefined) {
    super(`lock ${path} is held by live process ${String(owner ?? 'unknown')}`)
  }
}

/** Whether a PID belongs to a running process (best effort). */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as { code?: string }).code === 'EPERM'
  }
}

function parseOwner(text: string): number | undefined {
  const first = text.split('\n')[0]?.trim() ?? ''
  const pid = Number(first)
  return Number.isInteger(pid) && pid > 0 ? pid : undefined
}

/** Options for {@link acquireLock}. */
export interface AcquireLockOptions {
  /** Called when a stale lock is reclaimed (tests/diagnostics). */
  onStale?: (path: string, owner: number | undefined) => void
}

/**
 * Acquire an exclusive lock at `path`, reclaiming a stale one.
 * @param path - lock file path (created with `wx`).
 * @param options - diagnostics hooks.
 * @returns the held lock; call `release()` in a `finally`.
 * @throws {LockBusyError} when a live process owns the lock.
 */
export async function acquireLock(path: string, options: AcquireLockOptions = {}): Promise<LockHandle> {
  const body = `${process.pid}\n${new Date().toISOString()}\n`
  const release = async (): Promise<void> => {
    try {
      const owner = parseOwner(await readFile(path, 'utf8'))
      // Only the owner may remove the lock; a reclaimed lock may now belong to
      // another process.
      if (owner !== undefined && owner !== process.pid) return
    } catch {
      return
    }
    await rm(path, { force: true })
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(path, body, { flag: 'wx', mode: 0o600 })
      return { path, release }
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') throw error
      let owner: number | undefined
      try {
        owner = parseOwner(await readFile(path, 'utf8'))
      } catch {
        owner = undefined
      }
      if (owner !== undefined && owner !== process.pid && isProcessAlive(owner)) {
        throw new LockBusyError(path, owner)
      }
      // Stale or self-owned: remove and retry once.
      options.onStale?.(path, owner)
      await rm(path, { force: true })
    }
  }
  throw new LockBusyError(path, undefined)
}
