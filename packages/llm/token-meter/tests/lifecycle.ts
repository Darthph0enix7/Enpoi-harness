/** Shared lifecycle helpers for token-meter projection fixtures. */
import type { CommandId } from '@deepseek-ai/dsh-commands'
import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

/** The turn number of the currently open turn, or null between turns. */
export function openTurnNumber(session: Session): number | null {
  const events = session.snapshotEvents()
  const start = events.findLast(event => event.type === 'turn/start')
  if (start?.type !== 'turn/start') return null
  const end = events.findLast(event => event.type === 'turn/end')
  return end !== undefined && end.seq > start.seq ? null : start.data.turn
}

/** Summary facts a fixture supplies; the bracket owns the compaction identity. */
export interface CompactionSummaryFacts {
  summary: SessionEvent<'compaction/summary'>['data']['summary']
  shadowedRange: SessionEvent<'compaction/summary'>['data']['shadowedRange']
  shadowedSeqs: SessionEvent<'compaction/summary'>['data']['shadowedSeqs']
  shadowedTokenCount: number
  provider: string
  model: string
  maxTokens?: number
  usage?: NonNullable<SessionEvent<'compaction/summary'>['data']['usage']>
  summarizationFailure?: NonNullable<SessionEvent<'compaction/summary'>['data']['summarizationFailure']>
}

/**
 * Append a complete compaction bracket around one summary payload. The append
 * surface requires the start, summary, and end to share their compaction id,
 * source command, and owning turn.
 */
export function appendCompactionSummary(
  session: Session,
  compactionId: CompactionId,
  summary: CompactionSummaryFacts,
  options: { turn?: number | null; sourceCommandId?: CommandId } = {},
): void {
  const turn = options.turn !== undefined ? options.turn : openTurnNumber(session)
  const source = options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId }
  session.append('compaction/start', { compactionId, turn, ...source })
  session.append('compaction/summary', { compactionId, ...source, ...summary })
  session.append('compaction/end', { compactionId, turn, ...source })
}
