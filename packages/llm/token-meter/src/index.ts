/**
 * Single replay-aware token-meter service for request and surface pressure.
 *
 * @module @deepseek-ai/dsh-token-meter
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-compaction-image-offload/projection'
import z from '@deepseek-ai/schemastery'
import { normalizeTokenUsage } from '@deepseek-ai/dsh-llm/types'
import { assembleAssistantStream } from '@deepseek-ai/dsh-llm'
import type { LlmImageRequestPricing, LlmNativeFileInputs, LlmRuntime, Message, TokenUsage } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type {
  EpochHeader,
  Session,
  SessionEvent,
  SessionSeq as SessionSeqType,
  SessionLogOffset as SessionLogOffsetType,
} from '@deepseek-ai/dsh-session'
import {
  canonicalHeader,
  headerEquals,
  isSurfaceEvent,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {
  ContextPressureProjection,
  TokenMeasurement,
  TokenMeasurementBaseline,
  TokenMeterConfig,
} from './types.ts'
import { contextBreakdownProjectionDefinition } from './breakdown-projection.ts'
import { contextV2ProjectionDefinition } from './v2-projection.ts'
import { contextCompactionsProjectionDefinition } from './compaction-projection.ts'
import { backgroundUsageProjectionDefinition, contextPressureProjectionDefinition, tokenUsageProjectionDefinition } from './usage-projection.ts'
import type { ContextPressureState } from './usage-projection.ts'
import { estimateContent, estimateMessage, estimateToolsTokens, ROLE_OVERHEAD } from './estimate.ts'
import { advanceMeasurement, measurementProjectionDefinition } from './measurement-projection.ts'
import type { MeasurementState } from './measurement-projection.ts'
import { commitSurfaceTokens, planSurfaceTokens } from './surface-fold.ts'
import type { MeterSurfaceNode } from './surface-fold.ts'
import { priceSurface } from './route-pricing.ts'

export type * from './types.ts'
// Module-edge re-export: forces the emitted index.d.ts to import the
// projection-unit modules, so their SessionProjectionStateMap augmentations load
// in aggregate programs that only import the package root.
export type * from './usage-projection.ts'
export type * from './breakdown-projection.ts'
export type * from './compaction-projection.ts'
export type { ContextDigestEventData, ContextV2Projection } from './v2-projection.ts'

/** Latest usage anchor facts for one provider/model route. */
interface TrustedUsageFact {
  header: EpochHeader
  nodes: readonly MeterSurfaceNode[]
  usageTotal: number
  event: Extract<SessionEvent, { type: 'assistant/message' }>
}

/** Provider/model route that actually answered one assistant settlement. */
interface AnsweringRoute {
  readonly provider: string
  readonly model: string
}

/** Rebuildable positional prices, excluded from projection checkpoints. */
interface ReplayState {
  consumedEvents: SessionLogOffsetType
  surface: MeterSurfaceNode[]
  header: { seq: SessionSeqType | null; value: EpochHeader } | undefined
  anchorHeader: { seq: SessionSeqType | null; value: EpochHeader } | undefined
  anchorNodes: readonly MeterSurfaceNode[]
  /** Route that produced the latest assistant usage sample, when named. */
  anchorRoute: AnsweringRoute | undefined
  /** Cached provider-usage / heuristic ratio per provider/model route. */
  trustedScales: Map<string, number>
  /** Latest usage anchor facts per route, resolved lazily to a ratio. */
  trustedFacts: Map<string, TrustedUsageFact>
  /** Preserve synchronous construction-time reads before registration completes. */
  pendingMeasurement: MeasurementState
}

/** Sum disjoint provider usage buckets without double-counting reasoning output. */
function usageTokens(reported: TokenUsage): number {
  const usage = normalizeTokenUsage(reported)
  return usage.inputTokens
    + (usage.cacheReadTokens ?? 0)
    + (usage.cacheWriteTokens ?? 0)
    + usage.outputTokens
}

/** Minimum anchor heuristic estimate before its usage ratio is trustworthy. */
const MIN_SCALE_ANCHOR_TOKENS = 256
/** Guard bounds for the provider-usage / heuristic-estimate ratio. */
const MIN_TOKEN_SCALE = 0.5
const MAX_TOKEN_SCALE = 4

function validTokenScale(usageTotal: number, estimatedAnchorTokens: number): number | undefined {
  if (!Number.isFinite(usageTotal) || !Number.isFinite(estimatedAnchorTokens)) return undefined
  if (estimatedAnchorTokens < MIN_SCALE_ANCHOR_TOKENS || usageTotal <= 0) return undefined
  const ratio = usageTotal / estimatedAnchorTokens
  if (!Number.isFinite(ratio) || ratio < MIN_TOKEN_SCALE || ratio > MAX_TOKEN_SCALE) return undefined
  return ratio
}

/** Provider/model key for the trusted ratio (same route keeps it across header changes). */
function routeKey(header: EpochHeader | undefined): string | undefined {
  const config = header?.config
  if (config === undefined || config.provider === '' || config.model === '') return undefined
  return `${config.provider}/${config.model}`
}

function scaleTokens(tokens: number, scale: number): number {
  if (scale === 1) return tokens
  return Math.max(0, Math.round(tokens * scale))
}

/** Route named by an assistant message source, when both halves are present. */
function answeringRouteOf(event: Extract<SessionEvent, { type: 'assistant/message' }>): AnsweringRoute | undefined {
  const source = event.data.message.source
  if (source.provider === '' || source.model === '') return undefined
  return { provider: source.provider, model: source.model }
}

/** The request envelope adjusted to the route that actually answered. */
function headerForRoute(header: EpochHeader, route: AnsweringRoute): EpochHeader {
  if (header.config.provider === route.provider && header.config.model === route.model) return header
  return { ...header, config: { ...header.config, provider: route.provider, model: route.model } }
}

/** Compare optional envelopes so a headerless estimate can track later surface deltas. */
function optionalHeaderEquals(
  left: EpochHeader | undefined,
  right: EpochHeader | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right
  return headerEquals(left, right)
}

/** Reject stale or misspelled keys before defaults can hide them. */
function validateConfigKeys(config: TokenMeterConfig): void {
  for (const key of Object.keys(config)) {
    throw new Error(`TokenMeterConfig: unknown key "${key}" (no settings are supported)`)
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tokenMeter: TokenMeter
  }
}

/** Replay owner for one service-wide estimator and isolated per-session folds. */
export class TokenMeter extends Service {
  // Schemastery preserves untrusted loader keys on an empty object schema;
  // the public type excludes settings while validateConfigKeys rejects them.
  static Config: z<TokenMeterConfig> = z.object({}) as unknown as z<TokenMeterConfig>

  static inject = ['sessionProjections']

  private readonly states = new WeakMap<Session, ReplayState>()
  private measurementProjectionHandle: ProjectionHandle<MeasurementState> | undefined
  private contextPressureProjectionHandle!: ProjectionHandle<ContextPressureState>

  constructor(ctx: Context, config: TokenMeterConfig = {}) {
    super(ctx, 'tokenMeter')
    validateConfigKeys(config)
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    this.measurementProjectionHandle = await ctx.sessionProjections.register(measurementProjectionDefinition)
    await ctx.sessionProjections.register(tokenUsageProjectionDefinition)
    await ctx.sessionProjections.register(backgroundUsageProjectionDefinition)
    this.contextPressureProjectionHandle = await ctx.sessionProjections.register(contextPressureProjectionDefinition)
    await ctx.sessionProjections.register(contextCompactionsProjectionDefinition)
    await ctx.sessionProjections.register(contextBreakdownProjectionDefinition)
    await ctx.sessionProjections.register(contextV2ProjectionDefinition)

    // Readers catch up independently, while eager observation bounds ordinary
    // read latency without creating state for sessions no consumer has read.
    ctx.on('session/event', (session) => {
      if (this.states.has(session)) this._sync(session)
    })
  }

  /**
   * Read the latest logged provider prompt size and route capacity.
   * @param session - Session whose committed usage and request capacity are read.
   * @returns context pressure; fields remain absent until their source events are recorded.
   */
  contextPressure(session: Session): Pick<ContextPressureProjection, 'pressureTokens' | 'contextWindow'> {
    const { pressureTokens, contextWindow } = this.contextPressureProjectionHandle.stateOf(session)
    return {
      ...pressureTokens === undefined ? {} : { pressureTokens },
      ...contextWindow === undefined ? {} : { contextWindow },
    }
  }

  /**
   * Measure current request pressure and surface through the durable tail.
   *
   * The effective envelope's routed provider/model selects the request-image
   * pricing every node is priced under: a route whose adapter declares image
   * pricing charges each retained image its visual tokens plus its
   * model-visible text, while other routes keep the fixed heuristic. Provider
   * usage is reused only when the latest successful call's canonical request
   * envelope matches `requestHeader` and its total is no lower than that
   * call's full route-priced anchor; otherwise the complete envelope and
   * surface are repriced. The anchor includes all surface nodes immediately
   * before the assistant message, including inputs admitted after step/start.
   *
   * `requestHeader` replaces the latest logged envelope for pressure and node
   * pricing; the node set always describes the current session surface. Every
   * call clones those positional nodes, so measurement is O(surface).
   *
   * @param session - session to replay through its current durable tail.
   * @param requestHeader - optional effective request envelope replacing the latest logged header.
   * @returns a detached deeply immutable pressure and surface measurement.
   */
  measure(session: Session, requestHeader?: EpochHeader): TokenMeasurement {
    const { prices: state, measurement } = this._sync(session)
    const header = requestHeader === undefined
      ? this._cachedHeader(state, measurement.headerSeq)
      : canonicalHeader(requestHeader)
    const pricing = this._routeImagePricing(header)
    const nativeInputs = this._routeNativeFileInputs(session, header)
    const fileText = this._fileRequestText()
    const surface = priceSurface(state.surface, pricing, fileText, nativeInputs)
    const anchor = measurement.anchor

    const currentKey = routeKey(header)
    let baseline: TokenMeasurementBaseline | undefined
    let baselineScale = 1
    let anchorSurfaceTokens = 0
    let estimatedBaseline = false
    const cachedAnchorHeader = anchor === null ? undefined : this._cachedHeader(state, anchor.headerSeq)
    const anchorHeader = cachedAnchorHeader !== undefined && state.anchorRoute !== undefined
      ? headerForRoute(cachedAnchorHeader, state.anchorRoute)
      : cachedAnchorHeader
    if (anchor !== null && optionalHeaderEquals(anchorHeader, header)) {
      const anchorPriced = priceSurface(state.anchorNodes, pricing, fileText, nativeInputs)
      const anchorHeuristic = anchorPriced.surfaceTokens + anchor.assistantTokens
      const estimatedAnchorTokens = estimateToolsTokens(header) + anchorHeuristic
      const usage = anchor.usage
      const usageTotal = usage === null ? 0 : usageTokens(usage)
      if (usage !== null && usageTotal >= estimatedAnchorTokens) {
        // A matching real provider total is used as reported; an older trusted
        // ratio may only update the node scale, never raise this baseline.
        baseline = { kind: 'usage', tokens: usageTotal, usage }
        baselineScale = validTokenScale(usageTotal, estimatedAnchorTokens) ?? 1
        anchorSurfaceTokens = anchorPriced.nodes.reduce(
          (total, node) => total + scaleTokens(node.tokens, baselineScale),
          0,
        ) + scaleTokens(anchor.assistantTokens, baselineScale)
      } else if (usage !== null) {
        // Provider reported a smaller total than the heuristic: clear the
        // stored ratio for this route and keep the conservative unscaled
        // estimate rather than inflating it with an older ratio (W137).
        if (currentKey !== undefined) {
          state.trustedScales.delete(currentKey)
          state.trustedFacts.delete(currentKey)
        }
        baselineScale = 1
        estimatedBaseline = true
        baseline = { kind: 'estimated', tokens: estimatedAnchorTokens }
        anchorSurfaceTokens = anchorHeuristic
      } else {
        baselineScale = currentKey === undefined
          ? 1
          : this._trustedScale(state, session, currentKey) ?? 1
        estimatedBaseline = true
        baseline = {
          kind: 'estimated',
          tokens: scaleTokens(estimatedAnchorTokens, baselineScale),
        }
        anchorSurfaceTokens = scaleTokens(anchorHeuristic, baselineScale)
      }
    } else {
      // A header change on the same provider/model keeps the last trusted
      // ratio (tools attached/detached, system prompt changed); a different
      // route starts at 1 until its own usage anchor arrives (W137 review).
      baselineScale = currentKey === undefined
        ? 1
        : this._trustedScale(state, session, currentKey) ?? 1
      estimatedBaseline = true
    }

    let surfaceTokens = surface.surfaceTokens
    let nodes = surface.nodes
    if (baselineScale !== 1) {
      surfaceTokens = 0
      nodes = surface.nodes.map((node) => {
        const tokens = scaleTokens(node.tokens, baselineScale)
        surfaceTokens += tokens
        return { ...node, tokens }
      })
    }
    let surfaceDeltaTokens: number
    if (estimatedBaseline) {
      if (baseline === undefined) {
        if (header === undefined && surface.surfaceTokens === 0) {
          baseline = { kind: 'none', tokens: 0 }
          surfaceDeltaTokens = 0
        } else {
          baseline = {
            kind: 'estimated',
            tokens: scaleTokens(estimateToolsTokens(header) + surface.surfaceTokens, baselineScale),
          }
          surfaceDeltaTokens = 0
        }
      } else {
        surfaceDeltaTokens = surfaceTokens - anchorSurfaceTokens
      }
    } else {
      surfaceDeltaTokens = surfaceTokens - anchorSurfaceTokens
    }

    const resolvedBaseline = baseline ?? { kind: 'none' as const, tokens: 0 }
    return deepFreeze(structuredClone({
      logRevision: state.consumedEvents,
      baseline: resolvedBaseline,
      surfaceDeltaTokens,
      totalTokens: Math.max(0, resolvedBaseline.tokens + surfaceDeltaTokens),
      surfaceTokens,
      nodes,
      tokenScale: baselineScale,
    }))
  }

  /** Resolve the routed model's image pricing, when the llm service and route declare one. */
  private _routeImagePricing(header: EpochHeader | undefined): LlmImageRequestPricing | undefined {
    const config = header?.config
    if (config === undefined) return undefined
    return this.ctx.get('llm')?.imageRequestPricing(config.provider, config.model)
  }

  /**
   * Resolve the routed model's native-file policy.
   *
   * The live route answers first, so a newly enabled route is priced before
   * its first request/context record exists. When the route declares none —
   * unmounted history, or a route that stopped enabling media — the latest
   * durable `request/context` descriptor for the same provider/model answers
   * instead, so replaying a logged native request keeps its reserve. A session
   * that never logged a descriptor prices handle text.
   */
  private _routeNativeFileInputs(
    session: Session,
    header: EpochHeader | undefined,
  ): LlmNativeFileInputs | undefined {
    const config = header?.config
    if (config !== undefined) {
      const route = this.ctx.get('llm')?.nativeFileRequestPricing(config.provider, config.model)
      if (route !== undefined) return route
    }
    const logged = session.requestContext()
    if (logged?.nativeFileInputs === undefined) return undefined
    if (config !== undefined && (logged.provider !== config.provider || logged.model !== config.model)) {
      return undefined
    }
    return logged.nativeFileInputs
  }

  /** Resolve request-time file projection when an LLM service is mounted. */
  private _fileRequestText(): (
    (ref: Parameters<LlmRuntime['fileRequestText']>[0]) => string
  ) | undefined {
    const llm = this.ctx.get('llm')
    return llm === undefined ? undefined : ref => llm.fileRequestText(ref)
  }

  /**
   * Heuristically price one model-visible message (instance face of the pure
   * `estimateMessage` export from `estimate.ts`).
   * @param message - message to price without mutation.
   * @returns content and role-framing tokens under the fixed service heuristic.
   */
  estimateMessage(message: Message): number {
    return estimateMessage(message)
  }

  /** Resolve one of the two header payloads retained by the rebuildable price cache. */
  private _cachedHeader(state: ReplayState, seq: SessionSeqType | null): EpochHeader | undefined {
    if (seq === null) return undefined
    if (state.header?.seq === seq) return state.header.value
    return state.anchorHeader?.value
  }

  /**
   * Resolve the trusted provider-usage / heuristic ratio for one route from
   * its latest usage anchor facts, cached until the next usage anchor.
   * A usage total below the heuristic estimate or outside the guard clears the
   * route's stored ratio instead of inflating later estimates.
   */
  private _trustedScale(state: ReplayState, session: Session, key: string): number | undefined {
    const cached = state.trustedScales.get(key)
    if (cached !== undefined) return cached
    const fact = state.trustedFacts.get(key)
    if (fact === undefined) return undefined
    const pricing = this._routeImagePricing(fact.header)
    const nativeInputs = this._routeNativeFileInputs(session, fact.header)
    const anchorSurface = priceSurface(fact.nodes, pricing, this._fileRequestText(), nativeInputs).surfaceTokens
    const content = assembleAssistantStream(fact.event.data.stream).blocks()
    const assistantTokens = content.length === 0 ? 0 : estimateContent(content) + ROLE_OVERHEAD
    const estimated = estimateToolsTokens(fact.header) + anchorSurface + assistantTokens
    if (fact.usageTotal < estimated) {
      state.trustedFacts.delete(key)
      state.trustedScales.delete(key)
      return undefined
    }
    const ratio = validTokenScale(fact.usageTotal, estimated)
    if (ratio === undefined) {
      state.trustedFacts.delete(key)
      state.trustedScales.delete(key)
      return undefined
    }
    state.trustedScales.set(key, ratio)
    return ratio
  }

  /** Catch rebuildable prices up to the current durable tail. */
  private _sync(session: Session, useProjection = true): { prices: ReplayState; measurement: MeasurementState } {
    let state = this.states.get(session)
    if (state === undefined) {
      state = {
        consumedEvents: SessionLogOffset(0),
        surface: [],
        header: undefined,
        anchorHeader: undefined,
        anchorNodes: [],
        anchorRoute: undefined,
        trustedScales: new Map(),
        trustedFacts: new Map(),
        pendingMeasurement: measurementProjectionDefinition.init(),
      }
      this.states.set(session, state)
    }
    const projected = useProjection ? this.measurementProjectionHandle?.stateOf(session) : undefined
    while (state.consumedEvents < session.seq) {
      // Cold price caches may replay resident history.
      // oxlint-disable-next-line typescript/no-non-null-assertion, typescript/no-deprecated
      const event = session.eventAt(SessionSeq(state.consumedEvents))!
      const next = projected !== undefined
        ? undefined
        : measurementProjectionDefinition.apply(state.pendingMeasurement, event)
      const measurement = next ?? projected
      if (measurement?.invalidSeq === event.seq) {
        // Match the original assistant validation order before committing any prices.
        if (event.type === 'assistant/message') planSurfaceTokens(state.surface, event)
        advanceMeasurement(measurement, event)
      }
      this._foldEvent(state, event)
      if (next !== undefined) state.pendingMeasurement = next
      state.consumedEvents = SessionLogOffset(state.consumedEvents + 1)
    }
    if (projected !== undefined && (projected.headerSeq !== (state.header?.seq ?? null)
      || (projected.anchor !== null && projected.anchor.headerSeq !== (state.anchorHeader?.seq ?? null)))) {
      // A checkpoint reference must match the original journal. Discard the
      // rebuildable cache and use the same calculation from the beginning.
      this.states.delete(session)
      return this._sync(session, false)
    }
    // An initialized registration supplies `projected`; earlier reads keep the same pure fold locally.
    return { prices: state, measurement: projected ?? state.pendingMeasurement }
  }

  /** Update only discardable positional prices and the pre-assistant view. */
  private _foldEvent(state: ReplayState, event: SessionEvent): void {
    if (event.type === 'request/header') state.header = { seq: event.seq, value: canonicalHeader(event.data.header) }
    if (event.type === 'image/offload') {
      const offloaded = new Map(event.data.targets.map(target => [target.seq, new Set(target.imageIndexes)]))
      state.surface = state.surface.map((node) => {
        const indexes = offloaded.get(node.seq)
        if (indexes === undefined) return node
        return {
          ...node,
          images: node.images.map((image, index) => (indexes.has(index) ? { ...image, offloaded: true as const } : image)),
        }
      })
    }
    const plan = isSurfaceEvent(event) ? planSurfaceTokens(state.surface, event) : undefined
    if (event.type === 'assistant/message') {
      const snapshot = [...state.surface]
      state.anchorNodes = snapshot
      state.anchorHeader = state.header
      const answering = answeringRouteOf(event as Extract<SessionEvent, { type: 'assistant/message' }>)
      state.anchorRoute = answering
      // A failover billing total includes failed attempts; use the answering
      // attempt's own sample when the event carries it (older logs keep their
      // recorded usage). A null sample means the answering attempt reported
      // none, so this anchor cannot calibrate any route.
      const sample = Object.hasOwn(event.data, 'answeringUsage')
        ? event.data.answeringUsage ?? undefined
        : event.data.usage
      // Remember the latest usage anchor per route; its ratio and heuristic
      // estimate are computed lazily only when a later measure needs them, so
      // replaying a large session stays linear (W137 review point 3). Calibrate
      // only the route that actually answered, never the proposed header route.
      if (sample !== undefined && state.header !== undefined) {
        const header = answering === undefined ? state.header.value : headerForRoute(state.header.value, answering)
        const key = routeKey(header)
        if (key !== undefined) {
          state.trustedScales.delete(key)
          state.trustedFacts.set(key, {
            header,
            nodes: snapshot,
            usageTotal: usageTokens(sample),
            event: event as Extract<SessionEvent, { type: 'assistant/message' }>,
          })
        }
      }
    }
    if (plan !== undefined) commitSurfaceTokens(state.surface, plan)
  }
}

export default TokenMeter
