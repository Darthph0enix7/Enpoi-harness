/**
 * Host-wide approvals page for native remote execution and session asks
 * (`peerApprovals`).
 *
 * On a normal host there is no USB stick page, so an `ask`-mode exec/write
 * needs a place for the owner to see and answer it. This service is that
 * page: it implements `ctx.peerExecApprovalPage` when no other page exists
 * (the stick's own page keeps winning), lists pending asks through the
 * owner-only `peerApprovals` Remote namespace, and emits
 * `peer-approvals/changed` so Web and TUI refresh without polling.
 *
 * It also carries the owner's session asks (permission requests and questions
 * from chats, including chats another agent started) and aggregates pending
 * asks from the owner's full-access paired hosts, so the same request is shown
 * on every connected device of the owner. First answer wins; every other card
 * closes promptly with the outcome.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/approvals
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { classifyNeedsUser, redactApprovalText } from '../approval-policy.ts'
import type { PeerActor, PeerAnswer } from '../types.ts'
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
  RemoteApprovalSource,
  SessionAskRecord,
  SessionAskSource,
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

/** How often the remote aggregation refreshes while a remote card is shown. */
const REMOTE_ACTIVE_WATCH_MS = 1_000
/** How often it refreshes while an owner client is open but no remote card is shown. */
const REMOTE_IDLE_WATCH_MS = 10_000
/** How long after the last owner list call the remote watch keeps running. */
const CLIENT_ACTIVE_MS = 60_000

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

/** Options for {@link PeerApprovalsService}. */
export interface PeerApprovalsOptions {
  /** Pending session asks and owner answers (the host ask registry). */
  readonly sessionAsks?: SessionAskSource
  /** This host's display name, shown as the caller of local session asks. */
  readonly deviceName?: () => string
}

/**
 * Owner-only host-wide approvals service (wire namespace `peerApprovals`).
 * @typert service peerApprovalsService
 */
export class PeerApprovalsService extends TypertRemoteService {
  private readonly pending = new Map<string, PendingApprovalEntry>()
  private readonly sessionAsks: SessionAskSource | undefined
  private readonly deviceName: (() => string) | undefined
  private readonly remoteCache = new Map<string, PeerApprovalView>()
  private remoteTimer: ReturnType<typeof setInterval> | undefined
  private remoteTimerMs = 0
  private remoteRefreshing = false
  private lastListAt = 0
  /** The page object this service provides when no other page exists. */
  readonly page: HostWideApprovalPage

  /**
   * @param ctx - owning context.
   * @param options - optional session-ask source and host display name.
   */
  constructor(ctx: Context, options: PeerApprovalsOptions = {}) {
    super(ctx, 'peerApprovalsService', { namespace: 'peerApprovals' })
    this.sessionAsks = options.sessionAsks
    this.deviceName = options.deviceName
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
      this.stopRemoteWatch()
      for (const askId of [...this.pending.keys()]) this.settleApproval(askId, 'unavailable')
    }, 'peer-approvals: settle pending approvals')
    const sessionAsks = this.sessionAsks
    if (sessionAsks !== undefined) {
      ctx.effect(() => sessionAsks.onChange(() => { this.emitChange() }), 'peer-approvals: session asks')
    }
  }

  /**
   * List pending approvals for the owner's Web/TUI page (local view, no
   * remote dial). Kept synchronous for direct callers and tests.
   * @returns pending approval views, oldest first.
   */
  list(): PeerApprovalsListValue {
    this.requireOwner()
    const approvals: PeerApprovalView[] = []
    for (const entry of this.pending.values()) approvals.push(entry.view)
    for (const ask of this.sessionAsks?.pendingAll() ?? []) approvals.push(this.sessionAskView(ask))
    for (const view of this.remoteCache.values()) approvals.push(view)
    approvals.sort((left, right) => left.createdAt - right.createdAt || left.askId.localeCompare(right.askId))
    return { approvals }
  }

  /**
   * Wire `peerApprovals.list`: return the local and cached cards immediately
   * and refresh the owner's full-access paired hosts in the background. The
   * refresh emits `peer-approvals/changed` when the cached cards change.
   * @returns pending approval views, oldest first.
   */
  @Remote('list')
  async listAll(): Promise<PeerApprovalsListValue> {
    this.requireOwner()
    this.lastListAt = Date.now()
    this.syncRemoteWatch(this.remoteCache.size > 0)
    void this.refreshRemote()
    return this.list()
  }

  /**
   * Answer one pending approval or question on this host. First answer wins; a
   * late answer is refused with `accepted: false` and never changes the
   * settled decision.
   * @param request - ask id and outcome or question answers.
   * @returns acceptance.
   */
  answer(request: PeerApprovalAnswerRequest): PeerApprovalAnswerValue {
    this.requireOwner()
    const askId = typeof request?.askId === 'string' ? request.askId : ''
    if (askId === '') throw new RemoteError('gateway/bad-request', 'answer requires an askId', {})
    const outcome = request.outcome
    const answers = request.answers
    if (outcome !== undefined && outcome !== 'allowed-once' && outcome !== 'rejected') {
      throw new RemoteError('gateway/bad-request', 'outcome must be allowed-once or rejected', {})
    }
    if (outcome === undefined && answers === undefined) {
      throw new RemoteError('gateway/bad-request', 'answer requires outcome or answers', {})
    }
    if (this.pending.has(askId)) {
      if (outcome === undefined) throw new RemoteError('gateway/bad-request', 'outcome must be allowed-once or rejected', {})
      return { accepted: this.settleApproval(askId, outcome), askId }
    }
    if (this.sessionAsks !== undefined) {
      const answer: PeerAnswer = outcome !== undefined
        ? { kind: 'approval', outcome }
        : { kind: 'question', answer: answers as never }
      const actor: PeerActor = { kind: 'human', name: 'owner' }
      const accepted = this.sessionAsks.answerByOwner(askId, answer, actor)
      return { accepted, askId }
    }
    return { accepted: false, askId }
  }

  /**
   * Wire `peerApprovals.answer`: settle a local ask or forward the answer to
   * the paired host that owns a remote ask.
   * @param request - ask id and outcome or question answers.
   * @returns acceptance.
   */
  @Remote('answer')
  async answerAll(request: PeerApprovalAnswerRequest): Promise<PeerApprovalAnswerValue> {
    this.requireOwner()
    const askId = typeof request?.askId === 'string' ? request.askId : ''
    if (askId === '') throw new RemoteError('gateway/bad-request', 'answer requires an askId', {})
    if (this.pending.has(askId) || this.sessionAsks?.pendingAll().some(ask => ask.askId === askId) === true) {
      return this.answer(request)
    }
    const remote = this.remoteCache.get(askId)
    const source = this.remoteSource()
    if (remote !== undefined && source !== undefined) {
      const result = await source.answerPeerApproval({
        ...request,
        ...(remote.sessionId === undefined ? {} : { sessionId: remote.sessionId }),
        ...(remote.deviceId === undefined ? {} : { deviceId: remote.deviceId }),
        ...(remote.host === undefined ? {} : { host: remote.host }),
      })
      if (result.accepted) {
        this.remoteCache.delete(askId)
        this.emitChange()
      }
      return result
    }
    return { accepted: false, askId }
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
    const needs = classifyNeedsUser({
      kind: 'approval',
      toolName: request.kind === 'write' ? 'peer_fs_write' : 'peer_exec',
      reason: request.reason,
      arguments: {
        ...(request.command === undefined ? {} : { command: request.command }),
        ...(request.path === undefined ? {} : { path: request.path }),
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      },
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      stick: this.page.stickPage === true,
    })
    const view: PeerApprovalView = {
      askId,
      kind: request.kind,
      caller: sanitizeDisplayText(request.caller.name, 128),
      ...(request.command === undefined ? {} : { command: sanitizeApprovalText(request.command) }),
      ...(request.path === undefined ? {} : { path: sanitizeApprovalText(request.path) }),
      ...(request.cwd === undefined ? {} : { cwd: sanitizeApprovalText(request.cwd) }),
      createdAt: request.createdAt ?? Date.now(),
      needsUser: needs.needsUser,
      reason: sanitizeApprovalText(redactApprovalText(request.reason)),
      ...(needs.reason === undefined ? {} : { needsUserReason: needs.reason }),
      source: 'local',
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

  private sessionAskView(ask: SessionAskRecord): PeerApprovalView {
    const caller = this.deviceName?.() ?? 'this device'
    const questions = ask.questions?.map(question => ({
      id: question.id,
      question: sanitizeApprovalText(redactApprovalText(question.question)),
      ...(question.header === undefined ? {} : { header: sanitizeApprovalText(redactApprovalText(question.header)) }),
      ...(question.detail === undefined ? {} : { detail: sanitizeApprovalText(redactApprovalText(question.detail)) }),
      ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect }),
      ...(question.options === undefined ? {} : {
        options: question.options.map(option => ({
          label: sanitizeApprovalText(redactApprovalText(option.label)),
          ...(option.description === undefined ? {} : { description: sanitizeApprovalText(redactApprovalText(option.description)) }),
        })),
      }),
    }))
    return {
      askId: ask.askId,
      kind: ask.kind,
      caller,
      createdAt: ask.createdAt,
      sessionId: ask.sessionId,
      device: caller,
      ...(ask.requester === undefined ? {} : { requester: ask.requester }),
      needsUser: ask.needsUser === true,
      ...(ask.kind === 'approval'
        ? {
          ...(ask.toolName === undefined ? {} : { toolName: ask.toolName }),
          ...(ask.reason === undefined ? {} : { reason: sanitizeApprovalText(redactApprovalText(ask.reason)) }),
          ...(ask.summary === undefined ? {} : { summary: sanitizeApprovalText(redactApprovalText(ask.summary)) }),
        }
        : {
          ...(questions?.[0]?.question === undefined ? {} : { reason: questions[0].question }),
          ...(questions === undefined ? {} : { questions }),
        }),
      ...(ask.needsUserReason === undefined ? {} : { needsUserReason: ask.needsUserReason }),
      source: 'local',
    }
  }

  private remoteSource(): RemoteApprovalSource | undefined {
    const get = (this.ctx as unknown as { get?: (key: string) => unknown }).get
    const service = typeof get === 'function' ? get.call(this.ctx, 'connectionsService') : undefined
    if (service === undefined) return undefined
    const candidate = service as Partial<RemoteApprovalSource>
    return typeof candidate.listPeerApprovals === 'function' && typeof candidate.answerPeerApproval === 'function'
      ? candidate as RemoteApprovalSource
      : undefined
  }

  private async refreshRemote(): Promise<void> {
    const source = this.remoteSource()
    if (source === undefined || this.remoteRefreshing) return
    this.remoteRefreshing = true
    try {
      const results = await source.listPeerApprovals()
      const next = new Map<string, PeerApprovalView>()
      for (const result of results) {
        if (result.outcome === 'answered') {
          for (const view of result.approvals ?? []) {
            const { offline: _offline, ...rest } = view
            next.set(view.askId, { ...rest, source: 'remote', host: result.host, deviceId: result.deviceId })
          }
        } else if (result.outcome === 'offline') {
          // Keep this host's last known cards and mark them offline.
          for (const view of this.remoteCache.values()) {
            if (view.deviceId !== result.deviceId) continue
            next.set(view.askId, { ...view, offline: true })
          }
        }
        // unsupported/refused: drop this host's cards.
      }
      // A host absent from the results (removed pair) drops its cards too.
      const changed = next.size !== this.remoteCache.size
        || [...next.entries()].some(([askId, view]) => {
          const previous = this.remoteCache.get(askId)
          return previous === undefined || previous.offline !== view.offline || previous.host !== view.host
        })
      this.remoteCache.clear()
      for (const [askId, view] of next) this.remoteCache.set(askId, view)
      if (changed) this.emitChange()
      this.syncRemoteWatch(next.size > 0)
    } catch {
      // Keep the last known remote cards; the next refresh retries.
    } finally {
      this.remoteRefreshing = false
    }
  }

  /**
   * Run the remote watch only while an owner client is open (a recent list
   * call) and a full-access pair exists. Active cards refresh every second;
   * an idle open client every ten seconds; with no client or no full-access
   * pair the timer stops, so an idle host does no remote work.
   */
  private syncRemoteWatch(hasRemoteAsks: boolean): void {
    const source = this.remoteSource()
    const clientActive = Date.now() - this.lastListAt < CLIENT_ACTIVE_MS
    const wanted = source !== undefined
      && (source.hasFullAccessPairs?.() ?? true)
      && (hasRemoteAsks || clientActive)
    if (!wanted) {
      this.stopRemoteWatch()
      return
    }
    const interval = hasRemoteAsks ? REMOTE_ACTIVE_WATCH_MS : REMOTE_IDLE_WATCH_MS
    if (this.remoteTimer !== undefined && this.remoteTimerMs === interval) return
    this.stopRemoteWatch()
    this.remoteTimerMs = interval
    this.remoteTimer = setInterval(() => {
      if (this.remoteCache.size === 0 && Date.now() - this.lastListAt >= CLIENT_ACTIVE_MS) {
        this.stopRemoteWatch()
        return
      }
      void this.refreshRemote()
    }, interval)
    this.remoteTimer.unref?.()
  }

  private stopRemoteWatch(): void {
    if (this.remoteTimer === undefined) return
    clearInterval(this.remoteTimer)
    this.remoteTimer = undefined
    this.remoteTimerMs = 0
  }

  private emitChange(): void {
    const pending = this.pending.size + (this.sessionAsks?.pendingAll().length ?? 0) + this.remoteCache.size
    try { this.ctx.emit('peer-approvals/changed', { pending }) } catch { /* no forwarder mounted */ }
  }

  private requireOwner(): void {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new RemoteError('peer/forbidden', 'only the owner device may manage peer approvals', { reason: 'owner-only' })
    }
  }
}
