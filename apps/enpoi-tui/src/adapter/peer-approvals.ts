/**
 * Host-wide peer approval state for the terminal UI.
 *
 * The Host exposes the owner-only `peerApprovals` namespace (`list`/`answer`)
 * and forwards `peer-approvals/changed` with the current pending count. The
 * store rides the session's existing `EnpoiClient`, refreshes on the event,
 * on reconnect, and after answering, and polls as a fallback. A Host without
 * the namespace becomes `absent` and renders nothing.
 * @module adapter/peer-approvals
 */

import type { EnpoiClient } from '../agent/enpoi-client.js'

/** One pending approval from a paired device. */
export interface PeerApprovalItem {
  readonly askId: string
  readonly kind: 'exec' | 'write'
  readonly caller: string
  readonly command?: string
  readonly path?: string
  readonly cwd?: string
  readonly createdAt: number
}

/** Brief outcome shown by the panel. */
export type PeerApprovalsNotice =
  | { readonly kind: 'already-settled' }
  | { readonly kind: 'failed'; readonly detail: string }

/** Snapshot rendered by the panel. */
export interface PeerApprovalsSnapshot {
  /** `absent`: this Host does not expose peer approvals, so nothing is shown. */
  readonly phase: 'idle' | 'ready' | 'absent' | 'failed'
  readonly approvals: readonly PeerApprovalItem[]
  readonly answering: string | null
  readonly notice: PeerApprovalsNotice | null
}

function isAbsent(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null | undefined)?.code
  return code === 'gateway/service-unavailable' || code === 'gateway/invocation-unavailable'
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sortApprovals(approvals: readonly PeerApprovalItem[]): readonly PeerApprovalItem[] {
  return [...approvals].sort((left, right) => left.createdAt - right.createdAt || left.askId.localeCompare(right.askId))
}

/** Owns the peer approval list and answer mutations for one TUI process. */
export class PeerApprovalsStore {
  private client: EnpoiClient | undefined
  private snapshot: PeerApprovalsSnapshot = { phase: 'idle', approvals: [], answering: null, notice: null }
  private readonly listeners = new Set<() => void>()
  /** Counts reads, so a slower answer never replaces a newer one. */
  private reads = 0

  /** Bind the session's live client; the store reuses its connection. */
  bindClient(client: EnpoiClient): void {
    this.client = client
    void this.refresh()
  }

  /** Drop the client when its session disposes. */
  unbindClient(client: EnpoiClient): void {
    if (this.client === client) this.client = undefined
  }

  /** Subscribe to snapshot changes (`useSyncExternalStore` contract). */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Current snapshot; stable between mutations. */
  getSnapshot = (): PeerApprovalsSnapshot => this.snapshot

  private update(patch: Partial<PeerApprovalsSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of [...this.listeners]) listener()
  }

  /** Read the pending list; an older Host without the namespace becomes absent. */
  async refresh(): Promise<void> {
    const client = this.client
    if (client === undefined) return
    const read = ++this.reads
    try {
      const value = await client.rpc('peerApprovals/list', {}) as { readonly approvals?: readonly PeerApprovalItem[] }
      if (read !== this.reads) return
      const approvals = Array.isArray(value?.approvals) ? value.approvals : []
      const previousIds = new Set(this.snapshot.approvals.map(item => item.askId))
      const hasNew = approvals.some(item => !previousIds.has(item.askId))
      this.update({
        phase: 'ready',
        approvals: sortApprovals(approvals),
        ...(hasNew ? { notice: null } : {}),
      })
    } catch (error) {
      if (read !== this.reads) return
      if (isAbsent(error)) this.update({ phase: 'absent', approvals: [] })
      else this.update({ phase: 'failed' })
    }
  }

  /** Apply one pushed pending count without polling. */
  consumeChanged(pending: number): void {
    if (pending === 0) this.update({ approvals: [] })
    void this.refresh()
  }

  /** Answer one request; a stale answer removes the card with a short note. */
  async answer(askId: string, outcome: 'allowed-once' | 'rejected'): Promise<void> {
    const client = this.client
    if (client === undefined) return
    this.update({ answering: askId })
    try {
      const value = await client.rpc('peerApprovals/answer', { request: { askId, outcome } }) as { readonly accepted?: boolean }
      this.update({
        approvals: this.snapshot.approvals.filter(item => item.askId !== askId),
        notice: value?.accepted === false ? { kind: 'already-settled' } : null,
      })
      await this.refresh()
    } catch (error) {
      this.update({ notice: { kind: 'failed', detail: messageOf(error) } })
    } finally {
      this.update({ answering: null })
    }
  }

  /** Hide the current notice. */
  dismissNotice(): void {
    this.update({ notice: null })
  }

  /** Refresh now and on an interval; returns the stop function. */
  startPolling(intervalMs = 3_000): () => void {
    void this.refresh()
    const timer = setInterval(() => { void this.refresh() }, intervalMs)
    return () => { clearInterval(timer) }
  }
}

/** One store per TUI process; the session binds its client. */
export const peerApprovalsStore = new PeerApprovalsStore()
