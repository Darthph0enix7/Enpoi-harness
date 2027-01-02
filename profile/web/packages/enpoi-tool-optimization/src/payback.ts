/**
 * Conservative payback math for automatic tool-optimization runs.
 *
 * Every input is measured from the session's own log: request count/fold,
 * prompt and output token usage, cache-read share, and the measured background
 * usage of earlier planner calls when present. Saving tokens are discounted to
 * cached-input price because schema bytes sit inside the cached prompt prefix;
 * planner input is charged at full input price. A prompt-cache rewrite is
 * charged only when a request has run since the last completed fold: the fold
 * itself already discarded the cached prefix, so a change applied before the
 * next request rewrites nothing that would not be rewritten anyway.
 *
 * @module dsh-enpoi-tool-optimization/payback
 */

import { eventData, type SessionLike } from './state.ts'

/**
 * Fraction of full input price charged for cached input saved on each future
 * request. Provider cache reads are ~10% of base input (Anthropic 0.1x, most
 * others comparable or higher); assuming the saved schema bytes are always
 * cache reads keeps the saving estimate a lower bound.
 */
export const CACHED_INPUT_DISCOUNT = 0.1

/** Fallback characters-per-token calibration when no message sample exists. */
export const DEFAULT_CHARS_PER_TOKEN = 4

/** Token and request profile measured from one session log. */
export interface SessionCostProfile {
  readonly requests: number
  readonly latestPromptTokens: number
  /** Prompt tokens cached again since the last completed fold; 0 while the fold's cache cut is still open. */
  readonly warmPromptTokens: number
  readonly averagePromptTokens: number
  readonly averageOutputTokens: number
  readonly cacheReadShare: number
  readonly charsPerToken: number
  readonly positiveFoldRequestCounts: readonly number[]
  readonly cautiousFutureRequests: number
  readonly plannerCalls: number
  readonly maxPlannerInputTokens: number
  readonly maxPlannerOutputTokens: number
}

/** Reasons the pre-planner payback gate can return. */
export type PaybackReason = 'ok' | 'no-removable-schema' | 'no-measured-requests' | 'cost-exceeds-saving'

/** Result of the conservative automatic payback estimate. */
export interface PaybackEvaluation {
  readonly ok: boolean
  readonly reason: PaybackReason
  readonly savingChars: number
  readonly charsPerToken: number
  readonly cachedInputDiscount: number
  readonly savingTokensPerRequest: number
  readonly futureRequests: number
  readonly expectedSavingTokens: number
  readonly plannerInputTokens: number
  readonly plannerOutputTokens: number
  readonly cacheRewriteTokens: number
  readonly totalCostTokens: number
  readonly measuredRequests: number
}

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/**
 * Measure the session's own token/request history for the payback estimate.
 * @param session - root session log.
 * @returns measured profile (zero fields when the log has no model usage).
 */
export function readSessionCostProfile(session: SessionLike): SessionCostProfile {
  let requests = 0
  let latestPromptTokens = 0
  let totalPromptTokens = 0
  let totalOutputTokens = 0
  let totalCacheReadTokens = 0
  let calibrationChars = 0
  let calibrationTokens = 0
  let foldRequests = 0
  const positiveFoldRequestCounts: number[] = []
  let plannerCalls = 0
  let maxPlannerInputTokens = 0
  let maxPlannerOutputTokens = 0

  for (let index = 0; index < session.seq; index += 1) {
    const event = session.eventAt(index)
    if (event === undefined) continue
    if (event.type === 'assistant/message') {
      const data = eventData(event)
      const usage = data?.['usage']
      if (usage === null || typeof usage !== 'object') continue
      const record = usage as Record<string, unknown>
      const input = finiteNonNegative(record['inputTokens'])
      const cacheRead = finiteNonNegative(record['cacheReadTokens'])
      const cacheWrite = finiteNonNegative(record['cacheWriteTokens'])
      const output = finiteNonNegative(record['outputTokens'])
      const prompt = input + cacheRead + cacheWrite
      requests += 1
      foldRequests += 1
      latestPromptTokens = prompt
      totalPromptTokens += prompt
      totalOutputTokens += output
      totalCacheReadTokens += cacheRead
      if (output > 0) {
        try {
          calibrationChars += JSON.stringify(data?.['message'] ?? '').length
          calibrationTokens += output
        } catch { /* unmeasurable message content */ }
      }
      continue
    }
    if (event.type === 'compaction/end') {
      const data = eventData(event)
      if (data?.['error'] === undefined) {
        if (foldRequests > 0) positiveFoldRequestCounts.push(foldRequests)
        foldRequests = 0
      }
      continue
    }
    if (event.type === 'llm/background-usage') {
      const data = eventData(event)
      if (data?.['source'] !== 'tool-optimization') continue
      const usage = data['usage']
      if (usage === null || typeof usage !== 'object') continue
      const record = usage as Record<string, unknown>
      const prompt = finiteNonNegative(record['inputTokens'])
        + finiteNonNegative(record['cacheReadTokens'])
        + finiteNonNegative(record['cacheWriteTokens'])
      const output = finiteNonNegative(record['outputTokens'])
      plannerCalls += 1
      if (prompt > maxPlannerInputTokens) maxPlannerInputTokens = prompt
      if (output > maxPlannerOutputTokens) maxPlannerOutputTokens = output
    }
  }

  const sortedFolds = [...positiveFoldRequestCounts].sort((left, right) => left - right)
  let cautiousFutureRequests = 0
  if (sortedFolds.length > 0) {
    // Lower quartile of measured requests per completed fold: cautious without
    // being pinned to a single empty or tiny fold.
    cautiousFutureRequests = sortedFolds[Math.floor((sortedFolds.length - 1) * 0.25)] ?? 0
  } else if (requests > 0) {
    // No completed fold interval yet: take half the measured requests so far.
    cautiousFutureRequests = Math.floor(requests / 2)
  }

  const measuredRatio = calibrationTokens > 0 && calibrationChars > 0 ? calibrationChars / calibrationTokens : 0
  const charsPerToken = measuredRatio >= 1 && measuredRatio <= 12 ? measuredRatio : DEFAULT_CHARS_PER_TOKEN
  const averageOutputTokens = requests > 0 ? totalOutputTokens / requests : 0
  const averagePromptTokens = requests > 0 ? totalPromptTokens / requests : 0
  const cacheReadShare = totalPromptTokens > 0 ? totalCacheReadTokens / totalPromptTokens : 0

  return {
    requests,
    latestPromptTokens,
    warmPromptTokens: foldRequests > 0 ? latestPromptTokens : 0,
    averagePromptTokens,
    averageOutputTokens,
    cacheReadShare,
    charsPerToken,
    positiveFoldRequestCounts: sortedFolds,
    cautiousFutureRequests: Math.max(0, Math.floor(cautiousFutureRequests)),
    plannerCalls,
    maxPlannerInputTokens,
    maxPlannerOutputTokens,
  }
}

/**
 * Evaluate the conservative automatic payback inequality.
 * @param input - measured profile, largest (or projected) saving chars and planner request chars.
 * @returns decision and every term used so telemetry can explain a skip.
 */
export function evaluateAutomaticPayback(input: {
  readonly profile: SessionCostProfile
  readonly reductionChars: number
  readonly plannerInputChars: number
}): PaybackEvaluation {
  const { profile } = input
  const reductionChars = Math.max(0, finiteNonNegative(input.reductionChars))
  const charsPerToken = profile.charsPerToken > 0 ? profile.charsPerToken : DEFAULT_CHARS_PER_TOKEN
  const savingTokensPerRequest = (reductionChars / charsPerToken) * CACHED_INPUT_DISCOUNT
  const futureRequests = profile.cautiousFutureRequests
  const expectedSavingTokens = savingTokensPerRequest * futureRequests
  const computedPlannerInputTokens = Math.max(0, Math.ceil(finiteNonNegative(input.plannerInputChars) / charsPerToken))
  const plannerInputTokens = Math.max(computedPlannerInputTokens, profile.maxPlannerInputTokens)
  const plannerOutputTokens = profile.plannerCalls > 0
    ? profile.maxPlannerOutputTokens
    : Math.ceil(profile.averageOutputTokens)
  const cacheRewriteTokens = Math.max(0, Math.floor(profile.warmPromptTokens))
  const totalCostTokens = plannerInputTokens + plannerOutputTokens + cacheRewriteTokens

  let reason: PaybackReason = 'ok'
  if (reductionChars <= 0) reason = 'no-removable-schema'
  else if (profile.requests <= 0 || futureRequests <= 0) reason = 'no-measured-requests'
  else if (expectedSavingTokens <= totalCostTokens) reason = 'cost-exceeds-saving'

  return {
    ok: reason === 'ok',
    reason,
    savingChars: reductionChars,
    charsPerToken,
    cachedInputDiscount: CACHED_INPUT_DISCOUNT,
    savingTokensPerRequest,
    futureRequests,
    expectedSavingTokens,
    plannerInputTokens,
    plannerOutputTokens,
    cacheRewriteTokens,
    totalCostTokens,
    measuredRequests: profile.requests,
  }
}

/** Compact telemetry projection of one evaluation (bounded numbers). */
export function paybackTelemetry(evaluation: PaybackEvaluation): Record<string, number | string> {
  return {
    reason: evaluation.reason,
    savingChars: Math.round(evaluation.savingChars),
    savingTokensPerRequest: Math.round(evaluation.savingTokensPerRequest),
    cachedInputDiscount: evaluation.cachedInputDiscount,
    futureRequests: evaluation.futureRequests,
    expectedSavingTokens: Math.round(evaluation.expectedSavingTokens),
    plannerInputTokens: Math.round(evaluation.plannerInputTokens),
    plannerOutputTokens: Math.round(evaluation.plannerOutputTokens),
    cacheRewriteTokens: Math.round(evaluation.cacheRewriteTokens),
    totalCostTokens: Math.round(evaluation.totalCostTokens),
    charsPerToken: Math.round(evaluation.charsPerToken * 100) / 100,
  }
}
