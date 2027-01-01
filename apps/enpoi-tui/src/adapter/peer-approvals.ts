/**
 * Host-wide peer approval state for the terminal UI.
 *
 * The Host exposes the owner-only `peerApprovals` namespace (`list`/`answer`)
 * and forwards `peer-approvals/changed` with the current pending count. The
 * store rides the live sessions' `EnpoiClient`s, refreshes on the event, on
 * reconnect, and after answering, and uses a slow fallback poll that pauses
 * while the terminal is blurred. A Host without the namespace becomes
 * `absent`, stops polling, and renders nothing.
 * @module adapter/peer-approvals
 */

import type { EnpoiClient } from '../agent/enpoi-client.js'
import { getTerminalFocused, subscribeTerminalFocus } from '../ink/terminal-focus-state.js'

/** Who started the chat or sent its current query. */
export interface PeerApprovalRequester {
  readonly kind: 'user' | 'agent'
  readonly sessionId?: string
  readonly device?: string
}

/** One question item shown on an owner approval card. */
export interface PeerApprovalQuestion {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly multiSelect?: boolean
  readonly options?: readonly { readonly label: string; readonly description?: string; readonly optionId?: string }[]
}

/** One pending approval or question from a paired device or a chat. */
export interface PeerApprovalItem {
  readonly askId: string
  readonly kind: 'exec' | 'write' | 'approval' | 'question'
  readonly caller: string
  readonly command?: string
  readonly path?: string
  readonly cwd?: string
  readonly createdAt: number
  readonly sessionId?: string
  readonly device?: string
  readonly requester?: PeerApprovalRequester
  readonly needsUser?: boolean
  readonly reason?: string
  readonly needsUserReason?: string
  readonly toolName?: string
  readonly summary?: string
  readonly questions?: readonly PeerApprovalQuestion[]
  readonly source?: 'local' | 'remote'
  readonly host?: string
  readonly deviceId?: string
  readonly offline?: boolean
}

/** One structured question answer item. */
export interface PeerApprovalAnswerItem {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

/** Brief outcome shown by the panel. */
export type PeerApprovalsNotice =
  | { readonly kind: 'already-settled' }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'refused' }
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
  /** Live session clients; the most recently bound one is active. */
  private readonly clients = new Set<EnpoiClient>()
  private activeClient: EnpoiClient | undefined
  private snapshot: PeerApprovalsSnapshot = { phase: 'idle', approvals: [], answering: null, notice: null }
  private readonly listeners = new Set<() => void>()
  /** Counts reads, so a slower answer never replaces a newer one. */
  private reads = 0
  /** Counts active-client changes, so a late answer from an old client is ignored. */
  private generation = 0
  private pollingRequested = false
  private pollIntervalMs = 30_000
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private focusUnsubscribe: (() => void) | undefined

  /** Bind a live session client; the store reuses its connection. */
  bindClient(client: EnpoiClient): void {
    this.clients.add(client)
    this.activeClient = client
    this.generation += 1
    this.reads += 1
    this.update({ answering: null })
    void this.refresh()
  }

  /** Drop a client; fall back to another live one, or clear the cards. */
  unbindClient(client: EnpoiClient): void {
    if (!this.clients.delete(client)) return
    if (this.activeClient !== client) return
    const next = [...this.clients].at(-1)
    this.activeClient = next
    this.generation += 1
    this.reads += 1
    if (next === undefined) {
      this.stopPolling()
      this.update({ phase: 'idle', approvals: [], answering: null, notice: null })
      return
    }
    this.update({ answering: null })
    void this.refresh()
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
    const client = this.activeClient
    if (client === undefined) return
    const generation = this.generation
    const read = ++this.reads
    try {
      const value = await client.rpc('peerApprovals/list', {}) as { readonly approvals?: readonly PeerApprovalItem[] }
      if (generation !== this.generation || read !== this.reads) return
      const approvals = Array.isArray(value?.approvals) ? value.approvals : []
      const previousIds = new Set(this.snapshot.approvals.map(item => item.askId))
      const hasNew = approvals.some(item => !previousIds.has(item.askId))
      this.update({
        phase: 'ready',
        approvals: sortApprovals(approvals),
        ...(hasNew ? { notice: null } : {}),
      })
      this.ensurePolling()
    } catch (error) {
      if (generation !== this.generation || read !== this.reads) return
      if (isAbsent(error)) {
        this.update({ phase: 'absent', approvals: [], notice: null })
        this.stopPolling()
        return
      }
      const hadCards = this.snapshot.approvals.length > 0
      this.update({
        phase: 'failed',
        approvals: [],
        ...(hadCards ? { notice: { kind: 'failed', detail: messageOf(error) } } : {}),
      })
      this.ensurePolling()
    }
  }

  /** Apply one pushed pending count without polling. */
  consumeChanged(pending: number): void {
    if (pending === 0) this.update({ approvals: [] })
    void this.refresh()
  }

  /** Answer one approval request; a stale answer removes the card with a short note. */
  async answer(askId: string, outcome: 'allowed-once' | 'rejected'): Promise<void> {
    await this.answerWith(askId, { outcome })
  }

  /** Answer one question request with structured selections. */
  async answerQuestion(askId: string, answers: { readonly answers: readonly PeerApprovalAnswerItem[] }): Promise<void> {
    await this.answerWith(askId, { answers })
  }

  private async answerWith(askId: string, answer: { readonly outcome: 'allowed-once' | 'rejected' } | { readonly answers: { readonly answers: readonly PeerApprovalAnswerItem[] } }): Promise<void> {
    const client = this.activeClient
    if (client === undefined) return
    const generation = this.generation
    this.update({ answering: askId })
    try {
      const value = await client.rpc('peerApprovals/answer', { request: { askId, ...answer } }) as {
        readonly accepted?: boolean
        readonly reason?: 'unreachable' | 'refused' | 'already-settled'
      }
      if (generation !== this.generation) return
      const reason = value.accepted === false ? value.reason : undefined
      const keepCard = reason === 'unreachable' || reason === 'refused'
      this.update({
        ...(keepCard ? {} : { approvals: this.snapshot.approvals.filter(item => item.askId !== askId) }),
        notice: value.accepted === false
          ? reason === 'unreachable'
            ? { kind: 'unreachable' }
            : reason === 'refused' ? { kind: 'refused' } : { kind: 'already-settled' }
          : null,
      })
      await this.refresh()
    } catch (error) {
      if (generation !== this.generation) return
      this.update({ notice: { kind: 'failed', detail: messageOf(error) } })
    } finally {
      if (generation === this.generation) this.update({ answering: null })
    }
  }

  /** Hide the current notice. */
  dismissNotice(): void {
    this.update({ notice: null })
  }

  /**
   * Refresh now and on a slow fallback interval. The timer stops while the
   * Host is absent and while the terminal is blurred; a reconnect refresh
   * restarts it. Returns the stop function.
   */
  startPolling(intervalMs = 30_000): () => void {
    this.pollingRequested = true
    this.pollIntervalMs = intervalMs
    this.focusUnsubscribe ??= subscribeTerminalFocus(() => {
      if (getTerminalFocused() && this.snapshot.phase === 'ready') void this.refresh()
    })
    this.ensurePolling()
    void this.refresh()
    return () => {
      this.pollingRequested = false
      this.stopPolling()
      this.focusUnsubscribe?.()
      this.focusUnsubscribe = undefined
    }
  }

  private ensurePolling(): void {
    if (!this.pollingRequested || this.activeClient === undefined || this.snapshot.phase === 'absent' || this.pollTimer !== undefined) return
    this.pollTimer = setInterval(() => {
      if (!getTerminalFocused()) return
      if (this.snapshot.phase === 'absent' || this.activeClient === undefined) {
        this.stopPolling()
        return
      }
      void this.refresh()
    }, this.pollIntervalMs)
    this.pollTimer.unref?.()
  }

  private stopPolling(): void {
    if (this.pollTimer === undefined) return
    clearInterval(this.pollTimer)
    this.pollTimer = undefined
  }
}

/** Hide a local ask for the open chat, which already renders its own prompt. */
export function visiblePeerApprovals(
  approvals: readonly PeerApprovalItem[],
  openSessionId: string | undefined,
): readonly PeerApprovalItem[] {
  if (openSessionId === undefined) return approvals
  return approvals.filter(item =>
    !(item.source === 'local' && item.sessionId !== undefined && item.sessionId === openSessionId))
}

/** One store per TUI process; the sessions bind their clients. */
export const peerApprovalsStore = new PeerApprovalsStore()

/** How long Allow stays blocked after the first displayed card changes. */
export const PEER_APPROVAL_ALLOW_GUARD_MS = 700
/** Minimum gap between handled peer-approval shortcut presses (key repeat guard). */
export const PEER_APPROVAL_KEY_COOLDOWN_MS = 300

/** Outcome of a key or click aimed at the displayed peer approval card. */
export type PeerApprovalAnswerResult = 'answered' | 'blocked' | 'none'

/**
 * View state for the non-modal peer approval panel: which card is displayed,
 * the Allow guard after it changes, the expanded-text toggle, and the key
 * repeat cooldown. Keys and clicks both go through {@link answerDisplayed},
 * so they always target the card the user saw.
 */
export class PeerApprovalsView {
  private displayed: { readonly askId: string | undefined; readonly since: number } = { askId: undefined, since: 0 }
  private expanded = false
  private lastKeyAt = 0
  private readonly listeners = new Set<() => void>()

  /** @param store - approval store the view answers through. */
  constructor(private readonly store: PeerApprovalsStore = peerApprovalsStore) {}

  /** Subscribe to expanded-state changes (`useSyncExternalStore` contract). */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Whether the full text is expanded. */
  getExpanded = (): boolean => this.expanded

  /** Record the first card currently on screen; a changed askId restarts the Allow guard. */
  setDisplayed(askId: string | undefined, now = Date.now()): void {
    if (this.displayed.askId === askId) return
    this.displayed = { askId, since: now }
    if (askId === undefined) this.setExpanded(false)
  }

  /** The card currently displayed and when it appeared. */
  getDisplayed(): { readonly askId: string | undefined; readonly since: number } {
    return this.displayed
  }

  /** Whether a card is currently displayed. */
  hasDisplayed(): boolean {
    return this.displayed.askId !== undefined
  }

  /** Whether Allow is still blocked after the displayed card changed. */
  isAllowGuarded(now = Date.now()): boolean {
    return this.displayed.askId !== undefined && now - this.displayed.since < PEER_APPROVAL_ALLOW_GUARD_MS
  }

  /**
   * Answer the card that was displayed. A missing card, an in-flight answer,
   * or the Allow guard blocks the action without touching a different card.
   */
  answerDisplayed(outcome: 'allowed-once' | 'rejected', now = Date.now()): PeerApprovalAnswerResult {
    const snapshot = this.store.getSnapshot()
    const askId = this.displayed.askId
    if (askId === undefined || snapshot.approvals.length === 0) return 'none'
    if (snapshot.answering !== null) return 'blocked'
    if (!snapshot.approvals.some(item => item.askId === askId)) return 'blocked'
    if (outcome === 'allowed-once' && now - this.displayed.since < PEER_APPROVAL_ALLOW_GUARD_MS) return 'blocked'
    void this.store.answer(askId, outcome)
    return 'answered'
  }

  /** Whether a peer-approval shortcut may run now (ignores key repeats). */
  canHandleKey(now = Date.now()): boolean {
    return now - this.lastKeyAt >= PEER_APPROVAL_KEY_COOLDOWN_MS
  }

  /** Record that a peer-approval shortcut was handled. */
  markKeyHandled(now = Date.now()): void {
    this.lastKeyAt = now
  }

  /** Toggle the full-text view; false when no card is displayed. */
  toggleExpanded(): boolean {
    if (this.displayed.askId === undefined) return false
    this.setExpanded(!this.expanded)
    return true
  }

  /** Set the full-text view. */
  setExpanded(value: boolean): void {
    if (this.expanded === value) return
    this.expanded = value
    for (const listener of [...this.listeners]) listener()
  }
}

/** One view per TUI process; the panel and Chat shortcuts share it. */
export const peerApprovalsView = new PeerApprovalsView()
