/**
 * Automatic compaction (v2 fold / legacy summarize) as a transcript card.
 *
 * A compaction is a durable transaction: `compaction/start` opens it,
 * `compaction/summary` carries the readable compartment + Keeper block text and
 * the route, `compaction/end` closes it, and the log-only
 * `compaction/telemetry` record adds the trigger, measured tokens and duration.
 * Grouping those events by `compactionId` gives the card its exact position and
 * every fact without a second store. Manual `/compact` keeps its existing
 * command row (`command.ts`) and is excluded here through `sourceCommandId`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {
  CompactionDetails, CompactionSummaryNode, ConversationMatch, ConversationNodeContext, ConversationNodeDefinition, FoldSummary,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-compaction/types'
import { chatNode } from './common.ts'

declare module '../contract/chat-nodes.ts' {
  interface ChatNodeDataMap {
    /** Automatic compaction card. */
    compaction: CompactionSummaryNode | CompactionProgress
  }
}

export type CompactionProgress = {
  readonly kind: 'compaction-progress'
} & (
  | { readonly status: 'running' }
  | { readonly status: 'interrupted' }
  | { readonly status: 'ended'; readonly error?: string }
)

interface CompactionState {
  readonly start?: ConversationMatch
  readonly summary?: ConversationMatch
  readonly end?: ConversationMatch
  readonly telemetry?: ConversationMatch
}

/** A compaction identity is usable only when it is a non-empty string. */
function validId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0
}

/** Fold summary header written by the v2 engine. */
const FOLD_HEADER = /^Folded turns (\d+)[–-](\d+) into (\d+) compartment\(s\) \((Keeper|deterministic|mixed), ([\d.]+)s\)/u

/** Parse the readable fold facts out of the summary text. */
function parseFold(text: string): FoldSummary | undefined {
  const match = FOLD_HEADER.exec(text)
  if (match === null) return undefined
  return {
    fromTurn: Number(match[1]),
    toTurn: Number(match[2]),
    compartments: Number(match[3]),
    tier: match[4] as FoldSummary['tier'],
    seconds: Number(match[5]),
  }
}

/** Build the render node from the collected transaction evidence. */
function buildNode(context: ConversationNodeContext<CompactionState>): CompactionSummaryNode | null {
  const state = context.state
  const summary = state?.summary
  if (summary === undefined || summary.event.type !== 'compaction/summary') return null
  const data = summary.event.data
  const text = data.summary
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('\n')
  const fold = parseFold(text)
  const telemetry = state?.telemetry
  const telemetryData = telemetry?.event.type === 'compaction/telemetry' ? telemetry.event.data : undefined
  const start = state?.start
  const modelSwitch = start?.event.type === 'compaction/start' ? start.event.data.modelSwitch : undefined
  const keeper = fold !== undefined
    ? fold.tier !== 'deterministic'
    : (data.provider ?? '') !== '' || (data.model ?? '') !== ''
  const details: CompactionDetails = {
    trigger: telemetryData?.trigger ?? 'pressure',
    keeper,
    ...(telemetryData?.totalTokensBefore === undefined ? {} : { tokensBefore: telemetryData.totalTokensBefore }),
    ...(telemetryData?.totalTokensAfter === undefined ? {} : { tokensAfter: telemetryData.totalTokensAfter }),
    ...(telemetryData?.durationMs === undefined ? {} : { durationMs: telemetryData.durationMs }),
    ...(data.provider === undefined || data.provider === '' ? {} : { provider: data.provider }),
    ...(data.model === undefined || data.model === '' ? {} : { model: data.model }),
    ...(modelSwitch === undefined ? {} : { modelSwitch }),
    ...(telemetryData?.thresholdTokens === undefined ? {} : { thresholdTokens: telemetryData.thresholdTokens }),
    ...(telemetryData?.contextWindow === undefined ? {} : { contextWindow: telemetryData.contextWindow }),
    ...(telemetryData?.retainTokens === undefined ? {} : { targetTokens: telemetryData.retainTokens }),
    ...(telemetryData?.fixedTokens === undefined ? {} : { fixedTokens: telemetryData.fixedTokens }),
    ...(telemetryData?.configuredTargetTokens === undefined ? {} : { configuredTargetTokens: telemetryData.configuredTargetTokens }),
    ...(telemetryData?.targetReached === undefined ? {} : { targetReached: telemetryData.targetReached }),
    ...(telemetryData?.targetUnreachableReason === undefined ? {} : { targetUnreachableReason: telemetryData.targetUnreachableReason }),
    ...(telemetryData?.eligibleTurns === undefined ? {} : { eligibleTurns: telemetryData.eligibleTurns }),
    ...(telemetryData?.reclaimTokens === undefined ? {} : { reclaimTokens: telemetryData.reclaimTokens }),
    ...(telemetryData?.keeperRoute === undefined ? {} : { keeperRoute: telemetryData.keeperRoute }),
    ...(telemetryData?.keeperFailure === undefined ? {} : { keeperFailure: telemetryData.keeperFailure }),
    ...(telemetryData?.keeperStatus === undefined ? {} : { keeperStatus: telemetryData.keeperStatus }),
  }
  const shadowedItemCount = Array.isArray(data.shadowedSeqs)
    && data.shadowedSeqs.every(seq => Number.isSafeInteger(seq) && seq >= 0)
    ? data.shadowedSeqs.length
    : null
  const shadowedTokenCount = Number.isSafeInteger(data.shadowedTokenCount) && data.shadowedTokenCount >= 0
    ? data.shadowedTokenCount
    : null
  return {
    kind: 'compaction',
    seq: summary.event.seq,
    time: summary.event.time,
    summaryEventSeq: summary.event.seq,
    shadowedItemCount,
    shadowedTokenCount,
    ...(fold === undefined ? {} : { fold }),
    details,
    ...(text.length === 0 ? {} : { bodyAvailable: true }),
  }
}

/** Automatic compaction card; manual `/compact` is owned by the command row. */
export const compactionDefinition: ConversationNodeDefinition<CompactionState> = {
  kind: 'compaction',
  target: 'chat',
  match: (event) => {
    if (event.type === 'compaction/start') {
      if (event.data.sourceCommandId !== undefined || !validId(event.data.compactionId)) return null
      return { id: event.data.compactionId, role: 'start' }
    }
    if (event.type === 'compaction/summary' || event.type === 'compaction/end') {
      if (event.data.sourceCommandId !== undefined || !validId(event.data.compactionId)) return null
      return { id: event.data.compactionId, role: 'update' }
    }
    if (event.type === 'compaction/telemetry') {
      return validId(event.data.compactionId) ? { id: event.data.compactionId, role: 'update' } : null
    }
    return null
  },
  start: (_context, match) => ({ start: match }),
  update: (context, match) => {
    if (match.event.type === 'compaction/summary') return { ...context.state, summary: match }
    if (match.event.type === 'compaction/end') return { ...context.state, end: match }
    // Keep the transaction-time record: the lazy `after` phase carries cache
    // counters only and would otherwise erase the trigger/token/duration facts.
    if (match.event.type === 'compaction/telemetry') {
      return match.event.data.phase === 'end' ? { ...context.state, telemetry: match } : context.state
    }
    return context.state
  },
  buildViewNode: (context) => {
    const node = buildNode(context)
    return node === null ? null : chatNode(context, 'compaction', node.seq, node)
  },
}

export function registerCompactionConversationNode(ctx: Context): void {
  ctx.uiConversation.events.register(compactionDefinition)
}
