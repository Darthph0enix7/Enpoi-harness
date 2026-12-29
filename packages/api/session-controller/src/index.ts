/** Session Remote owner: cold reads, explicit Agent commands, and live control state. */

import { hostname } from 'node:os'
import { resolve } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-fs'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import { errorChain, type MessageAuthority, type ReasoningEffortId, type MessageSource } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import { canOpenNativePath, nativeFileManager, nativeFileApplications, openNativeFileApplication, openNativeAssociatedPath, revealNativePath } from '@deepseek-ai/dsh-native-command'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import type { SessionInspection } from '@deepseek-ai/dsh-session-persistence'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import { Remote, RemoteError, TypertRemoteService, principalOf } from '@deepseek-ai/dsh-typert-protocol'
import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import {
  ApiSessionAgentController,
  inspectApiSession,
  type ApiSessionAgentResult,
} from './agent.ts'
import { SessionCommandController, hasPromptContent } from './commands.ts'
import { resolveSessionResource } from './session-resource.ts'
import {
  DEFAULT_SESSION_FOLLOW_BUFFER_LIMITS,
  DEFAULT_SESSION_FOLLOW_RESUME_MAX_EVENTS,
  DEFAULT_SESSION_FOLLOW_TAIL_EVENTS,
  SessionHistoryController,
} from './history.ts'
import { SessionControlController } from './control.ts'
import { HistoryController } from './history/controller.ts'
import { StateController } from './state/controller.ts'
import { SessionFileReferences } from './file-references.ts'
import { ApiSessionList } from './list.ts'
import { buildModelCatalog, hasProviderApiKey } from './catalog.ts'
import { installExecutionStateProjection, SessionExecutionStateReader } from './execution-state.ts'
import { chainOfRequestConfig } from './model-selection-projection.ts'
import { SessionSkillCatalog } from './skill-catalog.ts'
import { SessionMediaReferences } from './media-references.ts'
import { SessionProjectionBackfill } from './projection-backfill.ts'
import { readSessionRequestSnapshot } from './request-snapshot.ts'
import {
  DEFAULT_CONTEXT_REPAIR_LIMITS,
  DEFAULT_CONTEXT_REPAIR_PREVIEW_MAX_PLANS,
  DEFAULT_CONTEXT_REPAIR_PREVIEW_TTL_MS,
} from './context-repair.ts'
import { ArchivedSessionGate } from './archived-session-gate.ts'
import type {
  ModelCatalog,
  SessionWorkspacePathApplication,
  SessionAttachmentRequest,
  SessionAttachmentValue,
  SessionCancelRequest,
  SessionCancelValue,
  SessionControlFrame,
  SessionCreateRequest,
  SessionCreateValue,
  SessionDeleteRequest,
  SessionDeleteValue,
  SessionDigestRequest,
  SessionDigestValue,
  SessionExecutionStateRequest,
  SessionExecutionStateValue,
  SessionResolveFileConflictRequest,
  SessionResolveFileConflictValue,
  SessionRevertRequest,
  SessionRevertValue,
  SessionRevertRestoreRequest,
  SessionRevertRestoreValue,
  SessionRevertIterationsRequest,
  SessionRevertIterationsValue,
  SessionRevertIterationRestoreRequest,
  SessionRevertIterationRestoreValue,
  SessionVerifyLogRequest,
  SessionVerifyLogValue,
  SessionRepairLogRequest,
  SessionRepairLogValue,
  SessionContextRepairPreviewRequest,
  SessionContextRepairPreviewValue,
  SessionContextRepairApplyRequest,
  SessionContextRepairApplyValue,
  SessionFollowFrame,
  SessionFollowRequest,
  SessionForkRequest,
  SessionForkValue,
  SessionListRequest,
  SessionListValue,
  SessionOpenWorkspacePathRequest,
  SessionOpenWorkspacePathValue,
  SessionEventsPage, SessionPageRequest, SessionEventFrame, SessionObserveEventRequest,
  SessionProjectionFrame, SessionStateRequest, SessionState, SessionWaitRequest, SessionWaitValue,
  SessionPromptRequest,
  SessionPromptValue,
  SessionRenameRequest,
  SessionRenameValue,
  SessionRequestSnapshotRequest,
  SessionRequestSnapshotValue,
  SessionSearchRequest,
  SessionSearchValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SessionProjectionsRequest,
  SessionProjectionsValue,
  SessionUpdateQueueRequest,
  SessionUpdateQueueValue,
  SessionUsageRequest,
  SessionUsageTokens,
  SessionUsageValue,
} from './types.ts'

export type * from './types.ts'
export { ApiSessionNotFound } from './agent.ts'
export { SessionFileReferences } from './file-references.ts'
export { SessionSkillCatalog } from './skill-catalog.ts'
export {
  assertRemovalSafe,
  computeRetentionPins,
  computeSessionRetentionPins,
  retentionGuardOf,
  RetentionViolationError,
} from './retention-pins.ts'
export type {
  RetentionPin,
  RetentionPinCategory,
  RetentionPinEvent,
  RetentionPinManifest,
  RetentionViolation,
} from './retention-pins.ts'
export { repairSessionLog, verifySessionLog } from './session-verify.ts'
export type {
  SessionRepairAction,
  SessionRepairKind,
  SessionRepairResult,
  SessionVerificationInput,
  SessionVerifyEvent,
  SessionVerifyIssue,
  SessionVerifyIssueKind,
  SessionVerifyReport,
} from './session-verify.ts'
export { foldSurfaceNodes } from './surface-view.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Session business API and Remote namespace owner. */
    sessionController: SessionController
  }
}

/** Session Controller deployment policy. */
export interface Config {
  /** Override platform desktop-opener detection. */
  readonly nativeOpen?: boolean
  /** Default rows in one `session.list` page (the client loads further pages on demand). */
  readonly listPageSize?: number
  /** Positive integral milliseconds of list work before yielding between complete rows. */
  readonly listWorkSliceMs?: number
  /** Live items one follow generation retains while the client is not pulling; default 16384. */
  readonly sessionFollowBufferMaxItems?: number
  /** Estimated retained bytes one follow generation accepts before a resync; default 8 MiB. */
  readonly sessionFollowBufferMaxBytes?: number
  /** Whether a Client-held follow cursor may be answered with a durable suffix; default true. */
  readonly sessionFollowResume?: boolean
  /** Dense durable events one resumed follow opening may carry before a full snapshot; default 2048. */
  readonly sessionFollowResumeMaxEvents?: number
  /** Dense durable events one cold follow opening reads as a trusted suffix before a full read; default 4096; 0 disables. */
  readonly sessionFollowTailEvents?: number
  /**
   * Private directory for operator context-repair backup artifacts and
   * receipts; created with owner-only mode outside every Session log tree.
   * Defaults to `$DSH_HOME/backups/context-repair`. A relative path or an
   * unsupported tilde prefix refuses at load; `~/` expands to the OS home.
   */
  readonly contextRepairBackupRoot?: string
  /** Lifetime of one prepared context-repair preview plan; default 5 minutes. */
  readonly contextRepairPreviewTtlMs?: number
  /** Maximum prepared context-repair plans retained per controller; default 32. */
  readonly contextRepairPreviewMaxPlans?: number
  /** Maximum canonical artifact bytes copied by one context-repair backup; default 256 MiB. */
  readonly contextRepairMaxArtifactBytes?: number
  /** Maximum replacement code units accepted by one context repair; default 16384. */
  readonly contextRepairMaxReplacementChars?: number
  /** Maximum serialized context-repair preview bytes; default 512 KiB. */
  readonly contextRepairMaxPreviewBytes?: number
  /** Delay after boot before the first low-priority projection-maintenance slice; default 30 s. */
  readonly bootMaintenanceDelayMs?: number
  /** Wall-clock budget of one projection-maintenance slice; default 15 s. */
  readonly bootMaintenanceBudgetMs?: number
  /** Sessions examined per event-loop batch in one maintenance slice; default 8. */
  readonly bootMaintenanceBatchSize?: number
  /** Quiet gap before the next maintenance slice after a budget-bounded pass; default 45 s. */
  readonly bootMaintenancePauseMs?: number
  /** Stored-log byte ceiling for background refolds; default 512 KiB. Larger histories refold on demand. */
  readonly bootMaintenanceMaxLogBytes?: number
}

/** Deployment policy after schema defaults have been applied. */
type ResolvedConfig = Config

/** Host integrations replaceable by direct unit tests. */
export interface SessionControllerInternals {
  /** Native default-application handoff. */
  readonly openPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native file-association query. */
  readonly fileApplications?: typeof nativeFileApplications
  /** Explicit registered-application handoff. */
  readonly openFileApplication?: typeof openNativeFileApplication
  /** Native file-manager handoff. */
  readonly revealPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native handoff availability probe. */
  readonly canOpenPath?: () => boolean
  /** Override the per-Session wire-capture log root; defaults to `DSH_WIRE_LOG`'s directory, `$DSH_HOME/logs`, or `~/.dsh/logs`. */
  readonly wireLogRoot?: string
}

/** Host service backing the generated `ctx.remote.session` namespace. */
export class SessionController extends TypertRemoteService {
  static inject = [
    'agentDefaultModel',
    'agents',
    'attachments',
    'fileUploads',
    'fs',
    'llm',
    'remoteAccess',
    'sessions',
    'sessionProjections',
    'sessionQuery',
    'typert',
    'typertGateway',
    'workspaceRegistry',
  ]

  static Config: z<Config, ResolvedConfig> = z.object({
    nativeOpen: z.boolean(),
    listPageSize: z.number().step(1).min(1).max(500).default(50),
    listWorkSliceMs: z.natural().min(1).default(16),
    sessionFollowBufferMaxItems: z.number().step(1).min(1).default(DEFAULT_SESSION_FOLLOW_BUFFER_LIMITS.maxItems),
    sessionFollowBufferMaxBytes: z.number().step(1).min(1).default(DEFAULT_SESSION_FOLLOW_BUFFER_LIMITS.maxBytes),
    sessionFollowResume: z.boolean().default(true),
    sessionFollowResumeMaxEvents: z.number().step(1).min(1).default(DEFAULT_SESSION_FOLLOW_RESUME_MAX_EVENTS),
    sessionFollowTailEvents: z.number().step(1).min(0).default(DEFAULT_SESSION_FOLLOW_TAIL_EVENTS),
    contextRepairBackupRoot: z.string(),
    contextRepairPreviewTtlMs: z.number().step(1).min(1).default(DEFAULT_CONTEXT_REPAIR_PREVIEW_TTL_MS),
    contextRepairPreviewMaxPlans: z.number().step(1).min(1).default(DEFAULT_CONTEXT_REPAIR_PREVIEW_MAX_PLANS),
    contextRepairMaxArtifactBytes: z.number().step(1).min(1).default(DEFAULT_CONTEXT_REPAIR_LIMITS.maxArtifactBytes),
    contextRepairMaxReplacementChars: z.number().step(1).min(1).default(DEFAULT_CONTEXT_REPAIR_LIMITS.maxReplacementChars),
    contextRepairMaxPreviewBytes: z.number().step(1).min(1).default(DEFAULT_CONTEXT_REPAIR_LIMITS.maxPreviewBytes),
    bootMaintenanceDelayMs: z.number().step(1).min(0).default(30_000),
    bootMaintenanceBudgetMs: z.number().step(1).min(1).default(15_000),
    bootMaintenanceBatchSize: z.number().step(1).min(1).default(8),
    bootMaintenancePauseMs: z.number().step(1).min(0).default(45_000),
    bootMaintenanceMaxLogBytes: z.number().step(1).min(1).default(512 * 1024),
  })

  private readonly agents: ApiSessionAgentController
  private readonly commands: SessionCommandController
  private readonly controlState: SessionControlController
  private readonly execution: SessionExecutionStateReader
  private readonly history: SessionHistoryController
  private readonly historyController: HistoryController
  private readonly stateController: StateController
  private readonly listState: ApiSessionList
  private readonly openPath: (path: string, signal: AbortSignal) => Promise<void>
  private readonly fileApplications: typeof nativeFileApplications
  private readonly openFileApplication: typeof openNativeFileApplication
  private readonly revealPath: (path: string, signal: AbortSignal) => Promise<void>
  private readonly canOpenPath: () => boolean
  private readonly wireLogRoot: string | undefined
  private readonly promotions = new Set<Promise<void>>()

  /**
   * @param ctx - Host context containing the Session capability assembly.
   * @param config - native-opener and list-scheduling deployment policy.
   * @param internals - host integrations replaceable by direct unit tests.
   */
  constructor(ctx: Context, config: Config, internals: SessionControllerInternals = {}) {
    super(ctx, 'sessionController', { namespace: 'session' })
    installExecutionStateProjection(ctx)
    this.agents = new ApiSessionAgentController(ctx)
    this.commands = new SessionCommandController(ctx, this.agents, process.cwd(), {
      ...(config.contextRepairBackupRoot === undefined
        ? {}
        : { backupRoot: config.contextRepairBackupRoot }),
      previewTtlMs: config.contextRepairPreviewTtlMs ?? DEFAULT_CONTEXT_REPAIR_PREVIEW_TTL_MS,
      previewMaxPlans: config.contextRepairPreviewMaxPlans ?? DEFAULT_CONTEXT_REPAIR_PREVIEW_MAX_PLANS,
      maxArtifactBytes: config.contextRepairMaxArtifactBytes ?? DEFAULT_CONTEXT_REPAIR_LIMITS.maxArtifactBytes,
      maxReplacementChars: config.contextRepairMaxReplacementChars ?? DEFAULT_CONTEXT_REPAIR_LIMITS.maxReplacementChars,
      maxPreviewBytes: config.contextRepairMaxPreviewBytes ?? DEFAULT_CONTEXT_REPAIR_LIMITS.maxPreviewBytes,
    })
    this.execution = new SessionExecutionStateReader(ctx)
    ctx.effect(() => ctx.fileUploads.registerAgentResolver(async (sessionId) => {
      const result = await this.agents.resolveAgent(sessionId)
      if ('error' in result) throw result.error
      return result.agent
    }), 'session-controller: file-upload Agent resolver')
    this.controlState = new SessionControlController(ctx)
    // Registered before history so reverse-order teardown closes every
    // follower before waiting for already-admitted promotions.
    ctx.effect(() => async () => {
      await Promise.allSettled([...this.promotions])
    }, 'session-controller.promotions')
    this.listState = new ApiSessionList(ctx, config.listWorkSliceMs ?? 16, config.listPageSize ?? 50)
    this.history = new SessionHistoryController(ctx, (observation) => { this.promote(observation) }, {
      maxItems: config.sessionFollowBufferMaxItems ?? DEFAULT_SESSION_FOLLOW_BUFFER_LIMITS.maxItems,
      maxBytes: config.sessionFollowBufferMaxBytes ?? DEFAULT_SESSION_FOLLOW_BUFFER_LIMITS.maxBytes,
    }, {
      enabled: config.sessionFollowResume ?? true,
      maxEvents: config.sessionFollowResumeMaxEvents ?? DEFAULT_SESSION_FOLLOW_RESUME_MAX_EVENTS,
    }, config.sessionFollowTailEvents ?? DEFAULT_SESSION_FOLLOW_TAIL_EVENTS)
    this.historyController = new HistoryController(ctx)
    this.stateController = new StateController(ctx, this.historyController)
    this.fileApplications = internals.fileApplications ?? nativeFileApplications
    this.openFileApplication = internals.openFileApplication ?? openNativeFileApplication
    this.openPath = internals.openPath ?? openNativeAssociatedPath
    this.revealPath = internals.revealPath ?? revealNativePath
    this.canOpenPath = internals.canOpenPath
      ?? (() => config.nativeOpen ?? (internals.openPath !== undefined || canOpenNativePath()))
    this.wireLogRoot = internals.wireLogRoot
    ctx.plugin(SessionFileReferences)
    ctx.plugin(SessionMediaReferences)
    ctx.plugin(SessionProjectionBackfill, {
      delayMs: config.bootMaintenanceDelayMs ?? 30_000,
      budgetMs: config.bootMaintenanceBudgetMs ?? 15_000,
      batchSize: config.bootMaintenanceBatchSize ?? 8,
      pauseMs: config.bootMaintenancePauseMs ?? 45_000,
      maxBytes: config.bootMaintenanceMaxLogBytes ?? 512 * 1024,
    })
    ctx.plugin(SessionSkillCatalog)
    // An archived Session, or a subagent descendant of one, runs no model step
    // until it is restored; what it still runs is stopped by the owners that
    // answer the Workspace registry's archive-admission events.
    ctx.plugin(ArchivedSessionGate)

    ctx.on('session/created', (session) => {
      ctx.emit('api-session/added', this.listState.summaryFor(session))
    })
    ctx.on('session/disposed', (session) => {
      ctx.emit('api-session/removed', session.id)
    })
    const publishAgentAvailability = ({ agent }: { agent: Agent }): undefined => {
      if (ctx.sessions.get(agent.id) === agent.session) {
        ctx.emit('api-session/added', this.listState.summaryFor(agent.session))
      }
    }
    ctx.on('agent/created', publishAgentAvailability)
    ctx.on('agent/disposed', publishAgentAvailability)
    ctx.on('agent/status', ({ agent, status }) => {
      ctx.emit('api-session/status', agent.id, status === 'running')
    })
    ctx.on('agent/error', ({ agent, error }) => {
      ctx.emit('api-session/error', agent.id, errorChain(error))
    })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/end') {
        const outcome = event.data.reason.kind === 'error'
          ? 'failed' as const
          : event.data.reason.kind === 'aborted' ? 'stopped' as const : 'completed' as const
        if (event.data.reason.kind !== 'interrupted' && event.data.reason.kind !== 'forked') {
          ctx.emit('api-session/turn-end', session.id, event.data.turn, outcome)
        }
      }
      const eventView = event as unknown as { type: string; data: unknown }
      if (eventView.type === 'quota/parked') {
        const data = eventView.data as {
          provider: string
          model: string
          resetAt: number
          source: string
          windowMinutes?: number
          turn: number
          step: number
        }
        ctx.emit('api-session/quota-park', session.id, {
          phase: 'parked',
          provider: data.provider,
          model: data.model,
          resetAt: data.resetAt,
          source: data.source,
          ...typeof data.windowMinutes === 'number' && Number.isFinite(data.windowMinutes) && data.windowMinutes > 0
            ? { windowMinutes: data.windowMinutes }
            : {},
          turn: data.turn,
          step: data.step,
        })
      } else if (eventView.type === 'quota/resumed') {
        const data = eventView.data as {
          provider: string
          model: string
          resetAt: number
          outcome: 'reset' | 'cancelled'
          resumedAt?: number
          turn: number
          step: number
        }
        ctx.emit('api-session/quota-park', session.id, {
          phase: 'resumed',
          provider: data.provider,
          model: data.model,
          resetAt: data.resetAt,
          source: 'quota-park',
          turn: data.turn,
          step: data.step,
          outcome: data.outcome,
          ...typeof data.resumedAt === 'number' && Number.isFinite(data.resumedAt) ? { resumedAt: data.resumedAt } : {},
        })
      }
      const structural = event as unknown as { type: string; data: unknown }
      if (structural.type === 'compaction/telemetry') {
        const data = (structural.data ?? {}) as Record<string, unknown>
        if (data['phase'] !== 'end') return
        const failure = typeof data['keeperFailure'] === 'object' && data['keeperFailure'] !== null
          ? data['keeperFailure'] as { provider?: unknown; model?: unknown; reason?: unknown }
          : undefined
        const text = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined
        const count = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined
        const answered = text(data['answeredProvider'])
        const requested = text(data['requestedProvider'])
        const keeperStatus = text(data['keeperStatus'])
        const derivedStatus = keeperStatus === 'finished' || keeperStatus === 'failed'
          || keeperStatus === 'timed-out' || keeperStatus === 'late-upgrade'
          ? keeperStatus
          : answered !== undefined ? 'finished' : requested !== undefined ? 'failed' : undefined
        if (derivedStatus !== undefined) {
          const route = typeof data['keeperRoute'] === 'object' && data['keeperRoute'] !== null
            ? data['keeperRoute'] as { provider?: unknown; model?: unknown }
            : undefined
          const succeeded = derivedStatus === 'finished' || derivedStatus === 'late-upgrade'
          const provider = succeeded
            ? answered ?? text(data['keeperProvider'])
            : text(failure?.provider) ?? requested ?? text(route?.provider)
          const model = succeeded
            ? text(data['answeredModel']) ?? text(data['requestedModel'])
            : text(failure?.model) ?? text(data['requestedModel']) ?? text(route?.model)
          const tokensBefore = count(data['totalTokensBefore'])
          const tokensAfter = count(data['projectedTokensAfter']) ?? count(data['totalTokensAfter'])
          const reason = text(failure?.reason)
            ?? (derivedStatus === 'failed' ? 'summarizer failed' : undefined)
            ?? (derivedStatus === 'timed-out' ? 'Keeper did not finish in time' : undefined)
          const tier = text(data['foldTier'])
          const compactionId = text(data['compactionId']) ?? 'fold'
          ctx.emit('api-session/context-fold', session.id, {
            compactionId,
            status: derivedStatus,
            ...(tier === 'Keeper' || tier === 'deterministic' || tier === 'mixed' ? { tier } : {}),
            ...(provider === undefined ? {} : { provider }),
            ...(model === undefined ? {} : { model }),
            ...(tokensBefore === undefined ? {} : { tokensBefore }),
            ...(tokensAfter === undefined ? {} : { tokensAfter }),
            ...(reason === undefined ? {} : { reason }),
          })
        }
      }
      if (event.type === 'request/header') {
        const agent = ctx.agents.get(session.id)
        if (agent?.session === session) this.agents.consumeSelection(
          agent,
          event.data.header.config.provider,
          event.data.header.config.model,
          event.data.header.config.reasoningEffort,
          chainOfRequestConfig(event.data.header.config),
        )
      }
      if (event.type !== 'user/message' || event.data.source.kind !== 'user') return
      ctx.emit('api-session/activity', session.id, event.time)
      // A peer prompt changes the row's attribution badge, which lives in the
      // list summary rather than the activity timestamp. `ApiSessionList`
      // announces it from the projection change feed *after* the fold, so the
      // summary can never be built before `sessionListMetadata` names the peer.
    })
  }

  /** Register the continuation projection before any prompt can resume a failed generation. */
  protected async [Service.init](): Promise<void> {
    this.ctx.typert.resources.register('session', { resolve: resolveSessionResource })
    this.agents.initialize()
    await this.commands.initialize()
  }

  /**
   * Request background activation through the existing Session Agent controller.
   * @param observation - owned lease disposed by the background task; callers retain their own lease separately.
   */
  private promote(observation: SessionObservation): void {
    const sessionId = observation.header.id
    const task = (async () => {
      using ownedObservation = observation
      const result = await this.agents.resolveObservedAgent(ownedObservation)
      if ('error' in result) this.ctx.emit('api-session/error', sessionId, result.error.message)
    })().catch((error: unknown) => {
      this.ctx.logger.error(`session-controller: background activation for "${sessionId}" failed: ${errorChain(error)}`)
    })
    this.promotions.add(task)
    void task.finally(() => { this.promotions.delete(task) })
  }

  /**
   * Resolve or resume one ordinary Session for another Host API domain.
   * @param sessionId - Session identity whose Agent owns the operation.
   * @returns the live Agent or the stable Session-domain failure.
   */
  resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult> {
    return this.agents.resolveAgent(sessionId)
  }

  /**
   * Inspect one attached or persisted Session without activating its Agent.
   * @param sessionId - durable Session identity.
   * @param signal - optional caller cancellation for persistence reads.
   * @returns the current attached state or persisted header and event prefix.
   */
  inspect(
    sessionId: SessionId,
    signal?: AbortSignal,
  ): Promise<SessionInspection> {
    const attached = this.ctx.sessions.get(sessionId)
    if (attached !== undefined) {
      return Promise.resolve({
        meta: attached.header,
        inheritedEventCount: attached.inheritedEventCount,
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        events: attached.snapshotEvents(),
      })
    }
    return inspectApiSession(this.ctx, sessionId, signal)
  }

  /**
   * Read one newest-first window of visible Session rows without resuming an Agent.
   * @param request - optional continuation cursor and page size.
   * @param signal - cancellation for persistence reads.
   * @returns the page's visible Session summaries plus a cursor when older rows remain.
   */
  @Remote('list')
  async list(request: SessionListRequest, signal: AbortSignal): Promise<SessionListValue> {
    const result = await this.listState.list(request, signal)
    // A global role admits the call, not the rows: drop every Session the
    // caller's Session-scoped role does not admit.
    return {
      ...result,
      items: result.items.filter(item => this.ctx.remoteAccess.allows({ kind: 'session', id: item.sessionId })),
    }
  }

  /**
   * Search visible Session content without resuming an Agent. A non-owner
   * receives only the hits whose Session `allows()` admits; `hasMore`
   * describes the bounded result before that filtering.
   * @param request - literal message-content query.
   * @param signal - cancellation for list and search reads.
   * @returns authorized bounded Session search results.
   */
  @Remote('search')
  async search(request: SessionSearchRequest, signal: AbortSignal): Promise<SessionSearchValue> {
    const result = await this.listState.search(request.query, signal, request.scope)
    return { ...result, items: result.items.filter(item => this.ctx.remoteAccess.allows({ kind: 'session', id: item.sessionId })) }
  }

  /**
   * Create one ordinary Session for a new conversation, reusing the named blank Session while it is reusable.
   * @param request - optional blank Session to reuse, location, and Agent preset.
   * @returns the created or reused Session identity and its preset when configured.
   */
  @Remote('create')
  create(request: SessionCreateRequest): Promise<SessionCreateValue> {
    return this.commands.create(request)
  }

  /**
   * Select one Session-local model after explicitly resuming the Session; save the default in the background.
   * @param request - Session identity and requested model selection.
   * @returns the normalized selection installed for the Session, without waiting for default persistence.
   */
  @Remote('selectModel')
  selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue> {
    return this.commands.selectModel(request)
  }

  /**
   * Select the first available account model after login when no provider API key is configured.
   * @returns after saving the first available model or retaining the existing default.
   */
  @Remote
  async initializeDefaultModel(): Promise<void> {
    const provider = 'deepseek-account'
    if (await hasProviderApiKey(this.ctx)) return
    const catalog = await buildModelCatalog(this.ctx)
    const model = catalog.groups.find(group => group.id === provider)?.models[0]
    if (model === undefined) throw new RemoteError('session/provider-models-unavailable',
      `provider "${provider}" has no available models`, { provider })
    const selection = { provider, model: model.id,
      ...model.reasoning?.defaultEffort === undefined ? {}
        : { reasoningEffort: brandString<ReasoningEffortId>(model.reasoning.defaultEffort) },
    }
    await this.ctx.agentDefaultModel.saveSelection(selection)
  }

  /**
   * Describe every currently routable model for Host-generation selectors.
   * @returns provider-grouped models, the deployment default, and isolated provider failures.
   */
  @Remote('modelCatalog')
  modelCatalog(): Promise<ModelCatalog> {
    return buildModelCatalog(this.ctx)
  }

  /**
   * Report whether this deployment can hand a Session workspace path to a native desktop.
   * @returns true when the matching open operation is available.
   */
  @Remote
  canOpenWorkspacePath(): boolean {
    return this.canOpenPath()
  }

  /**
   * Describe the serving desktop for authenticated file-action routes.
   * @returns Host name, configured availability, and platform-specific file-manager behavior.
   */
  workspaceDesktop(): { name: string; available: boolean; fileManager: 'finder' | 'explorer' | 'directory' | null } {
    const fileManager = nativeFileManager()
    return { name: hostname(), available: fileManager !== null && this.canOpenPath(), fileManager }
  }

  /**
   * Verify one path through the composed filesystem and open it on the Host desktop.
   * @param request - path after best-effort Session workspace resolution.
   * @param signal - caller lifetime; abort terminates the native command.
   * @returns confirmation after the native opener accepts the path.
   * @throws RemoteError when the request is invalid, has no verified Host mapping, is cancelled, or the opener fails.
   */
  @Remote('openWorkspacePath')
  async openWorkspacePath(
    request: SessionOpenWorkspacePathRequest,
    signal: AbortSignal,
  ): Promise<SessionOpenWorkspacePathValue> {
    try {
      const path = await this.verifyDesktopPath(request.path, signal)
      if (request.action === 'reveal') await this.revealPath(path, signal)
      else if (request.application !== undefined) await this.openFileApplication(path, request.application, signal)
      else await this.openPath(path, signal)
      return { opened: true }
    } catch (error: unknown) {
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'path open was aborted', {})
      if (error instanceof RemoteError) throw error
      throw new RemoteError(
        'gateway/internal',
        'path open failed',
        {},
        { cause: error },
      )
    }
  }

  /**
   * Query current file handlers on the serving desktop without activating an Agent.
   * @param request - file path in Host filesystem syntax.
   * @param signal - caller lifetime, propagated to filesystem and desktop queries.
   * @returns OS application names, icons, and default selection; empty when desktop opening is unavailable.
   * @throws RemoteError when the path is invalid, the query is cancelled, or native discovery fails.
   */
  @Remote('workspacePathApplications')
  async workspacePathApplications(
    request: { readonly path: string }, signal: AbortSignal,
  ): Promise<readonly SessionWorkspacePathApplication[]> {
    if (!this.canOpenPath()) return []
    try {
      const path = await this.verifyDesktopPath(request.path, signal)
      return await this.fileApplications(path, signal)
    } catch (error: unknown) {
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'application query was aborted', {})
      if (error instanceof RemoteError) throw error
      throw new RemoteError('gateway/internal', 'file application query failed', {}, { cause: error })
    }
  }

  private async verifyDesktopPath(path: string, signal: AbortSignal): Promise<string> {
    if (path.length === 0) throw new RemoteError('gateway/bad-request', 'A non-empty file path is required', {})
    signal.throwIfAborted()
    const hostPath = resolve(path)
    const { fs } = this.ctx
    const mapped = fs.processPathFromHostPath(hostPath)
    if (mapped === undefined || fs.processPath(await fs.resolve(mapped, { signal })) !== hostPath) {
      throw new RemoteError('gateway/bad-request', 'Path has no verified Host path', {})
    }
    signal.throwIfAborted()
    return hostPath
  }

  /**
   * Rename one Session after explicitly resuming it.
   * @param request - Session identity and proposed title.
   * @returns the accepted title and durable event sequence.
   */
  @Remote('rename')
  rename(request: SessionRenameRequest): Promise<SessionRenameValue> {
    return this.commands.rename(request)
  }

  /**
   * Fork one cold-readable exact event prefix into a new Session. An omitted
   * boundary selects the latest completed-turn prefix; an open cut receives
   * synthetic fork closers.
   * @param request - source Session, optional exact inclusive event boundary, and migration preflight choice.
   * @returns the new Session identity.
   */
  @Remote('fork')
  async fork(request: SessionForkRequest): Promise<SessionForkValue> {
    if (request.allowMigration === false && this.ctx.sessions.get(request.sessionId) === undefined) {
      const stored = await this.ctx.get('sessionPersistence')?.stat(request.sessionId)
      if (stored?.formatStatus === 'migration-required' && this.ctx.sessions.get(request.sessionId) === undefined) {
        throw new RemoteError('session/migration-required', 'Open the source Session to complete migration before forking', {
          sessionId: request.sessionId,
        })
      }
    }
    return this.commands.fork(request)
  }

  /**
   * Revert the conversation from a user message (revert-from-here).
   * @param request - session and the user-message seq anchoring the revert.
   * @returns the reverted query content and count for the input card; content
   *   preserves block order and cites durable attachments, never bytes. An
   *   unusable anchor is rejected with `revert-invalid`.
   */
  @Remote('revert')
  revert(request: SessionRevertRequest): Promise<SessionRevertValue> {
    return this.commands.revert(request)
  }

  /**
   * Restore reverted messages (restoreSeq omitted restores everything).
   * @param request - session and the optional restore boundary.
   * @returns acknowledgement that the restore was accepted.
   */
  @Remote('revertRestore')
  revertRestore(request: SessionRevertRestoreRequest): Promise<SessionRevertRestoreValue> {
    return this.commands.revertRestore(request)
  }

  /**
   * List the Session's durable iteration groups (variant chains).
   * @param request - session, optional group anchor, and listing bounds.
   * @returns bounded groups with capped previews and surface-activity flags.
   */
  @Remote('revertIterations')
  revertIterations(request: SessionRevertIterationsRequest): Promise<SessionRevertIterationsValue> {
    return this.commands.revertIterations(request)
  }

  /**
   * Restore one iteration variant as the active version (overwrite-since-point commit).
   * @param request - session, target variant, and the idempotency request id.
   * @returns acknowledgement that the restore was accepted.
   */
  @Remote('revertIterationRestore')
  revertIterationRestore(request: SessionRevertIterationRestoreRequest): Promise<SessionRevertIterationRestoreValue> {
    return this.commands.revertIterationRestore(request)
  }

  /**
   * Verify one Session log against the durability invariants (marker targets,
   * branch reachability, offload targets, compaction sources, surface and
   * iteration folds).
   * @param request - Session to verify.
   * @returns the findings and the committed prefix length.
   */
  @Remote('verifyLog')
  verifyLog(request: SessionVerifyLogRequest): Promise<SessionVerifyLogValue> {
    return this.commands.verifyLog(request)
  }

  /**
   * Self-heal one Session log: rebuild derived folds and neutralize dangling
   * references in the derived view without rewriting durable events.
   * @param request - Session to repair.
   * @returns the repair receipt and verification of the repaired view.
   */
  @Remote('repairLog')
  repairLog(request: SessionRepairLogRequest): Promise<SessionRepairLogValue> {
    return this.commands.repairLog(request)
  }

  /**
   * Preview one single-line correction inside an active generated context
   * message (compaction or Enpoi keeper checkpoint). Read-only: it validates a
   * detached Session replay, captures the current head, and reveals the
   * before/after derived-context hashes and minimal line diff only to the
   * authenticated operator.
   * @param request - Session, exact block/line hashes, replacement line, and optional expected head.
   * @returns the one-use preview id, plan fingerprint, and detached before/after projections.
   * @throws RemoteError `session/context-repair-invalid` for an ineligible target,
   *   `session/context-repair-stale` when an expected head does not match.
   */
  @Remote('contextRepairPreview')
  contextRepairPreview(request: SessionContextRepairPreviewRequest): Promise<SessionContextRepairPreviewValue> {
    return this.commands.contextRepairPreview(request)
  }

  /**
   * Apply one prepared context-repair preview under `Agent.runMaintenance` on
   * an idle live root Session. The API returns an `applied` receipt only after
   * the append and its durability barrier succeed; a committed append whose
   * barrier or final receipt write fails is reported as a guarded `partial`
   * with the prepared receipt path for explicit operator rollback.
   * @param request - Session, one-use preview id, and stored plan fingerprint.
   * @returns the applied or partial receipt and the derived context after the append.
   * @throws RemoteError for invalid, stale, busy, unsupported-persistence, backup, or failed applies.
   */
  @Remote('contextRepairApply')
  contextRepairApply(request: SessionContextRepairApplyRequest): Promise<SessionContextRepairApplyValue> {
    return this.commands.contextRepairApply(request)
  }

  /**
   * Resolve a file revert conflict (bridged to the enpoi-file-revert plugin).
   * @param request - session, conflictId, and the chosen resolution.
   * @returns acknowledgement that the resolution was accepted.
   */
  @Remote('resolveFileConflict')
  resolveFileConflict(request: SessionResolveFileConflictRequest): Promise<SessionResolveFileConflictValue> {
    return this.commands.resolveFileConflict(request)
  }

  /**
   * Permanently delete a session (log, revert history, file history).
   * @param request - session to delete.
   * @returns acknowledgement that the session was deleted.
   */
  @Remote('delete')
  delete(request: SessionDeleteRequest): Promise<SessionDeleteValue> {
    return this.commands.delete(request)
  }

  /**
   * Admit one prompt after explicitly resuming its Session.
   * @param request - Session identity, prompt content, source metadata, and delivery mode.
   * @param signal - caller cancellation before prompt admission begins.
   * @returns acknowledgement that the Agent accepted the prompt.
   */
  @Remote('prompt')
  async prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue> {
    signal.throwIfAborted()
    if (request.content.length > 0 && !hasPromptContent(request.content)) {
      throw new RemoteError('gateway/bad-request', 'prompt content must include non-whitespace text or an attachment', {})
    }
    const clientTimeZone = request.clientTimeZone === undefined
      ? undefined
      : canonicalClientTimeZone(request.clientTimeZone)
    if (request.clientTimeZone !== undefined && clientTimeZone === undefined) {
      throw new RemoteError(
        'session/invalid-time-zone',
        'clientTimeZone must be UTC or a valid IANA Area/Location name',
        { value: request.clientTimeZone },
      )
    }
    // Principal attribution still omits the owner. Authority instead comes directly
    // from the admitted invocation, never from the request's participant label.
    const invocation = this.ctx.invocation
    const principal = principalOf(invocation)
    const authority: MessageAuthority | undefined = request.content.length === 0
      ? undefined
      : invocation === undefined
        ? 'unknown'
        : principalOf(invocation) === undefined ? 'owner' : 'derived'
    const source: MessageSource = {
      kind: request.content.length === 0 ? 'retry' : 'user',
      rpcId: request.requestId,
      ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
      ...(request.participant === undefined ? {} : { participant: request.participant }),
      ...(principal === undefined ? {} : { principal }),
      ...(authority === undefined ? {} : { authority }),
    }
    return this.commands.prompt(request, source)
  }

  /**
   * Read what the model was actually sent for one Session's most recent main
   * request (the LLM seam's per-Session wire capture).
   *
   * The default summary is a digest-and-size view: `system` reports character
   * count and SHA-256, `tools` names, and one `{role, chars}` row per message.
   * `includeBodies: true` additionally returns the SECRET-BEARING bodies — the
   * full system prompt, tool schemas, and message text — so callers must treat
   * the result as sensitive. When the capture exceeded its byte cap, the bodies
   * are unavailable and the response keeps `bodiesIncluded: false` with
   * `bodiesOmitted: 'size-cap'`.
   * @param request - Session identity and whether secret-bearing bodies are requested.
   * @param signal - caller cancellation for the capture read.
   * @returns the captured request summary, or the bodies too when requested.
   * @throws RemoteError `gateway/bad-request` for an unaddressable Session id, `session/not-found` when no capture exists.
   */
  @Remote('requestSnapshot')
  requestSnapshot(
    request: SessionRequestSnapshotRequest,
    signal: AbortSignal,
  ): Promise<SessionRequestSnapshotValue> {
    return readSessionRequestSnapshot(request, signal, this.wireLogRoot)
  }

  /**
   * Read the aggregate execution latch of one attached Session: the
   * `running | waiting_approval | waiting_subagents | idle` state, live
   * descendants (quiet children included), pending approvals and questions,
   * the last turn terminal, the last attributed participant action, and the
   * current model selection (doc 69 §8 correction 3; doc 70 §4). Read-only:
   * the count comes from the live Agent registry and subagent lifecycle
   * events, never from crawling the parent log.
   * @param request - attached Session identity.
   * @returns the host-published latch value.
   * @throws RemoteError `session/not-found` when no live Session owns the id.
   */
  @Remote('executionState')
  executionState(request: SessionExecutionStateRequest): SessionExecutionStateValue {
    return this.execution.executionState(request.sessionId)
  }

  /**
   * Read the one-call Session digest for a debugging consumer: the execution
   * latch, current model, last attributed action, recent tool calls, the
   * injection index, the subagent tree, and pending interactions (doc 69
   * §9.1). Every preview is bounded and no credentials or captured request
   * bodies are included.
   * @param request - attached Session identity and the recent-tool-call budget.
   * @returns the bounded digest value.
   * @throws RemoteError `session/not-found` when no live Session owns the id.
   */
  @Remote('digest')
  digest(request: SessionDigestRequest): Promise<SessionDigestValue> {
    return this.execution.digest(request)
  }

  /**
   * Read one Session's cumulative provider token usage and report whether a
   * currency cost can be projected. The Host's public surfaces expose no model
   * price (pricing is adapter-owned catalogue metadata and recorded provider
   * usage carries no billed amount), so the cost member is always an explicit
   * `no-pricing-source` result; callers must not substitute a guessed figure.
   * @param request - Session identity to summarize.
   * @returns provider token buckets when the Session is addressable, plus the explicit cost availability.
   * @throws RemoteError `session/not-found` when neither a live nor a stored Session owns the id.
   */
  @Remote('usage')
  async usage(request: SessionUsageRequest): Promise<SessionUsageValue> {
    const live = this.ctx.sessions.get(request.sessionId)
    let usage: SessionUsageTokens | undefined
    if (live !== undefined) {
      try {
        // The token-meter unit is optional and not part of this face's projection
        // vocabulary; read its wire value structurally.
        const values = this.ctx.sessionProjections.snapshot(live).values as Record<string, unknown>
        usage = tokenUsageTokensOf(values['tokenUsage'])
      } catch {
        // The token-meter projection is optional; an absent unit leaves usage unknown.
      }
    } else {
      let observed: SessionObservation | undefined
      try {
        observed = await this.ctx.sessionQuery.observeSession(request.sessionId, { projectionMode: 'all' })
        usage = tokenUsageTokensOf((observed.projections?.values as Record<string, unknown> | undefined)?.['tokenUsage'])
      } catch (error) {
        if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
          throw new RemoteError('session/not-found', `session "${request.sessionId}" not found`, {
            sessionId: request.sessionId,
          })
        }
        throw new RemoteError(
          'gateway/internal',
          `session usage unavailable for "${request.sessionId}": ${String(error)}`,
          {},
        )
      } finally {
        observed?.[Symbol.dispose]()
      }
    }
    return {
      sessionId: request.sessionId,
      ...(usage === undefined ? {} : { usage }),
      cost: {
        available: false,
        reason: 'no-pricing-source',
        detail: 'the Host exposes token usage but no model price or billed cost to Remote callers',
      },
    }
  }

  /**
   * Read one image proven reachable from the addressed Session log.
   * @param request - Session and attachment identities used for authorization.
   * @returns the durable attachment reference and base64-encoded bytes.
   */
  @Remote('attachment')
  attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue> {
    return this.commands.attachment(request)
  }

  /**
   * Mutate one still-pending queue occurrence, resuming a cold Agent first.
   * @param request - Session, queue item, and requested mutation.
   * @returns acknowledgement that the queue mutation was applied.
   */
  @Remote('updateQueue')
  updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue> {
    return this.commands.updateQueue(request)
  }

  /**
   * Cancel one active Agent turn without dropping its pending inbox.
   * @param request - Session whose active Agent turn is cancelled.
   * @returns acknowledgement that cancellation was requested.
   */
  @Remote('cancel')
  cancel(request: SessionCancelRequest): SessionCancelValue {
    return this.commands.cancel(request)
  }

  /**
   * Read one cold-safe, message-aligned Session history page.
   * @deprecated Use `events`; this entry point remains for existing Web callers.
   * @param request - durable address, optional fixed cut, backward cursor, and page budget.
   * @param signal - cancellation for persistence reads.
   * @returns one chronological page with its inclusive cursor; an omitted `throughSeq` selects the observed log end.
   */
  @Remote('page')
  page(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    return this.history.page(request, signal)
  }

  /**
   * Read one cold-safe, message-aligned Session history page.
   * @param request - durable address, optional fixed cut, backward cursor, and page budget.
   * @param signal - cancellation for persistence reads.
   * @returns one chronological page with its inclusive cursor.
   */
  @Remote
  events(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    return this.history.page(request, signal)
  }

  /**
   * Subscribe to Session events without reading a snapshot.
   * @param request - Session address.
   * @param signal - subscription cancellation.
   * @returns readiness and subsequent events, without a snapshot.
   */
  @Remote({ mode: 'stream' })
  observeEvent(request: SessionObserveEventRequest, signal: AbortSignal): AsyncIterable<SessionEventFrame> {
    return this.historyController.observeEvent(request, signal)
  }

  /**
   * Subscribe to Session projection changes.
   * @param request - target Session.
   * @param signal - subscription cancellation.
   * @returns readiness followed by one projection change frame per committed event.
   */
  @Remote({ mode: 'stream' })
  observeProjections(request: SessionProjectionsRequest, signal: AbortSignal): AsyncIterable<SessionProjectionFrame> {
    return this.historyController.observeProjections(request, signal)
  }

  /**
   * Read passive Session state.
   * @param request - target Session.
   * @param signal - read cancellation.
   * @returns current passive state.
   */
  @Remote
  state(request: SessionStateRequest, signal: AbortSignal): Promise<SessionState> {
    return this.stateController.state(request, signal)
  }

  /**
   * Subscribe to complete Session state replacements.
   * @param request - target Session.
   * @param signal - subscription cancellation.
   * @returns complete passive state replacements.
   */
  @Remote({ mode: 'stream' })
  observeState(request: SessionStateRequest, signal: AbortSignal): AsyncIterable<SessionState> {
    return this.stateController.observeState(request, signal)
  }

  /**
   * Wait for Session quiescence or pending input with bounded assistant output.
   * @param request - Session, wait bounds and output window.
   * @param signal - caller cancellation.
   * @returns stopping state and bounded assistant output.
   */
  @Remote
  wait(request: SessionWaitRequest, signal: AbortSignal): Promise<SessionWaitValue> {
    return this.stateController.wait(request, signal)
  }

  /**
   * Follow one Session log from its opening or resume cursor.
   * @param request - durable address and last committed sequence already held by the caller.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns a complete opening snapshot followed by gap-free durable event
   *   frames and optional cursorless assistant-stream frames.
   */
  @Remote({ mode: 'stream' })
  follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame> {
    return this.history.follow(request, signal)
  }

  /**
   * Read exact projections, returning cached hints only when migration is required.
   * @param request - Session whose current values are required.
   * @param signal - cancellation for the Session read.
   * @returns a sequenced baseline, cached hints when migration is deferred, or null when absent.
   */
  @Remote('projections')
  projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue> {
    return this.historyController.projections(request, signal)
  }

  /**
   * Stream a complete live-control baseline followed by replacement frames.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns one complete baseline followed by live replacement frames.
   */
  @Remote({ mode: 'stream' })
  async *control(signal: AbortSignal): AsyncIterable<SessionControlFrame> {
    for await (const frame of this.controlState.control(signal)) {
      switch (frame.type) {
        case 'baseline': {
          const projections = Object.fromEntries(Object.entries(frame.value.projections)
            .filter(([sessionId]) => this.ctx.remoteAccess.allows({ kind: 'session', id: sessionId as SessionId })))
          yield { type: 'baseline', value: { ...frame.value, projections } }
          break
        }
        case 'projection':
          if (this.ctx.remoteAccess.allows({ kind: 'session', id: frame.sessionId })) yield frame
          break
        /* v8 ignore next -- closed control-frame union. */
        default:
          assertNever(frame)
      }
    }
  }
}

/**
 * Narrow the token-meter `tokenUsage` wire value to the four disjoint buckets.
 * @param value - projection value read defensively from the optional unit.
 * @returns detached buckets, or undefined when the unit is absent or malformed.
 */
function tokenUsageTokensOf(value: unknown): SessionUsageTokens | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const numbers = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
  if (!numbers.every(key => typeof record[key] === 'number' && Number.isFinite(record[key]))) return undefined
  return {
    uncachedInputTokens: record['uncachedInputTokens'] as number,
    outputTokens: record['outputTokens'] as number,
    cacheReadTokens: record['cacheReadTokens'] as number,
    cacheWriteTokens: record['cacheWriteTokens'] as number,
  }
}

export default SessionController
