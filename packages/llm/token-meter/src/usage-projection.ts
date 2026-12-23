/**
 * Pure folds for durable provider-reported token usage and context occupancy.
 */

import { z } from 'zod'
import { lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm'
import { normalizeTokenUsage, type TokenUsage } from '@deepseek-ai/dsh-llm/types'
import type {} from '@deepseek-ai/dsh-llm-retry/types'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type {
  BackgroundUsageProjection,
  BackgroundUsageSource,
  ContextPressureProjection,
  TokenUsageProjection,
} from './projection.ts'
import { foldSurfaceTokenNodes } from './surface-projection.ts'

const zeroBuckets = (): TokenUsageProjection => ({
  uncachedInputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
})

const bucketsFrom = (usage: TokenUsage): TokenUsageProjection => {
  const normalized = normalizeTokenUsage(usage)
  return {
    uncachedInputTokens: normalized.inputTokens,
    outputTokens: normalized.outputTokens,
    cacheReadTokens: normalized.cacheReadTokens ?? 0,
    cacheWriteTokens: normalized.cacheWriteTokens ?? 0,
  }
}

const bucketsEqual = (left: TokenUsageProjection, right: TokenUsageProjection): boolean =>
  left.uncachedInputTokens === right.uncachedInputTokens
  && left.outputTokens === right.outputTokens
  && left.cacheReadTokens === right.cacheReadTokens
  && left.cacheWriteTokens === right.cacheWriteTokens

const addReplacing = (
  totals: TokenUsageProjection,
  previous: TokenUsageProjection | undefined,
  next: TokenUsageProjection,
): TokenUsageProjection => ({
  uncachedInputTokens: totals.uncachedInputTokens - (previous?.uncachedInputTokens ?? 0) + next.uncachedInputTokens,
  outputTokens: totals.outputTokens - (previous?.outputTokens ?? 0) + next.outputTokens,
  cacheReadTokens: totals.cacheReadTokens - (previous?.cacheReadTokens ?? 0) + next.cacheReadTokens,
  cacheWriteTokens: totals.cacheWriteTokens - (previous?.cacheWriteTokens ?? 0) + next.cacheWriteTokens,
})

const projectionSchema = z.object({
  uncachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
}).strict()

/**
 * The token-usage unit's state schema — the one definition of the state
 * shape; the state type is inferred from it.
 */
const tokenUsageStateSchema = z.object({
  totals: projectionSchema,
  last: z.object({
    turn: z.number().int().nonnegative(),
    step: z.number().int().nonnegative(),
    buckets: projectionSchema,
  }).nullable(),
}).strict()

type TokenUsageState = z.infer<typeof tokenUsageStateSchema>

const pressureSchema: z.ZodType<ContextPressureProjection> = z.object({
  pressureTokens: z.number().int().nonnegative().optional(),
  projectedTokens: z.number().int().nonnegative().optional(),
  contextWindow: z.number().int().positive().optional(),
}).strict().transform(({ pressureTokens, projectedTokens, contextWindow }) => ({
  ...pressureTokens === undefined ? {} : { pressureTokens },
  ...projectedTokens === undefined ? {} : { projectedTokens },
  ...contextWindow === undefined ? {} : { contextWindow },
}))

/** Prompt-side pressure of one request: input plus cache traffic, no output. */
const pressureFrom = (usage: TokenUsage): number => {
  const normalized = normalizeTokenUsage(usage)
  return normalized.inputTokens + (normalized.cacheReadTokens ?? 0) + (normalized.cacheWriteTokens ?? 0)
}

/** The usage one durable Assistant settlement reports for its attempt, if any. */
function usageOf(event: SessionEvent): TokenUsage | undefined {
  if (event.type === 'assistant/message' && event.data.usage !== undefined) return event.data.usage
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined
  return lastAssistantStreamChunk(event.data.stream, 'usage')?.usage
}

/** The answering attempt's own usage sample for context occupancy, when known. */
function contextUsageOf(event: SessionEvent): TokenUsage | undefined {
  if (event.type === 'assistant/message' && Object.hasOwn(event.data, 'answeringUsage')) {
    return event.data.answeringUsage ?? undefined
  }
  return usageOf(event)
}

/** The context-pressure state schema and source of its inferred type. */
const pricedSurfaceNodeSchema = z.object({
  seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).transform(SessionSeq),
  tokens: z.number().int().nonnegative(),
}).strict()

const contextPressureStateSchema = z.object({
  contextWindow: z.number().int().positive().optional(),
  pressureTokens: z.number().int().nonnegative().optional(),
  surfaceTokens: z.number().int().nonnegative(),
  sampledSurfaceTokens: z.number().int().nonnegative().optional(),
  /** Surviving surface nodes in model-visible order with their heuristic price. */
  nodes: z.array(pricedSurfaceNodeSchema),
}).strict()

/** Host fold state for provider pressure and surface adjustments. */
export type ContextPressureState = z.infer<typeof contextPressureStateSchema>

/**
 * Token-meter's session projection unit.
 *
 * Each v2 Assistant settlement contributes the last usage sample embedded in
 * its stream. `llm/retry-started` closes the replacement slot so the retried
 * attempt adds to the total.
 */
export const tokenUsageProjectionDefinition = {
  key: 'tokenUsage',
  stateVersion: 2,
  stateSchema: tokenUsageStateSchema,
  init: () => ({ totals: zeroBuckets(), last: null }),
  apply: (state, event) => {
    if (event.type === 'llm/retry-started') {
      return state.last?.turn === event.data.turn && state.last.step === event.data.step
        ? { ...state, last: null }
        : state
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') {
      return state
    }
    const sample = usageOf(event)
    if (sample === undefined) return state
    const { turn, step } = event.data
    const usage: TokenUsage = sample

    const buckets = bucketsFrom(usage)
    const previous = state.last !== null
      && state.last.turn === turn
      && state.last.step === step
      ? state.last.buckets
      : undefined
    if (previous !== undefined && bucketsEqual(previous, buckets)) return state

    return {
      totals: addReplacing(state.totals, previous, buckets),
      last: { turn, step, buckets },
    }
  },
  wire: { viewSchema: projectionSchema, view: state => state.totals },
} satisfies ProjectionDefinition<'tokenUsage', TokenUsageState>

/**
 * Token-meter's context-occupancy projection unit.
 *
 * Independent last-wins slots: the newest usage sample supplies the provider
 * numerator, the newest `request/context` record the denominator. Both are
 * whole values, so replay order alone decides the result and no cross-field
 * consistency is claimed — the pair is explicitly not one atomic request
 * observation (see {@link ContextPressureProjection}).
 *
 * `pressureTokens` is prompt-side only, so it holds still while a turn streams
 * and steps forward once the next request reports its usage. Because nothing
 * but a request reports usage, it also needs to see compactions and other
 * replacements immediately: the fold carries the exact ordered surface prices
 * alongside the running total and publishes `projectedTokens` — the sample plus
 * the surface's exact signed movement since it was taken — so occupancy answers
 * for the next request rather than the last one. A usage sample is stamped
 * BEFORE the same event joins the surface, so an `assistant/message` anchors
 * against the surface its own request saw. Keeping the current surface prices
 * makes every replacement (compartment fold, digest, stub, tier merge, system
 * prompt rewrite, runtime-context snapshot) exact without trusting producer
 * shadow-price counts.
 */
export const contextPressureProjectionDefinition = {
  key: 'contextPressure',
  stateVersion: 8,
  stateSchema: contextPressureStateSchema,
  init: () => ({ surfaceTokens: 0, nodes: [] }),
  apply: (state, event) => {
    let next = state
    if (event.type === 'request/context') {
      const advertised = event.data.contextWindow
      const maxInput = event.data.maxInputTokens
      const contextWindow = advertised === undefined
        ? undefined
        : maxInput !== undefined && maxInput > 0 ? Math.min(advertised, maxInput) : advertised
      if (contextWindow !== state.contextWindow) {
        if (contextWindow !== undefined) {
          next = { ...next, contextWindow }
        } else {
          const { contextWindow: _removed, ...withoutContextWindow } = next
          next = withoutContextWindow
        }
      }
    }
    const usage = contextUsageOf(event)
    if (usage !== undefined) {
      const pressureTokens = pressureFrom(usage)
      if (pressureTokens !== next.pressureTokens || next.sampledSurfaceTokens !== next.surfaceTokens) {
        next = { ...next, pressureTokens, sampledSurfaceTokens: next.surfaceTokens }
      }
    }
    const fold = foldSurfaceTokenNodes(state.nodes, event, (tokens, seq) => ({ seq, tokens }))
    if (fold.changed) {
      next = { ...next, nodes: fold.nodes, surfaceTokens: Math.max(0, next.surfaceTokens + fold.deltaTokens) }
    }
    return next
  },
  wire: {
    viewSchema: pressureSchema,
    view: ({ contextWindow, pressureTokens, surfaceTokens, sampledSurfaceTokens }) => ({
      ...contextWindow === undefined ? {} : { contextWindow },
      ...pressureTokens === undefined ? {} : { pressureTokens },
      ...pressureTokens === undefined || sampledSurfaceTokens === undefined
        ? {}
        : { projectedTokens: Math.max(0, pressureTokens + surfaceTokens - sampledSurfaceTokens) },
    }),
    summary: false,
  },
} satisfies ProjectionDefinition<'contextPressure', ContextPressureState>

const backgroundBucketsSchema = projectionSchema.extend({
  calls: z.number().int().nonnegative(),
}).strict()

const backgroundUsageStateSchema = backgroundBucketsSchema.extend({
  sources: z.record(z.string(), backgroundBucketsSchema),
}).strict()

type BackgroundUsageState = z.infer<typeof backgroundUsageStateSchema>

const zeroBackground = (): BackgroundUsageSource => ({
  uncachedInputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  calls: 0,
})

const addBackground = (
  state: BackgroundUsageState,
  source: string,
  usage: TokenUsage,
): BackgroundUsageState => {
  const buckets = bucketsFrom(usage)
  const merge = (previous: BackgroundUsageSource): BackgroundUsageSource => ({
    uncachedInputTokens: previous.uncachedInputTokens + buckets.uncachedInputTokens,
    outputTokens: previous.outputTokens + buckets.outputTokens,
    cacheReadTokens: previous.cacheReadTokens + buckets.cacheReadTokens,
    cacheWriteTokens: previous.cacheWriteTokens + buckets.cacheWriteTokens,
    calls: previous.calls + 1,
  })
  const key = source.trim() === '' ? 'background' : source
  const previousSource = Object.hasOwn(state.sources, key) ? state.sources[key] ?? zeroBackground() : zeroBackground()
  const totals = merge(state)
  const nextSource = merge(previousSource)
  return {
    ...totals,
    sources: { ...state.sources, [key]: nextSource },
  }
}

/** The usage one durable background record reports, if well-formed. */
function backgroundUsageOf(event: { type: string; data?: unknown }): { source: string; usage: TokenUsage } | undefined {
  if (event.type === 'llm/background-usage') {
    const data = event.data as { source?: unknown; usage?: unknown } | undefined
    if (data?.usage === null || typeof data?.usage !== 'object') return undefined
    const usage = data.usage as TokenUsage
    if (typeof usage.inputTokens !== 'number' || typeof usage.outputTokens !== 'number') return undefined
    return { source: typeof data.source === 'string' ? data.source : 'background', usage }
  }
  if (event.type === 'compaction/summary') {
    const data = event.data as { usage?: unknown } | undefined
    if (data?.usage === null || typeof data?.usage !== 'object') return undefined
    const usage = data.usage as TokenUsage
    if (typeof usage.inputTokens !== 'number' || typeof usage.outputTokens !== 'number') return undefined
    return { source: 'compaction-summary', usage }
  }
  return undefined
}

/**
 * Token-meter's background-usage projection unit: durable usage of model calls
 * made outside the conversation assistant loop, kept separate from the
 * conversation `tokenUsage` total and the context pressure meter. Legacy
 * `compaction/summary.usage` records and the explicit `llm/background-usage`
 * records from compaction Keeper, context keeper, session title and tool
 * optimization all fold here exactly once.
 */
export const backgroundUsageProjectionDefinition = {
  key: 'backgroundUsage',
  stateVersion: 1,
  stateSchema: backgroundUsageStateSchema,
  init: (): BackgroundUsageState => ({ ...zeroBackground(), sources: {} }),
  apply: (state, event) => {
    const record = backgroundUsageOf(event)
    if (record === undefined) return state
    return addBackground(state, record.source, record.usage)
  },
  wire: {
    viewSchema: backgroundUsageStateSchema,
    view: (state: BackgroundUsageState): BackgroundUsageProjection => state,
    summary: false,
  },
} satisfies ProjectionDefinition<'backgroundUsage', BackgroundUsageState>
