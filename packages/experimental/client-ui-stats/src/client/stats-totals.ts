/** Whole-session totals from the host projections that survive client paging. */

import type { SessionStatsProjection } from '@deepseek-ai/dsh-session-stats/types'
import type { TokenUsageProjection } from '@deepseek-ai/dsh-token-meter/client'
import type { StatsTotals } from './stats-aggregate.ts'

/** Four disjoint provider usage buckets accepted by the totals helper. */
export interface UsageBucketTotals {
  readonly uncachedInputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
}

/**
 * Map the whole-session stats and token-usage projections onto the totals row.
 * @param stats - whole-log turn/step and wall-time projection.
 * @param usage - whole-log prompt and output token projection.
 * @returns totals over the complete session, or null while either projection is absent.
 */
export function totalsFromProjections(
  stats: SessionStatsProjection | undefined,
  usage: TokenUsageProjection | undefined,
): StatsTotals | null {
  if (stats === undefined || usage === undefined) return null
  const context = usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  const active = stats.steps === 0 ? null : stats.llmMs + stats.toolMs
  return {
    turnCount: stats.turns,
    stepCount: stats.steps,
    context: stats.steps === 0 ? null : context,
    output: stats.steps === 0 ? null : usage.outputTokens,
    cacheHit: context > 0 ? Math.min(1, usage.cacheReadTokens / context) : null,
    cacheRead: stats.steps === 0 ? null : usage.cacheReadTokens,
    cacheWrite: stats.steps === 0 ? null : usage.cacheWriteTokens,
    cacheContext: stats.steps === 0 ? null : context,
    ttft: stats.ttftSteps === 0 ? null : stats.ttftMs,
    ttftPending: 0,
    model: stats.steps === 0 ? null : stats.llmMs,
    modelPending: 0,
    tps: stats.steps > 0 && stats.decodeMs > 0 ? stats.decodeTokens / (stats.decodeMs / 1_000) : null,
    tool: stats.steps === 0 ? null : stats.toolMs,
    toolPending: 0,
    toolWall: stats.steps === 0 ? null : stats.toolMs,
    // Whole-session wall is not projected yet; model + tool is the documented substitute.
    wall: active,
  }
}

/**
 * Map one standalone usage total (background calls or a subagent tree) onto
 * the totals-row shape so the table renders it with the same metric cells.
 * @param usage - disjoint provider usage buckets.
 * @returns totals with only token columns measured; timing columns are absent.
 */
export function totalsFromUsageBuckets(usage: UsageBucketTotals): StatsTotals {
  const context = usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  return {
    turnCount: 0,
    stepCount: 0,
    context,
    output: usage.outputTokens,
    cacheHit: context > 0 ? Math.min(1, usage.cacheReadTokens / context) : null,
    cacheRead: usage.cacheReadTokens,
    cacheWrite: usage.cacheWriteTokens,
    cacheContext: context,
    ttft: null,
    ttftPending: 0,
    model: null,
    modelPending: 0,
    tps: null,
    tool: null,
    toolPending: 0,
    toolWall: null,
    wall: null,
  }
}
