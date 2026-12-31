/** Owner-side peer approval state, actions, and pushed-event updates. */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { isAbsent } from './stick-access-controller.ts'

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

/** Answer payload for one pending approval or question. */
export type PeerApprovalAnswer =
  | { readonly outcome: 'allowed-once' | 'rejected' }
  | { readonly answers: { readonly answers: readonly PeerApprovalAnswerItem[] } }

/** Result of answering one pending approval or question. */
export type PeerApprovalAnswerResult = RemoteResult<{
  readonly accepted: boolean
  readonly askId: string
  readonly reason?: 'unreachable' | 'refused' | 'already-settled'
}>

/** Owner-only peer approval methods. */
export interface PeerApprovalsApi {
  list(): Promise<RemoteResult<{ readonly approvals: readonly PeerApprovalItem[] }>>
  answer(request: { readonly askId: string } & PeerApprovalAnswer): Promise<PeerApprovalAnswerResult>
}

/** HTTP-seam implementation of the owner-only peerApprovals namespace. */
export class HttpPeerApprovalsApi implements PeerApprovalsApi {
  private readonly fetchImpl: typeof fetch

  /** @param fetchImpl - the page's authenticated fetch. */
  constructor(fetchImpl: typeof fetch = globalThis.fetch) {
    // Native fetch throws "Illegal invocation" unless called with its window
    // receiver; keep a bound copy instead of storing the bare function.
    this.fetchImpl = fetchImpl.bind(globalThis)
  }

  /** @returns pending approvals from the Host. */
  list(): Promise<RemoteResult<{ readonly approvals: readonly PeerApprovalItem[] }>> {
    return this.call('peerApprovals/list', {})
  }

  /** @param request - ask id and outcome or question answers. @returns whether the Host accepted it. */
  answer(request: { readonly askId: string } & PeerApprovalAnswer): Promise<PeerApprovalAnswerResult> {
    return this.call('peerApprovals/answer', request)
  }

  private async call<T>(endpoint: string, payload: Record<string, unknown>): Promise<RemoteResult<T>> {
    const base = typeof document === 'undefined' ? 'http://localhost/' : document.baseURI
    const url = new URL(`api/${endpoint}`, base)
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: globalThis.crypto.randomUUID(),
          method: endpoint,
          payload: { args: Object.keys(payload).length === 0 ? {} : { request: payload } },
        }),
      })
      if (!response.ok) {
        const code = response.status === 404 ? 'gateway/service-unavailable' : 'gateway/internal'
        return { ok: false, error: Object.assign(new Error(`Peer approvals request failed (HTTP ${String(response.status)})`), { isDSHRemoteError: true, code, details: {} }) as never }
      }
      const body = await response.json() as {
        result?: { ok: true; value: T } | { ok: false; error: { code?: string; message?: string; details?: unknown } }
      }
      if (body.result === undefined) {
        return { ok: false, error: Object.assign(new Error('Peer approvals request returned no result'), { isDSHRemoteError: true, code: 'gateway/internal', details: {} }) as never }
      }
      if (!body.result.ok) {
        return { ok: false, error: Object.assign(new Error(body.result.error.message ?? 'Peer approvals request failed'), { isDSHRemoteError: true, code: body.result.error.code ?? 'gateway/internal', details: body.result.error.details ?? {} }) as never }
      }
      return { ok: true, value: body.result.value }
    } catch (error) {
      return { ok: false, error: Object.assign(error instanceof Error ? error : new Error(String(error)), { isDSHRemoteError: true, code: 'gateway/internal', details: {} }) as never }
    }
  }
}

/** Brief outcome shown by the peer approval overlay. */
export type PeerApprovalsNotice =
  | { readonly kind: 'already-settled' }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'failed'; readonly detail?: string }

/** State rendered by the peer approval overlay. */
export interface PeerApprovalsState {
  /** `absent`: this Host does not expose peer approvals, so nothing is shown. */
  phase: 'loading' | 'ready' | 'absent' | 'failed'
  approvals: readonly PeerApprovalItem[]
  answering: string | null
  notice: PeerApprovalsNotice | null
}

/** Injection face for the peer approval overlay. */
export interface PeerApprovalsFace {
  readonly hooks: { readonly peerApprovals: SnapshotStore<PeerApprovalsState> }
  loadPeerApprovals: () => void
  answerPeerApproval: (askId: string, outcome: 'allowed-once' | 'rejected') => void
  answerPeerApprovalQuestion: (askId: string, answers: { readonly answers: readonly PeerApprovalAnswerItem[] }) => void
  dismissPeerApprovalNotice: () => void
}

const EMPTY: PeerApprovalsState = {
  phase: 'loading',
  approvals: [],
  answering: null,
  notice: null,
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sortApprovals(approvals: readonly PeerApprovalItem[]): readonly PeerApprovalItem[] {
  return [...approvals].sort((left, right) => left.createdAt - right.createdAt || left.askId.localeCompare(right.askId))
}

/** Owns the owner-side peer approval list and answer mutations. */
export class PeerApprovalsController {
  readonly store = createSnapshotStore<PeerApprovalsState>(EMPTY)
  /** Counts pushed refreshes, so a slower read never replaces a newer one. */
  private reads = 0

  /** @param remote - generated owner-only peer approval methods. */
  constructor(private readonly remote: PeerApprovalsApi) {}

  /** Stable actions bound to the overlay. */
  inject(): PeerApprovalsFace {
    return {
      hooks: { peerApprovals: this.store },
      loadPeerApprovals: () => { void this.load() },
      answerPeerApproval: (askId, outcome) => { void this.answerNow(askId, { outcome }) },
      answerPeerApprovalQuestion: (askId, answers) => { void this.answerNow(askId, { answers }) },
      dismissPeerApprovalNotice: () => { this.store.update((state) => { state.notice = null }) },
    }
  }

  /** Read the pending list; an older Host without the namespace becomes absent. */
  async load(): Promise<void> {
    const read = ++this.reads
    try {
      const result = await this.remote.list()
      if (read !== this.reads) return
      if (!result.ok) throw result.error
      this.store.update((state) => {
        const previousIds = new Set(state.approvals.map(approval => approval.askId))
        const hasNew = result.value.approvals.some(approval => !previousIds.has(approval.askId))
        state.approvals = sortApprovals(result.value.approvals)
        state.phase = 'ready'
        if (hasNew) state.notice = null
      })
    } catch (error) {
      if (read !== this.reads) return
      const absent = isAbsent(error)
      this.store.update((state) => {
        const hadCards = state.approvals.length > 0
        state.approvals = []
        state.phase = absent && !hadCards ? 'absent' : 'failed'
        if (hadCards && !absent) state.notice = { kind: 'failed', detail: messageOf(error) }
      })
    }
  }

  /** Apply one pushed pending count without polling. */
  consumeChanged(pending: number): void {
    // A zero count means every card is gone; clear before the refresh lands so
    // the overlay disappears immediately.
    if (pending === 0) {
      this.store.update((state) => { state.approvals = [] })
    }
    void this.load()
  }

  private async answerNow(askId: string, answer: PeerApprovalAnswer): Promise<void> {
    this.store.update((state) => { state.answering = askId })
    try {
      const result = await this.remote.answer({ askId, ...answer })
      if (!result.ok) throw result.error
      const reason = result.value.accepted ? undefined : result.value.reason
      const keepCard = reason === 'unreachable' || reason === 'refused'
      this.store.update((state) => {
        if (!keepCard) state.approvals = state.approvals.filter(approval => approval.askId !== askId)
        state.notice = result.value.accepted
          ? null
          : reason === 'unreachable'
            ? { kind: 'unreachable' }
            : reason === 'refused' ? { kind: 'refused' } : { kind: 'already-settled' }
      })
      await this.load()
    } catch (error) {
      this.store.update((state) => {
        state.notice = { kind: 'failed', detail: messageOf(error) }
      })
    } finally {
      this.store.update((state) => { state.answering = null })
    }
  }
}
