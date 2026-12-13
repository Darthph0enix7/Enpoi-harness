// Sessions remain resident after creation so their open Remote sources keep running off-screen.

import type { Context } from '@deepseek-ai/cordis'
import type { InboxState, InboxTarget } from '@deepseek-ai/dsh-agent/types'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import type { UserMessage } from '@deepseek-ai/dsh-llm/types'
import { SessionLogOffset, SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { isDurableEntry, tailPageStart } from './buffered-pages.ts'
import { SessionEventStream, isSessionSnapshotBehindError } from '../transport.ts'
import type { SessionJournalChange } from '../transport.ts'
import type {
  PromptContentPart,
  QueueAction,
  SessionAddress,
  SessionAssistantStreamBaseline,
  SessionHistoryRecord,
  SessionProjectionBaseline,
  SessionRepairNoticeWire,
  SessionRequestId,
  SessionRevertFold,
} from '../../types.ts'
import type {
  BeginSubmissionInput, PendingSubmissionRetirement, SessionFace, SubmissionHandle,
} from '../contract/session.ts'
import type {
  OpenState, PendingSubmission, PromptError, SessionSnapshot,
} from '../contract/snapshot.ts'
import { MutableSessionEventSource } from '../contract/events.ts'
import type {
  SessionEventLike, SessionEventLikeEntry, SessionLiveEventEntry,
} from '../contract/events.ts'
import {
  adoptRevertFold,
  emptyRevertFoldState,
  foldRevertEvent,
  type RevertFoldState,
} from '../../revert-fold.ts'
import { iterationEdges } from '../../iteration-fold.ts'
import { durableHistoryRecords } from './history-records.ts'
import { Notifier } from './notifier.ts'
import { isRemoteFailure } from '@deepseek-ai/dsh-api-gateway/client'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteFailure, RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionRemotes } from './remotes.ts'
import { ProjectionValueStore } from './projection-store.ts'
import type { ProjectionsBaseline } from './projection-store.ts'
import { resolvedClientTimeZone } from '../time-zone.ts'
import {
  ClientAssistantStream,
  type ClientAssistantStreamResult,
} from './assistant-stream.ts'

function projectionsBaseline(value: SessionProjectionBaseline): ProjectionsBaseline {
  return {
    ...value,
    asOfSeq: value.asOfSeq === -1 ? -1 : SessionSeq(value.asOfSeq),
  }
}

/** Minimum message count for ordinary history windows. */
export const PAGE_MESSAGES = 50

const HISTORY_PAGE_OPTIONS = { maxMessages: 500, turnWindow: { minMessages: PAGE_MESSAGES, minTurns: 2 } }

/** Minimum messages per page while a turn jump loops backwards. */
export const JUMP_PAGE_MESSAGES = 200

const JUMP_PAGE_OPTIONS = {
  ...HISTORY_PAGE_OPTIONS,
  turnWindow: { ...HISTORY_PAGE_OPTIONS.turnWindow, minMessages: JUMP_PAGE_MESSAGES },
}

interface PendingHistory {
  beforeSeq: SessionLogOffset
  hasMore: boolean
  readonly pages: (readonly SessionEventLikeEntry[])[]
}

interface OlderHistoryRequest {
  readonly generation: number
  readonly beforeSeq: SessionLogOffset
  page: {
    readonly entries: readonly SessionEventLikeEntry[]
    readonly hasMore: boolean
    readonly revert?: SessionRevertFold
  } | null
  invalidated: boolean
  recovering: boolean
  consuming: boolean
  promise?: Promise<void>
}

/** Manager-owned observers of a Session object's local state edges. */
export interface SessionOptions {
  /** Catalog-discovered address selecting non-activating subagent transport. */
  address?: SubagentAddress
  /**
   * Publish each accepted prompt to the Manager, including after this Session
   * object is replaced. Acceptance converts display state, but does not
   * establish that a turn started or reached durable history.
   */
  onEngaged?(session: Session): void
  /**
   * Manager-owned projection value store to adopt (frames route through the
   * manager and values outlive instantiation); omitted, the Session owns a
   * private store (bare object-layer construction).
   */
  projections?: ProjectionValueStore
}

/**
 * Owns a session's event window, lifecycle state, and observable
 * snapshot. React bindings remain outside this data layer. Features see only
 * the {@link SessionFace} slice (ISession verbs + the snapshot source); the
 * remaining public members are Session Controller internals.
 */
export class Session implements SessionFace {
  // ---- Window and derived state (all private; the snapshot is the only read API) ----
  private baseSeq = SessionLogOffset(0)
  private hasMore = false
  private historyWasPartial = false
  private openState: OpenState = 'cold'
  private openError: RemoteFailure | null = null
  private openPromise: Promise<void> | null = null
  /** Bumped by stream replacement to invalidate an in-flight doOpen. Stale
   *  passes drop all writes once the generation moves on. */
  private openGeneration = 0
  private get loadingOlder(): boolean { return this.historyLoadStatus === 'loading' }
  private historyLoadStatus: SessionSnapshot['historyLoadStatus'] = 'idle'
  private olderRequest: OlderHistoryRequest | null = null
  /** Shared low-water target of the running jump loop; null when no jump is paging. */
  private jumpTargetSeq: SessionSeq | null = null
  /** The running jump loop's completion, shared by retargeting callers. */
  private jumpPromise: Promise<void> | null = null
  private pendingHistory: PendingHistory | null = null
  private readonly stopObservingInbox: () => void
  private readonly assistantStream = new ClientAssistantStream()
  private running = false
  private address: SubagentAddress | undefined
  /**
   * Sticky send marker, private input of the composerPhase derivation: set
   * when the Host accepts a prompt, never reset — the blank → engaging edge of
   * the phase machine (see ComposerPhase).
   */
  private promptAttempted = false
  /** A first accepted prompt stays in the engaging phase until its turn is observable. */
  private firstPromptPendingTurn = false
  /** New Session display state; unknown bare sessions begin conservatively blank. */
  private blankBit = true
  private removed = false
  private promptError: PromptError | null = null
  private lastAgentError: string | null = null
  /** Load-time repair or read-only prefix receipt carried by the opening page. */
  private repairNotice: SessionRepairNoticeWire | undefined
  /**
   * Transcript revert state. The durable baseline (boundary, shadow ranges,
   * file conflicts/outcomes) comes from the Host fold carried by the opening
   * page or follow snapshot; events appended after its `asOfSeq` fold in here.
   * The loaded window is never the source, so a page cut between a
   * `revert/state` marker and its replacement cannot resurrect hidden content.
   */
  private revertFold: RevertFoldState = emptyRevertFoldState()
  /** Highest seq already folded into `revertFold`. */
  private revertFoldThroughSeq = -1
  /** Whether `revertFold` descends from a Host block (durable) rather than the loaded window. */
  private revertFoldDurable = false
  /** Local submission echoes, insertion-ordered (see SessionSnapshot.pendingSubmissions). */
  private pendingSubmissions: readonly PendingSubmission[] = []
  /** The accepted echoes, published as SessionSnapshot.pendingSubmissions; rebuilt when one is accepted or removed. */
  private acceptedSubmissions: readonly PendingSubmission[] = []
  /** Per-echo settlement state; `retiring` latches the first observation so a
   *  Inbox projection and its durable event cannot both retire one echo. */
  private readonly submissionSettlements = new Map<SessionRequestId, {
    readonly placement: PendingSubmission['placement']
    /** Latest received Inbox position; null means removed from that queue. */
    receipt?: {
      readonly target: InboxTarget
      readonly seq: number
      readonly index: number | null
      readonly attachments: readonly (ImageAttachmentRef | FileAttachmentRef)[]
    }
    /** Durable admission may precede the Inbox projection acknowledging its claim. */
    admitted?: readonly (ImageAttachmentRef | FileAttachmentRef)[]
    /** Whether the Host accepted the prompt; the echo is published only from then on. */
    accepted: boolean
    readonly onAccept?: (() => void) | undefined
    readonly onRetire?: ((retirement: PendingSubmissionRetirement) => void) | undefined
    retiring: boolean
  }>()
  /** Owns the addressed page/follow lifecycle while this Session is open. */
  private events: SessionEventStream | undefined

  /**
   * Per-session projection value store (push model; see the session-projection
   * subsystem page, docs/subsystems/session-projection.md): finished whole
   * values computed on the Host, seeded by the tail page's
   * projections block and updated by Session Controller control frames;
   * Host-sequenced writes merge under higher-seq-wins and cached list blocks
   * yield to them (projection-store.ts). Keys are read via `projections.faceOf(key)`
   * (the useProjection resolution face); the conversation snapshot never
   * carries projection values, and no client-side domain folding exists.
   * Manager-owned when constructed through SessionManager (frames route and
   * the store outlives instantiation, the title-snapshot precedent); a bare
   * construction gets a private store.
   */
  readonly projections: ProjectionValueStore

  /** Contiguous history and live tail consumed by Conversation assembly. */
  readonly eventSource = new MutableSessionEventSource()
  private snapshotCache: SessionSnapshot
  private readonly notifier: Notifier
  /**
   * Agent-scoped cordis context, bound once by ClientSessions when it
   * mints the scope (the client mirror of the host Agent's loopCtx). The
   * Session dispatches its own scoped events through it; undefined means
   * unbound (bare object-layer construction) or already pruned — both skip
   * dispatch-dependent behavior rather than fail.
   */
  private actx: Context | undefined

  /**
   * @param sessionId - Host session identity (client sessions are always Host-born).
   * @param remote - generated Remote namespaces this session calls.
   * @param options - optional manager-owned state observers.
   */
  constructor(
    readonly sessionId: SessionId,
    private readonly remote: SessionRemotes,
    private readonly options: SessionOptions = {},
  ) {
    this.projections = options.projections ?? new ProjectionValueStore()
    this.address = options.address
    this.notifier = new Notifier(() => {
      this.snapshotCache = this.buildSnapshot()
    })
    this.snapshotCache = this.buildSnapshot()
    this.stopObservingInbox = this.projections.faceOf('inbox').subscribe(() => {
      this.observeSubmissionInbox()
    })
  }

  /**
   * Bind the Agent-scoped context minted by ClientSessions (single write;
   * a second bind is a wiring error and throws). Direction stays one-way at
   * this binding boundary: consumers still reach the Session via `sessions.sessionOf`,
   * while the Session holds its own dispatch point (host Agent.loopCtx
   * mirror).
   * @param actx - the agent's scoped context.
   */
  bindScope(actx: Context): void {
    if (this.actx !== undefined) throw new Error(`session ${this.sessionId} already has a bound scope`)
    this.actx = actx
  }

  /** Release the bound scope at prune time (a later rebind accompanies a freshly minted scope). */
  unbindScope(): void {
    this.actx = undefined
  }

  // ---- Operations ----

  /**
   * Register one local submission echo (see the ISession declaration). The
   * echo reconciles against Host events from now on, but it enters the
   * snapshot only once the prompt receipt or an Inbox row carrying its
   * request id shows that the Host accepted it.
   * @param input - echo content and the optional settlement callback.
   * @returns the minted identity for {@link prompt} plus the pre-prompt abandon path.
   */
  beginSubmission(input: BeginSubmissionInput): SubmissionHandle {
    const requestId = randomUUID() as SessionRequestId
    const placement = this.running ? input.mode === 'steer' ? 'steering' : 'queued' : 'transcript'
    this.pendingSubmissions = [...this.pendingSubmissions, {
      requestId,
      placement,
      time: Date.now(),
      text: input.text,
      attachments: input.attachments,
    }]
    this.submissionSettlements.set(requestId, {
      placement, accepted: false, onAccept: input.onAccept, onRetire: input.onRetire, retiring: false,
    })
    return { requestId, abandon: () => { this.retireFailedSubmission(requestId) } }
  }

  /**
   * Send (queue/steer passed through 1:1); failures land in the snapshot's
   * promptError. The Host can hold the prompt at its admission stage, so the
   * call can stay open; the echo appears and the blank → engaging edge flips
   * only once the Host accepts the prompt.
   * @param content - text, browser-owned temporary image uploads, and staged-file receipts.
   * @param mode - queue appends after the current turn; steer interrupts it.
   * @param signal - optional caller cancellation for the complete admission round-trip.
   * @param requestId - identity from {@link beginSubmission}; a failed identified prompt retires its echo.
   * @returns the prompt result (also mirrored into promptError on failure).
   */
  async prompt(
    content: PromptContentPart[],
    mode: 'queue' | 'steer',
    signal?: AbortSignal,
    requestId?: SessionRequestId,
  ): Promise<RemoteResult<{ accepted: true }>> {
    this.promptError = null
    this.lastAgentError = null
    // Before the first await, so a turn observed ahead of the receipt clears it.
    const firstPrompt = this.blankBit && !this.firstPromptPendingTurn
    if (firstPrompt) this.firstPromptPendingTurn = true
    let result: RemoteResult<{ accepted: true }>
    if (this.address === undefined) {
      const clientTimeZone = resolvedClientTimeZone()
      result = await this.remote.session.prompt({
        requestId: requestId ?? randomUUID() as SessionRequestId,
        sessionId: this.sessionId,
        mode,
        content,
        clientTimeZone,
        ...(this.revertFold.revertFromSeq === null ? {} : { revertFromSeq: this.revertFold.revertFromSeq }),
      }, signal)
    } else if (content.some(part => part.type === 'file' || part.type === 'file-ref' || part.type === 'image-ref')) {
      result = {
        ok: false,
        error: new RemoteError(
          'subagent/attachment-invalid',
          'subagent continuation does not accept durable attachments',
          { reason: 'SUBAGENT_FILE_UNSUPPORTED' },
        ),
      }
    } else {
      // The preceding branch rejects file and durable references before the
      // narrower subagent wire type is used; this array is not filtered or reordered.
      const routedContent = content as Exclude<
        PromptContentPart,
        { readonly type: 'file' } | { readonly type: 'file-ref' } | { readonly type: 'image-ref' }
      >[]
      const routed = await this.remote.subagents.prompt({
        requestId: requestId ?? randomUUID() as SessionRequestId,
        childSessionId: this.address.childSessionId,
        delivery: mode,
        content: routedContent,
        clientTimeZone: resolvedClientTimeZone(),
      }, signal)
      result = routed.ok ? { ok: true, value: { accepted: true } } : routed
    }
    if (!result.ok) {
      // Rejection must leave a first prompt blank and eligible for workspace reuse.
      if (firstPrompt) this.firstPromptPendingTurn = false
      if (requestId !== undefined) this.retireFailedSubmission(requestId)
      this.promptError = { op: 'send', error: result.error }
      this.notifier.markDirty()
      return result
    }
    this.acceptPrompt(requestId)
    return result
  }

  /**
   * Apply the Host's acceptance of one prompt: publish its echo, move a blank
   * Session to engaging, and tell the submitter. The prompt receipt and an
   * Inbox row carrying the prompt's request id both prove acceptance.
   * Whichever arrives first publishes the echo; a later proof for an echo
   * still pending changes nothing.
   * @param requestId - identity from {@link beginSubmission}; absent for a prompt sent without an echo.
   */
  private acceptPrompt(requestId: SessionRequestId | undefined): void {
    const settlement = requestId === undefined ? undefined : this.submissionSettlements.get(requestId)
    if (settlement?.accepted === true) return
    if (settlement !== undefined) {
      settlement.accepted = true
      this.refreshAcceptedSubmissions()
    }
    this.promptAttempted = true
    this.blankBit = false
    this.notifier.markDirty()
    this.options.onEngaged?.(this)
    settlement?.onAccept?.()
  }

  /**
   * Resolve one stored image into browser-consumable bytes using this Session's gateway permission scope.
   * @param attachment - complete image reference from the folded session log.
   * @returns the supplied reference after storage verification, and decoded bytes.
   */
  async readAttachment(
    attachment: ImageAttachmentRef,
  ): Promise<RemoteResult<{ attachment: ImageAttachmentRef; data: Uint8Array }>> {
    const result = await this.remote.session.attachment({
      sessionId: this.sessionId,
      attachment,
    })
    if (!result.ok) return result
    const binary = atob(result.value.data)
    const data = Uint8Array.from(binary, char => char.charCodeAt(0))
    return { ok: true, value: { attachment: result.value.attachment, data } }
  }

  /** Apply one operation to a still-pending queue occurrence. */
  async updateQueue(itemId: MessageId, action: QueueAction): Promise<RemoteResult<{ accepted: true }>> {
    return this.remote.session.updateQueue({ sessionId: this.sessionId, itemId, action })
  }

  /**
   * Stop the active turn while the Host preserves pending inbox work; failures
   * land in promptError (same error-strip display slot). A subagent address
   * routes through `subagents.interruptByUser`, authorized on the target Session
   * without requiring a live parent Agent. Stop intent is forwarded so
   * `stop-all` can park idle continuable descendants too.
   * @returns the cancel result.
   */
  async cancel(intent?: 'detach' | 'stop-all'): Promise<RemoteResult<{ accepted: true }>> {
    const address = this.address
    const result = address !== undefined
      ? await this.remote.subagents.interruptByUser(address.childSessionId)
      : await this.remote.session.cancel({
        sessionId: this.sessionId,
        ...(intent === undefined ? {} : { intent }),
      })
    if (!result.ok) {
      this.promptError = { op: 'stop', error: result.error }
      this.notifier.markDirty()
    }
    return result
  }

  /**
   * Rename: contract session.rename 1:1. On success settle the 'title'
   * projection cell from the response's `{title, seq}` under the store's
   * higher-seq-wins rule (the push frame arriving later is a no-op replay),
   * so the list row and any useProjection('title') reader update without
   * waiting for the control-stream projection update.
   * @param title - raw title text (the host normalizes acceptance).
   * @returns the rename result (normalized accepted title + title event seq).
   */
  async rename(title: string): Promise<RemoteResult<{ title: string; seq: SessionSeq }>> {
    const result = await this.remote.session.rename({ sessionId: this.sessionId, title })
    if (!result.ok) return result
    const seq = SessionSeq(result.value.seq)
    this.projections.apply('title', result.value.title, seq)
    return { ok: true, value: { title: result.value.title, seq } }
  }

  /**
   * Execute one slash-command line against this session's agent — pure
   * admission semantics (the host executor durably logs the lifecycle;
   * outcomes render as flow nodes, never as a response echo).
   * @param line - the full command line, leading slash included.
   * @returns the admission result.
   */
  async command(line: string): Promise<RemoteResult<{ matched: boolean }>> {
    const result = await this.remote.commands.execute(this.sessionId, line, [])
    if (!result.ok) return result
    return { ok: true, value: { matched: result.value !== undefined } }
  }

  /** First open: pull the tail page (idempotent — in-flight/already-open returns the existing promise). */
  open(): Promise<void> {
    if (this.openState === 'open') return Promise.resolve()
    if (this.openPromise !== null) return this.openPromise
    const promise = this.doOpen(this.openGeneration).finally(() => {
      // Identity-guarded: a superseded open must not null out the promise resync just started.
      if (this.openPromise === promise) this.openPromise = null
    })
    this.openPromise = promise
    return promise
  }

  /** @inheritdoc */
  async loadOlder(options?: { deferConsumption?: boolean }): Promise<void> {
    const request = this.prepareOlder()
    await request?.promise
    if (request !== null && this.olderRequest === request
      && (!options?.deferConsumption || request.page?.entries.length === 0)) this.consumeOlder()
  }

  private prepareOlder(): OlderHistoryRequest | null {
    if (this.olderRequest !== null) return this.olderRequest
    const events = this.events
    if (this.openState !== 'open' || !this.hasMore || this.loadingOlder || events === undefined) return null
    const request: OlderHistoryRequest = {
      generation: this.openGeneration,
      beforeSeq: this.baseSeq,
      page: null,
      invalidated: false,
      recovering: false,
      consuming: false,
    }
    this.olderRequest = request
    this.historyLoadStatus = 'loading'
    this.notifier.markDirty()
    request.promise = (async () => {
      try {
        await events.prepend({ beforeSeq: request.beforeSeq, ...HISTORY_PAGE_OPTIONS })
        if (this.olderRequest !== request) return
        if (request.invalidated || request.generation !== this.openGeneration || request.beforeSeq !== this.baseSeq) return
        const page = request.page
        const first = page?.entries[0]
        this.historyLoadStatus = page === null || (first === undefined ? page.hasMore : first.event.seq >= request.beforeSeq)
          ? 'error' : 'pendingConsumption'
      } catch (error) {
        if (this.olderRequest !== request) return
        request.page = null
        this.historyLoadStatus = 'error'
        if (!isRemoteFailure(error)) console.error('[session-controller] loadOlder failed:', error)
      } finally {
        if (this.olderRequest === request) {
          if (request.invalidated && this.events === events) {
            // A replacement restores the transport cursor before another page uses the visible window.
            request.recovering = true
            this.historyLoadStatus = 'loading'
            events.restart()
          } else if (this.historyLoadStatus === 'error') this.olderRequest = null
          this.notifier.markDirty()
        }
      }
    })()
    return request
  }

  /** @inheritdoc */
  consumeOlder(): boolean {
    const request = this.olderRequest
    if (request === null || request.consuming || this.historyLoadStatus !== 'pendingConsumption' || request.page === null) return false
    if (this.openState !== 'open' || request.invalidated || request.generation !== this.openGeneration
      || request.beforeSeq !== this.baseSeq) {
      this.clearOlderHistory()
      return false
    }
    const page = request.page
    // Retain the request through synchronous feed notification so subscribers cannot reenter consumption.
    request.consuming = true
    try {
      this.prependWindow(page.entries, page.hasMore, page.revert)
      return true
    } catch (error) {
      if (this.olderRequest === request) this.historyLoadStatus = 'error'
      throw error
    } finally {
      if (this.olderRequest === request) {
        this.olderRequest = null
        if (this.historyLoadStatus !== 'error') this.historyLoadStatus = 'idle'
      }
      this.notifier.markDirty()
    }
  }

  private clearOlderHistory(): void {
    this.olderRequest = null
    this.historyLoadStatus = this.pendingHistory === null ? 'idle' : 'loading'
    this.notifier.markDirty()
  }

  /** Jump loader: page backwards until the window covers seq (see ISession.loadThrough). */
  loadThrough(seq: SessionSeq): Promise<void> {
    this.consumeOlder()
    if (this.olderRequest !== null) return Promise.resolve()
    if (this.openState !== 'open' || !this.hasMore || this.baseSeq <= seq) return Promise.resolve()
    if (this.jumpPromise !== null) {
      // Retarget the running loop to the lowest requested seq.
      this.jumpTargetSeq = SessionSeq(Math.min(this.jumpTargetSeq ?? seq, seq))
      return this.jumpPromise
    }
    // A plain single-page pull owns the busy flag; the jump does not queue
    // behind it (the caller retries once it settles) and must leave no
    // target behind — only the loop's finally clears that field, and no
    // loop starts here.
    if (this.loadingOlder) return Promise.resolve()
    const events = this.events
    if (events === undefined) return Promise.resolve()
    const pending: PendingHistory = {
      beforeSeq: this.baseSeq,
      hasMore: this.hasMore,
      pages: [],
    }
    this.pendingHistory = pending
    this.jumpTargetSeq = seq
    this.historyLoadStatus = 'loading'
    this.notifier.markDirty()
    // Stale-pass guard (the doOpen pattern): a resync mid-loop replaces the
    // stream generation; this pass then stops instead of paging the new
    // generation toward its old target.
    const generation = this.openGeneration
    this.jumpPromise = (async () => {
      try {
        while (this.jumpTargetSeq !== null && pending.beforeSeq > this.jumpTargetSeq) {
          if (generation !== this.openGeneration) return
          const before = pending.beforeSeq
          await events.prepend({ beforeSeq: before, ...JUMP_PAGE_OPTIONS })
          if (generation !== this.openGeneration || this.pendingHistory !== pending) return
          // No-progress guard: an empty or dropped page that still claims more
          // history must end the loop, not spin it.
          if (pending.beforeSeq >= before) {
            if (pending.hasMore) this.historyLoadStatus = 'error'
            return
          }
          if (!pending.hasMore) return
        }
      } catch (error) {
        if (generation === this.openGeneration && this.pendingHistory === pending) this.historyLoadStatus = 'error'
        if (!isRemoteFailure(error)) {
          console.error('[session-controller] loadThrough failed:', error)
        }
      } finally {
        if (this.pendingHistory === pending) {
          this.jumpTargetSeq = null
          this.jumpPromise = null
          this.pendingHistory = null
          if (this.historyLoadStatus === 'loading') this.historyLoadStatus = 'idle'
          if (generation === this.openGeneration && pending.pages.length > 0) {
            this.prependWindow(pending.pages.reverse().flat(), pending.hasMore)
          }
          this.notifier.markDirty()
        }
      }
    })()
    return this.jumpPromise
  }

  /** Rebuild an opened history source after address replacement.
   *  Invalidates any in-flight open first; projection state belongs to the independently
   *  reconnecting control stream and remains untouched. */
  async resync(): Promise<void> {
    if (this.openState === 'cold') return // never opened: no window to rebuild (doOpen flips to 'loading' synchronously, so cold implies no in-flight open)
    const generation = ++this.openGeneration
    this.clearOlderHistory()
    const events = this.events
    this.events = undefined
    await events?.dispose()
    // A disconnect during teardown ends this rebuild; the Session stays cold.
    if (generation !== this.openGeneration) return
    this.openPromise = null
    this.openState = 'cold'
    this.openError = null
    this.baseSeq = SessionLogOffset(0)
    this.notifier.markDirty()
    await this.open()
  }

  // ---- Subscription API (useSyncExternalStore direct wiring) ----

  /**
   * uSES subscription entry.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    return this.notifier.subscribe(listener)
  }

  /**
   * Cached Session snapshot (rebuilt lazily when dirty with no listeners).
   * @returns the cached reference (stable until the next flush).
   */
  getSnapshot(): SessionSnapshot {
    this.notifier.ensureFresh()
    return this.snapshotCache
  }

  // ---- Manager-only entry points (@internal; never called by the UI) ----

  /**
   * Running-bit relay from the host stream (list entry and snapshot stay consistent).
   * @param running - the new running state.
   */
  handleRunning(running: boolean): void {
    // Running converts display state without establishing durable turn history.
    if (running && this.blankBit) {
      this.blankBit = false
      this.notifier.markDirty()
    }
    if (running) this.firstPromptPendingTurn = false
    if (this.running === running) return
    this.running = running
    this.notifier.markDirty()
  }

  /**
   * Install or clear the catalog-discovered transport address. A changed
   * address rebuilds an already-open window through its new history route.
   * @param address - direct parent/child address, or undefined for ordinary transport.
   */
  configureSubagent(address: SubagentAddress | undefined): void {
    const same = this.address?.parentSessionId === address?.parentSessionId
      && this.address?.childSessionId === address?.childSessionId
      && this.address?.mode === address?.mode
    this.address = address
    if (!same && this.openState !== 'cold') void this.resync()
    else this.notifier.markDirty()
  }

  /**
   * Apply the Manager's effective display blank, further reconciled with the
   * current `sessionListMetadata` projection. Local send attempts and current
   * running state prevent re-blanking; an earlier false summary alone does not.
   * The Manager retains acceptance and earlier running observations across
   * Session-object replacement.
   * @param blank - New Session display state after Manager reconciliation.
   */
  handleBlank(blank: boolean): void {
    blank = blank && this.projections.values().sessionListMetadata?.blank !== false
    if (blank === this.blankBit) return
    if (blank && (this.promptAttempted || this.running)) return
    this.blankBit = blank
    this.notifier.markDirty()
  }

  /** `api-session/removed` relay: flag the snapshot while retaining the resident instance. */
  handleRemoved(): void {
    this.removed = true
    this.notifier.markDirty()
  }

  /**
   * `api-session/error` relay: the outlet for live failures with no turn position.
   * @param message - the stringified error.
   */
  handleAgentError(message: string): void {
    this.lastAgentError = message
    this.notifier.markDirty()
  }

  /**
   * Keep only the last page visible and buffer the older entries in the event stream, so paging back returns them
   * without a request. Applies only to an open window longer than one page with no paging in progress.
   */
  bufferOlder(): void {
    // A page that arrived but was not consumed joins the window first, so no remounted view finds it waiting.
    this.consumeOlder()
    const events = this.events
    if (this.openState !== 'open' || events === undefined || this.olderRequest !== null || this.pendingHistory !== null) return
    const { entries } = this.eventSource.getSnapshot()
    const start = tailPageStart(entries, HISTORY_PAGE_OPTIONS.turnWindow)
    const first = entries[start]
    const older = entries.slice(0, start)
    if (first === undefined || older.length === 0 || !older.every(isDurableEntry)) return
    events.bufferOlder(older, first.event.seq, this.hasMore)
    this.baseSeq = SessionLogOffset(first.event.seq)
    this.hasMore = true
    this.historyWasPartial = true
    this.eventSource.replace(entries.slice(start), true)
    this.notifier.markDirty()
  }

  /**
   * Close the event connection and drop the window while keeping the Session object, including pending
   * submission echoes; the next `open()` connects as the first open did.
   * @returns when the Remote iterator has completed teardown.
   */
  async disconnect(): Promise<void> {
    if (this.openState === 'cold') return
    this.openGeneration++
    this.clearOlderHistory()
    const events = this.events
    this.events = undefined
    this.openPromise = null
    this.openState = 'cold'
    this.openError = null
    this.baseSeq = SessionLogOffset(0)
    this.hasMore = false
    this.eventSource.replace([], false)
    this.notifier.markDirty()
    await events?.dispose()
  }

  /**
   * Stop the Session's live Remote source.
   * @returns when the Remote iterator has completed teardown.
   */
  async dispose(): Promise<void> {
    this.stopObservingInbox()
    // Unsettled echoes retire as failed so their owners can restore or
    // release browser resources; admitted echoes keep their observed outcome.
    for (const [requestId, settlement] of [...this.submissionSettlements]) {
      if (settlement.admitted !== undefined) this.scheduleObservedRetirement(requestId, settlement.admitted)
      else this.retireFailedSubmission(requestId)
    }
    this.openGeneration++
    this.clearOlderHistory()
    const events = this.events
    this.events = undefined
    await events?.dispose()
  }

  // ---- Private ----

  /** @param generation - openGeneration at launch; stale passes cannot publish after replacement. */
  private async doOpen(generation: number): Promise<void> {
    this.openState = 'loading'
    this.openError = null
    this.notifier.markDirty()
    const events = new SessionEventStream(this.remote, this.sessionAddress(), {
      publish: (change) => {
        if (generation !== this.openGeneration || this.events !== events) return
        this.acceptEventChange(change)
      },
      failed: (error) => {
        this.failEventStream(events, generation, error)
      },
      window: () => this.windowState(),
    })
    this.events = events
    try {
      await events.open(HISTORY_PAGE_OPTIONS)
      if (generation !== this.openGeneration || this.events !== events) return
      this.openState = 'open'
    } catch (error) {
      if (generation !== this.openGeneration || this.events !== events) return
      if (!isRemoteFailure(error)) throw error
      this.events = undefined
      this.openState = 'error'
      this.openError = error
    } finally {
      if (generation === this.openGeneration) this.notifier.markDirty()
    }
  }

  /** Apply one contiguous journal update already reconciled by the Remote stream. */
  /** Accept one journal change (replace/prepend/append) from the event stream. */
  acceptEventChange(change: SessionJournalChange): void {
    switch (change.type) {
      case 'replace':
        this.repairNotice = change.page.repairNotice
        this.installWindow(
          change.entries,
          change.hasMore,
          change.page.projections === undefined ? undefined : projectionsBaseline(change.page.projections),
          change.page.assistantStream,
          change.page.revert,
        )
        return
      case 'prepend':
        // A deferred page stays off the window until consumeOlder: publishing it
        // now would defeat deferConsumption (and the buffered branch returns an
        // already-validated page that must report pendingConsumption).
        if (this.olderRequest !== null) {
          this.olderRequest.page = {
            entries: change.entries,
            hasMore: change.hasMore,
            ...(change.page.revert === undefined ? {} : { revert: change.page.revert }),
          }
        } else this.prependWindow(change.entries, change.hasMore, change.page.revert)
        return
      case 'resume':
        if (change.page.repairNotice !== undefined) this.repairNotice = change.page.repairNotice
        this.resumeWindow(change.entries, change.page)
        return
      case 'append':
        this.publishAssistantEntry(this.assistantStream.acceptDurable(change.entry))
        return
      case 'assistant-stream':
        this.publishAssistantEntry(this.assistantStream.acceptFrame(change.frame))
    }
  }

  /** Replace the complete contiguous window and apply page-owned projection metadata. */
  private installWindow(
    entries: readonly SessionEventLikeEntry[],
    hasMore: boolean,
    projections?: ProjectionsBaseline,
    assistantStream?: SessionAssistantStreamBaseline,
    revert?: SessionRevertFold,
  ): void {
    // A durable gap-repair page has no assistant baseline. Clearing transient
    // attempts makes a held notification reopen follow once for an atomic
    // page/baseline pair instead of applying it to an unrelated repair cut.
    const visible = this.assistantStream.replace(entries, assistantStream)
    if (this.olderRequest !== null && this.loadingOlder && !this.olderRequest.recovering) {
      this.olderRequest.invalidated = true
      this.olderRequest.page = null
    } else this.clearOlderHistory()
    this.baseSeq = SessionLogOffset(entries[0]?.event.seq ?? 0)
    this.hasMore = hasMore
    this.historyWasPartial ||= hasMore
    if (this.pendingHistory !== null) {
      this.pendingHistory.beforeSeq = this.baseSeq
      this.pendingHistory.hasMore = hasMore
      this.pendingHistory.pages.length = 0
    }
    if (visible.some(entry => entry.event.type === 'turn/start')) this.firstPromptPendingTurn = false
    if (projections !== undefined) this.projections.seed(projections)
    this.eventSource.replace(visible, hasMore)
    // A new follow baseline replaces confirmed optimistic inputs with Host-owned rows.
    // Receipt-backed inputs are accepted, not failed, even if their history is outside this window.
    if (projections !== undefined) {
      for (const [requestId, { receipt }] of this.submissionSettlements) {
        if (receipt !== undefined && receipt.seq <= projections.asOfSeq) {
          this.scheduleObservedRetirement(requestId, receipt.attachments)
        }
      }
    }
    for (const entry of visible) {
      this.observeSubmissionEvent(entry.event)
    }
    // A complete window replace is authoritative for revert state: adopt the
    // Host's durable fold (complete log), then fold only the entries the Host
    // cut could not cover (merged live entries on gap repair). Without a Host
    // block (bare object construction and legacy test transports) fall back to
    // folding the loaded window, which is what this method replaced.
    this.adoptRevertSource(revert, visible)
    if (projections !== undefined) {
      const inbox = projections.values.inbox as InboxState | undefined
      for (const target of ['next-turn', 'next-step'] as const) {
        this.observeSubmissionInsertions(target, inbox?.[target] ?? [], 0, projections.asOfSeq)
      }
    }
    this.notifier.markDirty()
  }

  /**
   * Append one dense resume suffix to the retained window. The window head,
   * `baseSeq`, `hasMore`, and any in-flight jump pages stay untouched; the
   * Host baseline reseeds projections, rebuilds Assistant transients, and
   * covers the suffix in the durable revert fold.
   * @param entries - durable suffix records after the retained window tail.
   * @param page - resumed opening metadata (projections, revert fold, baseline).
   */
  private resumeWindow(
    entries: readonly SessionEventLikeEntry[],
    page: Extract<SessionJournalChange, { type: 'resume' }>['page'],
  ): void {
    const durable = this.eventSource.getSnapshot().entries.filter(entry => entry.type === 'event')
    const tail = durable.at(-1)?.event.seq ?? -1
    const appended = entries.filter(entry => entry.event.seq > tail)
    const visible = this.assistantStream.replace([...durable, ...appended], page.assistantStream)
    if (appended.some(entry => entry.event.type === 'turn/start')) this.firstPromptPendingTurn = false
    const projections = page.projections === undefined ? undefined : projectionsBaseline(page.projections)
    if (projections !== undefined) this.projections.seed(projections)
    this.eventSource.replace(visible, this.hasMore)
    if (projections !== undefined) {
      for (const [requestId, { receipt }] of this.submissionSettlements) {
        if (receipt !== undefined && receipt.seq <= projections.asOfSeq) {
          this.scheduleObservedRetirement(requestId, receipt.attachments)
        }
      }
    }
    for (const entry of appended) this.observeSubmissionEvent(entry.event)
    // The Host fold is taken at the resume cursor, so it covers the suffix
    // and the Session folds none of it again.
    this.adoptRevertSource(page.revert, appended)
    this.notifier.markDirty()
  }

  private publishAssistantEntry(result: ClientAssistantStreamResult): void {
    if (result?.type === 'rebaseline') {
      const events = this.events
      queueMicrotask(() => {
        if (events !== undefined && this.events === events) events.restart()
      })
      return
    }
    if (result?.type === 'settlement') {
      this.eventSource.settleAssistant(result.attemptId, result.entry)
      this.observeSubmissionEvent(result.entry.event)
      this.notifier.markDirty()
      return
    }
    if (result?.type === 'abandonment') {
      this.eventSource.settleAssistant(result.attemptId)
      this.notifier.markDirty()
      return
    }
    if (result?.type === 'publish') {
      const changed = this.appendLive(result.entry)
      if (result.retireAttemptId !== undefined) this.eventSource.settleAssistant(result.retireAttemptId)
      if (changed || result.retireAttemptId !== undefined) this.notifier.markDirty()
    } else if (result?.type === 'transient') {
      // A streamed chunk only advances the Conversation event feed; no field
      // of this Session snapshot derives from it. Publishing here re-rendered
      // every whole-snapshot subscriber once per chunk for no state change.
      this.eventSource.append(result.entry)
    }
  }

  /** Prepend one stream-validated history page. */
  private prependWindow(
    entries: readonly SessionEventLikeEntry[],
    hasMore: boolean,
    revert?: SessionRevertFold,
  ): void {
    if (this.pendingHistory !== null) {
      const pending = this.pendingHistory
      pending.beforeSeq = entries[0] === undefined ? pending.beforeSeq : SessionLogOffset(entries[0].event.seq)
      pending.hasMore = hasMore
      pending.pages.push(entries)
      return
    }
    this.baseSeq = entries[0] === undefined ? this.baseSeq : SessionLogOffset(entries[0].event.seq)
    this.hasMore = hasMore
    this.historyWasPartial ||= hasMore
    this.eventSource.prepend(entries, hasMore)
    // Prepending cannot move the fold: the Host baseline is taken at the
    // prepend cursor, which is never ahead of the client's folded prefix, and
    // older events cannot change a left fold's end state. Adopt only to heal a
    // window-derived (non-durable) fold whose baseline the Host now covers.
    if (revert === undefined) this.replayRevertState()
    else if (!this.revertFoldDurable || revert.asOfSeq > this.revertFoldThroughSeq) {
      this.adoptRevertSource(revert, entries)
    }
    this.notifier.markDirty()
  }

  /**
   * Adopt a Host-folded durable baseline and fold the entries it does not
   * cover (the opening page folds none; a gap-repair page folds its merged
   * live suffix).
   * @param revert - durable fold delivered with the page, absent on legacy transports.
   * @param entries - complete window the page published.
   */
  private adoptRevertSource(
    revert: SessionRevertFold | undefined,
    entries: readonly SessionEventLikeEntry[],
  ): void {
    if (revert === undefined) {
      this.replayRevertState()
      return
    }
    this.revertFold = adoptRevertFold(revert)
    this.revertFoldThroughSeq = revert.asOfSeq
    this.revertFoldDurable = true
    for (const entry of entries) {
      if (entry.event.seq <= this.revertFoldThroughSeq) continue
      foldRevertEvent(this.revertFold, entry.event)
      this.revertFoldThroughSeq = entry.event.seq
    }
  }

  /**
   * Rebuild the revert fold from the complete loaded window. Only the
   * window-derived fallback uses this; the durable path adopts the Host fold
   * and never rescans loaded history.
   */
  private replayRevertState(): void {
    this.revertFold = emptyRevertFoldState()
    this.revertFoldThroughSeq = -1
    this.revertFoldDurable = false
    for (const entry of this.eventSource.getSnapshot().entries) {
      foldRevertEvent(this.revertFold, entry.event)
      this.revertFoldThroughSeq = entry.event.seq
    }
  }

  /** Append one stream-validated live event. */
  private appendLive(entry: SessionLiveEventEntry): boolean {
    const event = entry.event
    const awaitingFirstTurn = this.firstPromptPendingTurn
    if (event.type === 'turn/start') this.firstPromptPendingTurn = false
    this.eventSource.append(entry)
    // After the feed append: the conversation assembly's animation frame is
    // registered by the feed subscribers above, so the echo-retirement frame
    // scheduled here always runs after the durable node became renderable.
    this.observeSubmissionEvent(event)
    const revertChanged = foldRevertEvent(this.revertFold, event)
    if (event.seq > this.revertFoldThroughSeq) this.revertFoldThroughSeq = event.seq
    return awaitingFirstTurn !== this.firstPromptPendingTurn || revertChanged
  }

  /** Observe durable acceptance even when insertion and claim share one projection notification. */
  private observeSubmissionEvent(event: SessionEventLike): void {
    if (this.submissionSettlements.size === 0) return
    if (event.type === 'agent/inbox/spliced') {
      const { target, start, removedCount = 0, inserted, outcome } = event.data
      for (const [requestId, settlement] of this.submissionSettlements) {
        const receipt = settlement.receipt
        if (receipt?.target !== target || receipt.index === null || receipt.seq >= event.seq) continue
        const removed = receipt.index >= start && receipt.index < start + removedCount
        if (removed && outcome === 'canceled') this.retireFailedSubmission(requestId)
        else settlement.receipt = {
          ...receipt,
          seq: event.seq,
          index: removed ? null : receipt.index < start ? receipt.index : receipt.index + inserted.length - removedCount,
        }
      }
      this.observeSubmissionInsertions(target, inserted, start, event.seq)
      // A queued echo waits for the inbox projection the queue dock renders, which can arrive after this
      // event; retiring it here would empty the dock for a frame. A claim in the same projection notification
      // still retires it through the durable user message.
      for (const message of inserted) this.observeSubmissionMessage(message, false, false)
      return
    }
    if (event.type === 'request/context' || event.type === 'turn/end') {
      for (const [requestId, settlement] of this.submissionSettlements) {
        if (settlement.admitted === undefined && settlement.receipt?.index === null
          && settlement.receipt.seq < event.seq) this.retireFailedSubmission(requestId)
      }
      return
    }
    if (event.type === 'user/message') this.observeSubmissionMessage(event.data, true)
  }

  private observeSubmissionInsertions(target: InboxTarget, messages: readonly UserMessage[], start: number, seq: number): void {
    for (const [index, message] of messages.entries()) {
      const source = message.source
      if (source.kind !== 'user' || !('rpcId' in source)) continue
      const settlement = this.submissionSettlements.get(source.rpcId)
      if (settlement === undefined || settlement.retiring || (settlement.receipt?.seq ?? -1) > seq) continue
      // Either proof accepts a prompt; an Inbox row can reach the Client before the prompt receipt. Later splices
      // move the recorded position, so a canceled splice that removes the row retires its echo, queued ones
      // included; a queued echo otherwise leaves once the queue dock renders its row or its message is admitted.
      settlement.receipt = { target, seq, index: start + index, attachments: attachmentRefsIn(message.content) }
      this.acceptPrompt(source.rpcId)
    }
  }

  private observeSubmissionMessage(message: UserMessage, admitted: boolean, retireQueued = true): void {
    const source = message.source
    if (source.kind !== 'user' || !('rpcId' in source)) return
    const settlement = this.submissionSettlements.get(source.rpcId)
    if (settlement === undefined || settlement.retiring) return
    if (!admitted) {
      if (settlement.placement === 'queued' && retireQueued) {
        this.scheduleObservedRetirement(source.rpcId, attachmentRefsIn(message.content))
      }
      return
    }
    settlement.admitted = attachmentRefsIn(message.content)
    this.retireAdmittedSubmission(source.rpcId)
  }

  /** Retire admitted Chat identities only after stale Inbox rows can no longer reappear. */
  private retireAdmittedSubmission(requestId: SessionRequestId): void {
    const settlement = this.submissionSettlements.get(requestId)
    if (settlement?.admitted === undefined) return
    const receipt = settlement.receipt
    if (receipt?.index === null
      && (this.projections.seqOf('inbox') ?? -1) < receipt.seq) return
    this.scheduleObservedRetirement(requestId, settlement.admitted)
  }

  /** Inbox acceptance retires queued echoes; its watermark completes admitted Chat handoffs. */
  private observeSubmissionInbox(): void {
    if (this.submissionSettlements.size === 0) return
    const inbox = this.projections.get('inbox') as InboxState | undefined
    if (inbox === undefined) return
    const seq = this.projections.seqOf('inbox')
    for (const target of ['next-turn', 'next-step'] as const) {
      if (seq !== undefined) this.observeSubmissionInsertions(target, inbox[target], 0, seq)
      for (const message of inbox[target]) this.observeSubmissionMessage(message, false)
    }
    for (const requestId of this.submissionSettlements.keys()) this.retireAdmittedSubmission(requestId)
  }

  /**
   * Latch one observed settlement and remove the echo an animation frame
   * later. The delay keeps the echo in the snapshot until the frame in which
   * the durable node (whose assembly frame was registered first) is
   * renderable; the render-time rpcId dedupe hides the one-frame overlap.
   */
  private scheduleObservedRetirement(
    requestId: SessionRequestId,
    attachments: readonly (ImageAttachmentRef | FileAttachmentRef)[],
  ): void {
    const settlement = this.submissionSettlements.get(requestId)
    if (settlement === undefined || settlement.retiring) return
    settlement.retiring = true
    scheduleFrame(() => { this.finishSubmission(requestId, { reason: 'observed', attachments }) })
  }

  /** Remove one unsettled echo immediately (prompt rejection, abort, or disposal). */
  private retireFailedSubmission(requestId: SessionRequestId): void {
    const settlement = this.submissionSettlements.get(requestId)
    if (settlement === undefined || settlement.retiring || settlement.admitted !== undefined) return
    settlement.retiring = true
    this.finishSubmission(requestId, { reason: 'failed' })
  }

  private refreshAcceptedSubmissions(): void {
    this.acceptedSubmissions = this.pendingSubmissions
      .filter(echo => this.submissionSettlements.get(echo.requestId)?.accepted === true)
  }

  /** Single removal point: drop the echo, publish, then notify the owner. */
  private finishSubmission(requestId: SessionRequestId, retirement: PendingSubmissionRetirement): void {
    const settlement = this.submissionSettlements.get(requestId)
    /* v8 ignore next -- retiring latches before every schedule, so one settlement never finishes twice. */
    if (settlement === undefined) return
    this.submissionSettlements.delete(requestId)
    this.pendingSubmissions = this.pendingSubmissions.filter(echo => echo.requestId !== requestId)
    if (settlement.accepted) this.refreshAcceptedSubmissions()
    this.notifier.markDirty()
    settlement.onRetire?.(retirement)
  }

  /** Publish a terminal background failure only while this stream still owns the Session. */
  private failEventStream(events: SessionEventStream, generation: number, error: unknown): void {
    if (generation !== this.openGeneration || this.events !== events) return
    if (isSessionSnapshotBehindError(error)) {
      this.reopenFullWindow(events)
      return
    }
    if (!isRemoteFailure(error)) throw error
    this.openGeneration++
    this.clearOlderHistory()
    this.events = undefined
    this.openPromise = null
    this.openState = 'error'
    this.openError = error
    void events.dispose()
    this.notifier.markDirty()
  }

  /**
   * Replace a retained window whose Host log no longer reaches the Client
   * cursor. A fresh stream asks for an ordinary full snapshot, so the Host
   * truncation becomes a window replacement rather than a terminal failure.
   * @param failed - stream whose opening was rejected behind the window.
   */
  private reopenFullWindow(failed: SessionEventStream): void {
    this.openGeneration++
    if (this.events === failed) this.events = undefined
    this.openPromise = null
    void failed.dispose()
    const generation = this.openGeneration
    const events = new SessionEventStream(this.remote, this.sessionAddress(), {
      publish: (change) => {
        if (generation !== this.openGeneration || this.events !== events) return
        this.acceptEventChange(change)
      },
      failed: (error) => {
        this.failEventStream(events, generation, error)
      },
      window: () => this.windowState(),
    })
    this.events = events
    void (async () => {
      try {
        await events.open(HISTORY_PAGE_OPTIONS)
      } catch (error: unknown) {
        if (generation !== this.openGeneration || this.events !== events) return
        this.events = undefined
        this.openState = 'error'
        this.openError = isRemoteFailure(error)
          ? error
          : new RemoteError('gateway/internal', error instanceof Error ? error.message : String(error), {}, { cause: error })
      } finally {
        if (generation === this.openGeneration) this.notifier.markDirty()
      }
    })()
  }

  /** Durable window and paging bit read by the follow transport at each generation. */
  private windowState(): { readonly records: readonly SessionHistoryRecord[]; readonly hasMore: boolean } {
    return {
      records: durableHistoryRecords(this.eventSource.getSnapshot().entries),
      hasMore: this.hasMore,
    }
  }

  private buildSnapshot(): SessionSnapshot {
    const identity = this.projections.values().subagent
    return {
      sessionId: this.sessionId,
      pendingSubmissions: this.acceptedSubmissions,
      running: this.running,
      subagent: this.address === undefined
        ? null
        : {
          address: this.address.mode === 'unknown' && identity != null
            ? { ...this.address, mode: identity.mode }
            : this.address,
        },
      removed: this.removed,
      openState: this.openState,
      openError: this.openError,
      hasMore: this.hasMore,
      historyWasPartial: this.historyWasPartial,
      loadingOlder: this.loadingOlder,
      historyLoadStatus: this.historyLoadStatus,
      promptError: this.promptError,
      blank: this.blankBit,
      lastAgentError: this.lastAgentError,
      promptAttempted: this.promptAttempted,
      // The flag is set before the receipt; the Session leaves blank only once the Host accepted the prompt.
      awaitingFirstTurn: this.firstPromptPendingTurn && !this.blankBit,
      revertFromSeq: this.revertFold.revertFromSeq,
      revertShadowRanges: this.revertFold.revertShadowRanges,
      revertFileConflicts: this.revertFold.revertFileConflicts,
      revertFileOutcomes: this.revertFold.revertFileOutcomes,
      revertIterations: iterationEdges(this.revertFold.iterations),
      ...(this.repairNotice === undefined ? {} : { repairNotice: this.repairNotice }),
    }
  }

  private sessionAddress(): SessionAddress {
    return this.address === undefined
      ? { kind: 'session', sessionId: this.sessionId }
      : { kind: 'subagent', ...this.address }
  }
}

/** Run one callback on the next animation frame, or a macrotask where no frame clock exists. */
function scheduleFrame(fn: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { fn() })
  else setTimeout(fn, 0)
}

/** Attachment references in one structurally-read content block list, in block order. */
function attachmentRefsIn(content: unknown): readonly (ImageAttachmentRef | FileAttachmentRef)[] {
  if (!Array.isArray(content)) return []
  const refs: Array<ImageAttachmentRef | FileAttachmentRef> = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const candidate = block as { readonly type?: unknown; readonly attachment?: unknown }
    if ((candidate.type === 'image' || candidate.type === 'file')
      && typeof candidate.attachment === 'object' && candidate.attachment !== null) {
      refs.push(candidate.attachment as ImageAttachmentRef | FileAttachmentRef)
    }
  }
  return refs
}
