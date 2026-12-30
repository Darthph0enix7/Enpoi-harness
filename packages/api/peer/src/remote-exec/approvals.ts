/**
 * Host-wide approvals page for native remote execution (`peerApprovals`).
 *
 * On a normal host there is no USB stick page, so an `ask`-mode exec/write
 * needs a place for the owner to see and answer it. This service is that
 * page: it implements `ctx.peerExecApprovalPage` when no other page exists
 * (the stick's own page keeps winning), lists pending asks through the
 * owner-only `peerApprovals` Remote namespace, and emits
 * `peer-approvals/changed` so Web and TUI refresh without polling.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/approvals
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  MAX_APPROVAL_TEXT_CHARS,
  sanitizeApprovalText,
  sanitizeDisplayText,
} from './approval-text.ts'
import type {
  PeerApprovalAnswerRequest,
  PeerApprovalAnswerValue,
  PeerApprovalsListValue,
  PeerApprovalView,
  PeerExecApprovalDecision,
  PeerExecApprovalPage,
  PeerExecApprovalRequest,
} from './types.ts'

/** A page object that the stick's own page is allowed to replace. */
export interface HostWideApprovalPage extends PeerExecApprovalPage {
  readonly hostWideDefault: true
  /** Let the stick's own page take over without re-registering the service. */
  setDelegate?(delegate: PeerExecApprovalPage | undefined): void
}

interface PendingApprovalEntry {
  readonly view: PeerApprovalView
  readonly resolve: (decision: PeerExecApprovalDecision) => void
  readonly signal: AbortSignal
  readonly onAbort: () => void
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Pending host-wide exec approvals changed (arrived, answered, or
     * withdrawn). The payload is the current pending count.
     * @param event - pending count.
     * @mode emit
     */
    'peer-approvals/changed'(event: { readonly pending: number }): void
  }
}

/**
 * Owner-only host-wide approvals service (wire namespace `peerApprovals`).
 * @typert service peerApprovalsService
 */
export class PeerApprovalsService extends TypertRemoteService {
  private readonly pending = new Map<string, PendingApprovalEntry>()
  /** The page object this service provides when no other page exists. */
  readonly page: HostWideApprovalPage

  /**
   * @param ctx - owning context.
   */
  constructor(ctx: Context) {
    super(ctx, 'peerApprovalsService', { namespace: 'peerApprovals' })
    let delegate: PeerExecApprovalPage | undefined
    this.page = {
      hostWideDefault: true,
      request: (request, signal) => delegate === undefined
        ? this.requestApproval(request, signal)
        : delegate.request(request, signal),
      setDelegate: (next) => { delegate = next },
    }
    const existing = (ctx as unknown as { get?: (key: string) => unknown }).get?.('peerExecApprovalPage')
    if (existing === undefined) ctx.provide('peerExecApprovalPage', this.page)
    ctx.effect(() => () => {
      for (const askId of [...this.pending.keys()]) this.settleApproval(askId, 'unavailable')
    }, 'peer-approvals: settle pending approvals')
  }

  /**
   * List pending approvals for the owner's Web/TUI page.
   * @returns pending approval views, oldest first.
   */
  @Remote('list')
  list(): PeerApprovalsListValue {
    this.requireOwner()
    const approvals = [...this.pending.values()]
      .map(entry => entry.view)
      .sort((left, right) => left.createdAt - right.createdAt)
    return { approvals }
  }

  /**
   * Answer one pending approval. First answer wins; a late answer is refused
   * with `accepted: false` and never changes the settled decision.
   * @param request - ask id and outcome.
   * @returns acceptance.
   */
  @Remote('answer')
  answer(request: PeerApprovalAnswerRequest): PeerApprovalAnswerValue {
    this.requireOwner()
    const askId = typeof request?.askId === 'string' ? request.askId : ''
    if (askId === '') throw new RemoteError('gateway/bad-request', 'answer requires an askId', {})
    if (request.outcome !== 'allowed-once' && request.outcome !== 'rejected') {
      throw new RemoteError('gateway/bad-request', 'outcome must be allowed-once or rejected', {})
    }
    return { accepted: this.settleApproval(askId, request.outcome), askId }
  }

  /**
   * Register a caller-side local ask (an outgoing exec/write from this host to
   * a paired target) so the owner's Web/TUI can answer it through the same
   * peerApprovals page. The view's `caller` names the target device.
   * @param request - ask details; `caller.name` is the target device.
   * @param signal - lifetime of the local card.
   * @returns the owner's decision.
   */
  registerLocalAsk(request: PeerExecApprovalRequest, signal: AbortSignal): Promise<PeerExecApprovalDecision> {
    return this.requestApproval(request, signal)
  }

  private requestApproval(request: PeerExecApprovalRequest, signal: AbortSignal): Promise<PeerExecApprovalDecision> {
    if (signal.aborted) return Promise.resolve('unavailable')
    const tooLarge = (value: string | undefined): boolean => value !== undefined && value.length > MAX_APPROVAL_TEXT_CHARS
    if (tooLarge(request.command) || tooLarge(request.path) || tooLarge(request.cwd) || tooLarge(request.reason)) {
      return Promise.resolve('too-large')
    }
    const askId = request.askId ?? randomUUID()
    const view: PeerApprovalView = {
      askId,
      kind: request.kind,
      caller: sanitizeDisplayText(request.caller.name, 128),
      ...(request.command === undefined ? {} : { command: sanitizeApprovalText(request.command) }),
      ...(request.path === undefined ? {} : { path: sanitizeApprovalText(request.path) }),
      ...(request.cwd === undefined ? {} : { cwd: sanitizeApprovalText(request.cwd) }),
      createdAt: request.createdAt ?? Date.now(),
    }
    return new Promise<PeerExecApprovalDecision>((resolve) => {
      const onAbort = (): void => { this.settleApproval(askId, 'unavailable') }
      this.pending.set(askId, { view, resolve, signal, onAbort })
      signal.addEventListener('abort', onAbort, { once: true })
      this.emitChange()
    })
  }

  private settleApproval(askId: string, decision: PeerExecApprovalDecision): boolean {
    const entry = this.pending.get(askId)
    if (entry === undefined) return false
    this.pending.delete(askId)
    entry.signal.removeEventListener('abort', entry.onAbort)
    entry.resolve(decision)
    this.emitChange()
    return true
  }

  private emitChange(): void {
    try { this.ctx.emit('peer-approvals/changed', { pending: this.pending.size }) } catch { /* no forwarder mounted */ }
  }

  private requireOwner(): void {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new RemoteError('peer/forbidden', 'only the owner device may manage peer approvals', { reason: 'owner-only' })
    }
  }
}
