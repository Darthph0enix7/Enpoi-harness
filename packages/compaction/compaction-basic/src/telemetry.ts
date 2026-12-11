/**
 * Additive compaction telemetry: the small, log-only record that makes one
 * compaction decision auditable after the live journal is gone.
 *
 * @module @deepseek-ai/dsh-compaction-basic/telemetry
 */

import type { CompactionTelemetryData, CompactionTelemetryTrigger } from '@deepseek-ai/dsh-compaction'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ResolvedConfig } from './types.ts'
import type { CompactionSettingsValues } from './settings.ts'

/** Provider cache counters reported for one completed request. */
export interface RequestCacheCounters {
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
}

/** Inputs the engine knows at the trigger site and the transaction completes. */
export interface CompactionTelemetryPlan {
  readonly trigger: CompactionTelemetryTrigger
  readonly totalTokensBefore?: number
  readonly contextWindow?: number
  readonly thresholdTokens?: number
  readonly retainTokens?: number
  readonly policySource?: string
}

/**
 * Which layer supplied the effective pressure policy, for the telemetry
 * `policySource` field. An exact model override wins, then any live
 * `parameters.compaction` settings edit, then the shipped plugin default.
 * @param config - resolved config after live settings were overlaid.
 * @param settings - validated live settings values used for the overlay.
 * @param target - routed provider/model the policy was resolved for.
 * @returns `modelPolicy`, `settings`, or `default`.
 */
export function classifyPolicySource(
  config: ResolvedConfig,
  settings: CompactionSettingsValues,
  target: { readonly provider: string; readonly model: string },
): string {
  if (config.modelPolicies.some(policy => (
    policy.provider === target.provider && policy.model === target.model
  ))) return 'modelPolicy'
  return Object.keys(settings).length > 0 ? 'settings' : 'default'
}

/**
 * Provider cache counters from the newest completed assistant request before
 * one event position. Requests that carried no usage are skipped, so the result
 * describes the last request whose provider counters are actually known.
 * @param session - session whose log is scanned.
 * @param beforeSeqExclusive - exclusive upper bound, usually the compaction start seq.
 * @returns cache counters, or undefined when no assistant usage is present.
 */
export function lastRequestCacheBefore(
  session: Session,
  beforeSeqExclusive: SessionSeq,
): RequestCacheCounters | undefined {
  for (let index = beforeSeqExclusive - 1; index >= 0; index -= 1) {
    const event = session.eventAt(SessionSeq(index))
    if (event?.type !== 'assistant/message' || event.data.usage === undefined) continue
    const usage = event.data.usage
    if (usage.cacheReadTokens === undefined && usage.cacheWriteTokens === undefined) continue
    return {
      ...usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens },
      ...usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens },
    }
  }
  return undefined
}

/** Compact payload: every optional field is omitted rather than written as null. */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T
}

/**
 * Append one `compaction/telemetry` record. The event is always ignorable, so
 * an older reader that does not know the type skips it and resumes normally.
 * @param session - session receiving the record.
 * @param data - complete bounded telemetry payload.
 */
export function appendCompactionTelemetry(
  session: Session,
  data: CompactionTelemetryData,
): void {
  session.append('compaction/telemetry', compact(data), { ignorable: true })
}
