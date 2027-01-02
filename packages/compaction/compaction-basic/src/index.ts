/**
 * Basic replay-aware compaction backend.
 *
 * @module @deepseek-ai/dsh-compaction-basic
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { CompactionEngine, ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import type { CompactionResult, CompactionTelemetryTrigger, CompactionTrigger } from '@deepseek-ai/dsh-compaction'
import type { EpochHeader, Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  contextLimitFacts,
  effectiveWindowOf,
  HarnessError,
  isRequestSizeFailure,
  LlmError,
} from '@deepseek-ai/dsh-llm'
import type { LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
// Type-only: makes the optional sibling services available to `ctx.get()`.
import type {} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type {} from '@deepseek-ai/dsh-tools'
import { answeredRouteProjectionDefinition } from './answered-route.ts'
import { ContextScopeRegistry } from './context-scopes.ts'
export { ContextScopeRegistry } from './context-scopes.ts'
export type { ContextEngineScope, ContextScopeSession } from './context-scopes.ts'
import type { AnsweredRoute } from './answered-route.ts'
import {
  applySettingsOverrides,
  resolveCompactSpec,
  resolveConfig,
  resolveTargetPolicy,
  TargetPressureConfigError,
} from './config.ts'
import {
  assertNoActiveCompaction,
  compactSurfaceRegion,
  isSummaryNotSmallerError,
  selectCompactableRange,
} from './region.ts'
import type { PinLeadingOptions, RecallFraming } from './region.ts'
import { readCompactionMode, readCompactionSettings, resolveCompactionSeat } from './settings.ts'
import { appendCompactionTelemetry, classifyPolicySource } from './telemetry.ts'
import {
  applyContextV2,
  contextV2Enabled,
  readContextSettings,
  resolveV2Budget,
} from './context-v2.ts'
import { ContextV2Fold } from './context-v2-fold.ts'
import type { ResolvedBudget } from '@deepseek-ai/dsh-context-engine'
import {
  resolveSummarizationTarget,
  SUMMARIZER_NO_REGION_CONTENT_CODE,
  SUMMARIZER_PRIVATE_REASONING_CODE,
  summarizationFailureCause,
  summarizeWithLlm,
} from './summarizer.ts'
import type { SummarizationInput, SummarizationFraming, SummaryConfig, SummaryResult, SummaryRoute } from './summarizer.ts'
import type {
  BasicCompactionConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
} from './types.ts'

export type {
  BasicCompactionConfig,
  CompactionPolicyConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedRetention,
  ResolvedSummarizerResilience,
  ResolvedTargetPolicy,
} from './types.ts'

/** Ops for continuing deterministic hard recovery after a held fold. */
export interface HardRecoveryOps {
  measure: () => number
  discard: () => void
  applyDeterministic: () => boolean
  hard: number
  maxRounds?: number
  onProgress?: (before: number, after: number) => void
}

/**
 * Continue with fresh deterministic folds while the surface is at/above hard
 * and each applied fold still makes progress (W137 review point 5).
 * @returns the final measured working-set tokens.
 */
export function runHardRecoveryLoop(ops: HardRecoveryOps): number {
  let current = ops.measure()
  const maxRounds = Math.max(1, Math.floor(ops.maxRounds ?? 8))
  for (let round = 0; current >= ops.hard && round < maxRounds; round += 1) {
    const before = current
    ops.discard()
    if (!ops.applyDeterministic()) break
    current = ops.measure()
    ops.onProgress?.(before, current)
    if (current >= before) break
  }
  return current
}

/**
 * Failure code recorded on the mechanical checkpoint when a summariser route's
 * circuit is open. It names the state rather than a provider refusal, so a
 * post-hoc reader can tell "we stopped paying" from "the provider said no".
 */
export const SUMMARIZER_CIRCUIT_OPEN_CODE = 'SUMMARIZER_CIRCUIT_OPEN'

/** Re-exported framing failure codes; see the summariser for their exact conditions. */
export { SUMMARIZER_NO_REGION_CONTENT_CODE, SUMMARIZER_PRIVATE_REASONING_CODE }

/**
 * Whether one thrown summarisation failure is a framing decision rather than a
 * route fault: a request with no region content or with private reasoning in
 * its replay would fail the same way on the next identical compaction, so
 * counting it toward escalation or the circuit would only mask the real reason
 * on later checkpoints.
 * @param error - value thrown by the summariser call.
 * @returns true when the request carried no shadowed-span content or still
 *   carried private reasoning.
 */
function isFramingFailure(error: unknown): boolean {
  return error instanceof LlmError
    && (error.code === SUMMARIZER_NO_REGION_CONTENT_CODE
      || error.code === SUMMARIZER_PRIVATE_REASONING_CODE)
}

/** Consecutive failures counted against one summariser route in one session. */
interface SummarizerRouteState {
  /** Paid attempts that failed since the last success or reset. */
  failures: number
  /** Whether the route is circuit-open and must not be called. */
  open: boolean
  /** The most recent recorded failure class, for the durable circuit notice. */
  lastCode: string
  /** Epoch milliseconds when the circuit last opened, for the half-open probe. */
  openedAt?: number
}

/** How long an open summariser circuit refuses calls before one half-open probe. */
const SUMMARIZER_CIRCUIT_COOLDOWN_MS = 5 * 60 * 1000

/**
 * Share of a route's window the surface must regain after a compaction that
 * could not reach the pressure threshold before another automatic compaction is
 * attempted. Without it a threshold the retained tail alone exceeds would fire
 * again on every step even though measure/select reproduces the same proof.
 */
const PRESSURE_COOLDOWN_GROWTH_RATIO = 0.05

/**
 * Whether one route's circuit still refuses calls. An open circuit older than
 * the cooldown admits one probe so a route that recovered is not condemned for
 * the whole session.
 * @param state - the route's consecutive-failure state.
 * @param now - epoch milliseconds used for the cooldown comparison.
 * @returns true when the route must not be called now.
 */
function summarizerCircuitRefuses(state: SummarizerRouteState, now = Date.now()): boolean {
  if (!state.open) return false
  return state.openedAt === undefined || now - state.openedAt <= SUMMARIZER_CIRCUIT_COOLDOWN_MS
}

/**
 * One pressure selection already proven unable to bring the surface below the
 * threshold by removing it entirely. The recorded target, policy budgets, range
 * identity, and relief estimate make the suppression apply only while the cheap
 * measure/select pass reproduces the same proof; any progress, new range,
 * policy change, or below-threshold measurement stops matching.
 */
interface NonReliefSelectionState {
  readonly targetKey: string
  readonly thresholdTokens: number
  readonly retainTokens: number
  readonly start: SessionSeq
  readonly end: SessionSeq
  readonly rangeTokens: number
  readonly projectedTokens: number
}

/**
 * The measured surface after a compaction that did not reach its threshold.
 * Automatic pressure stays suppressed until the same route has grown by the
 * recorded margin, so a context that cannot shrink below the threshold does not
 * re-summarize on every step. A different target, threshold, or a shrunken
 * surface clears it.
 */
interface PressureCooldownState {
  readonly targetKey: string
  readonly thresholdTokens: number
  readonly releaseAtTokens: number
}

/** Stable map key for one resolved summariser route. */
function routeKey(route: { readonly provider: string; readonly model: string }): string {
  return `${route.provider}/${route.model}`
}

/** Whether the fresh cheap selection reproduces one recorded non-relief proof. */
function sameNonReliefSelection(
  prior: NonReliefSelectionState | undefined,
  current: NonReliefSelectionState,
): boolean {
  return prior !== undefined
    && prior.targetKey === current.targetKey
    && prior.thresholdTokens === current.thresholdTokens
    && prior.retainTokens === current.retainTokens
    && prior.start === current.start
    && prior.end === current.end
    && prior.rangeTokens === current.rangeTokens
    && prior.projectedTokens === current.projectedTokens
}

/** The synthetic failure that keeps a circuit-open route from being paid again. */
function circuitOpenError(key: string, state: SummarizerRouteState): HarnessError {
  return new HarnessError(
    `summariser route ${key} is circuit-open after ${state.failures} consecutive `
    + `failures (${state.lastCode}); no summary call is paid on it until the route, `
    + 'the session configuration, or /compact resets it, or its cooldown admits a probe',
    SUMMARIZER_CIRCUIT_OPEN_CODE,
  )
}

/** Detach a route that names both provider and model; any other value is no route. */
function completeRoute(route: { provider?: string; model?: string } | undefined): SummaryRoute | undefined {
  if (route?.provider === undefined || route.provider.length === 0
    || route.model === undefined || route.model.length === 0) return undefined
  return { provider: route.provider, model: route.model }
}

/** Resolve the exact provider/model durably routed for the latest request. */
function routedTarget(session: Session): SummaryRoute | undefined {
  return completeRoute(session.requestHeader()?.config)
}

/**
 * Output tokens the routed request reserves, which the provider charges to the
 * same window as the prompt. The effective envelope's own cap wins; otherwise
 * the adapter's per-request default, which the adapter materializes when that
 * envelope omits one. The model's declared `maxOutputTokens` is a capability,
 * not a requested budget, so it reserves nothing here; the separate
 * `headroomTokens` covers the output the request may still generate.
 * @param agent - agent whose latest durable request envelope supplies the cap.
 * @param info - resolved model capacity for the routed target.
 * @returns the output tokens one request reserves in the same window.
 */
function reservedCompletionTokens(header: EpochHeader, defaultMaxTokens: number | undefined): number {
  return header.config.maxTokens ?? defaultMaxTokens ?? 0
}

/**
 * Prompt-side token budget one resolved route actually declared. A missing
 * context is unknown capacity; a declared input-only cap binds before the
 * combined window and stays usable even when the combined window is a route
 * default. Never treats a default-source value as a hard limit on its own.
 * @param info - resolved model capacity for the routed target.
 * @returns the declared prompt budget, or `undefined` when no source stated one.
 */
function declaredPromptBudget(info: LlmResolvedModelInfo): number | undefined {
  const context = info.context
  if (context === undefined) return undefined
  const input = context.maxInputTokens !== undefined && context.maxInputTokensSource !== 'default'
    ? context.maxInputTokens
    : undefined
  if (context.source === 'default') return input
  return input === undefined ? context.contextWindow : Math.min(context.contextWindow, input)
}

/**
 * Output capacity one summary route declares, when it is a real cap rather than
 * the adapter's execution fallback. `default` names a route default that stands
 * in when no source sized the model, so it is never used to shrink a request.
 * @param info - resolved capacity for the summary route.
 * @returns the declared positive output cap, or `undefined` when untrusted.
 */
function declaredSummaryOutputTokens(
  info: Pick<LlmResolvedModelInfo, 'maxOutputTokens' | 'maxOutputTokensSource'>,
): number | undefined {
  const capacity = info.maxOutputTokens
  if (capacity === undefined || !Number.isSafeInteger(capacity) || capacity <= 0) {
    return undefined
  }
  return info.maxOutputTokensSource === 'default' ? undefined : capacity
}

/** One priced surface node from the conversation meter. */
interface PricedSurfaceNode {
  readonly seq: SessionSeq
  readonly tokens: number
}

/** Sum the priced cost of the inclusive positional range the selection returned. */
function pricedRangeTokens(
  nodes: readonly PricedSurfaceNode[],
  start: SessionSeq,
  end: SessionSeq,
): number {
  let total = 0
  for (const node of nodes) {
    if (node.seq >= start && node.seq <= end) total += node.tokens
  }
  return total
}

/**
 * Whether every node in the range is a compaction-produced replacement (a
 * framed checkpoint). Re-summarising these compounds loss, so such a range is
 * never worth a summary pass on its own.
 */
function isCheckpointOnlyRange(
  session: Session,
  nodes: readonly PricedSurfaceNode[],
  start: SessionSeq,
  end: SessionSeq,
): boolean {
  let sawNode = false
  for (const node of nodes) {
    if (node.seq < start || node.seq > end) continue
    sawNode = true
    if (!isCompactionCheckpointNode(session, node.seq)) return false
  }
  return sawNode
}

/** Whether one surface node is a `user/message` replacement authored by a compaction summary. */
function isCompactionCheckpointNode(session: Session, seq: SessionSeq): boolean {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  const event = session.eventAt(seq)
  if (event?.type !== 'user/message') return false
  const op = event.surfaceOp
  // `SurfaceOp` also has the plain-string form; the object guard is required at
  // runtime even where the static type has already narrowed.
  // oxlint-disable-next-line typescript/no-unnecessary-condition
  if (typeof op !== 'object' || op === null || op.op !== 'replace') return false
  return (event.sourceEventSeqs ?? []).some((source) => {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    return session.eventAt(source)?.type === 'compaction/summary'
  })
}

/**
 * Resolve the route that summarizes the conversation and selects its policy
 * override. The route that last answered already accepted this history; the
 * latest header may name a route whose only request overflowed.
 * @param agent - supplies the latest header and the live fallback options.
 * @param answered - route recorded on the latest assistant message; `null` before the first one.
 * @returns the first complete route among `answered`, the latest header, and the agent options.
 */
function conversationTarget(agent: Agent, answered: AnsweredRoute): SummaryRoute | undefined {
  return completeRoute(answered ?? undefined) ?? routedTarget(agent.session) ?? completeRoute(agent.options)
}

/**
 * Model group the conversation itself rode, when one is still known. A
 * summariser that inherits the conversation route must inherit the group too:
 * otherwise a shared-pool rate limit on that one model fails the summary while
 * the group could have answered. The latest request header wins; a delegated
 * child that never logged one still carries its creation options.
 * @param agent - supplies the latest request header and live AgentOptions.
 * @returns the group id, or undefined when the conversation never carried one.
 */
function conversationChain(agent: Agent): string | undefined {
  const header = agent.session.requestHeader()?.config as { chain?: unknown } | undefined
  if (typeof header?.chain === 'string' && header.chain.length > 0) return header.chain
  const options = agent.options as { chain?: unknown }
  return typeof options.chain === 'string' && options.chain.length > 0 ? options.chain : undefined
}

const thresholdRatioSchema = z.number()
const headroomTokensSchema = z.number().step(1).min(0)
const retainRatioSchema = z.number()
const retainTokensSchema = z.number().step(1).min(0)
const summarizationProviderSchema = z.string()
const summarizationModelSchema = z.string()
const maxTokensSchema = z.number().step(1).min(1)
const compactionRetriesSchema = z.number().step(1).min(0)
const maxOverflowRetriesSchema = z.number().step(1).min(0)
const summarizerUnknownWindowTokensSchema = z.number().step(1).min(1)
const summarizerFrameRetriesSchema = z.number().step(1).min(0)
const summarizerFrameShrinkRatioSchema = z.number()
const summarizerEscalationFailuresSchema = z.number().step(1).min(1)
const summarizerCircuitFailuresSchema = z.number().step(1).min(1)
const mechanicalFallbackFreeShareSchema = z.number()

const modelPolicy: z<ModelCompactPolicyConfig> = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  thresholdRatio: thresholdRatioSchema,
  headroomTokens: headroomTokensSchema,
  retainRatio: retainRatioSchema,
  retainTokens: retainTokensSchema,
  summarizationProvider: summarizationProviderSchema,
  summarizationModel: summarizationModelSchema,
  maxTokens: maxTokensSchema,
  compactionRetries: compactionRetriesSchema,
  maxOverflowRetries: maxOverflowRetriesSchema,
})

/** One scoped-engine registry per root context, shared by all preset-scoped engines. */
const contextScopeRegistries = new WeakMap<object, ContextScopeRegistry>()

/**
 * Dependency-light compaction backend using `ctx.tokenMeter` for pressure,
 * retention, cited source events, and summary-convergence pricing.
 *
 * `summarize()` is the sole subclass customization hook; the replay and durable
 * mutation strategy stays fixed so every pricing decision uses the singleton
 * token meter.
 */
export class BasicCompactionEngine extends CompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']

  static Config: z<BasicCompactionConfig> = z.object({
    thresholdRatio: thresholdRatioSchema,
    headroomTokens: headroomTokensSchema,
    retainRatio: retainRatioSchema,
    retainTokens: retainTokensSchema,
    summarizationProvider: summarizationProviderSchema,
    summarizationModel: summarizationModelSchema,
    maxTokens: maxTokensSchema,
    compactionRetries: compactionRetriesSchema,
    maxOverflowRetries: maxOverflowRetriesSchema,
    modelPolicies: z.array(modelPolicy),
    auto: z.boolean(),
    recallFooter: z.string(),
    recallFooterTools: z.array(z.string()),
    pinLeadingUserMessages: z.number().step(1).min(0),
    pinLeadingMaxTokens: z.number().step(1).min(1),
    pinScope: z.union(['child', 'all'] as const),
    summarizerUnknownWindowTokens: summarizerUnknownWindowTokensSchema,
    summarizerFrameRetries: summarizerFrameRetriesSchema,
    summarizerFrameShrinkRatio: summarizerFrameShrinkRatioSchema,
    summarizerEscalationFailures: summarizerEscalationFailuresSchema,
    summarizerCircuitFailures: summarizerCircuitFailuresSchema,
    mechanicalFallbackFreeShare: mechanicalFallbackFreeShareSchema,
  })

  /** Resolved and validated compaction configuration. */
  readonly config: ResolvedConfig

  private readonly warnedPressureConfigTargets = new Set<string>()
  private readonly warnedPressureReliefTargets = new Set<string>()
  private readonly warnedPressureReserveTargets = new Set<string>()
  private readonly warnedPressureClampTargets = new Set<string>()
  private readonly warnedPressureSustainedTargets = new Set<string>()
  private readonly overflowRetries = new WeakMap<Agent, number>()
  /** Limit named by the refusal being recovered; it can be below the model's listed window. */
  private readonly statedLimits = new WeakMap<Agent, number>()
  private readonly overflowAgents = new WeakMap<Session, Agent>()
  /** Agent that last ran the v2 pass for a session, for the pass after its turn. */
  private readonly v2Agents = new WeakMap<Session, Agent>()
  /** Latest after-turn pass per session; an older one still waiting stands down. */
  private readonly v2TurnPasses = new WeakMap<Session, symbol>()
  /** Registered at construction; `summarize()` awaits it, so no read precedes readiness. */
  private readonly answeredRoute: Promise<ProjectionHandle<AnsweredRoute>>
  /** Compaction ids whose first post-cut request has not reported cache counters yet. */
  private readonly pendingTelemetryAfter = new WeakMap<Session, { compactionId: CompactionResult['compactionId']; trigger: CompactionTelemetryTrigger }>()
  /** Consecutive summariser failures per session route, and whether its circuit is open. */
  private readonly summarizerRoutes = new WeakMap<Session, Map<string, SummarizerRouteState>>()
  /**
   * The last pressure selection proven unable to relieve on its own. Kept
   * separate from the summariser-route circuit: this state suppresses a paid
   * summary only while measure/select reproduces the same non-relief proof.
   */
  private readonly nonReliefSelections = new WeakMap<Session, NonReliefSelectionState>()
  /** Post-compaction growth gate for a surface that stayed above its threshold. */
  private readonly pressureCooldowns = new WeakMap<Session, PressureCooldownState>()
  /** Live v2 fold controller (Keeper/prepare/apply). */
  readonly v2Fold: ContextV2Fold

  constructor(ctx: Context, config: BasicCompactionConfig = {}) {
    super(ctx)
    this.config = resolveConfig(config)
    this.v2Fold = new ContextV2Fold(ctx)
    this.answeredRoute = this.ctx.sessionProjections.register(answeredRouteProjectionDefinition)
    this._registerTelemetry()
    if (this.config.auto) this._registerAutomaticCompaction()
  }

  /** Fail plugin activation when the answered-route projection cannot register. */
  protected async [Service.init](): Promise<void> {
    // Preset-scoped compositions mount more than one compaction engine. The
    // registry must be one root-owned service: providing it from each preset
    // scope raced and failed a plugin fiber ("contextScopes has been
    // registered"). Provide it once on the root context through the
    // Context.root symbol; every child scope reads the same registry.
    const root = (this.ctx as unknown as { [Context.root]: Context })[Context.root] ?? this.ctx
    let registry = contextScopeRegistries.get(root)
    if (registry === undefined) {
      registry = new ContextScopeRegistry(root)
      contextScopeRegistries.set(root, registry)
      try {
        if (root.get('contextScopes') === undefined) root.provide('contextScopes', registry)
      } catch (error) {
        // Another package may have provided it first; the shared instance is
        // still the one this module created, and a missing visible service is
        // not a reason to fail the whole compaction fiber.
        if (root.get('contextScopes') === undefined) {
          this.ctx.logger.warn(`compaction-basic: contextScopes registration was refused: ${String(error)}`)
        }
      }
    }
    await this.answeredRoute
  }

  /**
   * Fill the lazy cache-after half of compaction telemetry. The end record is
   * written with the transaction; the first completed request after it carries
   * the provider counters the next telemetry record reports under the same id.
   * Both halves are ignorable and best-effort.
   */
  private _registerTelemetry(): void {
    this.ctx.on('session/event', (session, event) => {
      if (event.type === 'compaction/telemetry') {
        if (event.data.phase === 'end') {
          this.pendingTelemetryAfter.set(session, {
            compactionId: event.data.compactionId,
            trigger: event.data.trigger,
          })
        }
        return
      }
      if (event.type !== 'assistant/message' || event.data.usage === undefined) return
      const pending = this.pendingTelemetryAfter.get(session)
      if (pending === undefined) return
      const { cacheReadTokens, cacheWriteTokens } = event.data.usage
      if (cacheReadTokens === undefined && cacheWriteTokens === undefined) {
        this.pendingTelemetryAfter.delete(session)
        return
      }
      this.pendingTelemetryAfter.delete(session)
      // Appending re-enters the session publication boundary if done inline, so
      // the informational tail record is deferred to the next microtask.
      queueMicrotask(() => {
        try {
          appendCompactionTelemetry(session, {
            compactionId: pending.compactionId,
            phase: 'after',
            trigger: pending.trigger,
            ...cacheReadTokens === undefined ? {} : { cacheReadAfter: cacheReadTokens },
            ...cacheWriteTokens === undefined ? {} : { cacheWriteAfter: cacheWriteTokens },
          })
        } catch {
          // The session may have detached before the microtask ran.
        }
      })
    })
  }

  /**
   * Resolve the optional telemetry decision inputs for one trigger. This is
   * deliberately synchronous: telemetry must never add an await before the
   * compaction/start marker or change transaction ordering.
   * @param header - routed request envelope the policy is priced against.
   * @param trigger - telemetry trigger class.
   * @param totalTokensBefore - measured prompt tokens before the cut.
   * @param knownSpec - already-resolved pressure spec, when the caller has it.
   * @returns the telemetry plan for the transaction.
   */
  private telemetryPlan(
    header: EpochHeader | undefined,
    trigger: CompactionTelemetryTrigger,
    totalTokensBefore: number | undefined,
    knownSpec?: ResolvedCompactSpec,
  ): {
    trigger: CompactionTelemetryTrigger
    totalTokensBefore?: number
    contextWindow?: number
    thresholdTokens?: number
    retainTokens?: number
    policySource?: string
  } {
    const settings = readCompactionSettings(this.ctx)
    const config = applySettingsOverrides(this.config, settings)
    const policySource = header === undefined
      ? undefined
      : classifyPolicySource(config, settings, header.config)
    const spec = knownSpec
    return {
      trigger,
      ...totalTokensBefore === undefined ? {} : { totalTokensBefore },
      ...spec === undefined ? {} : {
        contextWindow: spec.contextWindow,
        thresholdTokens: spec.thresholdTokens,
        retainTokens: spec.retainTokens,
      },
      ...policySource === undefined ? {} : { policySource },
    }
  }

  /**
   * Register automatic between-step pressure and model-request overflow
   * recovery. `compactIfNeeded` stays dynamically dispatched so subclass
   * overrides are honored at event time.
   */
  private _registerAutomaticCompaction(): void {
    const { ctx } = this
    const logResult = (result: CompactionResult, trigger: string): void => {
      ctx.logger.info(
        `compaction (${trigger}): shadowed ${result.shadowedSeqs.length} surface nodes `
        + `(seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, `
        + `~${result.shadowedTokenCount} tokens)`,
      )
    }

    ctx.on('agent/pre-step', async (
      { agent, signal, step },
      next,
    ): Promise<PreStepDecision> => {
      if (!signal.aborted) {
        try {
          await this.runContextV2(agent, signal, step)
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`context v2 pass failed: ${message}; continuing the turn`)
        }
        try {
          const result = await this.compactIfNeeded(agent, 'pressure', signal)
          if (result !== null) logResult(result, 'step pressure')
        } catch (error: unknown) {
          if (error instanceof TargetPressureConfigError) {
            if (this.warnedPressureConfigTargets.has(error.targetKey)) return next()
            this.warnedPressureConfigTargets.add(error.targetKey)
          }
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`step compaction failed: ${message}; continuing the turn`)
        }
      }
      return next()
    })

    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.overflowRetries.delete(agent)
    })

    // Prepend wraps routing listeners: await their final selection while the
    // committed header still identifies the model that can summarize the history.
    ctx.on('agent/request', async ({ agent, signal }, next) => {
      const config = await next()
      const previous = agent.session.requestHeader()
      if (signal.aborted || previous === undefined || config.provider === '' || config.model === ''
        || (previous.config.provider === config.provider && previous.config.model === config.model)) return config
      try {
        const header = { ...previous, config }
        if (contextV2Enabled(this.ctx, agent.session)) {
          await this.compactV2ModelSwitch(agent, config, header, signal)
        } else {
          const result = await this.compactPressure(agent, header, signal, true)
          if (result !== null) logResult(result, 'model switch')
        }
      } catch (error: unknown) {
        signal.throwIfAborted()
        if (error instanceof LlmError && error.code === 'MODEL_SWITCH_WINDOW_EXCEEDED') throw error
        const message = error instanceof Error ? error.message : String(error)
        throw new LlmError(
          `Cannot switch to ${config.provider}/${config.model}: context compaction failed: ${message}. `
          + 'The previous request model is preserved; retry or select a model with a larger context window.',
          'MODEL_SWITCH_COMPACTION_FAILED',
          { cause: error },
        )
      }
      return config
    }, { prepend: true })

    // A successful response starts a fresh overflow-recovery sequence even
    // when tool calls continue the same turn into another request.
    ctx.on('session/event', (session, event) => {
      // A resumed session or a revision of the routed configuration re-probes
      // every summariser route once more instead of inheriting a stale breaker.
      if (event.type === 'request/header'
        && (event.data.reason === 'resume' || event.data.reason === 'change')) {
        this.summarizerRoutes.delete(session)
        this.nonReliefSelections.delete(session)
        this.pressureCooldowns.delete(session)
        if (event.data.reason === 'resume' && contextV2Enabled(this.ctx, session)) this.v2Fold.restore(session)
        return
      }
      if (event.type === 'turn/end' && contextV2Enabled(this.ctx, session)) {
        // Appending inside the publication boundary re-enters it, so the fold
        // apply runs on the next microtask, after the turn is fully closed.
        queueMicrotask(() => {
          void this.compactAfterTurn(session).catch((error: unknown) => {
            this.ctx.logger.warn(
              `context v2 pass after the turn failed: ${error instanceof Error ? error.message : String(error)}`,
            )
          })
        })
        return
      }
      if (event.type !== 'assistant/message') return
      const agent = this.overflowAgents.get(session)
      if (agent !== undefined) this.overflowRetries.delete(agent)
    })

    ctx.on('agent/request-error', async (
      { agent, failure, signal },
      next,
    ) => {
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next()
      this.overflowAgents.set(agent.session, agent)
      const target = routedTarget(agent.session)
      if (target === undefined) return next()
      const policy = resolveTargetPolicy(this.effectiveConfig(), target)
      const retries = this.overflowRetries.get(agent) ?? 0
      if (retries >= policy.maxOverflowRetries) return next()

      const generation = agent.session.surface.replaceGeneration
      let result: CompactionResult | null
      try {
        this.statedLimits.delete(agent)
        const stated = contextLimitFacts(failure.message)
        if (stated !== undefined) {
          // The provider can count more tokens than the local meter; convert its
          // limit to meter units, or the history looks as if it already fits.
          const measured = ctx.tokenMeter.measure(agent.session).totalTokens
          const scale = stated.inputTokens === undefined ? 1 : Math.min(1, measured / stated.inputTokens)
          this.statedLimits.set(agent, Math.max(1, Math.floor(stated.limitTokens * scale)))
        }
        result = await this.compactIfNeeded(agent, 'context-overflow', signal)
      } catch (recoveryError: unknown) {
        const message = recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
        // A model-free prune can land before later summary work fails. That
        // durable reduction is sufficient retry proof; do not discard it just
        // because the optional second phase threw. Cancellation still wins.
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while recovery is awaited.
        if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
          ctx.logger.warn(
            `context-overflow compaction failed after durable surface progress: ${message}; `
            + 'retrying from the replacement surface',
          )
          this.overflowRetries.set(agent, retries + 1)
          return { kind: 'retry' }
        }
        ctx.logger.warn(
          // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while recovery is awaited.
          `context-overflow compaction failed: ${message}; ${signal.aborted
            ? 'cancellation prevents retry'
            : 'preserving the original request error'}`,
        )
        return next()
      }
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while compaction is awaited.
      if (signal.aborted
        || agent.session.surface.replaceGeneration <= generation) return next()
      if (result !== null) logResult(result, 'context overflow recovery')
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
    })
  }

  /**
   * Summarize the replayed conversation region through a direct one-shot
   * `ctx.llm.stream()` call whose prefix reuses the conversation's own system
   * prompt, tools, and messages so the provider's KV cache is not invalidated.
   * The `personas.compaction` seat, when assigned, overrides the summariser
   * route (a different model loses the prefix cache and pays the region's full
   * input price); a seat naming a model group carries the group id, so one
   * summary request fails over across the group's members. When the
   * summariser's own context window is smaller than the
   * region, the replay is capped to fit and the durable checkpoint records the
   * un-summarized seqs for recall. An unresolvable window is framed by the
   * conservative `summarizerUnknownWindowTokens` budget instead of the whole
   * region. Consecutive failures on one route escalate to the session's own
   * routed provider/model, then open that route's circuit until the route, the
   * session configuration, or `/compact` resets it. Override this sole hook for
   * a template or remote summarizer.
   * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
   * @param agent - supplies routed-model history, fallback model, and session id.
   * @param signal - optional cancellation forwarded to the adapter.
   * @returns safe text summary blocks and the exact auxiliary call envelope and output.
   */
  protected async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<SummaryResult> {
    const target = conversationTarget(agent, (await this.answeredRoute).stateOf(agent.session))
    const settings = this.effectiveConfig()
    const config: SummaryConfig = target === undefined
      ? settings
      : resolveTargetPolicy(settings, target)
    const seat = resolveCompactionSeat(this.ctx)
    const inheritedChain = conversationChain(agent)
    // No seat: an unconfigured summariser inherits the conversation route, so
    // it inherits that route's group as well (the cleared-persona residual).
    // An explicitly configured pair keeps its own route and no foreign group.
    const preferred: SummaryConfig = seat === undefined
      ? config.summarizationProvider.length === 0 && inheritedChain !== undefined
        ? { ...config, summarizationChain: inheritedChain }
        : config
      : {
        ...config,
        summarizationProvider: seat.provider,
        summarizationModel: seat.model,
        ...seat.chain === undefined ? {} : { summarizationChain: seat.chain },
        ...seat.effort === undefined ? {} : { summarizationEffort: seat.effort },
      }
    const preferredRoute = resolveSummarizationTarget(preferred, agent)
    if (preferredRoute === undefined) {
      // No route at all is a configuration failure, not a route fault: never
      // count it toward a circuit or hide its actionable message.
      return summarizeWithLlm(this.ctx, preferred, input, agent, signal, undefined, target)
    }
    const fallback: SummaryConfig | undefined = target === undefined
      ? undefined
      : {
        summarizationProvider: target.provider,
        summarizationModel: target.model,
        maxTokens: config.maxTokens,
        ...inheritedChain === undefined ? {} : { summarizationChain: inheritedChain },
      }
    const preferredKey = routeKey(preferredRoute)
    const fallbackKey = target === undefined ? undefined : routeKey(target)
    // The observed routes bound the state table: a changed route has no entry,
    // so it starts with a clean counter (the "try once more" after a change).
    this.pruneSummarizerRoutes(agent.session, [
      preferredKey,
      ...fallbackKey === undefined || fallbackKey === preferredKey ? [] : [fallbackKey],
    ])
    const preferredState = this.summarizerRouteState(agent.session, preferredKey)
    // An open circuit past its cooldown probes the preferred route once; a
    // plain failure threshold never replaces that probe with the fallback.
    const preferredRefuses = summarizerCircuitRefuses(preferredState)
    const halfOpenProbe = preferredState.open && !preferredRefuses
    const escalateTo = fallbackKey !== undefined
      && fallbackKey !== preferredKey
      && !halfOpenProbe
      && (preferredRefuses || preferredState.failures >= settings.summarizerEscalationFailures)
      ? fallbackKey
      : undefined
    if (preferredRefuses && escalateTo === undefined) {
      throw circuitOpenError(preferredKey, preferredState)
    }
    const active = escalateTo === undefined ? preferred : fallback
    const activeKey = escalateTo ?? preferredKey
    if (active === undefined) throw circuitOpenError(preferredKey, preferredState)
    const activeState = this.summarizerRouteState(agent.session, activeKey)
    if (summarizerCircuitRefuses(activeState)) throw circuitOpenError(activeKey, activeState)
    try {
      const invocation = await this.summarizerInvocation(
        active,
        agent,
        target,
        settings.summarizerUnknownWindowTokens,
        signal,
      )
      const result = await summarizeWithLlm(
        this.ctx,
        invocation.config,
        input,
        agent,
        signal,
        invocation.framing,
        target,
      )
      activeState.failures = 0
      activeState.open = false
      activeState.lastCode = ''
      delete activeState.openedAt
      return result
    } catch (error: unknown) {
      // Cancellation is not a route fault, and an input that carried no region
      // content is a framing decision that would repeat identically on every
      // route: neither may count toward escalation or the breaker, or the
      // recorded failure would stop explaining why the call was never made.
      // A size-class rejection is the frame ladder's decision, not a route
      // fault: the same route can carry the smaller frame, so it must not
      // escalate the route or trip the breaker.
      if (signal?.aborted !== true && !isFramingFailure(error) && !isRequestSizeFailure(error)) {
        const cause = summarizationFailureCause(error)
        activeState.failures += 1
        activeState.lastCode = cause.code
        if (activeState.failures >= settings.summarizerCircuitFailures) {
          activeState.open = true
          activeState.openedAt = Date.now()
          this.ctx.logger.warn(
            `compaction: summariser route ${activeKey} open after `
            + `${activeState.failures} consecutive failures (${cause.code}); `
            + 'no further summary call is paid on it until the route, the session '
            + 'configuration, or /compact resets it',
          )
        }
      }
      throw error
    }
  }

  /**
   * Resolve one summary route's effective generation cap and usable input
   * budget together, so a route that declares a smaller output capacity keeps
   * the frame headroom that capacity frees. The clip is recomputed for each
   * attempted route, including the escalated session route.
   * @param config - requested summary route and configured generation cap.
   * @param agent - supplies routed-model history, fallback model, and session id.
   * @param conversation - route that last answered, used when no seat names a route.
   * @param unknownWindowTokens - conservative replay budget for an unresolved window.
   * @param signal - optional cancellation forwarded to the adapter.
   * @returns the route's effective config and its replay framing.
   */
  private async summarizerInvocation(
    config: SummaryConfig,
    agent: Agent,
    conversation: SummaryRoute | undefined,
    unknownWindowTokens: number,
    signal?: AbortSignal,
  ): Promise<{ config: SummaryConfig; framing: SummarizationFraming }> {
    // An unresolved window never sends the whole region: the conservative cap
    // is marked so the checkpoint explains the real reason for the clip.
    const conservative: SummarizationFraming = {
      inputBudgetTokens: unknownWindowTokens,
      unknownWindow: true,
    }
    const target = resolveSummarizationTarget(config, agent, conversation)
    if (target === undefined) return { config, framing: conservative }
    try {
      const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
      const declaredOutput = declaredSummaryOutputTokens(info)
      if (info.maxOutputTokens !== undefined && declaredOutput === undefined) {
        this.ctx.logger.debug(
          `compaction: summariser route ${target.provider}/${target.model} reports only `
          + `an untrusted output capacity (${info.maxOutputTokensSource ?? 'unknown'}); `
          + `keeping the configured ${config.maxTokens}-token summary cap`,
        )
      }
      const effective = declaredOutput !== undefined && declaredOutput < config.maxTokens
        ? { ...config, maxTokens: declaredOutput }
        : config
      const promptBudget = declaredPromptBudget(info)
      if (promptBudget === undefined) return { config: effective, framing: conservative }
      // Never reserve more than half the route's prompt budget, and reserve the
      // effective cap actually sent rather than the larger configured one. The
      // cap passed to the adapter must not exceed that reservation, or the
      // request asks for more completion tokens than the window holds.
      const outputReserve = Math.min(effective.maxTokens, Math.floor(promptBudget / 2))
      const clamped = outputReserve < effective.maxTokens
        ? { ...effective, maxTokens: outputReserve }
        : effective
      const inputBudgetTokens = promptBudget - outputReserve
      return {
        config: clamped,
        framing: inputBudgetTokens > 0 ? { inputBudgetTokens } : conservative,
      }
    } catch {
      // No window metadata or a metadata fault: the conservative cap keeps the
      // request bounded; the size-class retry ladder still applies on refusal.
      return { config, framing: conservative }
    }
  }

  /** Drop state for routes no longer observed, so a route change resets its circuit. */
  private pruneSummarizerRoutes(session: Session, keep: readonly string[]): void {
    const routes = this.summarizerRoutes.get(session)
    if (routes === undefined) return
    for (const key of routes.keys()) {
      if (!keep.includes(key)) routes.delete(key)
    }
  }

  /** Consecutive-failure state for one summariser route in one session. */
  private summarizerRouteState(session: Session, key: string): SummarizerRouteState {
    let routes = this.summarizerRoutes.get(session)
    if (routes === undefined) {
      routes = new Map()
      this.summarizerRoutes.set(session, routes)
    }
    let state = routes.get(key)
    if (state === undefined) {
      state = { failures: 0, open: false, lastCode: '' }
      routes.set(key, state)
    }
    return state
  }

  /** Plugin config overlaid with the live `parameters.compaction` settings values. */
  private effectiveConfig(): ResolvedConfig {
    return applySettingsOverrides(this.config, readCompactionSettings(this.ctx))
  }

  /** Leading user messages pinned for this session under the configured scope. */
  private pinLeading(session: Session): PinLeadingOptions {
    const count = this.config.pinScope === 'all'
      || session.header.parentSession !== undefined
      ? this.config.pinLeadingUserMessages
      : 0
    return { count, maxTokens: this.config.pinLeadingMaxTokens }
  }

  /** Whether one named tool resolves in the compacting agent's own scope. */
  private toolVisible(agent: Agent, name: string): boolean {
    // A structural or headless agent without its own scoped context is read
    // through the plugin context, which is the same global view in a real boot.
    const agentContext = (agent.ctx as Context | undefined) ?? this.ctx
    return this.ctx.get('tools')?.get(name, scopeOf(agentContext)) !== undefined
  }

  /**
   * Resolve the recall wording for one compaction. The last omission sentence
   * needs both recall tools; the configured footer needs every tool it names.
   * A composition that lacks them is never told to use a tool it cannot call.
   */
  private recallFraming(agent: Agent): RecallFraming {
    const searchRead = this.toolVisible(agent, 'session_event_search')
      && this.toolVisible(agent, 'session_event_read')
    const footer = this.config.recallFooter.length > 0
      && this.config.recallFooterTools.every(name => this.toolVisible(agent, name))
      ? this.config.recallFooter
      : undefined
    return { searchRead, ...footer === undefined ? {} : { footer } }
  }

  /**
   * Resolve the v2 budget for one routed request envelope. The live token
   * meter already prices the route's window and reserved output; the pure
   * resolver applies the `context.budget` curve and scoped overrides.
   * @param info - resolved capacity of the answering route.
   * @param header - routed request envelope carrying the output reservation.
   * @param statedLimit - limit the provider named when it refused this request.
   * @returns the resolved budget, or `undefined` when the route discloses no capacity.
   */
  private v2Budget(
    info: LlmResolvedModelInfo,
    header: EpochHeader,
    statedLimit?: number,
  ): ResolvedBudget | undefined {
    // W65: one canonical effective window (`min(window, maxInputTokens)`);
    // the output reservation is subtracted by the budget resolver, never
    // added back into the window here.
    const declared = effectiveWindowOf(info).promptTokens
    const promptBudget = statedLimit === undefined ? declared : Math.min(declared ?? statedLimit, statedLimit)
    if (promptBudget === undefined) return undefined
    const reserve = reservedCompletionTokens(header, info.defaultMaxTokens)
    const budget = resolveV2Budget(this.ctx, {
      window: promptBudget,
      // The completion is refitted to a stated limit, so its full size must not
      // eat the whole window here.
      outputReserve: statedLimit === undefined ? reserve : Math.min(reserve, Math.floor(promptBudget / 2)),
      provider: header.config.provider,
      model: header.config.model,
    })
    if (statedLimit === undefined) return budget
    // Owner overrides are sized for the listed window; the stated limit wins.
    const soft = Math.min(budget.soft, budget.hard)
    return { ...budget, soft, target: Math.min(budget.target, soft), tail: Math.min(budget.tail, Math.floor(soft / 2)) }
  }

  /**
   * V2 model switch (D3 §9): a smaller window applies ready/deterministic folds
   * until the surface fits the new soft limit instead of failing with
   * `MODEL_SWITCH_COMPACTION_FAILED`. A switch is refused only when the fixed
   * layers alone exceed the new window.
   */
  async compactV2ModelSwitch(
    agent: Agent,
    config: EpochHeader['config'],
    header: EpochHeader,
    signal: AbortSignal,
  ): Promise<void> {
    const info = await this.ctx.llm.resolveModelInfo(config.provider, config.model, signal)
    signal.throwIfAborted()
    const budget = this.v2Budget(info, header)
    if (budget === undefined) return
    const settings = readContextSettings(this.ctx)
    const meter = this.ctx.tokenMeter
    const before = meter.measure(agent.session).totalTokens
    // The switch target is the new soft limit: compact when the history is
    // above it even though the old route still fits under hard.
    if (before <= budget.soft) return
    this.v2Fold.maybeApply(agent, {
      modelSwitch: true,
      workingSetTokens: before,
      hard: budget.hard,
    })
    let after = meter.measure(agent.session).totalTokens
    if (after <= budget.soft) return
    // The switch is a synchronous user-waiting compaction: run the Keeper and
    // land a real compartment (loop until the new soft limit fits), with the
    // configured overall deadline. The deterministic floor is the fallback.
    // Only a real fold writes a durable compaction bracket (with its real owner
    // turn and summary); transient progress never enters the durable log.
    const move = new AbortController()
    const onAbort = (): void => { move.abort(signal.reason) }
    if (signal.aborted) move.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
    const timeoutMs = Math.max(0, settings.modelSwitch.keeperTimeoutMs)
    const timer = timeoutMs > 0
      ? setTimeout(() => { move.abort(new Error('model switch Keeper deadline exceeded')) }, timeoutMs)
      : undefined
    try {
      const rounds = 8
      for (let round = 0; round < rounds && after > budget.soft; round += 1) {
        if (move.signal.aborted) break
        const prepared = await this.v2Fold.prepare(agent, budget, settings, {
          trigger: 'modelSwitch',
          force: true,
          signal: move.signal,
          awaitKeeper: true,
        })
        if (!prepared) break
        this.v2Fold.maybeApply(agent, {
          modelSwitch: true,
          workingSetTokens: after,
          hard: budget.hard,
        })
        const next = meter.measure(agent.session).totalTokens
        if (next >= after) break
        after = next
      }
      if (after > budget.soft) {
        this.v2Fold.applyDeterministic(agent, budget, settings, 'modelSwitch')
        after = meter.measure(agent.session).totalTokens
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    signal.throwIfAborted()
    if (after > budget.hard) {
      throw new LlmError(
        `Cannot switch to ${config.provider}/${config.model}: system + tools + Keeper block + board = `
        + `${after} tokens exceeds the new soft limit ${budget.soft}; `
        + 'detach tool groups or choose another model.',
        'MODEL_SWITCH_WINDOW_EXCEEDED',
      )
    }
  }

  /**
   * Compact a finished turn that ended at or above `soft`, down to `target`.
   *
   * A held plan lands first, with its Keeper work. Old tool results are then
   * stubbed, and whatever still sits above the target is folded. No request
   * runs in between, so all of it costs one prompt-cache break. A turn that
   * starts meanwhile stops the pass; a prepared plan stays held for its end.
   * @param session - session whose turn just closed.
   */
  private async compactAfterTurn(session: Session): Promise<void> {
    const pass = Symbol('context v2 after turn')
    this.v2TurnPasses.set(session, pass)
    const current = (): boolean => this.v2TurnPasses.get(session) === pass && !this.v2Fold.turnIsOpen(session)
    /** Land the held plan now, or once its Keeper settles. */
    const land = async (): Promise<boolean> => {
      if (this.v2Fold.maybeApply(session)) return true
      await this.v2Fold.whenPrepared(session)
      return current() && this.v2Fold.maybeApply(session)
    }
    let landed = await land()
    const agent = this.v2Agents.get(session)
    // A child is released after its turn; its next turn starts with this pass.
    if (agent === undefined || session.header.parentSession !== undefined || !current()) return
    const header = session.requestHeader()
    if (header === undefined || header.config.provider === '' || header.config.model === '') return
    const info = await this.ctx.llm.resolveModelInfo(header.config.provider, header.config.model)
    const budget = this.v2Budget(info, header)
    if (budget === undefined) return
    // Two rounds: the regular fold, then what a plan made mid-turn left behind.
    for (let round = 0; round < 2; round += 1) {
      if (!current() || !contextV2Enabled(this.ctx, session)) return
      const settings = readContextSettings(this.ctx)
      const effective = this.v2Fold.resolveBudget(session, budget, settings).budget
      const before = this.ctx.tokenMeter.measure(session).totalTokens
      if (before < (landed ? effective.target : effective.soft)) return
      const relief = applyContextV2(this.ctx, session, effective, Date.now(), undefined, { stubsOnly: true, relief: true })
      const toTarget = landed || relief !== undefined
      if (!await this.v2Fold.prepare(agent, budget, settings, { trigger: 'soft', toTarget })) return
      if (!await land()) return
      landed = true
    }
  }

  /**
   * Run the live v2 digest/stub pass when the operator selected it. Everything
   * after the route's window resolves is synchronous, so no request can
   * interleave between the priced plan and its surface replacements.
   * @param agent - agent whose surface is inspected.
   * @param signal - live turn cancellation signal.
   * @param step - proposed step number of the current turn (1 is the safe
   *   between-turns apply moment; later steps are mid-turn).
   */
  private async runContextV2(agent: Agent, signal: AbortSignal, step = 1): Promise<void> {
    if (!contextV2Enabled(this.ctx, agent.session)) return
    this.v2Agents.set(agent.session, agent)
    const header = agent.session.requestHeader()
    if (header === undefined) return
    const target = header.config
    if (target.provider === '' || target.model === '') return
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    signal.throwIfAborted()
    const budget = this.v2Budget(info, header)
    if (budget === undefined) return
    const settings = readContextSettings(this.ctx)
    const session = agent.session
    // Fixed layers (system, tools, L3, board) cannot be folded. Raise the
    // effective limits above them once so folds never chase an unreachable
    // target; the note lands on the same digest record as the pass.
    const effective = this.v2Fold.resolveBudget(session, budget, settings)
    const note = this.v2Fold.noteBudget(session, effective)
    const measured = this.ctx.tokenMeter.measure(session)
    // Step 1 runs after the previous turn closed and before this turn's first
    // request; steps >1 are mid-turn and must not rewrite the cached surface
    // below the hard limit.
    const betweenTurns = step <= 1

    // Hard: mechanical relief is allowed mid-turn to avoid an overflow. Land
    // batched stubs/digests first, then apply a held/upgraded fold only when
    // relief did not already rewrite the surface, and otherwise build a fresh
    // deterministic floor (never apply a stale pre-relief plan).
    if (measured.totalTokens >= effective.budget.hard) {
      const relief = applyContextV2(this.ctx, session, effective.budget, Date.now(), note, { relief: true })
      if (relief !== undefined) {
        this.ctx.logger.info(
          `context v2 hard relief: ${relief.digestedTurns} digested turn(s), ${relief.stubs} stub(s), `
          + `${relief.totalTokensBefore}→${relief.totalTokensAfter} tokens`,
        )
      }
      const reliefChanged = relief !== undefined
        && relief.totalTokensAfter < relief.totalTokensBefore
      // Keep a held plan (and its Keeper work) when relief did not touch its
      // span; discard only when the span changed. A still-valid held plan is
      // applied before any fresh deterministic fallback (W137 review point 1).
      const planKept = reliefChanged ? this.v2Fold.reconcileHeldPlan(session) : true
      const current = this.ctx.tokenMeter.measure(session).totalTokens
      // Relief alone cleared the hard limit while the Keeper is still working:
      // landing the floor now would only be rewritten by its late upgrade.
      if (planKept && current < effective.budget.hard && this.v2Fold.keeperRunning(session)) return
      // Otherwise land a settled plan with this same cache break.
      if (planKept) {
        this.v2Fold.maybeApply(agent, {
          workingSetTokens: Math.max(current, effective.budget.hard),
          hard: effective.budget.hard,
        })
      }
      // A held plan may reclaim less than the pressure gap. Keep folding a
      // fresh deterministic floor while the surface is at/above hard and each
      // round still makes progress (W137 review point 5).
      runHardRecoveryLoop({
        measure: () => this.ctx.tokenMeter.measure(session).totalTokens,
        discard: () => { this.v2Fold.discard(session) },
        applyDeterministic: () => this.v2Fold.applyDeterministic(agent, effective.budget, settings, 'hard'),
        hard: effective.budget.hard,
        onProgress: (before, after) => {
          this.ctx.logger.info(
            'context v2 fold: deterministic compartments applied at the hard limit '
            + `(${String(before)}→${String(after)} tokens)`,
          )
        },
      })
      // The cache is broken already: fold on to the target instead of stopping
      // just under hard. A Keeper still upgrading the applied floor keeps it.
      if (!this.v2Fold.keeperRunning(session)) {
        this.v2Fold.applyDeterministic(agent, effective.budget, settings, 'hard', { toTarget: true })
      }
      return
    }

    // Below soft: ordinary maintenance only at the between-turns apply moment.
    // Rewriting tool results between steps inside a turn breaks the prompt
    // cache for every later step (W137).
    if (measured.totalTokens < effective.budget.soft) {
      if (!betweenTurns) return
      const record = applyContextV2(this.ctx, session, effective.budget, Date.now(), note)
      if (record !== undefined) {
        this.ctx.logger.info(
          `context v2: ${record.digestedTurns} digested turn(s), ${record.stubs} stub(s), `
          + `${record.totalTokensBefore}→${record.totalTokensAfter} tokens `
          + `(soft ${record.soft}, hard ${record.hard}, target ${record.target})`,
        )
      }
      return
    }

    // Soft..hard inside a running turn: PREPARE only. No digest, stub or fold
    // surface write may invalidate the prompt cache mid-turn.
    if (!betweenTurns) {
      await this.v2Fold.prepare(agent, effective.budget, settings, { trigger: 'soft', signal })
      return
    }

    // First step of a turn, nothing sent yet: land a settled plan, then stub,
    // then plan the rest. The request never waits for the Keeper; a plan it is
    // still working on stays held for the end of this turn.
    const landHeld = (): boolean => this.v2Fold.maybeApply(agent, { rootTurnEnded: true })
    const landed = landHeld()
    const relief = applyContextV2(this.ctx, session, effective.budget, Date.now(), note, { stubsOnly: true, relief: true })
    if (relief !== undefined) {
      this.ctx.logger.info(
        `context v2 relief: ${relief.stubs} stub(s), `
        + `${relief.totalTokensBefore}→${relief.totalTokensAfter} tokens`,
      )
    }
    const toTarget = landed || (relief?.stubs ?? 0) > 0
    if (await this.v2Fold.prepare(agent, effective.budget, settings, { trigger: 'soft', signal, toTarget })) landHeld()
  }

  /**
   * Compact for replayed step-boundary pressure or one provider-confirmed context
   * overflow. Both triggers price the latest durable routed request envelope;
   * overflow bypasses the normal threshold and retained-tail policy so it can
   * force one useful balanced reduction.
   * @param agent - agent whose latest durable routed request is measured.
   * @param trigger - normal step-boundary pressure or context-overflow recovery.
   * @param signal - live turn cancellation signal forwarded to summarization.
   * @returns the latest summary compaction result, or `null` when no summary ran.
   */
  override async compactIfNeeded(
    agent: Agent,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    const header = agent.session.requestHeader()
    if (header === undefined || routedTarget(agent.session) === undefined) return null
    switch (trigger) {
      case 'pressure':
        // The v2 fold path runs in the pre-step hook; the legacy summariser
        // bridge is removed under v2 (D4 Phase 3 retire).
        if (contextV2Enabled(this.ctx, agent.session)) return null
        return this.compactPressure(agent, header, signal, false)
      case 'context-overflow': {
        // M6: never an LLM. Land deterministic compartments, then retry once.
        if (contextV2Enabled(this.ctx, agent.session)) {
          const info = await this.ctx.llm.resolveModelInfo(
            header.config.provider,
            header.config.model,
            signal,
          )
          signal.throwIfAborted()
          const budget = this.v2Budget(info, header, this.statedLimits.get(agent))
          if (budget !== undefined) {
            this.v2Fold.applyDeterministic(agent, budget, readContextSettings(this.ctx), 'overflow')
          }
          return null
        }
        // Overflow always qualifies; land the model-free pass, then attempt the
        // one balanced reduction a safe range allows.
        const target = header.config
        const meter = this.ctx.tokenMeter
        // The v2 engine supersedes the tool-result pruner; pruning stays
        // optional so compaction-basic remains independently composable.
        if (!contextV2Enabled(this.ctx, agent.session)) {
          this.ctx.get('toolResultPruner')?.pruneSession(agent.session)
        }
        const measurement = meter.measure(agent.session)
        const telemetry = this.telemetryPlan(
          header,
          'overflow',
          measurement.totalTokens,
        )
        const range = selectCompactableRange(
          agent.session,
          measurement,
          0,
          this.pinLeading(agent.session),
        )
        if (range === null) {
          // Overflow ignores the pressure non-relief circuit and always attempts
          // the one balanced reduction it can. When no safe range exists, say so
          // and let the original provider overflow error stand rather than
          // reporting a silent success.
          this.ctx.logger.warn(
            'context-overflow compaction: no safe replacement range for '
            + `${target.provider}/${target.model}; the original request error stands`,
          )
          return null
        }
        return this.compactRegion(range.start, range.end, agent, signal, { telemetry })
      }
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        assertNever(trigger, 'compaction trigger')
    }
  }

  /**
   * Price the proposed header and compact under its pressure policy. A model
   * switch requires the remaining history to land below the new route's
   * threshold, so a failed or insufficient compaction is a switch refusal.
   * The step-pressure checkpoint-only guard does not apply to a switch: the
   * previous route re-summarises a checkpoint when that can clear the
   * destination threshold, still bounded by `compactionRetries`, and a failed
   * or non-shrinking summary refuses the switch instead of committing a stub.
   * @param agent - agent whose surface is measured.
   * @param header - proposed or current durable request envelope.
   * @param signal - live turn cancellation signal.
   * @param requireBelowThreshold - whether a switch must prove the result below threshold.
   * @returns the latest summary compaction result, or `null` when no summary ran.
   */
  private async compactPressure(
    agent: Agent,
    header: EpochHeader,
    signal: AbortSignal,
    requireBelowThreshold: boolean,
  ): Promise<CompactionResult | null> {
    const target = header.config
    const policy = resolveTargetPolicy(this.effectiveConfig(), target)
    const meter = this.ctx.tokenMeter
    let measurement = meter.measure(agent.session, header)
    const totalTokensBefore = measurement.totalTokens
    // The v2 engine supersedes the tool-result pruner; pruning stays optional
    // so compaction-basic remains independently composable.
    const prune = contextV2Enabled(this.ctx, agent.session) ? undefined : this.ctx.get('toolResultPruner')

    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    assertNoActiveCompaction(agent.session, 'automatic pressure compaction')
    const targetKey = `${target.provider}/${target.model}`
    const promptBudget = declaredPromptBudget(info)
    if (promptBudget === undefined) {
      throw new TargetPressureConfigError(
        targetKey,
        `compaction-basic: no context capacity for ${targetKey}; `
        + 'configure contextWindow on that adapter model (a route default is not a disclosed capacity)',
      )
    }
    let spec = resolveCompactSpec(
      policy,
      promptBudget,
      reservedCompletionTokens(header, info.defaultMaxTokens),
    )
    // Phase 1 bridge: the legacy fold mechanism fires at the v2 soft limit
    // instead of the ratio-derived pressure threshold.
    if (contextV2Enabled(this.ctx, agent.session)) {
      const v2 = this.v2Budget(info, header)
      if (v2 !== undefined) {
        const thresholdTokens = Math.max(1, v2.soft)
        spec = {
          ...spec,
          thresholdTokens,
          retainTokens: Math.max(0, Math.min(v2.target, thresholdTokens - 1)),
        }
      }
    }
    if (spec.reservationBounded) this.warnReserveBounded(targetKey, spec)
    if (spec.thresholdClamped) this.warnThresholdClamped(targetKey, spec)
    if (measurement.totalTokens < spec.thresholdTokens) {
      this.nonReliefSelections.delete(agent.session)
      this.pressureCooldowns.delete(agent.session)
      return null
    }
    const telemetry = this.telemetryPlan(
      header,
      requireBelowThreshold ? 'modelSwitch' : 'pressure',
      totalTokensBefore,
      spec,
    )

    // Once pressure qualifies, land the model-free pass before choosing a
    // summary range, then remeasure through the singleton replay fold.
    if (prune !== undefined) {
      const beforePruneTokens = measurement.totalTokens
      prune.pruneSession(agent.session)
      measurement = meter.measure(agent.session, header)
      // Successful prune progress invalidates the previous range's proof even
      // when pressure remains above threshold.
      /* v8 ignore else -- an unchanged prune leaves the prior non-relief proof valid. */
      if (measurement.totalTokens < beforePruneTokens) {
        this.nonReliefSelections.delete(agent.session)
      }
    }
    if (measurement.totalTokens < spec.thresholdTokens) {
      this.nonReliefSelections.delete(agent.session)
      this.pressureCooldowns.delete(agent.session)
      return null
    }

    let result: CompactionResult | null = null
    for (let attempt = 0; attempt <= spec.compactionRetries; attempt += 1) {
      const range = selectCompactableRange(
        agent.session,
        measurement,
        spec.retainTokens,
        this.pinLeading(agent.session),
      )
      if (range === null) {
        this.nonReliefSelections.delete(agent.session)
        /* v8 ignore else -- concrete replacement preserves a compactable checkpoint; subclass hooks cannot mutate it. */
        if (result === null && !requireBelowThreshold) return null
        throw new Error(
          'no safe compaction range can reduce context below threshold '
          + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
        )
      }
      // A checkpoint-only range re-summarises derived content (loss compounds)
      // and a range whose removal still leaves the surface above threshold
      // cannot relieve pressure: the retained tail and envelope alone dominate.
      // The cheap measure/select pass runs every time; the recorded proof only
      // suppresses a paid retry while that pass reproduces the same range and
      // relief estimate.
      const rangeTokens = pricedRangeTokens(measurement.nodes, range.start, range.end)
      const projectedTokens = measurement.totalTokens - rangeTokens
      const checkpointOnly = isCheckpointOnlyRange(agent.session, measurement.nodes, range.start, range.end)
      // The checkpoint-only guard is a step-pressure retry economy: replacing a
      // replacement yields a like-sized replacement, so paying for it compounds
      // loss without relieving pressure. A model switch is an explicit operator
      // request for a different route's window, so the previous route may
      // re-summarise a checkpoint when removing it can actually clear the
      // destination threshold (`projectedTokens < thresholdTokens`); a
      // checkpoint-only range that still cannot clear it stays non-relieving.
      const checkpointNonRelief = checkpointOnly && !requireBelowThreshold
      const nonRelieving = checkpointNonRelief || projectedTokens >= spec.thresholdTokens
      const proof: NonReliefSelectionState = {
        targetKey,
        thresholdTokens: spec.thresholdTokens,
        retainTokens: spec.retainTokens,
        start: range.start,
        end: range.end,
        rangeTokens,
        projectedTokens,
      }
      if (!nonRelieving) {
        this.nonReliefSelections.delete(agent.session)
        // A range that can relieve is real progress; the growth gate no longer
        // applies to it.
        this.pressureCooldowns.delete(agent.session)
      } else if (sameNonReliefSelection(this.nonReliefSelections.get(agent.session), proof)) {
        this.warnCannotRelieve(targetKey, {
          totalTokens: measurement.totalTokens,
          thresholdTokens: spec.thresholdTokens,
          rangeTokens,
          retainTokens: spec.retainTokens,
          checkpointOnly,
        })
        this.ctx.logger.debug(
          'compaction-basic: suppressed the paid summary for unchanged non-relieving range '
          + `${range.start}-${range.end} (${rangeTokens} removable of ${measurement.totalTokens} tokens;`
          + ` projected ${projectedTokens} >= threshold ${spec.thresholdTokens})`,
        )
        // A switch must prove the destination is below threshold; an unchanged
        // non-relieving range cannot get there, so refusing is the only honest
        // answer (returning a partial result would commit the destination over
        // capacity).
        if (requireBelowThreshold) {
          throw new Error(
            'no safe compaction range can reduce context below threshold '
            + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
          )
        }
        this.setPressureCooldown(agent.session, targetKey, spec, measurement.totalTokens, requireBelowThreshold)
        return result
      } else {
        this.nonReliefSelections.set(agent.session, proof)
        // A materially different selection is still non-relieving. Do not pay
        // for it again until the surface has grown past the last attempt: the
        // cheap measure/select pass above proved the cut cannot clear the
        // threshold, so another summary would reproduce the same shortfall.
        const cooldown = this.pressureCooldowns.get(agent.session)
        if (!requireBelowThreshold && cooldown !== undefined
          && cooldown.targetKey === targetKey
          && cooldown.thresholdTokens === spec.thresholdTokens
          && measurement.totalTokens < cooldown.releaseAtTokens) {
          this.ctx.logger.debug(
            `compaction-basic: ${targetKey} pressure suppressed until the surface grows to `
            + `${cooldown.releaseAtTokens} tokens (now ${measurement.totalTokens}, `
            + `threshold ${spec.thresholdTokens})`,
          )
          return result
        }
        this.pressureCooldowns.delete(agent.session)
      }
      if (checkpointNonRelief || (attempt > 0 && nonRelieving)) {
        this.warnCannotRelieve(targetKey, {
          totalTokens: measurement.totalTokens,
          thresholdTokens: spec.thresholdTokens,
          rangeTokens,
          retainTokens: spec.retainTokens,
          checkpointOnly,
        })
        if (requireBelowThreshold) {
          throw new Error(
            'no safe compaction range can reduce context below threshold '
            + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
          )
        }
        this.setPressureCooldown(agent.session, targetKey, spec, measurement.totalTokens, requireBelowThreshold)
        return result
      }
      // A model switch may not paper a failed or non-shrinking summary over
      // with a mechanical stub: the previous route keeps the session intact,
      // so a refused switch (MODEL_SWITCH_COMPACTION_FAILED) is the safe
      // outcome. Step pressure keeps the stub so the session stays promptable.
      try {
        result = await this.compactRegion(range.start, range.end, agent, signal, {
          allowMechanicalFallback: !requireBelowThreshold || readCompactionMode(this.ctx) === 'mechanical',
          telemetry,
        })
      } catch (error: unknown) {
        // A frame that cannot shrink its already-tiny span is a selection
        // outcome, not a summarizer failure. Keep the proof and wait for
        // growth instead of retrying or surfacing a failed compaction loop.
        if (!requireBelowThreshold && isSummaryNotSmallerError(error)) {
          this.nonReliefSelections.set(agent.session, proof)
          this.warnCannotRelieve(targetKey, {
            totalTokens: measurement.totalTokens,
            thresholdTokens: spec.thresholdTokens,
            rangeTokens,
            retainTokens: spec.retainTokens,
            checkpointOnly,
          })
          this.setPressureCooldown(agent.session, targetKey, spec, measurement.totalTokens, requireBelowThreshold)
          return result
        }
        throw error
      }
      // A successful compaction is progress: the next cheap pass must re-prove
      // any non-relief instead of inheriting the previous range's suppression.
      this.nonReliefSelections.delete(agent.session)
      measurement = meter.measure(agent.session, header)
      if (measurement.totalTokens < spec.thresholdTokens) {
        this.pressureCooldowns.delete(agent.session)
        return result
      }
    }

    this.setPressureCooldown(agent.session, targetKey, spec, measurement.totalTokens, requireBelowThreshold)
    if (requireBelowThreshold) {
      throw new Error(
        `compaction still above threshold after ${spec.compactionRetries + 1} compaction attempts `
        + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
      )
    }
    // Step pressure fails open: the turn must stay promptable even when the
    // retained tail and envelope alone keep the surface above the threshold.
    // The cooldown above holds the next attempt until the surface grows, so
    // this is one notice, not one failed compaction per step.
    this.warnPressureSustained(targetKey, {
      totalTokens: measurement.totalTokens,
      thresholdTokens: spec.thresholdTokens,
      attempts: spec.compactionRetries + 1,
    })
    return result
  }

  /**
   * Record how much the surface must grow before automatic pressure tries the
   * same target again. A model switch is an explicit operator request, so it
   * always gets its own attempt.
   * @param session - session whose surface was measured.
   * @param targetKey - resolved `provider/model` route.
   * @param spec - resolved pressure and retention budget.
   * @param totalTokens - surface tokens after the last attempt.
   * @param requireBelowThreshold - true for a model switch; it never pauses.
   */
  private setPressureCooldown(
    session: Session,
    targetKey: string,
    spec: ResolvedCompactSpec,
    totalTokens: number,
    requireBelowThreshold: boolean,
  ): void {
    if (requireBelowThreshold) return
    const growth = Math.max(
      1,
      spec.retainTokens,
      Math.floor(spec.contextWindow * PRESSURE_COOLDOWN_GROWTH_RATIO),
    )
    this.pressureCooldowns.set(session, {
      targetKey,
      thresholdTokens: spec.thresholdTokens,
      releaseAtTokens: totalTokens + growth,
    })
  }

  /**
   * Emit one diagnostic when pressure accounting bounded an oversized output
   * reservation. Keyed by target so a per-step trigger never repeats it.
   * @param targetKey - `provider/model` whose reservation was bounded.
   * @param spec - resolved pressure budget carrying both values.
   */
  private warnReserveBounded(targetKey: string, spec: ResolvedCompactSpec): void {
    if (this.warnedPressureReserveTargets.has(targetKey)) return
    this.warnedPressureReserveTargets.add(targetKey)
    const line = `compaction-basic: ${targetKey} reserves ${spec.reservedCompletionTokens} output tokens `
      + `of its ${spec.contextWindow}-token window; pressure accounting uses `
      + `${spec.pressureReserveTokens} so the threshold stays at ${spec.thresholdTokens} instead of collapsing`
    this.ctx.logger.warn(line)
    process.stderr.write(`[compaction-basic] ${line}\n`)
  }

  /**
   * Emit one diagnostic when the pressure threshold was raised to its floor.
   * @param targetKey - `provider/model` whose threshold was clamped.
   * @param spec - resolved pressure budget carrying the final threshold.
   */
  private warnThresholdClamped(targetKey: string, spec: ResolvedCompactSpec): void {
    if (this.warnedPressureClampTargets.has(targetKey)) return
    this.warnedPressureClampTargets.add(targetKey)
    const line = `compaction-basic: ${targetKey} threshold clamped to ${spec.thresholdTokens} tokens `
      + `(${Math.round(spec.thresholdRatio * 100)}% target unreachable in a ${spec.contextWindow}-token window)`
    this.ctx.logger.warn(line)
    process.stderr.write(`[compaction-basic] ${line}\n`)
  }

  /**
   * Emit one diagnostic when a cut cannot relieve pressure, keyed by target so
   * a per-step trigger never repeats it. stderr is the observable channel: the
   * harness logger buffers info/warn.
   * @param targetKey - `provider/model` whose pressure could not be relieved.
   * @param numbers - the priced numbers behind the refusal.
   */
  private warnCannotRelieve(
    targetKey: string,
    numbers: { totalTokens: number; thresholdTokens: number; rangeTokens: number; retainTokens: number; checkpointOnly: boolean },
  ): void {
    if (this.warnedPressureReliefTargets.has(targetKey)) return
    this.warnedPressureReliefTargets.add(targetKey)
    const line = `compaction-basic: ${targetKey} cannot relieve pressure`
      + ` (surface ${numbers.totalTokens} >= threshold ${numbers.thresholdTokens};`
      + ` removable ${numbers.checkpointOnly ? 'checkpoint-only' : 'span'} ${numbers.rangeTokens} tokens,`
      + ` retained tail budget ${numbers.retainTokens}); skipping summary`
    this.ctx.logger.warn(line)
    process.stderr.write(`[compaction-basic] ${line}\n`)
  }

  /**
   * Emit one diagnostic when step pressure exhausted its retry budget and the
   * surface is still above threshold. The engine fails open there; this notice
   * explains why a turn proceeds without another compaction. Keyed by target
   * so a sustained condition does not warn on every step.
   * @param targetKey - `provider/model` whose pressure stayed above threshold.
   * @param numbers - the surface and retry budget behind the deferral.
   */
  private warnPressureSustained(
    targetKey: string,
    numbers: { totalTokens: number; thresholdTokens: number; attempts: number },
  ): void {
    if (this.warnedPressureSustainedTargets.has(targetKey)) return
    this.warnedPressureSustainedTargets.add(targetKey)
    const line = `compaction-basic: ${targetKey} still above threshold after `
      + `${numbers.attempts} compaction attempt${numbers.attempts === 1 ? '' : 's'} `
      + `(${numbers.totalTokens} >= ${numbers.thresholdTokens}); deferring until the surface grows`
    this.ctx.logger.warn(line)
    process.stderr.write(`[compaction-basic] ${line}\n`)
  }

  /**
   * Compact one inclusive positional range from the agent-owned surface using
   * the effective token meter for all retention and shrink pricing.
   * @param start - inclusive first surface-node seq.
   * @param end - inclusive last surface-node seq.
   * @param agent - owner of the target session, used by the summarizer.
   * @param signal - optional summarization cancellation signal.
   * @param options - transaction switches; `allowMechanicalFallback` defaults to
   *   `true` and stays `false` for model-switch compaction, where a failed
   *   summary must refuse the switch instead of committing a mechanical stub.
   * @returns the successful durable compaction result.
   */
  override async compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    signal?: AbortSignal,
    options: {
      allowMechanicalFallback?: boolean
      telemetry?: Parameters<typeof compactSurfaceRegion>[5]['telemetry']
    } = {},
  ): Promise<CompactionResult> {
    return compactSurfaceRegion(
      this.regionDependencies(),
      agent.session,
      start,
      end,
      agent,
      {
        owner: 'current-turn',
        stability: 'whole-surface',
        allowMechanicalFallback: options.allowMechanicalFallback ?? true,
        ...options.telemetry === undefined ? {} : { telemetry: options.telemetry },
      },
      signal,
    )
  }

  /**
   * Force one useful idle-session compaction below the pressure threshold, and
   * resolve only after its standalone marker pair is durably checkpointed.
   * @param agent - idle agent whose next-turn admission this call reserves.
   * @param signal - cancellation scoped to this compaction request.
   * @param sourceCommandId - initiating command identity for presentation correlation.
   * @returns the committed result, or `null` when no safe useful range exists.
   */
  override compactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    // An explicit /compact is the operator's request to try the route and the
    // selected range again, even if the last pressure pass proved them useless.
    this.summarizerRoutes.delete(agent.session)
    this.nonReliefSelections.delete(agent.session)
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          const measurement = this.ctx.tokenMeter.measure(agent.session)
          const range = selectCompactableRange(
            agent.session,
            measurement,
            0,
            this.pinLeading(agent.session),
          )
          if (range === null) return null
          const telemetry = this.telemetryPlan(
            agent.session.requestHeader(),
            'manual',
            measurement.totalTokens,
          )
          return await compactSurfaceRegion(
            this.regionDependencies(),
            agent.session,
            range.start,
            range.end,
            agent,
            {
              owner: null,
              stability: 'selected-span',
              allowMechanicalFallback: readCompactionMode(this.ctx) === 'mechanical',
              ...sourceCommandId === undefined ? {} : { sourceCommandId },
              telemetry,
              flush: async () => {
                await this.ctx.sessions.flush(agent.session)
              },
            },
            operationSignal,
          )
        } catch (error: unknown) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError(
              'cancelled',
              'manual compaction was cancelled',
              { cause: error },
            )
          }
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error: unknown) {
      throw new ManualCompactionError(
        'busy',
        'manual compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
    }
  }

  /** Bind the effective token meter and dynamically dispatched summarizer hook. */
  private regionDependencies(): Parameters<typeof compactSurfaceRegion>[0] {
    return {
      meter: this.ctx.tokenMeter,
      summarize: (input, owner, abort) => {
        if (readCompactionMode(this.ctx) === 'mechanical') {
          return Promise.reject(new LlmError(
            'compaction mode is mechanical: no summarizer model call is permitted',
            'MECHANICAL_COMPACTION_MODE',
          ))
        }
        return this.summarize(input, owner, abort)
      },
      recover: (error, agent, sourceEventSeqs, signal) => this.ctx.waterfall('compaction/summary-error', {
        session: agent.session,
        sourceEventSeqs,
        error,
        ...signal === undefined ? {} : { signal },
      }, () => false),
      warn: (line) => { this.ctx.logger.warn(line) },
      framing: agent => this.recallFraming(agent),
      summarizerPolicy: {
        frameRetries: this.config.summarizerFrameRetries,
        frameShrinkRatio: this.config.summarizerFrameShrinkRatio,
        mechanicalFreeShare: this.config.mechanicalFallbackFreeShare,
      },
    }
  }
}

export default BasicCompactionEngine
