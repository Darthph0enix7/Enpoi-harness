/**
 * Context-system v2 budget and digestive-progress projection.
 *
 * The append-only `context/digest` record is log-only telemetry written by the
 * live v2 pass in `compaction-basic`, and `context/fold-prepared` carries the
 * resolved limits of every prepared fold. This projection keeps the last
 * resolved soft/hard/target limits for the model currently answering and the
 * cumulative number of digested turns and stubbed tool results, so the Context
 * Insights panel can show them without recomputing a budget in the browser.
 *
 * @module @deepseek-ai/dsh-token-meter/v2-projection
 */

import { z } from 'zod'

/** One durable pass record: limits, inputs, and what the pass replaced. */
export interface ContextDigestEventData {
  /** Digest and stub batches applied by this pass (0 when only limits refreshed). */
  readonly digests: number
  /** Finished turns folded into a digest by this pass. */
  readonly digestedTurns: number
  /** Tool results replaced by an L5 stub by this pass. */
  readonly stubs: number
  /** Number of stub batches applied by this pass. */
  readonly stubBatches: number
  /** Live surface price before the pass. */
  readonly totalTokensBefore: number
  /** Live surface price after the pass. */
  readonly totalTokensAfter: number
  /** Resolved v2 soft limit for the answering route. */
  readonly soft: number
  /** Resolved v2 hard limit. */
  readonly hard: number
  /** Resolved working-set target after a fold. */
  readonly target: number
  /** Wall-clock duration of the pass. */
  readonly durationMs: number
  /** Measured fixed layers, when the pass raised the soft limit for them. */
  readonly fixedTokens?: number
  /** Configured soft limit before the fixed-layer floor. */
  readonly configuredSoft?: number
  /** Effective soft limit after the fixed-layer floor. */
  readonly effectiveSoft?: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * One live v2 digest/stub pass. Log-only and ignorable: older readers skip
     * it, while the Context Insights projection accumulates its counts.
     */
    'context/digest': ContextDigestEventData
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Latest v2 limits and cumulative digest/stub progress. */
    contextV2: ContextV2Projection
  }
}

/** Browser-facing v2 budget and progress state. */
export interface ContextV2Projection {
  /** Soft pressure limit of the newest pass; absent before the first pass. */
  soft?: number | undefined
  /** Absolute hard limit of the newest pass. */
  hard?: number | undefined
  /** Post-fold working-set target of the newest pass. */
  target?: number | undefined
  /** Finished turns folded into a digest across the session. */
  digests: number
  /** Tool results replaced by an L5 stub across the session. */
  stubs: number
}

const count = z.number().int().nonnegative()

const contextV2StateSchema = z.object({
  soft: count.optional(),
  hard: count.optional(),
  target: count.optional(),
  digests: count,
  stubs: count,
}).strict()

type ContextV2State = z.infer<typeof contextV2StateSchema>

/**
 * Fold one `context/digest` record. The limits are last-wins (the route may
 * change between passes); the counts accumulate.
 */
export const contextV2ProjectionDefinition = {
  key: 'contextV2' as const,
  stateVersion: 1,
  stateSchema: contextV2StateSchema,
  init: (): ContextV2State => ({ digests: 0, stubs: 0 }),
  apply: (state: ContextV2State, event: { type: string; data?: unknown }): ContextV2State => {
    if (event.type === 'context/fold-prepared') {
      const prepared = (event.data as { prepared?: { soft?: unknown; hard?: unknown; target?: unknown } } | undefined)?.prepared
      if (prepared === undefined) return state
      const { soft, hard, target } = prepared
      if (typeof soft !== 'number' || typeof hard !== 'number' || typeof target !== 'number') return state
      if (state.soft === soft && state.hard === hard && state.target === target) return state
      return { ...state, soft, hard, target }
    }
    if (event.type !== 'context/digest') return state
    const data = event.data as ContextDigestEventData | undefined
    if (data === undefined) return state
    return {
      soft: data.soft,
      hard: data.hard,
      target: data.target,
      digests: state.digests + data.digestedTurns,
      stubs: state.stubs + data.stubs,
    }
  },
  wire: {
    viewSchema: contextV2StateSchema,
    view: (state: ContextV2State): ContextV2Projection => state,
    summary: false,
  },
}
