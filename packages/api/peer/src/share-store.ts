/**
 * Durable set of Sessions a human has explicitly shared with paired devices.
 *
 * A pairing with `sessionAccess: shared` discovers only these Sessions (plus
 * the Session it is already bound to). The flag is host-owned metadata, not a
 * pairing-table edit, so it survives pairing reloads and never rewrites the
 * operator-authored YAML. Writes are atomic and private (0600); a corrupt or
 * unavailable file degrades to "nothing shared" rather than failing the peer
 * surface.
 *
 * @module @deepseek-ai/dsh-api-peer/share-store
 */

import { readFileSync, statSync } from 'node:fs'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { SessionId as sessionIdOf } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** On-disk document shape. */
interface PeerSharesFile {
  readonly version: 1
  readonly shared: readonly string[]
}

const PRIVATE_MODE = 0o600
const DIR_MODE = 0o700

/**
 * Read/modify the shared-Session set. The store keeps the last valid snapshot
 * in memory and re-reads the file when it changes size or mtime.
 */
export class PeerSessionShareStore {
  private snapshot: Set<SessionId> = new Set()
  private stamp: { mtimeMs: number; size: number } | undefined
  private writeChain: Promise<void> = Promise.resolve()

  /**
   * @param path - absolute JSON path owned exclusively by this store.
   * @param onWarning - sink for a rejected reload or write (never throws).
   */
  constructor(
    private readonly path: string,
    private readonly onWarning?: (message: string) => void,
  ) {}

  /** The current shared set, re-reading the file when it changed. */
  all(): ReadonlySet<SessionId> {
    this.reload()
    return this.snapshot
  }

  /** Whether one Session is shared. */
  has(sessionId: SessionId): boolean {
    return this.all().has(sessionId)
  }

  /**
   * Set or clear one Session's shared flag.
   * @param sessionId - Session to mark.
   * @param shared - desired state.
   * @returns the applied state.
   */
  async set(sessionId: SessionId, shared: boolean): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      this.reload()
      const next = new Set(this.snapshot)
      if (shared) next.add(sessionId)
      else next.delete(sessionId)
      const document: PeerSharesFile = { version: 1, shared: [...next].sort() }
      await writeFileAtomic(this.path, `${JSON.stringify(document, undefined, 2)}\n`, {
        mode: PRIVATE_MODE,
        dirMode: DIR_MODE,
      })
      this.snapshot = next
      this.stamp = undefined
      return shared
    }
    const chained = this.writeChain.then(run, run)
    this.writeChain = chained.then(() => undefined, () => undefined)
    return chained
  }

  private reload(): void {
    let stat: { mtimeMs: number; size: number }
    try {
      const value = statSync(this.path)
      stat = { mtimeMs: value.mtimeMs, size: value.size }
    } catch {
      this.snapshot = new Set()
      this.stamp = undefined
      return
    }
    if (this.stamp?.mtimeMs === stat.mtimeMs && this.stamp.size === stat.size) return
    this.stamp = stat
    try {
      const raw: unknown = JSON.parse(readFileSync(this.path, 'utf8'))
      if (typeof raw !== 'object' || raw === null || (raw as { version?: unknown }).version !== 1
        || !Array.isArray((raw as { shared?: unknown }).shared)) {
        throw new Error('expected {version: 1, shared: [...]}')
      }
      const values = (raw as { shared: unknown[] }).shared
      const next = new Set<SessionId>()
      for (const value of values) {
        if (typeof value === 'string' && value !== '') next.add(sessionIdOf(value))
      }
      this.snapshot = next
    } catch (error) {
      this.onWarning?.(`peer-api: session share file ${this.path} ignored: ${String(error)}`)
      this.snapshot = new Set()
    }
  }
}
