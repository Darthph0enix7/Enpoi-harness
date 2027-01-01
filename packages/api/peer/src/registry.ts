/**
 * Session-bound ask registry: the race between a local answerer and a peer.
 *
 * One registry per serving host observes the scoped `approval/request` and
 * `user-questions/request` waterfalls. For asks raised inside a paired
 * Session it mints a `PeerAskId`, exposes the ask to peers, and races the
 * peer's answer against the normal chain — the local UI keeps receiving the
 * ask and whichever side answers first settles it; a late peer answer gets
 * `peer/conflict`.
 *
 * @module @deepseek-ai/dsh-api-peer/registry
 */

import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionHeader } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import type { AskUserQuestionAnswer, AskUserQuestionItem, AskUserQuestionRequestEvent } from '@deepseek-ai/dsh-user-questions/types'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'
import { pairingWorkspaceAllows, type PeerPairingsStore, type ResolvedPeerPairing } from './pairings.ts'
import { AskStore, copyAskQuestions, type AskStoreOptions, type StoredAsk } from './ask-store.ts'
import { classifyNeedsUser, isFullAccessPairing, mapQuestionAnswerToOriginal, redactApprovalQuestions, redactApprovalText, requesterOf, toolCallArguments, type NeedsUserPolicy } from './approval-policy.ts'
import type { PeerActor, PeerAlias, PeerAnswer, PeerAnswerValue, PeerApprovalOutcome, PeerAskId, PeerAskOrigin, PeerAskRecord, PeerParticipant, PeerPendingAsk, PeerRequestId, PeerRequester } from './types.ts'

type ForwardedApprovalMeta = {
  readonly origin?: {
    readonly kind: 'child'
    readonly sessionId: string
    readonly rootSessionId?: string
    readonly label?: string
    readonly depth?: number
  }
  readonly originCallId?: string
}

type AskDescriptor =
  | {
    readonly kind: 'approval'
    readonly toolName: string
    readonly callId?: string
    readonly reason?: string
    readonly command?: string
    readonly path?: string
    readonly summary?: string
    readonly choices?: readonly ('allowed-once' | 'allowed-always-job' | 'rejected')[]
    readonly jobId?: string
    readonly fence?: number
    readonly origin?: PeerAskOrigin
    /** Parsed trusted tool-call arguments, for the needs-user classifier. */
    readonly arguments?: unknown
    /** Session working directory, for the outside-workspace check. */
    readonly cwd?: string
  }
  | {
    readonly kind: 'question'
    readonly questions: readonly AskUserQuestionItem[]
    readonly jobId?: string
    readonly fence?: number
    readonly origin?: PeerAskOrigin
    readonly cwd?: string
  }

/** Redacted display fields derived from the trusted tool-call arguments. */
interface ApprovalDescription {
  readonly command?: string
  readonly path?: string
  readonly summary?: string
}

/** Enriched descriptor after requester and needs-user classification. */
type ClassifiedDescriptor = AskDescriptor & {
  readonly requester: PeerRequester
  readonly needsUser: boolean
  readonly needsUserReason?: string
}

/**
 * Tracks asks a peer may answer and resolves the local-versus-peer race.
 * The host owns the instance; `install` registers the waterfall listeners as
 * effects of the owning fiber.
 */
export class PeerAskRegistry {
  private readonly pending = new Map<PeerAskId, {
    readonly accept: (answer: PeerAnswer) => void
    readonly expire: (reason: 'park-timeout' | 'generation-ended' | 'local-cancelled') => boolean
    readonly dropMirror: (reason: 'park-timeout' | 'local-cancelled') => boolean
  }>()
  /** Per-session, per-tool always-allow grants bound to the live job/fence. */
  private readonly grants = new Map<string, { readonly jobId: string; readonly fence: number; readonly toolName: string }>()
  private readonly store: AskStore
  private readonly parkTimeoutMs: number
  private readonly userPriorityMs: number
  /** Peer decisions waiting out the user-priority window before the tool runs. */
  private readonly peerDecisions = new Map<PeerAskId, {
    readonly timer: NodeJS.Timeout
    readonly answer: PeerAnswer
    readonly requestId: PeerRequestId
    readonly payloadHash: string
    readonly participant?: PeerParticipant
    readonly userConfirmed: boolean
  }>()
  /** This device's advertised connections name, when the Host supplied one. */
  private readonly localDeviceName: string | undefined
  private disposed = false
  private readonly changeListeners = new Set<(sessionId: SessionId) => void>()

  /**
   * @param ctx - host context owning the waterfall listeners.
   * @param pairings - pairing table deciding which Sessions a peer may answer for.
   * @param options - bounds and identity of the private ask journal.
   */
  private readonly needsUserPolicy: NeedsUserPolicy | undefined
  private readonly onOwnerAnswer: ((event: {
    readonly sessionId: SessionId
    readonly askId: PeerAskId
    readonly actor: PeerActor
    readonly userConfirmed: boolean
    readonly choice: string
  }) => void) | undefined

  constructor(
    private readonly ctx: Context,
    private readonly pairings: PeerPairingsStore,
    options: AskStoreOptions & {
      readonly parkTimeoutMs?: number
      readonly userPriorityMs?: number
      /** This device's own connections identity name, for conflict text. */
      readonly localDeviceName?: string
      /** Owner-configurable needs-user classification policy. */
      readonly needsUserPolicy?: NeedsUserPolicy
      /** Audit hook for owner answers (local overlay or full-access paired device). */
      readonly onOwnerAnswer?: (event: {
        readonly sessionId: SessionId
        readonly askId: PeerAskId
        readonly actor: PeerActor
        readonly userConfirmed: boolean
        readonly choice: string
      }) => void
    },
  ) {
    this.store = new AskStore(options)
    this.parkTimeoutMs = options.parkTimeoutMs ?? 0
    this.userPriorityMs = options.userPriorityMs ?? 0
    this.localDeviceName = options.localDeviceName
    this.needsUserPolicy = options.needsUserPolicy
    this.onOwnerAnswer = options.onOwnerAnswer
    try {
      this.store.open()
    } catch (error) {
      ctx.logger.warn('peer-api: ask journal unavailable: %s', String(error))
    }
  }

  /** Register the scoped ask listeners; disposal removes them. */
  install(): void {
    // Prepend: mint the ask before any local forwarding parks the waterfall, so
    // a peer answer can win without the browser ever having to delegate.
    this.ctx.effect(() => {
      const disposeApproval = this.ctx.on('approval/request', (request: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>) =>
        this.raceApproval(request, next), { prepend: true })
      const disposeQuestion = this.ctx.on('user-questions/request', (request: AskUserQuestionRequestEvent, next: () => Promise<AskUserQuestionAnswer>) =>
        this.raceQuestion(request, next), { prepend: true })
      this.ctx.provide('peerJobGrants', {
        isGranted: (sessionId: SessionId, toolName: string) => this.isGranted(sessionId, toolName),
        revoke: (sessionId: SessionId) => { this.revokeGrants(sessionId) },
        canPresent: (sessionId: SessionId) => this.canPresent(sessionId),
      })
      const disposeDisposed = this.ctx.on('session/disposed', (session: Session) => { this.revokeGrants(session.id) })
      // A removed pairing must not leave its asks answerable: expire every
      // pending ask minted for that device so every card closes promptly.
      const disposePairRemoved = (this.ctx as unknown as {
        on(name: string, listener: (event: { readonly deviceId: string }) => void): () => void
      }).on('connections/pair-removed', (event) => {
        for (const ask of this.store.all()) {
          if (ask.state !== 'pending' || ask.device !== event.deviceId) continue
          const pending = this.pending.get(ask.askId)
          if (pending === undefined) continue
          // A human-started chat keeps its card for the owner's other devices
          // and keeps waiting locally; only the removed device loses access.
          // An agent-started chat keeps today's expiry.
          if (ask.requester?.kind === 'user') continue
          pending.expire('local-cancelled')
        }
      })
      return () => {
        disposeApproval()
        disposeQuestion()
        disposeDisposed()
        disposePairRemoved()
        this.disposed = true
        this.pending.clear()
        this.grants.clear()
        this.changeListeners.clear()
      }
    }, 'peer-api: ask registry')
  }

  /**
   * Observe pending-ask membership changes (mint and settle). An ask minted
   * mid-tool-call has no durable event, so a `peer.follow` generation uses this
   * push to re-read the state instead of waiting for the next durable event.
   * The listener runs synchronously on the mutating call and must not call back
   * into the registry.
   * @param listener - called with the Session whose pending-ask set changed.
   * @returns disposer removing the listener.
   */
  onChange(listener: (sessionId: SessionId) => void): () => void {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  /**
   * List asks still waiting for an answer on one session.
   * @param sessionId - target Session.
   * @param resolved - authenticated pairing, or absent for an internal observation.
   * @returns pending descriptors, oldest first.
   */
  pendingFor(sessionId: SessionId, resolved?: ResolvedPeerPairing): readonly PeerPendingAsk[] {
    if (!this.isAvailable()) return []
    const asks: PeerPendingAsk[] = []
    for (const ask of this.store.all()) {
      if (ask.sessionId !== sessionId || ask.state !== 'pending' || !this.pending.has(ask.askId)
        || (resolved !== undefined && !belongsTo(ask, resolved))) continue
      const shared = {
        ...(ask.needsUser === undefined ? {} : { needsUser: ask.needsUser }),
        ...(ask.needsUserReason === undefined ? {} : { needsUserReason: ask.needsUserReason }),
        ...(ask.requester === undefined ? {} : { requester: ask.requester }),
      }
      asks.push(ask.kind === 'approval'
        ? {
          kind: 'approval',
          askId: ask.askId,
          toolName: ask.toolName,
          ...(ask.callId === undefined ? {} : { callId: ask.callId }),
          ...(ask.reason === undefined ? {} : { reason: redactApprovalText(ask.reason) }),
          ...(ask.command === undefined ? {} : { command: redactApprovalText(ask.command) }),
          ...(ask.path === undefined ? {} : { path: redactApprovalText(ask.path) }),
          ...(ask.cwd === undefined ? {} : { cwd: redactApprovalText(ask.cwd) }),
          ...(ask.summary === undefined ? {} : { summary: redactApprovalText(ask.summary) }),
          ...(ask.choices === undefined ? {} : { choices: ask.choices }),
          ...(ask.jobId === undefined ? {} : { jobId: ask.jobId }),
          ...(ask.fence === undefined ? {} : { fence: ask.fence }),
          ...(ask.origin === undefined ? {} : { origin: ask.origin }),
          ...shared,
          since: ask.since,
        }
        : {
          kind: 'question',
          askId: ask.askId,
          questions: redactApprovalQuestions(ask.questions),
          ...(ask.jobId === undefined ? {} : { jobId: ask.jobId }),
          ...(ask.fence === undefined ? {} : { fence: ask.fence }),
          ...(ask.origin === undefined ? {} : { origin: ask.origin }),
          ...shared,
          since: ask.since,
        })
    }
    return asks
  }

  /**
   * Every live pending ask across all sessions, oldest first. Used by the
   * owner approval surfaces (`peerApprovals` and `peer.approvals`).
   * @returns pending ask records with their session and requester.
   */
  pendingAll(): readonly StoredAsk[] {
    if (!this.isAvailable()) return []
    const asks: StoredAsk[] = []
    for (const ask of this.store.all()) {
      if (ask.state === 'pending' && this.pending.has(ask.askId)) asks.push(ask)
    }
    return asks.sort((left, right) => left.createdAt - right.createdAt)
  }

  /**
   * Report whether the ask journal can serve records.
   * @returns whether the ask journal opened and can serve bounded records.
   */
  isAvailable(): boolean { return this.store.available && !this.disposed }

  /**
   * List the retained ask records an authenticated pairing may see.
   * @param resolved - authenticated pairing.
   * @returns its retained ask records.
   */
  list(resolved: ResolvedPeerPairing): readonly PeerAskRecord[] {
    this.requireAvailable()
    const asks: PeerAskRecord[] = []
    for (const ask of this.store.all()) {
      if (!belongsTo(ask, resolved)) continue
      const { device: _device, ...visible } = ask
      asks.push(visible.kind === 'approval'
        ? {
          ...visible,
          ...(visible.reason === undefined ? {} : { reason: redactApprovalText(visible.reason) }),
          ...(visible.summary === undefined ? {} : { summary: redactApprovalText(visible.summary) }),
        }
        : visible)
    }
    return asks.sort((left, right) => left.createdAt - right.createdAt)
  }

  /**
   * Settle the ask behind one peer answer.
   * @param resolved - pairing/session the request resolved to.
   * @param askId - host-minted ask identity from a state or follow frame.
   * @param answer - approval outcome or structured question answer.
   * @param requestId - required retry identity, scoped to the alias.
   * @param participant - authenticated attribution for payload identity.
   * @returns acceptance after the ask settled.
   * @throws {@link RemoteError} `peer/not-found`, `peer/forbidden`, or `peer/conflict`.
   */
  answer(
    resolved: ResolvedPeerPairing,
    askId: PeerAskId,
    answer: PeerAnswer,
    requestId: PeerRequestId,
    participant?: PeerParticipant,
    options?: { readonly userConfirmed?: boolean },
  ): PeerAnswerValue {
    this.requireAvailable()
    const ask = this.store.get(askId)
    const normalized: PeerAnswer = answer.kind === 'approval'
      ? { kind: 'approval', outcome: validateApprovalOutcome(askId, answer.outcome) }
      : {
        kind: 'question',
        answer: mapQuestionAnswerToOriginal(
          ask?.kind === 'question' ? ask.questions : [],
          normalizeQuestionAnswer(askId, answer.answer),
        ),
      }
    const userConfirmed = options?.userConfirmed === true
    const payloadHash = createHash('sha256').update(JSON.stringify([
      resolved.pairing.alias, resolved.sessionId, askId, participant?.name ?? null, participant?.device ?? null, normalized,
      userConfirmed ? 'user-confirmed' : null,
    ])).digest('hex')
    for (const candidate of this.store.all()) {
      if (candidate.alias !== resolved.pairing.alias || candidate.device !== resolved.pairing.peer
        || candidate.answeredBy?.requestId !== requestId) continue
      if (candidate.answeredBy.payloadHash !== payloadHash) throw conflict(askId, 'request-id-reuse')
      return { accepted: true, settled: true, replayed: true, payloadHash, instanceId: candidate.instanceId }
    }
    for (const [, awaiting] of this.peerDecisions) {
      if (awaiting.requestId !== requestId) continue
      if (awaiting.payloadHash !== payloadHash) throw conflict(askId, 'request-id-reuse')
      return { accepted: true, settled: true, replayed: true, payloadHash, instanceId: this.store.options.instanceId }
    }
    if (ask === undefined) {
      throw new RemoteError('peer/not-found', `no pending ask ${JSON.stringify(askId)}`, { askId, reason: 'ask-not-found' })
    }
    // A full-access owner device may answer an ask from any chat on this host
    // (the same request is shown on all the owner's devices). A restricted or
    // stick pairing may only answer asks minted for its own binding.
    const fullAccess = isFullAccessPairing(resolved.pairing)
    if (!belongsTo(ask, resolved) && !(fullAccess && ask.sessionId === resolved.sessionId)) {
      throw new RemoteError(
        'peer/forbidden',
        `ask ${JSON.stringify(askId)} does not belong to the resolved session`,
        { reason: 'ask-session-mismatch' },
      )
    }
    if (!belongsTo(ask, resolved) && fullAccess && ask.sessionId === resolved.sessionId) {
      const cwd = this.sessionOf(ask.sessionId)?.header?.cwd
      if (!pairingWorkspaceAllows(resolved.pairing, typeof cwd === 'string' ? cwd : undefined, homedir())) {
        throw new RemoteError(
          'peer/forbidden',
          `ask ${JSON.stringify(askId)} workspace is outside this pairing's allowed workspaces`,
          { reason: 'workspace', denied: ask.sessionId },
        )
      }
    }
    if (ask.instanceId !== this.store.options.instanceId) throw conflict(askId, 'stale-generation')
    if (ask.state === 'expired') throw conflict(askId, 'ask-expired')
    if (ask.state !== 'pending') {
      if (ask.settlementReason === 'local-answer' && ask.localAnswer !== undefined) {
        // Name the answering device the way its own connections identity
        // advertises it, not by this machine's OS/Tailscale hostname.
        const by = this.localDeviceName ?? this.pairings.device()
        throw new RemoteError(
          'peer/conflict',
          `answered by user on ${by}: ${ask.localAnswer.choice}`,
          { askId, reason: 'answered-by-user', device: by, choice: ask.localAnswer.choice },
        )
      }
      throw conflict(askId, 'ask-already-settled')
    }
    // A worker's hub owns the decision for its own job-bound asks and keeps its
    // own approval records; it sees `needsUser` but is not asked to confirm here.
    if (ask.needsUser === true && !userConfirmed && resolved.pairing.worker === undefined) {
      throw new RemoteError(
        'peer/forbidden',
        `ask ${JSON.stringify(askId)} needs the user's decision: ask your user, then retry with userConfirmed: true`,
        { reason: 'needs-user' },
      )
    }
    if (this.peerDecisions.has(askId)) throw conflict(askId, 'ask-already-settled')
    // A pending card is valid only for the job generation it was minted for.
    // Check immediately before the pre-write so a fence bump/revoke/expiry
    // cannot let a late answer execute on the newer generation.
    if (ask.jobId !== undefined) {
      const live = this.liveBinding(ask.sessionId)
      if (live === undefined || live.jobId !== ask.jobId || live.fence !== ask.fence) {
        this.expirePending(ask, 'generation-ended')
        throw conflict(askId, 'stale-generation')
      }
    }
    if (normalized.kind === 'approval' && normalized.outcome === 'allowed-always-job') {
      if (ask.jobId === undefined || ask.fence === undefined || resolved.pairing.worker === undefined) {
        throw new RemoteError('peer/forbidden', 'a job-scoped standing approval requires a bound worker job', { reason: 'approval-outcome' })
      }
    }
    const pending = this.pending.get(askId)
    if (pending === undefined) throw conflict(askId, 'ask-expired')
    if (ask.kind !== normalized.kind) throw new RemoteError('gateway/bad-request', 'answer kind does not match the ask', {})
    // A user answer inside the priority window still wins: hold the peer
    // decision before the tool can run, then let the local waterfall override.
    if (this.userPriorityMs > 0) {
      const timer = setTimeout(() => {
        this.applyPeerDecision(askId, normalized, requestId, payloadHash, participant, userConfirmed)
      }, this.userPriorityMs)
      timer.unref()
      this.peerDecisions.set(askId, {
        timer,
        answer: normalized,
        requestId,
        payloadHash,
        ...(participant === undefined ? {} : { participant }),
        userConfirmed,
      })
      return { accepted: true, settled: true, replayed: false, payloadHash, instanceId: ask.instanceId }
    }
    this.applyPeerDecision(askId, normalized, requestId, payloadHash, participant, userConfirmed, true)
    return { accepted: true, settled: true, replayed: false, payloadHash, instanceId: ask.instanceId }
  }

  /**
   * Commit one peer decision once the user-priority window elapsed. A local
   * answer that landed first removed the resolver, so this becomes a no-op.
   */
  private applyPeerDecision(
    askId: PeerAskId,
    answer: PeerAnswer,
    requestId: PeerRequestId,
    payloadHash: string,
    participant: PeerParticipant | undefined,
    userConfirmed = false,
    surfaceFailure = false,
  ): void {
    const awaiting = this.peerDecisions.get(askId)
    if (awaiting !== undefined) {
      if (awaiting.requestId !== requestId) return
      this.peerDecisions.delete(askId)
    }
    const ask = this.store.get(askId)
    const pending = this.pending.get(askId)
    if (ask === undefined || pending === undefined) return
    try {
      this.store.set({
        ...ask,
        state: 'answered',
        settledAt: Date.now(),
        answeredBy: {
          requestId,
          payloadHash,
          ...(userConfirmed ? { userConfirmed: true } : {}),
          ...(participant === undefined ? {} : { actor: participant }),
        },
      })
    } catch (error) {
      if (!surfaceFailure) this.store.available = false
      this.ctx.logger.warn('peer-api: ask journal disabled after answer write failed: %s', String(error))
      if (surfaceFailure) {
        throw new RemoteError('peer/unavailable', 'unable to persist peer answer', { reason: 'ask-write-failed' }, { cause: error })
      }
      return
    }
    this.pending.delete(askId)
    pending.accept(answer)
    this.notify(ask.sessionId)
    try {
      this.ctx.emit('peer/answer', {
        sessionId: ask.sessionId,
        askId,
        // The local pair store's alias wins, then the caller's own name, then
        // a short device id — never a raw peer UUID in a human toast.
        device: ask.alias ?? participant?.name ?? shortDeviceId(participant?.device ?? ask.device),
        choice: answerChoiceText(answer),
      })
    } catch (error) {
      this.ctx.logger.warn('peer-api: peer answer notice failed: %s', String(error))
    }
  }

  private raceApproval(
    request: ApprovalRequestEvent,
    next: () => Promise<ApprovalOutcome>,
  ): Promise<ApprovalOutcome> {
    // A host-level exec ask is owner-only: never expose it to another pairing.
    if ((request as ApprovalRequestEvent & { peerExec?: boolean }).peerExec === true) return next()
    // Delegate immediately so a peer answer never delays the local chain.
    const local = next()
    const forwarded = request as ApprovalRequestEvent & ForwardedApprovalMeta
    const originSessionId = forwarded.origin?.sessionId
      ?? (request.agent.session.id === forwarded.origin?.rootSessionId ? undefined : request.agent.session.id)
    const originSession = originSessionId === undefined
      ? request.agent.session
      : this.ctx.agents.get(originSessionId as SessionId)?.session
    const originCallId = forwarded.origin === undefined ? request.callId : forwarded.originCallId
    const description = originSession === undefined
      ? undefined
      : this.summarizeToolCall(originSession, originCallId, request.toolName)
    const args = toolCallArguments(originSession, originCallId, request.toolName)
    const cwd = typeof originSession?.header?.cwd === 'string' ? originSession.header.cwd : undefined
    let capturedRoot: SessionId | undefined
    let capturedBinding: { readonly jobId: string; readonly fence: number } | undefined
    return this.race(request.agent, local, request.signal, (rootSessionId) => {
      capturedRoot = rootSessionId
      capturedBinding = this.liveBinding(rootSessionId)
      const origin = forwarded.origin !== undefined
        ? {
          kind: 'child' as const,
          sessionId: forwarded.origin.sessionId,
          ...(forwarded.originCallId === undefined ? {} : { callId: forwarded.originCallId }),
          ...(forwarded.origin.label === undefined ? {} : { label: forwarded.origin.label }),
          ...(forwarded.origin.depth === undefined ? {} : { depth: forwarded.origin.depth }),
        }
        : request.agent.session.id !== rootSessionId
          ? {
            kind: 'child' as const,
            sessionId: request.agent.session.id,
            ...(request.callId === undefined ? {} : { callId: request.callId }),
            ...childDescriptorOf(request.agent.session),
          }
          : undefined
      return {
        kind: 'approval',
        toolName: request.toolName,
        ...(request.callId === undefined ? {} : { callId: request.callId }),
        ...(request.reason === undefined ? {} : { reason: request.reason }),
        ...(description?.command === undefined ? {} : { command: description.command }),
        ...(description?.path === undefined ? {} : { path: description.path }),
        ...(description?.summary === undefined ? {} : { summary: description.summary }),
        choices: capturedBinding !== undefined && this.workerPairingOf(rootSessionId)
          ? ['allowed-once', 'allowed-always-job', 'rejected']
          : ['allowed-once', 'rejected'],
        ...(capturedBinding === undefined ? {} : { jobId: capturedBinding.jobId, fence: capturedBinding.fence }),
        ...(origin === undefined ? {} : { origin }),
        ...(args === undefined ? {} : { arguments: args }),
        ...(cwd === undefined ? {} : { cwd }),
      }
    }, (answer) => {
      if (answer.kind !== 'approval') return undefined
      if (answer.outcome === 'allowed-always-job') {
        // Bind the standing grant to exactly the generation the card named.
        if (capturedBinding === undefined || capturedRoot === undefined) return 'rejected'
        this.grantFor(capturedRoot, request.toolName, capturedBinding.jobId, capturedBinding.fence)
        return 'allowed-once'
      }
      return answer.outcome
    })
  }

  private raceQuestion(
    request: AskUserQuestionRequestEvent,
    next: () => Promise<AskUserQuestionAnswer>,
  ): Promise<AskUserQuestionAnswer> {
    const local = next()
    // An ask that cannot be attributed to an agent stays local (§9.1 fallback).
    const questionAgent = request.agent
    if (questionAgent === undefined) return local
    const forwarded = request as AskUserQuestionRequestEvent & {
      origin?: { childSessionId: string; label?: string; depth?: number; callId?: string }
    }
    return this.race(questionAgent, local, request.signal, (rootSessionId) => {
      const binding = this.liveBinding(rootSessionId)
      const plan = request.questions.find(question => question.intent?.kind === 'plan-review')
      const planCallId = plan?.intent !== undefined && 'callId' in plan.intent ? plan.intent.callId : undefined
      const origin = plan !== undefined
        ? {
          kind: 'plan' as const,
          sessionId: rootSessionId,
          ...(planCallId === undefined ? {} : { callId: planCallId }),
        }
        : forwarded.origin !== undefined
          ? {
            kind: 'child' as const,
            sessionId: forwarded.origin.childSessionId,
            ...(forwarded.origin.callId === undefined ? {} : { callId: forwarded.origin.callId }),
            ...(forwarded.origin.label === undefined ? {} : { label: forwarded.origin.label }),
            ...(forwarded.origin.depth === undefined ? {} : { depth: forwarded.origin.depth }),
          }
          : questionAgent.session.id !== rootSessionId
            ? {
              kind: 'child' as const,
              sessionId: questionAgent.session.id,
              ...((request as AskUserQuestionRequestEvent & { sourceCallId?: string }).sourceCallId === undefined
                ? {} : { callId: (request as AskUserQuestionRequestEvent & { sourceCallId?: string }).sourceCallId }),
              ...childDescriptorOf(questionAgent.session),
            }
            : undefined
      const cwd = typeof questionAgent.session.header?.cwd === 'string' ? questionAgent.session.header.cwd : undefined
      return {
        kind: 'question',
        questions: request.questions,
        ...(binding === undefined ? {} : { jobId: binding.jobId, fence: binding.fence }),
        ...(origin === undefined ? {} : { origin }),
        ...(cwd === undefined ? {} : { cwd }),
      }
    }, answer => answer.kind === 'question' ? answer.answer : undefined)
  }

  private async race<T>(
    agent: Agent,
    local: Promise<T>,
    signal: AbortSignal | undefined,
    describe: (rootSessionId: SessionId) => AskDescriptor,
    accepted: (answer: PeerAnswer) => T | undefined,
  ): Promise<T> {
    // Attach before asynchronous ancestry lookup so a local rejection remains handled.
    let localFinished = false
    const finishedLocally = (): boolean => localFinished
    const localResult = local.then((value) => {
      localFinished = true
      return { ok: true, value } as const
    }, (error: unknown) => {
      localFinished = true
      return { ok: false, error } as const
    })
    const sessionId = await this.rootSessionOf(agent)
    if (finishedLocally() || sessionId === undefined || !this.isAvailable() || signal?.aborted === true) return local
    const resolved = this.pairings.exposed(sessionId)
    const session = this.sessionOf(sessionId)
    const requester = requesterOf(session)
    // Mint an ask when a pairing exposes the session, when another agent asked
    // for this turn (same host or another device), or when the owner has a
    // full-access device that must see the card. With none of those, keep the
    // ask local exactly as before.
    const fullAccess = this.pairings.list().some(isFullAccessPairing)
    if (resolved === undefined && requester.kind !== 'agent' && !fullAccess) return local
    const descriptor = describe(sessionId)
    // A worker-root ask must never mint without the live root generation,
    // even when the local descendant has no binding of its own.
    if (resolved?.pairing.worker !== undefined && this.liveBinding(sessionId) === undefined) {
      if (descriptor.kind === 'approval') return 'unavailable' as T
      throw new RemoteError('peer/forbidden', 'a worker ask requires a live job binding', { reason: 'job-required' })
    }
    const needs = classifyNeedsUser({
      kind: descriptor.kind,
      ...(descriptor.kind === 'approval'
        ? {
          toolName: descriptor.toolName,
          ...(descriptor.reason === undefined ? {} : { reason: descriptor.reason }),
          ...(descriptor.arguments === undefined ? {} : { arguments: descriptor.arguments }),
        }
        : { questions: descriptor.questions }),
      ...(descriptor.cwd === undefined ? {} : { cwd: descriptor.cwd }),
      ...(resolved?.pairing.allowedWorkspaces === undefined ? {} : { allowedRoots: resolved.pairing.allowedWorkspaces }),
      stick: resolved?.pairing.stick === true,
      ...(this.needsUserPolicy === undefined ? {} : { policy: this.needsUserPolicy }),
    })
    const classified: ClassifiedDescriptor = {
      ...descriptor,
      requester,
      needsUser: needs.needsUser,
      ...(needs.reason === undefined ? {} : { needsUserReason: needs.reason }),
    }
    const alias = resolved?.pairing.alias ?? brandString<PeerAlias>('self')
    const device = resolved?.pairing.peer ?? this.pairings.device()
    const settled = Promise.withResolvers<T>()
    const askId = brandString<PeerAskId>(randomUUID())
    const now = Date.now()
    let ask: StoredAsk
    try {
      const safe = classified.kind === 'question'
        ? {
          kind: classified.kind,
          questions: copyAskQuestions(classified.questions, this.store.options.maxRecordBytes),
          ...(classified.jobId === undefined ? {} : { jobId: classified.jobId }),
          ...(classified.fence === undefined ? {} : { fence: classified.fence }),
          ...(classified.origin === undefined ? {} : { origin: classified.origin }),
          requester: classified.requester,
          needsUser: classified.needsUser,
          ...(classified.needsUserReason === undefined ? {} : { needsUserReason: classified.needsUserReason }),
        }
        : {
          kind: classified.kind,
          toolName: classified.toolName,
          ...(classified.callId === undefined ? {} : { callId: classified.callId }),
          ...(classified.reason === undefined ? {} : { reason: classified.reason }),
          ...(classified.command === undefined ? {} : { command: classified.command }),
          ...(classified.path === undefined ? {} : { path: classified.path }),
          ...(classified.cwd === undefined ? {} : { cwd: redactApprovalText(classified.cwd) }),
          ...(classified.summary === undefined ? {} : { summary: classified.summary }),
          ...(classified.choices === undefined ? {} : { choices: classified.choices }),
          ...(classified.jobId === undefined ? {} : { jobId: classified.jobId }),
          ...(classified.fence === undefined ? {} : { fence: classified.fence }),
          ...(classified.origin === undefined ? {} : { origin: classified.origin }),
          requester: classified.requester,
          needsUser: classified.needsUser,
          ...(classified.needsUserReason === undefined ? {} : { needsUserReason: classified.needsUserReason }),
        }
      ask = { ...safe, askId, sessionId, alias, device,
        instanceId: this.store.options.instanceId, createdAt: now, since: now, state: 'pending' }
      if ((descriptor.kind === 'approval' && descriptor.toolName.length + (descriptor.reason?.length ?? 0)
        + (descriptor.callId?.length ?? 0) > this.store.options.maxRecordBytes)
        || Buffer.byteLength(JSON.stringify(ask)) > this.store.options.maxRecordBytes) throw new Error('ask record exceeds byte limit')
      this.store.set(ask)
    } catch (error) {
      this.ctx.logger.warn('peer-api: ask kept local: %s', String(error))
      return local
    }
    const expire = (reason: 'park-timeout' | 'generation-ended' | 'local-cancelled'): boolean => {
      const awaiting = this.peerDecisions.get(askId)
      if (awaiting !== undefined) {
        clearTimeout(awaiting.timer)
        this.peerDecisions.delete(askId)
      }
      if (!this.pending.delete(askId)) return false
      try {
        this.store.set({ ...ask, state: reason === 'local-cancelled' ? 'cancelled' : 'expired', settledAt: Date.now(), settlementReason: reason })
      } catch (error) {
        this.store.available = false
        this.ctx.logger.warn('peer-api: ask journal disabled after expiry write failed: %s', String(error))
      }
      this.notify(sessionId)
      // Approval maps expiry to the service's fail-closed outcome so the audit
      // pair completes; a question has no such sentinel and rejects.
      if (descriptor.kind === 'approval') settled.resolve('unavailable' as T)
      else settled.reject(new Error(`peer ask ${reason}`))
      return true
    }
    const dropMirror = (reason: 'park-timeout' | 'local-cancelled'): boolean => {
      const awaiting = this.peerDecisions.get(askId)
      if (awaiting !== undefined) {
        clearTimeout(awaiting.timer)
        this.peerDecisions.delete(askId)
      }
      if (!this.pending.has(askId)) return false
      try {
        this.store.set({ ...ask, state: reason === 'local-cancelled' ? 'cancelled' : 'expired', settledAt: Date.now(), settlementReason: reason })
      } catch (error) {
        this.store.available = false
        this.ctx.logger.warn('peer-api: ask journal disabled after mirror drop failed: %s', String(error))
      }
      this.notify(sessionId)
      return true
    }
    this.pending.set(askId, {
      accept: (answer) => {
        const value = accepted(answer)
        if (value !== undefined) settled.resolve(value)
      },
      expire,
      dropMirror,
    })
    let parkTimer: NodeJS.Timeout | undefined
    if (this.parkTimeoutMs > 0 && Number.isFinite(this.parkTimeoutMs)) {
      parkTimer = setTimeout(() => {
        // A human-started chat keeps waiting locally; only its mirrored card
        // is dropped. An agent-started chat keeps today's expiry.
        if (requester.kind === 'user') dropMirror('park-timeout')
        else expire('park-timeout')
      }, this.parkTimeoutMs)
      parkTimer.unref()
    }
    const onAbort = (): void => {
      if (this.retire(ask, false)) settled.reject(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    this.notify(sessionId)
    void localResult.then((result) => {
      // Resolve through the same ownership check as peer settlement; Promise.race
      // with separately chained answers can otherwise acknowledge a losing peer.
      if (!this.disposed && !this.pending.has(askId) && signal?.aborted !== true) return
      if (!this.pending.has(askId)) return
      const answered = result.ok && result.value !== 'cancelled' && result.value !== 'unavailable'
      // A local answer that raced a held peer decision wins the priority window.
      const awaiting = this.peerDecisions.get(askId)
      if (awaiting !== undefined) {
        clearTimeout(awaiting.timer)
        this.peerDecisions.delete(askId)
      }
      this.retire(ask, answered, answered && result.ok ? localChoiceText(result.value, descriptor) : undefined)
      if (result.ok) settled.resolve(result.value)
      else settled.reject(result.error)
    })
    try {
      return await settled.promise
    } finally {
      if (parkTimer !== undefined) clearTimeout(parkTimer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Read the live job binding for a grant check. An expired or revoked
   * binding, a different job/fence, or a missing binding denies the grant.
   */
  private liveBinding(sessionId: SessionId): { readonly jobId: string; readonly fence: number } | undefined {
    const bindings = this.ctx.get('peerJobBindings') as {
      get?: (id: SessionId) => {
        readonly jobId: string
        readonly fence: number
        readonly expiresAt: number
        readonly revoked?: boolean
      } | undefined
    } | undefined
    const binding = bindings?.get?.(sessionId)
    if (binding === undefined || binding.revoked === true || binding.expiresAt <= Date.now()) return undefined
    return { jobId: binding.jobId, fence: binding.fence }
  }

  /**
   * Record one job-scoped always-allow for the EXACT generation the card
   * named. The live binding is re-checked on every later use, so a newer fence
   * never inherits this grant.
   */
  private grantFor(sessionId: SessionId, toolName: string, jobId: string, fence: number): boolean {
    this.grants.set(`${sessionId}\u0000${toolName}`, { jobId, fence, toolName })
    return true
  }

  /**
   * Whether an approval raised on this root session now would become an ask a
   * paired device can answer. Mirrors the mint conditions in {@link race}, so a
   * host without a browser can still show a card while the root is idle.
   */
  private canPresent(sessionId: SessionId): boolean {
    if (!this.isAvailable()) return false
    const exposed = this.pairings.exposed(sessionId)
    if (exposed?.pairing.worker !== undefined) return this.liveBinding(sessionId) !== undefined
    return exposed !== undefined || this.pairings.list().some(isFullAccessPairing)
  }

  /** Whether this session's pairing carries a worker policy (job-scoped asks). */
  private workerPairingOf(sessionId: SessionId): boolean {
    return this.pairings.exposed(sessionId)?.pairing.worker !== undefined
  }

  /**
   * Retire still-pending asks for an old job generation. Called after a
   * fence bump or revocation so a pending card cannot be answered later and
   * the waiting tool learns immediately that the generation ended.
   */
  retireGenerations(sessionId: SessionId, jobId: string, currentFence: number | undefined): void {
    for (const ask of this.store.all()) {
      if (ask.sessionId !== sessionId || ask.jobId !== jobId || ask.state !== 'pending') continue
      if (currentFence !== undefined && ask.fence === currentFence) continue
      this.expirePending(ask, 'generation-ended')
    }
  }

  /** Mark a pending ask expired and release its waiting tool fail closed. */
  private expirePending(ask: StoredAsk, reason: 'park-timeout' | 'generation-ended' | 'local-cancelled'): void {
    const pending = this.pending.get(ask.askId)
    if (pending !== undefined) {
      pending.expire(reason)
      return
    }
    try {
      this.store.set({
        ...ask,
        state: reason === 'local-cancelled' ? 'cancelled' : 'expired',
        settledAt: Date.now(),
        settlementReason: reason,
      })
    } catch (error) {
      this.store.available = false
      this.ctx.logger.warn('peer-api: ask journal disabled after expiry write failed: %s', String(error))
    }
    this.notify(ask.sessionId)
  }

  /** Whether a live job grant covers this session/tool right now. */
  private isGranted(sessionId: SessionId, toolName: string): boolean {
    const key = `${sessionId}\u0000${toolName}`
    const grant = this.grants.get(key)
    if (grant === undefined) return false
    const binding = this.liveBinding(sessionId)
    if (binding === undefined || binding.jobId !== grant.jobId || binding.fence !== grant.fence) {
      this.grants.delete(key)
      return false
    }
    return true
  }

  /** Drop every grant for a Session (disposal or job revocation). */
  private revokeGrants(sessionId: SessionId): void {
    const prefix = `${sessionId}\u0000`
    for (const key of this.grants.keys()) if (key.startsWith(prefix)) this.grants.delete(key)
  }

  /**
   * Derive a short readable approval summary from the TRUSTED session tool-call
   * event for `callId`. Model prose is never used. A missing or mismatched call
   * yields no summary, so the hub can label the ask as insufficiently described.
   */
  private summarizeToolCall(session: Session, callId: string | undefined, toolName: string): ApprovalDescription | undefined {
    if (callId === undefined || callId === '') return undefined
    const events = (session as {
      ownEvents?: () => readonly { type?: string; data?: Record<string, unknown> }[]
    }).ownEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'tool/call' || event.data?.callId !== callId || event.data?.name !== toolName) continue
      const raw = event.data.arguments
      if (typeof raw !== 'string') return undefined
      let parsed: unknown
      try { parsed = JSON.parse(raw) } catch { return undefined }
      return describeApprovalArguments(toolName, parsed)
    }
    return undefined
  }

  /** The live Session for one id, when this process has it loaded. */
  private sessionOf(sessionId: SessionId): Session | undefined {
    try {
      return this.ctx.agents.get(sessionId)?.session
    } catch {
      return undefined
    }
  }

  /** Walk the subagent parent chain to the Session a peer actually follows (D1). */
  private async rootSessionOf(agent: Agent): Promise<SessionId | undefined> {
    let current: SessionId = agent.session.id
    for (let depth = 0; depth < 32; depth += 1) {
      const live: Session | undefined = this.ctx.agents.get(current)?.session
      let header: SessionHeader | undefined = live?.header
      if (header === undefined) {
        try {
          using observation = await this.ctx.sessionQuery.observeSession(current, { projectionMode: 'none' })
          header = observation.header
        } catch {
          return undefined
        }
      }
      if (header.parentSession === undefined) return current
      current = header.parentSession
    }
    return undefined
  }

  /**
   * Settle one pending ask from an owner surface (the local Web/TUI overlay or
   * a full-access paired device's owner overlay). First answer wins; a late
   * answer returns false and never changes the settled decision. The answer is
   * recorded as a human answer with `userConfirmed: true` in the ask journal.
   * @param askId - host-minted ask id.
   * @param answer - approval outcome or structured question answer.
   * @param actor - who answered (local owner or the paired device's owner).
   * @returns true when this call settled the ask.
   */
  answerByOwner(askId: PeerAskId, answer: PeerAnswer, actor: PeerActor): boolean {
    this.requireAvailable()
    const ask = this.store.get(askId)
    const pending = this.pending.get(askId)
    if (ask === undefined || ask.state !== 'pending' || pending === undefined) return false
    const normalized: PeerAnswer = answer.kind === 'approval'
      ? { kind: 'approval', outcome: validateApprovalOutcome(askId, answer.outcome) }
      : {
        kind: 'question',
        answer: mapQuestionAnswerToOriginal(
          ask.kind === 'question' ? ask.questions : [],
          normalizeQuestionAnswer(askId, answer.answer),
        ),
      }
    if (ask.kind !== normalized.kind) {
      throw new RemoteError('gateway/bad-request', 'answer kind does not match the ask', {})
    }
    if (ask.jobId !== undefined) {
      const live = this.liveBinding(ask.sessionId)
      if (live === undefined || live.jobId !== ask.jobId || live.fence !== ask.fence) {
        this.expirePending(ask, 'generation-ended')
        return false
      }
    }
    const choice = answerChoiceText(normalized)
    try {
      this.store.set({
        ...ask,
        state: 'answered',
        settledAt: Date.now(),
        settlementReason: 'local-answer',
        localAnswer: { choice, actor, userConfirmed: true },
      })
    } catch (error) {
      this.store.available = false
      this.ctx.logger.warn('peer-api: ask journal disabled after owner answer write failed: %s', String(error))
      return false
    }
    this.pending.delete(askId)
    pending.accept(normalized)
    this.notify(ask.sessionId)
    try {
      this.onOwnerAnswer?.({
        sessionId: ask.sessionId,
        askId,
        actor,
        userConfirmed: true,
        choice,
      })
    } catch (error) {
      this.ctx.logger.warn('peer-api: owner answer audit hook failed: %s', String(error))
    }
    try {
      this.ctx.emit('peer/answer', {
        sessionId: ask.sessionId,
        askId,
        device: actor.kind === 'human' ? actor.name : (actor.device ?? actor.name),
        choice,
      })
    } catch (error) {
      this.ctx.logger.warn('peer-api: peer answer notice failed: %s', String(error))
    }
    return true
  }

  /**
   * Cancel every pending ask raised by one Session because its turn ended
   * (a local stop, a caller cancel, or a watchdog park). The waiting tool
   * and every observing peer learn the ask is gone instead of holding a
   * card that can no longer be answered.
   * @param sessionId - Session whose turn is no longer live.
   * @returns the number of asks cancelled.
   */
  cancelForSession(sessionId: SessionId): number {
    let cancelled = 0
    for (const ask of this.store.all()) {
      if (ask.sessionId !== sessionId) continue
      const pending = this.pending.get(ask.askId)
      if (pending === undefined) continue
      if (pending.expire('local-cancelled')) cancelled++
    }
    return cancelled
  }

  private retire(ask: StoredAsk, answered: boolean, choice?: string): boolean {
    if (!this.pending.delete(ask.askId)) return false
    try {
      this.store.set({ ...ask, state: answered ? 'answered' : 'cancelled', settledAt: Date.now(),
        settlementReason: answered ? 'local-answer' : 'local-cancelled',
        ...(answered && choice !== undefined ? { localAnswer: { choice } } : {}) })
    } catch (error) {
      this.store.available = false
      this.ctx.logger.warn('peer-api: ask journal disabled after local settlement write failed: %s', String(error))
    }
    this.notify(ask.sessionId)
    return true
  }

  private notify(sessionId: SessionId): void {
    for (const listener of this.changeListeners) {
      try { listener(sessionId) } catch (error) { this.ctx.logger.warn('peer-api: ask listener failed: %s', String(error)) }
    }
  }

  private requireAvailable(): void {
    if (!this.isAvailable()) throw new RemoteError('peer/unavailable', 'peer ask journal unavailable', { reason: 'ask-store-unavailable' })
  }
}

/**
 * Redact likely credential material from a short freeform string. This is a
 * defence-in-depth filter, not a proof: summaries only ever render allowlisted
 * structured fields, never raw commands or model prose.
 */
function redactSummaryText(text: string, max = 160): string {
  const redacted = text
    .replace(/\/\/[^\s/@:]+:[^\s/@]+@/gu, '//[redacted]@')
    .replace(/\b(?:bearer|basic)\s+[A-Z0-9._~+/-]+=*/giu, '[redacted-auth]')
    .replace(/\b(password|passwd|token|secret|api[_-]?key|authorization|cookie|credential)\s*[:=]\s*["']?[^\s"']+/giu, '$1=[redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/gu, '[redacted]')
    .replace(/\s+/gu, ' ')
    .trim()
  return redacted.length <= max ? redacted : `${redacted.slice(0, max - 3)}...`
}

/** Read one allowlisted string field; non-strings and nested objects are skipped. */
function safeString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** Derive the redacted command, path, and summary shown on an approval card. */
function describeApprovalArguments(toolName: string, value: unknown): ApprovalDescription | undefined {
  const summary = summarizeApprovalArguments(toolName, value)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return summary === undefined ? undefined : { summary }
  }
  const args = value as Record<string, unknown>
  if (toolName === 'bash') {
    const command = safeString(args, 'command')
    if (command !== undefined) {
      return { command: redactApprovalText(command), ...(summary === undefined ? {} : { summary }) }
    }
  }
  if (toolName === 'write' || toolName === 'edit' || toolName === 'apply_patch') {
    const path = safeString(args, 'path') ?? safeString(args, 'file_path')
    if (path !== undefined) {
      return { path: redactApprovalText(path), ...(summary === undefined ? {} : { summary }) }
    }
  }
  return summary === undefined ? undefined : { summary }
}

/**
 * Render a bounded, credential-safe approval summary from trusted tool-call
 * arguments. Only per-tool allowlisted fields are used. Bash never exposes its
 * freeform command or the model-controlled description; web URLs drop userinfo,
 * query and fragment; MCP shows only the tool name. Unknown tools and
 * unsupported fields return undefined (the hub labels the ask as
 * insufficiently described).
 */
export function summarizeApprovalArguments(toolName: string, value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const args = value as Record<string, unknown>
  if (toolName === 'bash') {
    const command = safeString(args, 'command')
    const verb = command?.trim().split(/\s+/u)[0]
    // The full redacted command travels in its own `command` field.
    if (verb !== undefined && /^[a-z0-9._-]{1,24}$/iu.test(verb)) return `bash: ${verb}`
    return 'bash: command omitted'
  }
  if (toolName === 'web_fetch') {
    const url = safeString(args, 'url')
    if (url === undefined) return undefined
    try {
      const parsed = new URL(url)
      const path = parsed.pathname === '/' ? '' : parsed.pathname
      return redactSummaryText(`web_fetch: ${parsed.host}${path}`)
    } catch { return undefined }
  }
  if (toolName === 'web_search') return 'web_search: query omitted'
  if (toolName.startsWith('mcp__')) return `mcp: ${toolName}`
  if (toolName === 'subagent') {
    const role = safeString(args, 'role')
    const name = safeString(args, 'name')
    if (role === undefined && name === undefined) return 'subagent: [details omitted]'
    const parts = [role === undefined ? undefined : `role=${redactSummaryText(role, 32)}`,
      name === undefined ? undefined : `name=${redactSummaryText(name, 32)}`].filter(Boolean)
    return `subagent: ${parts.join(' ')}`
  }
  if (toolName === 'skill') {
    const name = safeString(args, 'name')
    return name === undefined ? undefined : `skill: ${redactSummaryText(name, 64)}`
  }
  if (toolName === 'todo_write') {
    return Array.isArray(args.todos) ? `todo_write: ${String(args.todos.length)} item(s)` : undefined
  }
  const pathTool = toolName === 'read' || toolName === 'write' || toolName === 'edit' || toolName === 'apply_patch'
  if (pathTool) {
    const path = safeString(args, 'path') ?? safeString(args, 'file_path')
    return path === undefined ? undefined : `${toolName}: path=${redactSummaryText(path, 120)}`
  }
  if (toolName === 'glob' || toolName === 'grep') {
    const pattern = safeString(args, 'pattern')
    const path = safeString(args, 'path')
    if (pattern === undefined && path === undefined) return undefined
    return `${toolName}: ${[pattern === undefined ? undefined : `pattern=${redactSummaryText(pattern, 64)}`,
      path === undefined ? undefined : `path=${redactSummaryText(path, 96)}`].filter(Boolean).join(' ')}`
  }
  return undefined
}

/** Read the subagent label/depth from a child session without trusting model text. */
function childDescriptorOf(session: Session): { label?: string; depth?: number } {
  const header = session.header as { readonly delegationDepth?: unknown } | undefined
  const depth = typeof header?.delegationDepth === 'number' && Number.isSafeInteger(header.delegationDepth)
    ? header.delegationDepth
    : undefined
  let label: string | undefined
  for (const event of (session as { ownEvents?: () => readonly { type?: string; data?: Record<string, unknown> }[] }).ownEvents?.() ?? []) {
    if (event.type !== 'subagent/descriptor') continue
    if (typeof event.data?.label === 'string' && event.data.label.trim() !== '') label = event.data.label.trim()
    break
  }
  return {
    ...(label === undefined ? {} : { label }),
    ...(depth === undefined ? {} : { depth }),
  }
}

function belongsTo(ask: StoredAsk, resolved: ResolvedPeerPairing): boolean {
  return ask.sessionId === resolved.sessionId && ask.alias === resolved.pairing.alias && ask.device === resolved.pairing.peer
}

function answerChoiceText(answer: PeerAnswer): string {
  if (answer.kind === 'approval') return answer.outcome
  return answer.answer.answers.flatMap((item) => {
    const selected = [...item.selected]
    if (item.custom !== undefined && item.custom !== '') selected.push(item.custom)
    return selected.length === 0 ? [] : [selected.join(', ')]
  }).join('; ') || 'no selection'
}

function localChoiceText(value: unknown, descriptor: AskDescriptor): string | undefined {
  if (descriptor.kind === 'approval') {
    return typeof value === 'string' ? value : undefined
  }
  if (typeof value !== 'object' || value === null || !('answers' in value)) return undefined
  return answerChoiceText({ kind: 'question', answer: value as AskUserQuestionAnswer })
}

function conflict(askId: PeerAskId, reason: 'ask-already-settled' | 'ask-expired' | 'request-id-reuse' | 'stale-generation'): RemoteError<'peer/conflict'> {
  return new RemoteError('peer/conflict', `ask ${JSON.stringify(askId)}: ${reason}`, { askId, reason })
}

/** Validate one peer approval outcome; standing access is job-scoped only. */
function validateApprovalOutcome(askId: PeerAskId, outcome: PeerApprovalOutcome): 'allowed-once' | 'allowed-always-job' | 'rejected' {
  if (outcome !== 'allowed-once' && outcome !== 'allowed-always-job' && outcome !== 'rejected') {
    throw new RemoteError(
      'peer/forbidden',
      `ask ${JSON.stringify(askId)} allows allowed-once, allowed-always-job, or rejected only`,
      { reason: 'approval-outcome' },
    )
  }
  return outcome
}

/** Malformed structured answer item at the peer wire boundary. */
function malformedItem(askId: PeerAskId): RemoteError<'peer/not-found'> {
  return new RemoteError('peer/not-found', `answer for ask ${JSON.stringify(askId)} has a malformed item`, { askId })
}

/** Validate and normalize one structured answer at the peer wire boundary. */
function normalizeQuestionAnswer(askId: PeerAskId, value: unknown): AskUserQuestionAnswer {
  const answers = typeof value === 'object' && value !== null
    ? (value as { readonly answers?: unknown }).answers
    : undefined
  if (!Array.isArray(answers)) {
    throw new RemoteError('peer/not-found', `answer for ask ${JSON.stringify(askId)} must carry answers[]`, { askId })
  }
  const items = answers.map((raw: unknown) => {
    if (typeof raw !== 'object' || raw === null) throw malformedItem(askId)
    const item = raw as { readonly id?: unknown; readonly selected?: unknown; readonly custom?: unknown }
    if (typeof item.id !== 'string' || !Array.isArray(item.selected)
      || !item.selected.every((choice: unknown) => typeof choice === 'string')) {
      throw malformedItem(askId)
    }
    return {
      id: item.id,
      selected: [...item.selected] as string[],
      ...typeof item.custom === 'string' && item.custom.length > 0 ? { custom: item.custom } : {},
    }
  })
  return { answers: items }
}


/** Short display form for a device id that has no alias or name. */
function shortDeviceId(value: string | undefined): string {
  if (value === undefined || value === '') return 'peer'
  return value.length <= 12 ? value : value.slice(0, 8)
}
