/**
 * Owns subagent startup, message admission, cold resume, and execution lifetimes.
 * One child lock orders input acceptance and closure; one activation map owns
 * capacity, runtime ownership, and resource release across all providers.
 *
 * @module @deepseek-ai/dsh-subagent/manager
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-spill'
import { FiberState, type Context } from '@deepseek-ai/cordis'
import { isGroupOnlySelection, type Agent, type AgentOptions, type CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import { groupHeadResolverFor } from './child-agent.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import { type ReasoningEffortId, contentHasImage, createUserMessage, errorChain } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, MessageId, MessageSource } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session, SessionId, SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { SessionObservation, SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import {
  appendDelegatedPolicyOverrides, applyChildComposition, captureDelegatedPolicyOverrides,
  childSessionMeta, resolveChildAgentOptions, resolveChildDepth,
} from './child-agent.ts'
import type { ChildComposition, DelegatedPolicyOverrides } from './child-agent.ts'
import {
  closingReportNeedsSpill, createAgentMessage, createSettlementMessage, prepareSpillText,
  resolveSettlementReportLimits, withResultDeliveryGuidance,
} from './continuation-messages.ts'
import type { SettlementReportLimits, SettlementSpillOutcome } from './continuation-messages.ts'
import { SettlementNoticeOutbox } from './settlement-outbox.ts'
import type { NoticePlacement } from './settlement-outbox.ts'
import { TRUNCATION_CONTINUATION, TRUNCATION_CONTINUATIONS } from './truncation.ts'
import { installSubagentArchiveAdmission } from './archive-admission.ts'
import { foldSubagentDescriptor, snapshotSubagentDescriptor } from './descriptor.ts'
import type { SubagentDescriptorData } from './descriptor.ts'
import { catalogNames, establishCatalogChild, establishExternalCatalogChild } from './catalog.ts'
import { SubagentError } from './error.ts'
import { createActivationObserver } from './lifecycle.ts'
import type { ActivationObserver, ActivationTerminal, LifecycleEmitter } from './lifecycle.ts'
import { ROOT_AGENT_NAME, SiblingNameReservations, agentAddress, joinAgentPath, parentAgentPath } from './names.ts'
import type { SiblingNameReservation } from './names.ts'
import type { SubagentCatalogEntry, SubagentIdentityProjection } from './projection-types.ts'
import type { SubagentRunId } from './types.ts'
import type {
  ContinuableCreateRequest, ContinuableCreateSpec, SubagentInterruptAuthority, SubagentCapacity,
  SubagentActivationSpec, SubagentActivation, SubagentMemberNames, SubagentStartRequest, SubagentRun,
  SubagentSendMessageOptions, SubagentResult, SubagentRunInfo, ResolvedSubagentStartRequest,
  SubagentReportMode,
} from './types.ts'
import { attachStructuredRuntime } from './structured.ts'
import type { StructuredAttachment } from './structured.ts'
import type { SubagentDelivery } from './control-types.ts'
import { ActivationPool, ChildLock, activationAgent, captureLocalResult, observeLocalFailure, requireLocalActivation } from './activation.ts'
import type { Activation, ActivationResource, LocalActivation } from './activation.ts'

/** Inputs shared by model steering and human prompt delivery. */
type ChildDeliveryOptions = {
  readonly delivery: SubagentDelivery
  readonly source: MessageSource
  readonly signal: AbortSignal
  /** Recheck the original model caller at final inbox admission. */
  readonly authorize?: () => void
  /** Record successful inbox admission before another asynchronous operation can intervene. */
  readonly onAccepted?: () => void
}

/** Package-private hooks supplied by the owning service. */
interface SubagentHost {
  /** Read the current descriptor identity through the service-owned projection. */
  identityOf(session: Session): SubagentIdentityProjection | undefined
  /** Read a live Session's direct-child catalog through the service-owned projection. */
  catalogOf(session: Session): readonly SubagentCatalogEntry[]
  /** Publish lifecycle events through the owning service's scoped dispatcher. */
  readonly emitLifecycle: LifecycleEmitter
}

/** Inputs shared by fresh and resumed Activation materialization. */
interface MaterializeBase {
  provider: string
  root: Agent
  ancestors: readonly SessionId[]
  /** Slash-separated names from the root, undefined when any link is unnamed. */
  path: string | undefined
  signal: AbortSignal
  delivery?: 'parent' | 'caller' | undefined
}

/** Creation inputs for a local residency or one external backend execution. */
type MaterializeInputs = MaterializeBase & (
  | {
    kind: 'local'
    childId: SessionId
    /**
     * Creation inputs; absent for a cold resume, which loads the persisted
     * session — including the delegation policy events a fresh creation seeded,
     * so a resume never re-captures the parent's policy.
     */
    create?: {
      /** Live creator used only while establishing the child. */
      parent: Agent
      /** Absolute initial directory captured before provider preparation. */
      cwd: string
      seed: readonly SessionEvent[] | undefined
      meta: NonNullable<CreateAgentOptions['meta']>
      /** Exact parent-log prefix length inside {@link seed}. */
      inheritedEventCount: SessionLogOffset
      /** Policy captured at delegation: the parent's sandbox override plus the approval pin. */
      delegatedPolicies: DelegatedPolicyOverrides
      /** Child-owned composition record appended after the inherited marker. */
      descriptor: SubagentDescriptorData
    }
    agentOptions: AgentOptions
    composition: ChildComposition
    outputSchema?: ObjectJsonSchema | undefined
    /** Suppress parent-visible settlement/report traffic for quiet fibers. */
    quiet?: boolean
    /** Per-spawn override for settlement report delivery mode. */
    reportMode?: SubagentReportMode
  }
  | { kind: 'external'; start: (signal: AbortSignal) => Promise<SubagentRun> }
)

/**
 * One admitted materialization and the exact live ancestry observed at its
 * synchronous admission point. Retaining identities lets a scoped teardown
 * keep waiting even if an intermediate Agent leaves the registry meanwhile.
 */
interface Materialization {
  readonly root: Agent
  readonly settled: Promise<void>
  readonly controller: AbortController
}

/** Residency state observed by the natural-settlement watcher. */
type SettlementState = 'closed' | 'retry' | 'wait' | 'ready' | 'continue'

/** Result of the final child-lock settlement decision. */
type SettlementAttempt =
  | Exclude<SettlementState, 'ready'>
  | { readonly done: Promise<void> }

/** Render only the safe outer message from execution or teardown failures. */
function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown teardown failure'
}

/**
 * Latest active revert boundary on one Agent's session, folded from the
 * durable `revert/state` records.
 */
function revertBoundaryOf(agent: Agent): number | undefined {
  let boundary: number | undefined
  for (const event of agent.session.snapshotEvents()) {
    if (event.type !== 'revert/state') continue
    const { fromSeq } = event.data
    if (fromSeq === null) boundary = undefined
    else boundary = fromSeq
  }
  return boundary
}

/** Own subagent requests and the resources of every live activation. */
export class SubagentManager {
  /** Child session id → its live Activation. Process-local, never durable. */
  private readonly resident = new Map<SessionId, Activation>()
  /** Root identities retain their pool across child settlement without retaining dead roots. */
  private readonly rootPools = new WeakMap<Agent, ActivationPool>()
  /** Materializations admitted before drain, tracked through publication or rollback. */
  private readonly materializations = new Set<Materialization>()
  /** Per-child serializer shared by delivery, release, and disposal. */
  private readonly locks = new ChildLock()
  /** Structural Cordis owner of every Activation handle. */
  private readonly ownerCtx: Context
  /** Exact subagent tree roots whose host teardown has closed admission. */
  private readonly closingRoots = new Set<Agent>()
  /** Sibling names held by creations that have not committed their catalog entry. */
  private readonly names = new SiblingNameReservations()
  /**
   * Live parents stopped by the user whose next turn has not begun. Settlements
   * landing in this window queue without waking. After a restart no entry exists
   * and the first notice wakes as usual, which costs one turn, never a dropped report.
   */
  private readonly stopAllWindows = new WeakMap<Agent, symbol>()
  private draining = false
  /** Retained settlement notices that still owe a parent a wake. */
  private readonly notices: SettlementNoticeOutbox
  /** Per-parent delivery tails preserving settlement notice order across async spills. */
  private readonly parentDeliveryQueues = new Map<SessionId, Promise<void>>()
  /** Aborted when the plugin fiber unloads so hung spill saves cannot block disposal. */
  private readonly disposeAbort = new AbortController()
  /** Child ids whose final session flush failed; retried on next materialization (resume). */
  private readonly pendingFinalFlush = new Set<SessionId>()
  /** Monotonic source of per-epoch settlement identities. */
  private noticeSeq = 0
  /** Lifecycle observers for local Activation residency epochs. */
  private readonly observers = new WeakMap<Activation, ActivationObserver>()
  private readonly noticeIds = new WeakMap<Activation, string>()
  private readonly finalFlushFailed = new WeakSet<Activation>()
  private readonly cancelledEpochs = new WeakSet<Activation>()
  private readonly continuationCounts = new WeakMap<Activation, number>()
  private readonly quietFlags = new WeakMap<Activation, boolean>()
  private readonly reportModes = new WeakMap<Activation, SubagentReportMode>()

  /**
   * Build one manager inside the service's Agent-injected context.
   * @param ctx - context providing Agents, Sessions, and teardown ownership.
   * @param host - descriptor reads and lifecycle publication owned by the service.
   * @param maxActiveSubagents - the current configured child capacity.
   */
  constructor(
    private readonly ctx: Context,
    private readonly host: SubagentHost,
    private readonly maxActiveSubagents: () => number,
    private readonly settlementReportLimits: () => SettlementReportLimits,
    private readonly stallTimeoutMs: () => number = () => 0,
  ) {
    // Drain managed instances before Cordis releases their owning scope.
    const scope = ctx.plugin(function activationOwner() {})
    this.ownerCtx = scope.ctx
    installSubagentArchiveAdmission(ctx, (agent) => {
      const activation = this.resident.get(agent.id)
      return activation !== undefined && activationAgent(activation) === agent ? activation.ancestors : undefined
    }, session => host.identityOf(session))
    ctx.on('agent/disposed', ({ agent }) => {
      this.closingRoots.delete(agent)
      // A notice durably queued into this parent and never claimed dies with
      // the parent's teardown; the resumed Session must not replay it.
      this.notices.parentDisposed(agent.id)
      const activation = this.resident.get(agent.id)
      if (activation?.kind === 'local' && activation.handle.agent === agent) {
        void this.close(activation, () => this.finishDisposal(activation, false)).catch((error: unknown) => {
          this.reportTeardownFailure(activation, error)
        })
      }
    })
    ctx.on('subagent/stop-idle-tree', (parent) => { this.stopIdleTree(parent) })
    // Open the park window at Stop-all ADMISSION, before the cancel cascade and
    // before the eventual turn/end: a child settling in between must be parked,
    // not woken/steered into the parent the user just stopped.
    ctx.on('subagent/stop-all-admission', (parent) => { this.admitStopAll(parent) })
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/start' && event.type !== 'turn/end') return
      const parent = this.ctx.agents.get(session.id)
      if (parent?.session !== session) return
      if (event.type === 'turn/start') {
        this.stopAllWindows.delete(parent)
        return
      }
      const reason = event.data.reason
      if (reason.kind === 'aborted' && reason.reason.kind === 'user'
        && (reason.reason.intent ?? 'stop-all') === 'stop-all') {
        this.stopAll(parent)
        return
      }
      this.stopAllWindows.delete(parent)
    })
    this.notices = new SettlementNoticeOutbox(
      ctx,
      (parent, message, stopReason, alreadyQueued) =>
        this.placeNotice(parent, message, stopReason, alreadyQueued),
    )
    // A held notice is retried on the parent's activation and on each return
    // to idle, and retired once its message is claimed by a turn.
    ctx.on('agent/created', ({ agent }) => { this.notices.flush(agent.id) })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.notices.flush(agent.id)
    })
    ctx.on('agent/inbox/claimed', ({ agent, message }) => { this.notices.claimed(agent.id, message.id) })
    ctx.effect(function* (this: SubagentManager) {
      yield scope.dispose
      yield () => this.drain()
      yield () => {
        this.disposeAbort.abort()
        this.notices.dispose()
      }
    }.bind(this), 'subagents.manager()')
  }

  /** Open the stop window only for an exact idle root with resident descendants. */
  private stopIdleTree(parent: Agent): void {
    if (this.ctx.agents.get(parent.id) !== parent || parent.status !== 'idle') return
    // Only an ordinary (user-owned) root opens the window; a subagent parent's
    // own settlement is governed by its Activation.
    if (parent.session.header.origin === 'subagent') return
    for (const activation of this.resident.values()) {
      // External activations have no local Agent; they are still resident descendants.
      if (activationAgent(activation) !== parent && activation.ancestors.includes(parent.id)) {
        this.stopAll(parent)
        return
      }
    }
  }

  /**
   * Open the park window when a Stop-all is admitted and the parent still owns
   * a resident descendant. A Stop-all with nothing live to stop must not open a
   * window that would park a child created after the press (the previous
   * turn/end-only rule already ignored that case).
   */
  private admitStopAll(parent: Agent): void {
    for (const activation of this.resident.values()) {
      if (activationAgent(activation) !== parent && activation.ancestors.includes(parent.id)) {
        this.openStopWindow(parent)
        return
      }
    }
  }

  /** Open (or reuse) one parent's Stop-all park window without publishing the cascade. */
  private openStopWindow(parent: Agent): symbol {
    const window = this.stopAllWindows.get(parent) ?? Symbol()
    this.stopAllWindows.set(parent, window)
    return window
  }

  /** Park later settlements synchronously, before the cascade can interrupt work. */
  private stopAll(parent: Agent): void {
    this.ctx.emit('subagent/stop-all', parent, this.openStopWindow(parent))
  }

  /**
   * Interrupt one live continuable child's current turn under the supplied authority.
   * @param targetSessionId - the durable child session id to interrupt.
   * @param authority - a trusted user operation or exact live ancestor Agent.
   */
  interrupt(
    targetSessionId: SessionId,
    authority: SubagentInterruptAuthority,
  ): void {
    if (authority.kind === 'ancestor') {
      const caller = authority.agent
      if (this.ctx.agents.get(caller.id) !== caller) {
        throw new SubagentError(
          `interrupting "${targetSessionId}" requires the exact live ancestor agent`,
          'UNAUTHORIZED',
        )
      }
      if (caller.id === targetSessionId) {
        throw new SubagentError(
          `agent "${caller.id}" cannot interrupt itself`,
          'UNAUTHORIZED',
        )
      }
    }
    const activation = this.resident.get(targetSessionId)
    if (activation === undefined) return
    if (authority.kind === 'ancestor'
      && (this.rootOf(authority.agent) !== activation.root || !activation.ancestors.includes(authority.agent.id))) {
      throw new SubagentError(
        `subagent "${targetSessionId}" is not a live descendant of agent "${authority.agent.id}"`,
        'UNAUTHORIZED',
      )
    }
    // Disposal already stopped the target with a whole-Activation teardown;
    // a second cancel would be a redundant signal on a closing handle.
    if (activation.closing !== undefined) return
    // Mark the turn as deliberately stopped BEFORE any accepted interrupt work
    // (including the approval-cancel broadcast), so a watchdog deadline that
    // fires in the same window cannot claim a stall the human already stopped.
    // The next `turn/start` clears it.
    if (activation.kind === 'local') activation.manualStop = true
    // Cancel any approval this child is waiting on before the turn is
    // cancelled, so a forwarded card cannot outlive the interrupt and resolve
    // the tool the parent just stopped.
    this.ctx.emit('subagent/interrupted', targetSessionId)
    // A cancelled epoch is never auto-continued: an interrupt that lands in the
    // idle window between a truncated turn and its continuation is a no-op on
    // the Agent, so the epoch itself must remember the stop request.
    this.cancelledEpochs.add(activation)
    const kind = authority.kind === 'user' ? 'user' : 'parent'
    if (activation.kind === 'local') {
      activation.handle.agent.cancel({ kind }, { keepInbox: true })
    } else {
      activation.controller.abort({ kind })
      // The settlement observer reports teardown failures.
      void this.dispose(activation).catch(() => undefined)
    }
  }

  /**
   * Switch one live local child's model selection. When the child is currently
   * parked on a quota reset, cancel that wait and continue its task on the new
   * route after the aborted turn settles.
   * @param caller - exact live ancestor requesting the switch.
   * @param targetId - durable child session id.
   * @param selection - new provider/model route, optionally carrying a group.
   * @returns receipt describing the child and whether a parked wait was restarted.
   */
  async switchChildModel(
    caller: Agent,
    targetId: SessionId,
    selection: { provider: string; model: string; chain?: string; reasoningEffort?: string },
  ): Promise<{ childId: SessionId; provider: string; model: string; chain?: string; restarted: boolean }> {
    if (this.ctx.agents.get(caller.id) !== caller) {
      throw new SubagentError('switching a child model requires the exact live caller agent', 'UNAUTHORIZED')
    }
    const activation = this.resident.get(targetId)
    if (activation === undefined) {
      throw new SubagentError(`subagent "${targetId}" is not a live resident child`, 'UNAUTHORIZED')
    }
    if (activation.root !== caller && !activation.ancestors.includes(caller.id)) {
      throw new SubagentError(`subagent "${targetId}" is not a descendant of agent "${caller.id}"`, 'UNAUTHORIZED')
    }
    if (activation.kind !== 'local') {
      throw new SubagentError(`subagent "${targetId}" is an external execution and cannot switch models`, 'UNSUPPORTED_CAPABILITY')
    }
    const child = activation.handle.agent
    const prev = child.model.current()
    child.model.select({
      provider: selection.provider,
      model: selection.model,
      ...selection.chain === undefined ? {} : { chain: selection.chain },
      ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort as never },
    })
    let restarted = false
    const quotaPark = this.ctx.get('quotaPark') as { isParked?: (id: SessionId) => boolean } | undefined
    if (quotaPark?.isParked?.(targetId) === true) {
      restarted = true
      const park = this.ctx.get('quotaPark') as { cancel?: (id: SessionId) => boolean } | undefined
      if (park?.cancel?.(targetId) === true) {
        // The park abort settles the child's open turn; a follow-up turn then
        // resumes the same task under the new model selection.
        await child.whenIdle().catch(() => undefined)
        try {
          child.followup(createUserMessage({
            content: [{
              type: 'text',
              text: `The parent switched this task to ${selection.provider}/${selection.model}`
                + `${selection.chain === undefined ? '' : ` (group ${selection.chain})`}. Continue the interrupted task.`,
            }],
            source: { kind: 'quota-park', form: 'notice', summary: 'Model switched after quota wait' },
          }))
        } catch (error: unknown) {
          this.ctx.logger.warn(`subagent "${targetId}" model switch continuation failed: ${failureMessage(error)}`)
        }
      }
    }
    this.ctx.logger.info?.(
      `subagent "${targetId}" model switched`
      + `${prev?.provider === undefined ? '' : ` from ${prev.provider}/${prev.model}`}`
      + ` to ${selection.provider}/${selection.model}`,
    )
    return {
      childId: targetId,
      provider: selection.provider,
      model: selection.model,
      ...selection.chain === undefined ? {} : { chain: selection.chain },
      restarted,
    }
  }

  /**
   * Close admission, await every already-admitted materialization through
   * publication or rollback, then dispose every agent in the subagent tree.
   */
  async drain(): Promise<void> {
    this.draining = true
    for (const pending of this.materializations) pending.controller.abort()
    await Promise.all([...this.materializations].map(materialization => materialization.settled))
    await this.disposeRoots([...this.resident.values()], 'activation(s)')
  }

  /**
   * Join progressing subagent tree work for its root, leaving idle parked inboxes resident.
   * @param root - exact live subagent tree root; ordinary members return false.
   * @returns whether work was joined and the host must recheck root completion.
   */
  async waitForTreeWork(root: Agent): Promise<boolean> {
    if (this.rootOf(root) !== root) return false
    let observed = false
    while (true) {
      const pending = [...this.materializations].filter(item => item.root === root)
      const children = [...this.resident.values()].filter(item => item.root === root)
      observed ||= children.some(item => item.kind === 'local' && item.handle.agent.status !== 'idle')
      await Promise.all(children.flatMap(item => item.kind === 'local' ? [item.handle.agent.whenIdle()] : []))
      const waits: Promise<unknown>[] = pending.map(item => item.settled)
      for (const item of children) {
        if (item.kind === 'external' || item.closing !== undefined) {
          waits.push(item.result.promise.catch(() => undefined))
          continue
        }
        if (item.handle.agent.status !== 'idle') {
          waits.push(item.handle.agent.whenIdle())
          continue
        }
        const inbox = item.handle.agent.inbox
        if (item.failureAt === undefined && (inbox.nextTurn.length > 0 || inbox.nextStep.length > 0)) continue
        waits.push(Promise.race([item.result.promise.catch(() => undefined), item.poke.promise]))
      }
      if (waits.length > 0) {
        observed = true
        await Promise.all(waits)
        continue
      }
      // A descendant can be published while whenIdle follows another child.
      if ([...this.materializations].some(item => item.root === root && !pending.includes(item))
        || [...this.resident.values()].some(item => item.root === root && !children.includes(item))) continue
      return observed
    }
  }

  /**
   * Stop every member of the selected subagent trees; ordinary members do not close a subagent tree.
   * @param parents - exact live subagent tree roots whose instances must stop.
   */
  async drainDescendants(parents: readonly Agent[]): Promise<void> {
    const roots = new Set(parents.filter(root => this.ctx.agents.get(root.id) === root && this.rootOf(root) === root))
    for (const root of roots) this.closingRoots.add(root)
    const pending = [...this.materializations].filter(item => roots.has(item.root))
    for (const item of pending) item.controller.abort()
    const targets = [...this.resident.values()].filter(item => roots.has(item.root))
    const disposal = this.disposeRoots(targets, 'scoped activation(s)')
    const [disposed] = await Promise.allSettled([disposal, ...pending.map(item => item.settled)])
    if (disposed.status === 'rejected') throw disposed.reason
  }

  /**
   * Release selected resident direct children of one exact live parent.
   * @param parent - exact live direct parent authorizing the selected release.
   * @param childIds - durable direct-child ids to release when resident.
   */
  async drainChildren(parent: Agent, childIds: readonly SessionId[]): Promise<void> {
    if (this.ctx.agents.get(parent.id) !== parent) {
      throw new SubagentError('selected child teardown requires the exact live parent agent', 'UNAUTHORIZED')
    }
    const targets: Activation[] = []
    for (const childId of new Set(childIds)) {
      const activation = this.resident.get(childId)
      if (activation === undefined) continue
      if (activation.ancestors.at(-1) !== parent.id || !activation.ancestors.includes(parent.id)) {
        throw new SubagentError(
          `subagent "${childId}" is not a direct child of agent "${parent.id}"`,
          'UNAUTHORIZED',
        )
      }
      targets.push(activation)
    }
    for (const activation of targets) void this.dispose(activation).catch(() => undefined)
    await this.disposeRoots(targets, 'selected activation(s)')
  }

  /**
   * Start one continuable background child and resolve at initial inbox acceptance.
   * Every earlier failure disposes any created handle and rolls back Activation
   * and its capacity slot without returning either id.
   * @param spec - provider, delegation request, and caller cancellation.
   * @param prepare - creation contribution bound to the checked provider.
   * @returns the durable child id and accepted initial prompt message id.
   */
  async startLocal(
    spec: SubagentActivationSpec,
    prepare: (request: ContinuableCreateRequest) => Promise<ContinuableCreateSpec>,
  ): Promise<SubagentActivation & { messageId: MessageId }> {
    const parent = spec.parent
    this.assertAdmitting(parent)
    const ancestry = this.ancestryForChild(parent)
    const reservation = this.reserveName(parent, spec.name)
    const path = joinAgentPath(this.pathOf(parent, ancestry.root), reservation.name)
    try {
      return await this.startLocalNamed(spec, prepare, ancestry, reservation, path)
    } finally {
      reservation.release()
    }
  }

  /** Create one local child under a name reserved before any await. */
  private startLocalNamed(
    spec: SubagentActivationSpec,
    prepare: (request: ContinuableCreateRequest) => Promise<ContinuableCreateSpec>,
    ancestry: Pick<MaterializeBase, 'root' | 'ancestors'>,
    reservation: SiblingNameReservation,
    path: string | undefined,
  ): Promise<SubagentActivation & { messageId: MessageId }> {
    const parent = spec.parent
    return this.trackStartup(ancestry.root, spec.signal, async (signal) => {
      const persistence = spec.delivery === 'caller' ? this.ctx.get('sessionPersistence') : this.requirePersistence()
      const childId = spec.childId ?? brandString<SessionId>(randomUUID())
      this.assertChildIdAvailable(childId)
      const childDepth = resolveChildDepth(parent, spec.maxDepth)
      // Snapshot before any await: invalid descriptor JSON rejects the call
      // before a child exists, and the detached value is what reaches the log.
      const agentOptions = resolveChildAgentOptions(parent, spec.agentOptions, childDepth)
      const agentProvider = agentOptions.provider
      const agentModel = agentOptions.model
      const agentReasoningEffort = agentOptions.reasoningEffort
      const agentChain = agentOptions.chain
      const agentGroupOnly = isGroupOnlySelection(agentOptions)
      const descriptor = snapshotSubagentDescriptor({
        mode: 'continuable',
        provider: spec.provider,
        label: spec.label,
        ...agentProvider !== undefined ? { agentProvider } : {},
        ...agentModel !== undefined ? { agentModel } : {},
        ...agentReasoningEffort !== undefined ? { agentReasoningEffort } : {},
        ...agentChain !== undefined ? { agentChain } : {},
        ...agentGroupOnly ? { agentGroupOnly: true } : {},
        ...spec.persona !== undefined ? { persona: spec.persona } : {},
        ...spec.toolFilter !== undefined ? { toolFilter: spec.toolFilter } : {},
        ...spec.quiet !== undefined ? { quiet: spec.quiet } : {},
        ...spec.reportMode !== undefined ? { reportMode: spec.reportMode } : {},
      })
      // Capture before the first await: a later parent switch belongs to the
      // parent's future, not to this child.
      const delegatedPolicies = captureDelegatedPolicyOverrides(parent)

      const cwd = await this.resolveDirectory(spec, signal)
      const prepared = await prepare({
        sessionId: childId,
        cwd,
        parent,
        signal,
      })
      signal.throwIfAborted()
      this.assertAdmitting(parent)

      const inheritedEventCount = SessionLogOffset(prepared.seed?.length ?? 0)
      const seed = prepared.seed
      let established!: Activation
      const messageId = await this.locks.run(childId, async () => {
        signal.throwIfAborted()
        this.assertAdmitting(parent)
        this.assertChildIdAvailable(childId)
        if (spec.childId !== undefined) {
          const persisted = await persistence?.stat(childId, { signal: signal })
          signal.throwIfAborted()
          this.assertAdmitting(parent)
          this.assertChildIdAvailable(childId)
          if (persisted !== undefined) {
            throw new SubagentError(`subagent "${childId}" already exists`, 'DUPLICATE_CHILD')
          }
        }
        const activation = await this.materialize({
          kind: 'local',
          childId,
          provider: spec.provider,
          ...ancestry,
          path,
          create: {
            parent,
            cwd,
            seed,
            meta: childSessionMeta(parent, childDepth, prepared.seed !== undefined, spec.agentPreset),
            inheritedEventCount,
            delegatedPolicies,
            descriptor,
          },
          agentOptions,
          composition: {
            agentPreset: spec.agentPreset,
            persona: spec.persona,
            toolFilter: spec.toolFilter,
            ...spec.skillFilter === undefined ? {} : { skillFilter: spec.skillFilter },
            ...spec.role === undefined ? {} : { role: spec.role },
          },
          quiet: spec.quiet ?? false,
          ...spec.reportMode === undefined ? {} : { reportMode: spec.reportMode },
          signal,
          delivery: spec.delivery,
          outputSchema: spec.outputSchema,
        })
        established = activation
        const child = requireLocalActivation(activation).handle.agent
        const childHeader = child.session.header
        const task = createAgentMessage(parent, agentAddress(this.pathOf(parent, ancestry.root), parent.id), spec.prompt)
        return await this.submitMaterialized(
          activation,
          spec.delivery !== 'caller'
            ? withResultDeliveryGuidance([...task.content])
            : [...task.content],
          { source: task.source, signal, delivery: 'queue', authorize: () => { this.assertAdmitting(parent) } },
          ancestry.root,
          () => {
            this.assertAdmitting(parent)
            establishCatalogChild(parent.session, childHeader, descriptor, reservation.name)
          },
        )
      })
      return { ...this.receipt(established), childId, messageId }
    })
  }

  /**
   * Start an external backend under activation ownership.
   * @param spec - task, provider, cancellation, and delivery policy.
   * @param start - execution bound to the checked provider.
   * @returns the accepted activation and its result/disposal capabilities.
   */
  async startExternal(
    spec: SubagentActivationSpec,
    start: (request: ResolvedSubagentStartRequest) => Promise<SubagentRun>,
  ): Promise<SubagentActivation> {
    const { delivery, name: requestedName, parent } = spec
    this.assertAdmitting(parent)
    const ancestry = this.ancestryForChild(parent)
    if (delivery === 'caller' && requestedName !== undefined) {
      throw new SubagentError('agent names require a cataloged child; caller-delivered external runs are not cataloged', 'UNSUPPORTED_CAPABILITY')
    }
    // Only parent-delivered external runs enter the catalog, so only they hold a name.
    const reservation = delivery === 'parent' ? this.reserveName(parent, requestedName) : undefined
    const path = joinAgentPath(this.pathOf(parent, ancestry.root), reservation?.name)
    try {
      return await this.startExternalNamed(spec, start, ancestry, reservation, path)
    } finally {
      reservation?.release()
    }
  }

  /** Start one external execution, cataloging parent-delivered runs under their reserved name. */
  private startExternalNamed(
    spec: SubagentActivationSpec,
    start: (request: ResolvedSubagentStartRequest) => Promise<SubagentRun>,
    ancestry: Pick<MaterializeBase, 'root' | 'ancestors'>,
    reservation: SiblingNameReservation | undefined,
    path: string | undefined,
  ): Promise<SubagentActivation> {
    const { provider, delivery, childId: _childId, name: _name, ...request } = spec
    const parent = request.parent
    return this.trackStartup(ancestry.root, spec.signal, async (signal) => {
      let activation: Activation | undefined
      try {
        const cwd = await this.resolveDirectory(spec, signal)
        activation = await this.materialize({
          kind: 'external',
          provider,
          ...ancestry,
          path,
          signal,
          delivery,
          start: signal => start({
            ...request, cwd, signal,
          }),
        })
        this.assertAdmitting(parent)
        signal.throwIfAborted()
        if (reservation !== undefined) {
          establishExternalCatalogChild(parent.session, activation.childId, spec.label, reservation.name)
        }
        this.accept(activation)
        return this.receipt(activation)
      } catch (error: unknown) {
        if (activation !== undefined) {
          try {
            await this.dispose(activation)
          } catch (cleanupError: unknown) {
            this.ctx.logger.warn(`subagent "${activation.childId}" admission rollback failed: ${failureMessage(cleanupError)}`)
          }
        }
        throw error
      }
    })
  }

  /** Capture the explicit or inherited directory while the parent still owns startup. */
  private async resolveDirectory(request: Pick<SubagentStartRequest, 'parent' | 'cwd'>, signal: AbortSignal): Promise<string> {
    const cwd = request.cwd !== undefined && isAbsolute(request.cwd)
      ? request.cwd
      : resolve(await this.ctx.workingDirectory.ensure(request.parent, signal), request.cwd ?? '.')
    signal.throwIfAborted()
    return cwd
  }

  /**
   * Resolve the live subagent tree root from runtime ownership, independent of creator residency.
   * @param caller - exact live Agent selecting the subagent tree.
   * @returns the live subagent tree root.
   * @throws when the caller has no active runtime owner.
   */
  rootOf(caller: Agent): Agent {
    if (this.ctx.agents.get(caller.id) !== caller) {
      throw new SubagentError('subagent tree access requires the exact live caller', 'UNAUTHORIZED')
    }
    const identity = this.host.identityOf(caller.session)
    const delegated = caller.session.header.origin === 'subagent' || identity != null && caller.session.isOwnSeq(identity.seq)
    const activation = this.resident.get(caller.id)
    if (activation !== undefined && activationAgent(activation) === caller
      && this.ctx.agents.get(activation.root.id) === activation.root) return activation.root
    if (delegated || activation !== undefined) {
      throw new SubagentError('agent has no active runtime owner', 'UNAUTHORIZED')
    }
    return caller
  }

  /** Capture creation ancestry separately from the root that owns the new instance. */
  private ancestryForChild(creator: Agent): Pick<MaterializeBase, 'root' | 'ancestors'> {
    const root = this.rootOf(creator)
    const ancestors = this.resident.get(creator.id)?.ancestors ?? []
    return { root, ancestors: [...ancestors, creator.id] }
  }

  /** Claim a sibling name against the creator's committed catalog and in-flight siblings. */
  private reserveName(parent: Agent, requested: string | undefined): SiblingNameReservation {
    return this.names.reserve(parent, catalogNames(this.host.catalogOf(parent.session)), requested)
  }

  /** Path of an exact live tree member: `''` for the root, undefined for unnamed history. */
  private pathOf(member: Agent, root: Agent): string | undefined {
    return member === root ? '' : this.resident.get(member.id)?.path
  }

  /**
   * Report the model-facing names of a live member and its direct creator.
   * @param agent - exact live root or resident tree member.
   * @returns `lead` for the root, otherwise the member's and creator's names or Session ids.
   * @throws when the caller has no active runtime owner.
   */
  namesOf(agent: Agent): SubagentMemberNames {
    const root = this.rootOf(agent)
    if (root === agent) return { self: ROOT_AGENT_NAME }
    // rootOf returns another root only for the caller's own resident Activation.
    const activation = this.resident.get(agent.id) as Activation
    const parentId = activation.ancestors.at(-1) as SessionId
    const parentPath = activation.path === undefined
      ? parentId === root.id ? '' : this.resident.get(parentId)?.path
      : parentAgentPath(activation.path)
    return { self: agentAddress(activation.path, agent.id), parent: agentAddress(parentPath, parentId) }
  }

  /**
   * Deliver to another agent in the subagent tree, restoring only the target when absent.
   * @param sender - exact live root or resident continuable Agent.
   * @param targetId - another member's durable Session id.
   * @param content - model-authored message blocks.
   * @param options - cancellation before inbox acceptance.
   * @returns the accepted inbox message id.
   */
  async sendMessage(sender: Agent, targetId: SessionId, content: ContentBlock[], options: SubagentSendMessageOptions): Promise<MessageId> {
    options.signal.throwIfAborted()
    const root = this.rootOf(sender)
    if (sender.id === targetId) throw new SubagentError('send_message requires another agent in the subagent tree', 'UNAUTHORIZED')
    this.assertAdmitting(sender)
    const message = createAgentMessage(sender, agentAddress(this.pathOf(sender, root), sender.id), content)
    const activation = this.resident.get(sender.id)
    // Quiet fibers keep intermediate child-to-parent messages out of the parent
    // inbox: the orchestrating tool returns the final synthesis directly.
    if (activation?.kind === 'local' && this.quietFlags.get(activation) === true
      && activation.ancestors.at(-1) === targetId) {
      return message.id
    }
    return this.deliverToMember(root, targetId, [...message.content], {
      signal: options.signal, delivery: 'steer', source: message.source,
      authorize: () => { this.assertAdmitting(sender) },
      onAccepted: () => {
        if (activation?.kind === 'local' && activation.ancestors.at(-1) === targetId) {
          activation.omitClosingText = true
        }
      },
    })
  }

  /** Resolve the live owner through verified creation edges without activating ancestors. */
  private async resolveCreationAncestry(
    source: SessionObservation, signal: AbortSignal, root?: Agent,
  ): Promise<Pick<MaterializeBase, 'root' | 'ancestors' | 'path'>> {
    const ancestors: SessionId[] = []
    const names: (string | undefined)[] = []
    const seen = new Set<SessionId>([source.header.id])
    let { header, projections, inheritedEventCount } = source
    const pathFromRoot = (): string | undefined => names.reduce<string | undefined>(joinAgentPath, '')
    while (true) {
      signal.throwIfAborted()
      const parentId = header.parentSession
      const identity = projections?.values.subagent
      if (parentId === undefined || identity == null || identity.seq < inheritedEventCount) break
      if (seen.has(parentId)) throw new SubagentError('cyclic subagent creation ancestry', 'UNAUTHORIZED')
      seen.add(parentId)
      using parent = await this.observeContinuation(parentId, signal)
      const entry = parent.projections?.values.subagentCatalog?.find(entry => entry.id === header.id)
      if (entry === undefined) {
        throw new SubagentError('subagent is absent from its creator catalog', 'UNAUTHORIZED')
      }
      ancestors.unshift(parentId)
      names.unshift('name' in entry ? entry.name : undefined)
      if (parentId === root?.id) return { root, ancestors, path: pathFromRoot() }
      ;({ header, projections, inheritedEventCount } = parent)
    }
    if (root === undefined && ancestors.length > 0 && header.origin !== 'subagent') {
      const owner = this.ctx.agents.get(header.id)
      if (owner === undefined || this.rootOf(owner) !== owner) {
        throw new SubagentError('subagent tree root is not live', 'CONTINUATION_UNAVAILABLE')
      }
      return { root: owner, ancestors, path: pathFromRoot() }
    }
    throw new SubagentError(`agent "${source.header.id}" is not a member of this subagent tree`, 'UNAUTHORIZED')
  }

  /**
   * Deliver one host-authored prompt through the target's live subagent tree root.
   * Remote callers must be authorized for the target Session before invoking this operation.
   * @param childId - durable continuable subagent session id.
   * @param content - model-visible prompt blocks.
   * @param options - inbox destination, durable attribution, and cancellation before acceptance.
   * @returns the accepted durable message id.
   */
  async deliverPrompt(
    childId: SessionId,
    content: ContentBlock[],
    options: Pick<ChildDeliveryOptions, 'delivery' | 'source' | 'signal'>,
  ): Promise<MessageId> {
    options.signal.throwIfAborted()
    let root = this.resident.get(childId)?.root
    if (root === undefined) {
      using source = await this.observeContinuation(childId, options.signal)
      ;({ root } = await this.resolveCreationAncestry(source, options.signal))
    }
    return this.deliverToMember(root, childId, content, options)
  }

  /** Admit local input synchronously before any teardown can begin. */
  private deliver(activation: Activation, message: UserMessage, delivery: SubagentDelivery): void {
    if (activation.closing !== undefined) {
      throw new SubagentError(
        'subagent activation is being disposed; the message was not accepted',
        'ACTIVATION_CLOSING',
      )
    }
    const local = requireLocalActivation(activation)
    if (local.structured?.acceptsInput() === false) {
      throw new SubagentError('subagent is submitting or has submitted its structured result; the message was not accepted', 'INPUT_CLOSED')
    }
    if (delivery === 'steer') local.handle.agent.steer(message)
    else local.handle.agent.followup(message)
  }

  /**
   * Reject one child identity already owned by a live Agent or Session.
   * @param childId - proposed durable child session id.
   */
  private assertChildIdAvailable(childId: SessionId): void {
    if (this.resident.has(childId) || this.ctx.agents.get(childId) !== undefined || this.ctx.get('sessions')?.get(childId) !== undefined) {
      throw new SubagentError(`subagent "${childId}" already exists`, 'DUPLICATE_CHILD')
    }
  }

  /**
   * Apply activation admission to a resident parent before delivering input.
   * @param parent - exact live Agent receiving the message.
   * @param message - durable user message to deliver.
   * @param delivery - receiving inbox destination.
   */
  private sendWaking(parent: Agent, message: UserMessage, delivery: SubagentDelivery): void {
    const parentActivation = this.resident.get(parent.id)
    if (parentActivation !== undefined && activationAgent(parentActivation) === parent) {
      try {
        this.deliver(parentActivation, message, delivery)
      } finally {
        this.wake(parentActivation)
      }
      return
    }
    if (delivery === 'steer') parent.steer(message)
    else parent.followup(message)
  }

  /**
   * Reject new work from closing members or subagent trees.
   * @param agent - exact live caller whose instance and subagent tree must admit work.
   */
  private assertAdmitting(agent: Agent): void {
    const closing = this.closingTeardownFor(agent)
    if (closing === undefined) {
      if (this.resident.get(agent.id)?.closing !== undefined) {
        throw new SubagentError(`subagent "${agent.id}" is closing`, 'ACTIVATION_CLOSING')
      }
      return
    }
    throw new SubagentError(
      closing === 'manager'
        ? 'subagents are draining; the operation was not admitted'
        : `subagent tree "${closing.id}" is draining; the operation was not admitted`,
      'DRAINING',
    )
  }

  /**
   * Create or resume one child Agent and publish its Activation.
   * @param inputs - reconstruction and admission inputs for the residency epoch.
   * @returns the published process-local Activation.
   */
  private materialize(inputs: MaterializeInputs): Promise<Activation> {
    this.assertAdmitting(inputs.root)
    inputs.signal.throwIfAborted()
    const pool = this.rootPool(inputs.root)
    const releaseSlot = pool.reserve(this.maxActiveSubagents())
    return this.materializeTracked(inputs, releaseSlot).catch((error: unknown) => {
      releaseSlot()
      throw error
    })
  }

  /** Keep subagent tree shutdown and host waits joined to preparation, publication, and rollback. */
  private trackStartup<T>(root: Agent, signal: AbortSignal, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.assertAdmitting(root)
    signal.throwIfAborted()
    const settled = Promise.withResolvers<void>()
    const controller = new AbortController()
    const materialization: Materialization = { root, settled: settled.promise, controller }
    this.materializations.add(materialization)
    return start(AbortSignal.any([signal, controller.signal])).catch((error: unknown) => {
      if (error instanceof Error && error.name === 'AbortError') this.assertAdmitting(root)
      throw error
    }).finally(() => {
      this.materializations.delete(materialization)
      settled.resolve()
    })
  }

  /**
   * Stop and release one Activation through its memoized close transaction.
   * @param activation - exact residency epoch to close.
   * @returns the shared close transaction.
   */
  private dispose(activation: Activation): Promise<void> {
    return this.close(activation, () => this.finishDisposal(activation, true))
  }

  /** Close admission synchronously and share one release, including startup rollback. */
  private close(activation: Activation, release: () => Promise<void>): Promise<void> {
    if (activation.closing !== undefined) return activation.closing
    const completion = Promise.withResolvers<void>()
    activation.closing = completion.promise
    void release().then(completion.resolve, completion.reject)
    return completion.promise
  }

  /** Dispose independent roots and report every branch failure after all settle. */
  private async disposeRoots(
    roots: readonly Activation[],
    failureSubject: 'activation(s)' | 'scoped activation(s)' | 'selected activation(s)',
  ): Promise<void> {
    const failures = await Promise.all(roots.map(async (activation) => {
      try {
        await this.dispose(activation)
        return undefined
      } catch (error: unknown) {
        return error
      }
    }))
    const reasons = failures.filter(failure => failure !== undefined)
    if (reasons.length > 0) {
      throw new SubagentError(
        `subagent teardown failed for ${reasons.length} ${failureSubject}: `
        + reasons.map(reason => failureMessage(reason)).join('; '),
        'ACTIVATION_TEARDOWN_FAILED',
      )
    }
  }

  /** Return the subagent tree teardown that closed admission for this exact Agent. */
  private closingTeardownFor(agent: Agent): Agent | 'manager' | undefined {
    if (this.draining) return 'manager'
    const root = this.rootOf(agent)
    return this.closingRoots.has(root) ? root : undefined
  }

  /**
   * Observe the shared capacity of a live tree member.
   * @param caller - exact live root or resident child selecting the tree.
   * @returns occupied slots and the current configured limit, without reserving capacity.
   */
  capacityOf(caller: Agent): SubagentCapacity {
    return {
      running: this.rootPools.get(this.rootOf(caller))?.size ?? 0,
      limit: this.maxActiveSubagents(),
    }
  }

  /** Share one capacity pool across every instance in a subagent tree. */
  private rootPool(parent: Agent): ActivationPool {
    let pool = this.rootPools.get(parent)
    if (pool === undefined) {
      pool = new ActivationPool()
      this.rootPools.set(parent, pool)
    }
    return pool
  }

  /** Perform one tracked materialization through publication or rollback. */
  private async materializeTracked(
    inputs: MaterializeInputs,
    releaseSlot: () => void,
  ): Promise<Activation> {
    const { provider, root } = inputs
    inputs.signal.throwIfAborted()
    let resource: ActivationResource
    if (inputs.kind === 'external') {
      const controller = new AbortController()
      const cancelStartup = (): void => { controller.abort(inputs.signal.reason) }
      inputs.signal.addEventListener('abort', cancelStartup, { once: true })
      try {
        const run = await inputs.start(controller.signal)
        resource = { kind: 'external', run, controller }
        void run.result.catch(() => undefined)
        try { this.assertChildIdAvailable(run.id) } catch (error: unknown) {
          await run.dispose()
          throw error
        }
      } finally {
        inputs.signal.removeEventListener('abort', cancelStartup)
      }
    } else {
      const { create, childId } = inputs
      let structured: StructuredAttachment | undefined
      const setup = async (childCtx: Context, child: Agent): Promise<void> => {
        // Only fresh creation appends the descriptor and delegated policy after
        // the inherited marker; a cold resume replays those persisted events.
        if (inputs.composition.agentPreset !== undefined) {
          await applyChildComposition(childCtx, create?.parent, inputs.composition)
        }
        if (create !== undefined) {
          if (inputs.composition.agentPreset !== undefined) {
            child.session.append('agent-preset/selected', { agentPreset: inputs.composition.agentPreset })
          }
          if (isGroupOnlySelection(inputs.agentOptions)) {
            // The child's durable group intent: every request lets the group
            // decide, including after cold resume. A chosen effort travels
            // with the group intent.
            child.session.append('model/selection', {
              provider: '',
              model: '',
              chain: inputs.agentOptions.chain,
              ...inputs.agentOptions.reasoningEffort === undefined
                ? {}
                : { reasoningEffort: inputs.agentOptions.reasoningEffort },
            })
          }
          child.session.append('subagent/descriptor', create.descriptor)
          appendDelegatedPolicyOverrides(child.session, create.delegatedPolicies)
          const workingDirectory = childCtx.get('workingDirectory')
          if (workingDirectory === undefined) {
            throw new SubagentError('local subagents require the working-directory service', 'WORKING_DIRECTORY_UNAVAILABLE')
          }
          await workingDirectory.set(child, create.cwd, inputs.signal)
        }
        if (inputs.composition.agentPreset === undefined) await applyChildComposition(childCtx, create?.parent, inputs.composition)
        if (create === undefined && isGroupOnlySelection(inputs.agentOptions)) {
          let recorded = false
          for (let seq = 0; seq < child.session.seq; seq += 1) {
            const type = child.session.eventAt(seq as never)?.type
            if (type === 'model/selection') { recorded = true; break }
          }
          if (!recorded) {
            child.session.append('model/selection', {
              provider: '',
              model: '',
              chain: inputs.agentOptions.chain as string,
              ...inputs.agentOptions.reasoningEffort === undefined
                ? {}
                : { reasoningEffort: inputs.agentOptions.reasoningEffort },
            })
          }
        }
        if (inputs.outputSchema !== undefined) {
          structured = attachStructuredRuntime(childCtx, inputs.outputSchema, () =>
            child.inbox.nextStep.length === 0
            && child.inbox.nextTurn.length === 0,
          )
        }
      }
      const handle = create === undefined
        ? await this.ownerCtx.agents.resume({
          resumeSessionId: childId,
          agentOptions: inputs.agentOptions,
          signal: inputs.signal,
          setup,
        })
        : await this.ownerCtx.agents.create({
          sessionId: childId,
          meta: create.meta,
          ...(create.seed === undefined ? {} : {
            seed: create.seed, parentSource: { sessionId: create.parent.id, endSeq: SessionLogOffset(create.seed.length) },
          }),
          inheritedEventCount: create.inheritedEventCount,
          agentOptions: inputs.agentOptions,
          signal: inputs.signal,
          setup,
        })

      resource = {
        kind: 'local',
        handle,
        outputStart: handle.agent.session.seq,
        structured,
        failureAt: undefined,
        poke: Promise.withResolvers<void>(),
        omitClosingText: false,
      }
    }
    const childId = resource.kind === 'local' ? resource.handle.agent.id : resource.run.id
    const activation: Activation = {
      releaseSlot,
      childId,
      runId: brandString<SubagentRunId>(randomUUID()),
      provider,
      ...resource,
      root,
      ancestors: inputs.ancestors,
      path: inputs.path,
      delivery: inputs.delivery ?? 'parent',
      result: Promise.withResolvers<SubagentResult>(),
      closing: undefined,
      accepted: false,
    }
    void activation.result.promise.catch(() => undefined)
    if (activation.kind === 'local') {
      const observer = createActivationObserver(
        this.host.emitLifecycle,
        provider,
        childId,
        root,
        inputs.ancestors.at(-1) as SessionId,
        () => activation.stallFailure,
        () => activation.manualStop === true,
      )
      this.observers.set(activation, observer)
      const noticeId = `${childId}#${++this.noticeSeq}`
      this.noticeIds.set(activation, noticeId)
      this.continuationCounts.set(activation, 0)
      this.quietFlags.set(activation, inputs.kind === 'local' ? inputs.quiet ?? false : false)
      this.reportModes.set(activation, inputs.kind === 'local' ? inputs.reportMode ?? 'bounded' : 'bounded')
    }
    this.resident.set(childId, activation)
    try {
      this.assertAdmitting(root)
      inputs.signal.throwIfAborted()
      const wakeSettlement = (): void => { this.wake(activation) }
      if (activation.kind === 'local') {
        observeLocalFailure(activation, wakeSettlement)
        activation.handle.agent.ctx.on('agent/inbox/inserted', wakeSettlement)
        activation.handle.agent.ctx.on('agent/inbox/claimed', () => {
          // Claimed input means the closing text may report work the child's
          // last message to its parent did not.
          activation.omitClosingText = false
          wakeSettlement()
        })
        activation.handle.agent.ctx.on('agent/inbox/discarded', wakeSettlement)
        // A tool call logged after the message also voids it; logged calls
        // cannot be skipped by tool policy. `send_message` is not concurrency
        // safe, so a later call in its step is logged after it executes.
        activation.handle.agent.ctx.on('session/event', (_session, event) => {
          if (event.type === 'tool/call') activation.omitClosingText = false
        })
      }
      // Listeners may read the resident Agent or drain it immediately. Publish
      // after residency and inbox listeners, as the last rollback-protected step.
      if (activation.kind === 'local') this.observers.get(activation)?.start(activation.handle.agent)
      else this.host.emitLifecycle('subagent/start', this.runInfo(activation), root)
    } catch (error: unknown) {
      /* v8 ignore next -- rollback failure must not mask the admission failure
       * that prevented this operation from returning an accepted message id. */
      await this.rollbackUnpublished(activation, error).catch(() => undefined)
      throw error
    }
    // A final flush that failed in an earlier epoch left this child's durable
    // state stale; retry it now that the child has a fresh handle.
    if (activation.kind === 'local' && inputs.kind === 'local' && inputs.create === undefined
      && this.pendingFinalFlush.has(activation.childId)) {
      await this.flushFinalState(activation)
    }
    return activation
  }

  /** Identity shared by one residency epoch's start/end pair, including cold resumes. */
  private runInfo(activation: Activation): SubagentRunInfo {
    return {
      runId: activation.runId,
      provider: activation.provider,
      parentSessionId: activation.ancestors.at(-1) as SessionId,
      id: activation.childId,
      local: activation.kind === 'local',
    }
  }

  /** Record acceptance and begin settlement observation before returning the receipt. */
  private accept(activation: Activation): void {
    activation.accepted = true
    if (activation.kind === 'local') {
      // A resumed epoch that is now accepted supersedes any notice still owed
      // for this child's previous epoch: an old "stopped" must never surface
      // after the resumed epoch's result. A resume that failed to materialize
      // never reaches here, so its predecessor's notice is preserved.
      const noticeId = this.noticeIds.get(activation)
      if (noticeId !== undefined) this.notices.started(activation.childId, noticeId)
      this.watchStall(activation)
      this.watchLocalSettlement(activation)
    } else {
      // External activations (subagent_codex/claude_code) are deliberately not
      // covered by the local stall watchdog: the run is a separate process whose
      // handle exposes only the terminal `result` promise — no durable session
      // events and no streamed frames from which a local activity deadline could
      // be measured. A timer here would abort healthy long-running backends at
      // the stall deadline instead of on real inactivity; each external backend
      // owns its own transport/dispose timeouts. Local epochs, where a durable
      // signal exists, are watched by watchStall above.
      const finish = (): Promise<void> => this.close(activation, () => this.finishDisposal(activation, false))
      void activation.run.result.then(finish, finish).catch((error: unknown) => { this.reportTeardownFailure(activation, error) })
    }
  }

  /** Release an Activation whose start edge was not published. */
  private rollbackUnpublished(activation: Activation, error: unknown): Promise<void> {
    return this.close(activation, async () => {
      try {
        await (activation.kind === 'local' ? activation.handle.dispose() : activation.run.dispose())
      } finally {
        this.resident.delete(activation.childId)
        activation.releaseSlot()
        activation.result.reject(error)
      }
    })
  }

  /** Let a settlement watcher re-check residency after relevant state changes. */
  private wake(activation: Activation): void {
    if (activation.kind === 'external') return
    activation.poke.resolve()
    activation.poke = Promise.withResolvers<void>()
  }

  /**
   * Bound a child epoch that produces no durable activity. Activity is any
   * session event or streamed assistant frame, so a model that keeps streaming
   * and a tool that keeps emitting progress never trip the watchdog; a provider
   * that never returns does. A child waiting on a forwarded approval ask (a
   * human card or the root's policy decision) is exempt while the ask is
   * pending: the forwarder's approval/park timeout bounds that wait and settles
   * the ask, so the watchdog must not kill the child mid-approval.
   *
   * An open tool call (a durable `tool/call` with no matching `tool/result`) is
   * itself activity: a long `bash`/`job`-style tool is silent by nature and
   * must not be mistaken for a stalled child. The call is exempt from the stall
   * deadline up to its OWN timeout budget — the declared `timeoutMs` or the
   * `timeoutMs`/`timeout_ms` argument most long-running tools accept — and only
   * a call that outlives that budget falls back to the stall deadline. Firing
   * records `CHILD_STALLED` as the harness terminal reason and cancels the
   * turn, which lets the normal settlement path notify the parent.
   * @param activation - the local epoch to watch for the configured deadline.
   */
  private watchStall(activation: LocalActivation): void {
    const timeout = this.stallTimeoutMs()
    if (timeout <= 0) return
    const child = activation.handle.agent
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    /** Last provider/route failure reason observed in this turn, for the stall notice. */
    let lastFailure: string | undefined
    /** Open durable tool calls: `callId` -> start time and its own budget. */
    const openCalls = new Map<string, { startedAt: number; budget: number | undefined }>()
    const clear = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }
    /** The call's own timeout budget, from its definition or its arguments. */
    const budgetOf = (name: string, argumentsJson: string): number | undefined => {
      const declared = this.ctx.get('tools')?.get(name, child)?.timeoutMs
      if (declared !== undefined) return declared
      // Several long-running tools state their budget in the model call
      // instead of a static definition (bash `timeoutMs`, wait_agent
      // `timeout_ms`).
      try {
        const parsed: unknown = JSON.parse(argumentsJson)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
        const record = parsed as Record<string, unknown>
        const value = record['timeoutMs'] ?? record['timeout_ms']
        return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
      } catch (_error: unknown) {
        // Arguments are provider text; a non-JSON payload carries no budget.
        return undefined
      }
    }
    const fire = (): void => {
      timer = undefined
      if (stopped || activation.closing !== undefined) return
      // A deliberate stop or the watchdog's first fire owns this turn. Late
      // activity while cancellation unwinds cannot start a second cancellation.
      if (activation.manualStop === true || activation.stallFailure !== undefined) return
      // Idle means the settlement watcher owns the next transition; the stall
      // deadline bounds a live turn, not the gap before a claim.
      if (child.status !== 'running') return
      // A child blocked on a forwarded approval ask is waiting for its decision,
      // not stalled: the forwarder's card/park timeout bounds the wait and
      // settles the ask. Keep the child alive and re-arm the watchdog.
      let approvalPending = false
      try {
        const forwarded = this.ctx.get('forwardedApprovals') as
          | { pending?: (session: unknown) => boolean }
          | undefined
        approvalPending = forwarded?.pending?.(child.session) === true
      } catch (_error: unknown) {
        // An optional deployment seam must never disable the watchdog.
        approvalPending = false
      }
      if (approvalPending) {
        timer = setTimeout(fire, timeout)
        return
      }
      // A running tool call that is still inside its own timeout is work in
      // progress, not a stall: re-arm for the nearest outstanding budget.
      const now = Date.now()
      let next: number | undefined
      for (const call of openCalls.values()) {
        if (call.budget === undefined) continue
        const remaining = call.startedAt + call.budget - now
        if (remaining > 0 && (next === undefined || remaining < next)) next = remaining
      }
      if (next !== undefined) {
        timer = setTimeout(fire, next)
        return
      }
      // One fire per TURN. This terminates the wedged turn and lets the normal
      // settlement rail report it as a failed completion (waking an idle
      // orchestrator). A deliberate continuation is a NEW attempt: the next
      // `turn/start` clears this marker and re-arms the watchdog, so a
      // keepInbox continuation is judged on its own activity. There is no
      // automatic re-arm or invented anti-loop cap. A Stop-all window still
      // parks the notice because placement checks it before the stop reason.
      const reason = lastFailure === undefined ? undefined : lastFailure.slice(0, 400)
      activation.stallFailure = {
        code: 'CHILD_STALLED', recoverable: true,
        ...reason === undefined ? {} : { reason },
      }
      this.ctx.logger.warn(
        `subagent "${activation.childId}" produced no durable activity for ${timeout}ms; cancelling the stalled turn${reason === undefined ? '' : ` (reason: ${reason})`}`,
      )
      try {
        child.cancel({ kind: 'parent' }, { keepInbox: true })
      } finally {
        this.wake(activation)
      }
    }
    const arm = (): void => {
      if (stopped || activation.closing !== undefined) return
      clear()
      if (activation.manualStop === true || activation.stallFailure !== undefined) return
      timer = setTimeout(fire, timeout)
    }
    const offSession = child.ctx.on('session/event', (session, event) => {
      if (session !== child.session) return
      if (event.type === 'turn/start') {
        // A new turn is a new attempt: previous stall/manual-stop facts do not
        // describe it. A keepInbox continuation after either therefore settles
        // cleanly on its own activity.
        activation.stallFailure = undefined
        activation.manualStop = false
        lastFailure = undefined
        openCalls.clear()
      } else if (event.type === 'llm/attempt-failed') {
        const data = event.data as unknown as { provider?: unknown; model?: unknown; code?: unknown; message?: unknown; next?: unknown }
        const provider = typeof data.provider === 'string' ? data.provider : 'provider'
        const model = typeof data.model === 'string' ? data.model : 'model'
        const code = typeof data.code === 'string' ? data.code : 'UNKNOWN'
        const message = typeof data.message === 'string' ? data.message.replace(/\s+/gu, ' ').trim() : ''
        lastFailure = `${provider}/${model}: ${code}${message === '' ? '' : ` (${message})`}`
      } else if (event.type === 'tool/call') {
        openCalls.set(event.data.callId, {
          startedAt: Date.now(),
          budget: budgetOf(event.data.name, event.data.arguments),
        })
      } else if (event.type === 'tool/result') {
        openCalls.delete(event.data.message.toolCallId)
      }
      arm()
    })
    const offStream = child.ctx.on('agent/assistant-stream', ({ agent }) => {
      if (agent === child) arm()
    })
    activation.stall = {
      stop: () => {
        stopped = true
        clear()
        offSession()
        offStream()
      },
    }
    arm()
  }

  /** Follow one Activation to natural settlement. */
  private watchLocalSettlement(activation: LocalActivation): void {
    void (async () => {
      while (true) {
        const idleObservation = activation.poke
        await activation.handle.agent.whenIdle()
        if (activation.closing !== undefined) return
        const readiness = await this.locks.run(activation.childId, () => Promise.resolve(
          this.settlementState(activation, idleObservation),
        ))
        if (readiness === 'closed') return
        if (readiness === 'retry') continue
        if (readiness === 'wait') {
          await idleObservation.promise
          continue
        }

        const finalSeq = activation.handle.agent.session.seq
        await this.flushFinalState(activation)
        const attempt = await this.locks.run<SettlementAttempt>(activation.childId, () => {
          const state = this.settlementState(activation, idleObservation)
          if (state !== 'ready') return Promise.resolve(state)
          if (activation.handle.agent.session.seq !== finalSeq) {
            return Promise.resolve('retry')
          }
          // A truncated turn is one cut-off message, not a finished task.
          if (this.continueTruncated(activation)) return Promise.resolve('continue')
          let done!: Promise<void>
          try {
            void activation.handle.agent.runMaintenance(() => {
              done = this.close(activation, () => this.finishDisposal(activation, false))
              return Promise.resolve()
            })
          } catch (_error: unknown) {
            // Another activity already owns the Agent's idle phase.
            return Promise.resolve('retry')
          }
          return Promise.resolve({ done })
        })

        if (typeof attempt === 'string') {
          if (attempt === 'closed') return
          continue
        }
        try {
          await attempt.done
        } catch (error: unknown) {
          this.reportTeardownFailure(activation, error)
        }
        return
      }
    })()
  }

  /** Report disposal failure once after the natural settlement observer finishes. */
  private reportTeardownFailure(activation: Activation, error: unknown): void {
    this.ctx.logger.warn(`subagent "${activation.childId}" activation teardown failed: ${failureMessage(error)}`)
  }

  /** Check pending input before closing admission. */
  private settlementState(
    activation: LocalActivation,
    observation: PromiseWithResolvers<void>,
  ): SettlementState {
    if (activation.closing !== undefined) return 'closed'
    if (activation.poke !== observation) return 'retry'
    const inbox = activation.handle.agent.inbox
    if (activation.failureAt === undefined && (inbox.nextTurn.length > 0 || inbox.nextStep.length > 0)) return 'wait'
    // An in-flight report delivery to this parent must land in a live inbox
    // before the epoch closes. A resident direct child does NOT hold the parent
    // here: instances are owned by the subagent tree root, so a finished
    // creator releases independently while its child keeps running. A child's
    // closing report to an offline creator is retained by the settlement
    // outbox and delivered on that creator's next activation, so no report is
    // lost and a cold-resumed creator never waits on a child that cannot
    // deliver to it.
    if (this.parentDeliveryQueues.has(activation.childId)) return 'wait'
    return 'ready'
  }

  /**
   * Grant one continuation turn when this epoch's latest settled turn was cut
   * off by the model's output budget and the bounded ceiling still allows one.
   */
  private continueTruncated(activation: LocalActivation): boolean {
    if ((this.continuationCounts.get(activation) ?? 0) >= TRUNCATION_CONTINUATIONS) return false
    if (this.cancelledEpochs.has(activation) || this.draining || activation.closing !== undefined) return false
    const parent = this.ctx.agents.get(activation.ancestors.at(-1) as SessionId)
    if (parent === undefined || this.closingTeardownFor(parent) !== undefined) return false
    const child = activation.handle.agent
    if (child.status !== 'idle') return false
    if (!this.observers.get(activation)?.truncated(child)) return false
    try {
      this.deliver(activation, createUserMessage({
        content: [{ type: 'text', text: TRUNCATION_CONTINUATION }],
        source: { kind: 'user' },
      }), 'queue')
    } catch (error: unknown) {
      this.ctx.logger.warn(
        `subagent "${activation.childId}" truncation continuation was not accepted: ${errorChain(error)}`,
      )
      return false
    }
    this.continuationCounts.set(activation, (this.continuationCounts.get(activation) ?? 0) + 1)
    this.wake(activation)
    return true
  }

  /** Stop and release one instance without affecting its creation descendants. */
  private async finishDisposal(activation: Activation, stop: boolean): Promise<void> {
    activation.stall?.stop()
    activation.stall = undefined
    this.wake(activation)
    const { childId } = activation
    const failures: SubagentError[] = []
    let result: SubagentResult = { output: [], stopReason: 'error' }
    let resultFailure: { error: unknown } | undefined
    let externalDisposal: Promise<void> | undefined
    const child = activationAgent(activation)
    const detail = (error: unknown): string => child === undefined
      ? failureMessage(error)
      : errorChain(error)
    try {
      if (activation.kind === 'external') {
        if (stop) {
          activation.controller.abort({ kind: 'parent' })
          // Some backends settle their result only when disposal begins.
          externalDisposal = Promise.resolve().then(() => activation.run.dispose())
          void externalDisposal.catch(() => undefined)
        }
        result = await activation.run.result
      } else {
        if (stop) {
          // Releasing one instance does not release its creation descendants:
          // they stay owned by the subagent tree root (its scoped teardown and
          // the host drain release them). A Stop-all cascades through
          // `interrupt` per descendant, which parks rather than disposes.
          activation.handle.agent.cancel({ kind: 'parent' })
          const idle = activation.handle.agent.whenIdle()
          await idle
          await this.flushFinalState(activation)
        }
        result = captureLocalResult(activation)
      }
    } catch (error: unknown) {
      resultFailure = { error }
      failures.push(new SubagentError(
        `subagent "${childId}" activation teardown failed: ${detail(error)}`,
        'ACTIVATION_TEARDOWN_FAILED',
        { cause: error },
      ))
    }
    // Snapshot the local epoch's terminal facts while the child is registered.
    if (activation.kind === 'local') {
      this.observers.get(activation)?.capture(
        activation.handle.agent,
        (this.continuationCounts.get(activation) ?? 0) > 0,
        // A persisted-append failure (or any live failure) that no later
        // committed turn ending superseded is this epoch's terminal reason.
        activation.failureAt !== undefined,
      )
    }
    try {
      if (activation.kind === 'local') await activation.handle.dispose()
      else await (externalDisposal ?? activation.run.dispose())
    } catch (error: unknown) {
      failures.push(new SubagentError(
        `subagent "${childId}" activation handle disposal failed: ${detail(error)}`,
        'ACTIVATION_TEARDOWN_FAILED',
        { cause: error },
      ))
    }

    let failure: SubagentError | undefined
    if (failures.length === 1) {
      failure = failures[0]
    } else if (failures.length > 1) {
      failure = new SubagentError(
        `subagent "${childId}" activation teardown failed at ${failures.length} boundaries: `
        + failures.map(item => detail(item)).join('; '),
        'ACTIVATION_TEARDOWN_FAILED',
        { cause: new AggregateError(failures) },
      )
    }
    if (failure !== undefined && result.stopReason === 'completed' && child !== undefined
      && (child.inbox.nextStep.length > 0 || child.inbox.nextTurn.length > 0)) {
      result = { ...result, stopReason: 'error' }
    }
    this.resident.delete(childId)
    activation.releaseSlot()
    const terminal: SubagentResult = failure === undefined ? result : { output: [], stopReason: 'error' }
    const observer = activation.kind === 'local' ? this.observers.get(activation) : undefined
    // The parent notice reports the captured result, not a later teardown
    // failure: an answer the harness could not release is still the child's
    // answer, and the durable lifecycle edge above carries the teardown error.
    const noticeTerminal: ActivationTerminal = {
      ...(observer === undefined
        ? {
          stopReason: result.stopReason,
          ...result.output.length === 0 ? {} : { output: result.output },
        }
        : observer.terminal(undefined)),
      ...result.structured === undefined ? {} : { structured: result.structured },
      ...result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic },
    }
    this.notifySettlement(activation, noticeTerminal)
    // The sole end publication follows resource release and parent notification,
    // before result delivery.
    if (observer !== undefined) observer.settle(failure)
    else {
      this.host.emitLifecycle('subagent/end', {
        ...this.runInfo(activation),
        stopReason: terminal.stopReason,
        ...terminal.output.length === 0 ? {} : { lastAssistantMessage: terminal.output },
      }, activation.root)
    }
    if (resultFailure === undefined) activation.result.resolve(result)
    else activation.result.reject(resultFailure.error)
    if (failure !== undefined) throw failure
  }

  /**
   * Tell the durable direct parent how this Activation ended. Delivery is
   * idempotent per residency epoch and never drops: a failed send retries on a
   * bounded backoff, a parent that is gone or closing keeps a held record that
   * its next activation or idle transition drains with a wake, and a park keeps
   * its record until the operator's next turn claims it.
   *
   * When the closing report exceeds its bounds, the spill write completes
   * before the notice message is built, while per-parent delivery order is
   * preserved without delaying unrelated parents or concurrent child saves.
   */
  private notifySettlement(
    activation: Activation,
    terminal: ActivationTerminal,
  ): void {
    if (!activation.accepted || activation.delivery === 'caller') return
    // Quiet fibers deliver nothing to the parent: the orchestrating tool
    // (council/oracle) reads the final synthesis from the child session itself.
    if (this.quietFlags.get(activation) === true) return
    const parentSession = activation.ancestors.at(-1) as SessionId
    const stopReason = terminal.stopReason
    const limits = this.settlementReportLimits()
    const output = terminal.output ?? []
    const reportMode = this.reportModes.get(activation) ?? 'bounded'
    const noticeId = this.noticeIds.get(activation) ?? `${activation.childId}#${++this.noticeSeq}`
    const check = closingReportNeedsSpill(output, limits, reportMode)
    const previousTail = this.parentDeliveryQueues.get(parentSession)

    if (!check.needsSpill && previousTail === undefined) {
      const message = createSettlementMessage(activation.childId, terminal, {
        limits,
        flushFailed: this.finalFlushFailed.has(activation),
        reportMode,
        childName: agentAddress(activation.path, activation.childId),
        continuable: activation.kind === 'local',
        omitClosingText: activation.kind === 'local' && activation.omitClosingText,
      })
      this.notices.notify(parentSession, activation.childId, noticeId, message, stopReason)
      return
    }

    const spillPromise = check.needsSpill
      ? this.spillClosingReport(activation, check.text, limits)
      : Promise.resolve(undefined)

    const delivery = (previousTail ?? Promise.resolve()).then(async () => {
      const spill = await spillPromise
      const message = createSettlementMessage(activation.childId, terminal, {
        limits,
        flushFailed: this.finalFlushFailed.has(activation),
        reportMode,
        childName: agentAddress(activation.path, activation.childId),
        continuable: activation.kind === 'local',
        omitClosingText: activation.kind === 'local' && activation.omitClosingText,
        ...(spill === undefined ? {} : { spill }),
      })
      this.notices.notify(parentSession, activation.childId, noticeId, message, stopReason)
    }).catch((error: unknown) => {
      this.ctx.logger.warn(`subagent "${activation.childId}" could not prepare its settlement notice: ${errorChain(error)}`)
      // The durable result is never dropped with the notice.
      const fallback = createSettlementMessage(activation.childId, terminal, {
        limits,
        flushFailed: this.finalFlushFailed.has(activation),
        reportMode,
        childName: agentAddress(activation.path, activation.childId),
        continuable: activation.kind === 'local',
        omitClosingText: activation.kind === 'local' && activation.omitClosingText,
        spill: { status: 'failed', reason: 'notice preparation failed' },
      })
      this.notices.notify(parentSession, activation.childId, noticeId, fallback, stopReason)
    }).finally(() => {
      if (this.parentDeliveryQueues.get(parentSession) === delivery) {
        this.parentDeliveryQueues.delete(parentSession)
        const parent = this.resident.get(parentSession)
        if (parent !== undefined) this.wake(parent)
      }
    })
    this.parentDeliveryQueues.set(parentSession, delivery)
  }

  /**
   * Persist an oversized closing report to `ctx.spillStore` with line wrapping
   * and a bounded timeout so a missing or wedged backend cannot block wakeup.
   */
  private async spillClosingReport(
    activation: Activation,
    text: string,
    limits: SettlementReportLimits,
  ): Promise<SettlementSpillOutcome> {
    const spillStore = this.ctx.get('spillStore')
    const parentSession = activation.ancestors.at(-1) as SessionId
    if (spillStore === undefined) {
      this.ctx.logger.warn(
        `subagent "${activation.childId}" closing report spill unavailable `
        + `[SETTLEMENT_SPILL_UNAVAILABLE] parent="${parentSession}": `
        + 'no ctx.spillStore backend mounted; falling back to inline truncation',
      )
      return { status: 'failed', reason: 'spill storage unavailable' }
    }
    const resolved = resolveSettlementReportLimits(limits)
    let timer: NodeJS.Timeout | undefined
    let onAbort: (() => void) | undefined
    try {
      this.disposeAbort.signal.throwIfAborted()
      const prepared = prepareSpillText(text, resolved.spillMaxLineChars)
      const savePromise = spillStore.saveText({
        owner: { sessionId: parentSession },
        source: { kind: 'session-reference', sessionId: activation.childId, label: 'closing report' },
        suggestedName: 'subagent-closing-report.md',
        content: prepared.content,
      })
      // Absorb late rejections if timeout or unload wins the race first.
      void savePromise.catch(() => undefined)
      const guardPromise = new Promise<never>((_resolve, reject) => {
        if (this.disposeAbort.signal.aborted) {
          reject(new Error('subagent runtime unloading'))
          return
        }
        timer = setTimeout(() => {
          reject(new Error(`timed out after ${String(resolved.spillTimeoutMs)}ms`))
        }, resolved.spillTimeoutMs)
        onAbort = () => { reject(new Error('subagent runtime unloading')) }
        this.disposeAbort.signal.addEventListener('abort', onAbort, { once: true })
      })
      const ref = await Promise.race([savePromise, guardPromise])
      if (typeof ref.locator !== 'string' || ref.locator.trim().length === 0) {
        this.ctx.logger.warn(
          `subagent "${activation.childId}" closing report spill failed `
          + `[SETTLEMENT_SPILL_FAILED] parent="${parentSession}": `
          + 'spill backend returned an empty or missing locator',
        )
        return { status: 'failed', reason: 'spill locator missing' }
      }
      return {
        status: 'saved',
        ref,
        savedLineNumbers: prepared.savedLineNumbers,
        lines: prepared.lines,
        wrappedLines: prepared.wrappedLines,
      }
    } catch (error: unknown) {
      const detail = errorChain(error)
      this.ctx.logger.warn(
        `subagent "${activation.childId}" closing report spill failed `
        + `[SETTLEMENT_SPILL_FAILED] parent="${parentSession}": ${detail}`,
      )
      return {
        status: 'failed',
        reason: detail.includes('timed out') ? 'spill save timed out' : 'spill save failed',
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort !== undefined) this.disposeAbort.signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Place one settlement notice into a live parent through the rail's own
   * rules. A teardown queues durably without waking and stays `held` so a later
   * activation or idle transition re-runs this placement and wakes over the
   * queued copy; a Stop-all park queues `parked` for the operator's next turn;
   * every ordinary completion wakes or steers.
   */
  private placeNotice(
    parent: Agent,
    message: UserMessage,
    stopReason: SubagentResult['stopReason'],
    alreadyQueued: boolean,
  ): NoticePlacement {
    if (this.closingTeardownFor(parent) !== undefined) {
      if (!alreadyQueued) parent.send(message, 'next-turn', false)
      return 'held'
    }
    // A factory unload unwinds the parent's own scope: the parent is still
    // registered for its final teardown, but no later turn can read an inbox
    // copy, so retire the notice instead of queueing or waking.
    if (parent.ctx.fiber.state === FiberState.UNLOADING) return 'dropped'
    if (parent.ctx.fiber.state !== FiberState.ACTIVE) {
      if (!alreadyQueued) parent.send(message, 'next-turn', false)
      return 'held'
    }
    // A resident (nested) parent keeps the waking flow: a quiet hold there
    // would leave its Activation waiting on unclaimed inbox work forever.
    const parentActivation = this.resident.get(parent.id)
    const rootParent = parentActivation === undefined || activationAgent(parentActivation) !== parent
    // A user Stop-all is a refusal of further turns, not just of the running
    // one: a child that finished naturally while its interrupt was in flight is
    // an observation for the operator's next turn, so it queues there without
    // opening one. The window closes as soon as that turn begins.
    if (rootParent && this.stopAllWindows.has(parent)) {
      if (!alreadyQueued) parent.send(message, 'next-turn', false)
      return 'parked'
    }
    // A user-initiated park (`aborted` epoch) and any settlement landing while
    // a revert/edit is in flight queue quietly for the operator's next send.
    if (!alreadyQueued && (stopReason === 'aborted' || revertBoundaryOf(parent) !== undefined)) {
      if (rootParent) {
        parent.send(message, 'next-turn', false)
        return 'parked'
      }
    }
    // A held copy that is still queued is replaced by one waking placement.
    if (alreadyQueued) parent.inbox.remove(message.id)
    this.sendWaking(parent, message, parent.status === 'idle' ? 'queue' : 'steer')
    return 'waking'
  }

  /**
   * Flush the child's final session state before closing natural-settlement
   * admission. A failure is never dropped: the epoch and the registry are
   * marked, the settlement notice states the stale persisted state, and the
   * flush is retried when this child is next materialized (resumed).
   */
  private async flushFinalState(activation: LocalActivation): Promise<boolean> {
    try {
      await activation.handle.agent.ctx.sessions.flush(activation.handle.agent.session)
      this.finalFlushFailed.delete(activation)
      this.pendingFinalFlush.delete(activation.childId)
      return true
    } catch (error: unknown) {
      this.finalFlushFailed.add(activation)
      this.pendingFinalFlush.add(activation.childId)
      this.ctx.logger.warn(
        `subagent "${activation.childId}" final session flush failed `
        + `[SUBAGENT_FLUSH_FAILED]; the persisted state may be unavailable or stale on resume: ${errorChain(error)}`,
      )
      return false
    }
  }

  /** Return capabilities bound to an exact activation instead of a future same-id instance. */
  private receipt(activation: Activation): SubagentActivation {
    return {
      childId: activation.childId,
      name: agentAddress(activation.path, activation.childId),
      result: activation.result.promise,
      dispose: () => this.dispose(activation),
    }
  }

  /** Serialize target restoration and inbox admission; closure is awaited outside the lock. */
  private async deliverToMember(
    root: Agent, childId: SessionId, content: ContentBlock[], options: ChildDeliveryOptions,
  ): Promise<MessageId> {
    while (true) {
      this.assertAdmitting(root)
      options.signal.throwIfAborted()
      const result = await this.locks.run(childId, async () => {
        if (childId === root.id) {
          if (contentHasImage(content)) await this.assertImageCapable(root, options.signal)
          options.signal.throwIfAborted()
          options.authorize?.()
          this.assertAdmitting(root)
          const message = createUserMessage({ content, source: options.source })
          this.sendWaking(root, message, options.delivery)
          options.onAccepted?.()
          return { messageId: message.id }
        }
        const activation = this.resident.get(childId)
        if (activation === undefined) {
          const restored = await this.restoreTarget(root, childId, options.signal)
          return { messageId: await this.submitMaterialized(restored, content, options, root) }
        }
        if (activation.root !== root) throw new SubagentError('target belongs to another subagent tree', 'UNAUTHORIZED')
        requireLocalActivation(activation)
        if (activation.closing === undefined && contentHasImage(content)) {
          await this.assertImageCapable(requireLocalActivation(activation).handle.agent, options.signal)
        }
        if (activation.closing !== undefined) return { closing: activation.closing }
        const messageId = this.submitAdmitted(activation, content, options, root)
        return { messageId }
      })
      if ('messageId' in result) return result.messageId
      await Promise.allSettled([result.closing])
    }
  }

  /** Read continuation history, preserving cancellation and reporting unavailable storage. */
  private async observeContinuation(childId: SessionId, signal: AbortSignal): Promise<SessionObservation> {
    const query = this.requireSessionQuery()
    try {
      return await query.observeSession(childId, { signal })
    } catch (error: unknown) {
      signal.throwIfAborted()
      throw new SubagentError(`subagent "${childId}" is unavailable`, 'NOT_RESUMABLE', { cause: error })
    }
  }

  /** Reconstruct only the target under its subagent tree root; the caller owns acceptance or rollback. */
  private async restoreTarget(root: Agent, childId: SessionId, signal: AbortSignal): Promise<Activation> {
    return this.trackStartup(root, signal, async (signal) => {
      using source = await this.observeContinuation(childId, signal)
      this.assertAdmitting(root)
      const ownEvents = source.events.slice(source.inheritedEventCount)
      let descriptor: ReturnType<typeof foldSubagentDescriptor>
      try {
        descriptor = foldSubagentDescriptor(ownEvents)
      } catch (error: unknown) {
        throw new SubagentError(
          `subagent "${childId}" has a corrupt continuation descriptor and cannot be resumed; choose a different target`,
          'NOT_RESUMABLE',
          { cause: error },
        )
      }
      if (descriptor === undefined || descriptor.mode !== 'continuable') {
        throw new SubagentError(
          `subagent "${childId}" has no supported continuation state and cannot be resumed; choose a different target`,
          'NOT_RESUMABLE',
        )
      }
      const { ancestors, path } = await this.resolveCreationAncestry(source, signal, root)
      let activation: Activation
      try {
        const projectedPreset = source.projections?.values.agentPreset
        if (projectedPreset === undefined && source.events.some(event => event.type === 'agent-preset/selected')) {
          throw new SubagentError(`subagent "${childId}" has no agent preset projection for restoration`, 'NOT_RESUMABLE')
        }
        const agentPreset = projectedPreset ?? source.header.agentPreset
        activation = await this.materialize({
          kind: 'local',
          childId,
          provider: descriptor.provider,
          root,
          ancestors,
          path,
          agentOptions: {
            ...descriptor.agentProvider !== undefined ? { provider: descriptor.agentProvider } : {},
            ...descriptor.agentModel !== undefined ? { model: descriptor.agentModel } : {},
            ...descriptor.agentReasoningEffort !== undefined
              ? { reasoningEffort: brandString<ReasoningEffortId>(descriptor.agentReasoningEffort) }
              : {},
            ...descriptor.agentChain !== undefined ? { chain: descriptor.agentChain } : {},
            ...descriptor.agentGroupOnly === true
              ? (() => {
                const resolver = groupHeadResolverFor(root, this.ownerCtx)
                return resolver === undefined ? {} : { resolveGroupHead: resolver }
              })()
              : {},
          },
          composition: {
            agentPreset: agentPreset ?? undefined,
            persona: descriptor.persona,
            toolFilter: descriptor.toolFilter,
          },
          quiet: descriptor.quiet ?? false,
          ...descriptor.reportMode === undefined ? {} : { reportMode: descriptor.reportMode },
          signal,
        })
      } catch (error: unknown) {
        signal.throwIfAborted()
        if (error instanceof SubagentError) throw error
        throw new SubagentError(`subagent "${childId}" is unavailable`, 'NOT_RESUMABLE', { cause: error })
      }
      return activation
    })
  }

  /** Admit a materialized child, commit its creation fact, and release it on failure. */
  private async submitMaterialized(
    activation: Activation,
    content: ContentBlock[],
    options: ChildDeliveryOptions,
    parent: Agent,
    commit?: () => void,
  ): Promise<MessageId> {
    try {
      if (contentHasImage(content)) {
        await this.assertImageCapable(requireLocalActivation(activation).handle.agent, options.signal)
        if (activation.closing !== undefined) {
          throw new SubagentError(`subagent "${activation.childId}" is closing`, 'ACTIVATION_CLOSING')
        }
      }
      const messageId = this.submitAdmitted(activation, content, options, parent)
      commit?.()
      this.accept(activation)
      return messageId
    } catch (error: unknown) {
      try {
        await this.dispose(activation)
      } catch (cleanupError: unknown) {
        this.ctx.logger.warn(
          `subagent continuation: disposal after admission or catalog append failure also failed: ${String(cleanupError)}`,
        )
      }
      throw error
    }
  }

  /** Build and submit one message across the final synchronous admission cutoff. */
  private submitAdmitted(
    activation: Activation,
    content: ContentBlock[],
    options: ChildDeliveryOptions,
    parent: Agent,
  ): MessageId {
    const message = createUserMessage({ content, source: options.source })
    options.signal.throwIfAborted()
    options.authorize?.()
    this.assertAdmitting(parent)
    try {
      this.deliver(activation, message, options.delivery)
    } finally {
      this.wake(activation)
    }
    options.onAccepted?.()
    return message.id
  }

  /** Refuse image content for a child whose fixed model accepts text only. */
  private async assertImageCapable(
    agent: Agent,
    signal: AbortSignal,
  ): Promise<void> {
    const { provider, model } = agent.options
    if (provider === undefined || model === undefined) return
    const llm = this.ctx.get('llm')
    /* v8 ignore next -- without an LLM registry, delivery defers to projection. */
    if (llm === undefined) return
    const info = await llm.resolveModelInfo(provider, model, signal)
    if (info.inputModalities !== undefined && !info.inputModalities.includes('image')) {
      throw new SubagentError(
        `Model "${model}" does not support image input.`,
        'MODEL_DOES_NOT_SUPPORT_IMAGES',
      )
    }
  }

  /** Resolve the persistence service continuable children require, or fail loud. */
  private requirePersistence(): SessionPersistence {
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new SubagentError(
        'continuable subagents require session persistence (load a dsh-session-persistence backend)',
        'PERSISTENCE_UNAVAILABLE',
      )
    }
    return persistence
  }

  /** Resolve the Session query service used for cold child observations. */
  private requireSessionQuery(): SessionQueryEngine {
    const query = this.ctx.get('sessionQuery')
    if (query === undefined) {
      throw new SubagentError(
        'continuable subagents require session query (load @deepseek-ai/dsh-session-query)',
        'CONTINUATION_UNAVAILABLE',
      )
    }
    return query
  }
}

export default SubagentManager
