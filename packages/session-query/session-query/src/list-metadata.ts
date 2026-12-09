/** Session-list metadata projection definition registered by `SessionQueryEngine`. */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type { SessionListMetadata } from './types.ts'

/** Bound on distinct peer devices retained for a sidebar badge. */
const PEER_PARTICIPANT_LIMIT = 8

const sessionListMetadataSchema: z.ZodType<SessionListMetadata> = z.object({
  blank: z.boolean(),
  lastPromptAt: z.number().nullable(),
  peerParticipants: z.array(z.string()).max(PEER_PARTICIPANT_LIMIT).optional(),
})

/** Advance blankness and human-prompt recency without retaining history. */
function applySessionListMetadata(
  state: SessionListMetadata,
  event: SessionEvent,
): SessionListMetadata {
  const blank = state.blank && event.type !== 'turn/start'
  const lastPromptAt = event.type === 'user/message' && event.data.source.kind === 'user'
    ? event.time
    : state.lastPromptAt
  const peerParticipants = peerParticipantsAfter(state.peerParticipants, event)
  return blank === state.blank && lastPromptAt === state.lastPromptAt
    && peerParticipants === state.peerParticipants
    ? state
    : { blank, lastPromptAt, ...(peerParticipants === undefined ? {} : { peerParticipants }) }
}

/** Append one peer device when an attributed prompt first names it. */
function peerParticipantsAfter(
  current: readonly string[] | undefined,
  event: SessionEvent,
): readonly string[] | undefined {
  if (event.type !== 'user/message' || event.data.source.kind !== 'user') return current
  const participant = event.data.source.participant
  if (participant?.kind !== 'peer') return current
  const device = participant.device ?? participant.name
  if (current?.includes(device) === true) return current
  const next = [...current ?? [], device].slice(0, PEER_PARTICIPANT_LIMIT)
  return next
}

/** Blankness and latest human-prompt time folded per Session; persisted at state version 1. */
export const sessionListMetadataDefinition = {
  key: 'sessionListMetadata',
  stateSchema: sessionListMetadataSchema,
  init: () => ({ blank: true, lastPromptAt: null }),
  apply: applySessionListMetadata,
  wire: { viewSchema: sessionListMetadataSchema, view: state => state },
  stateVersion: 1,
} satisfies ProjectionDefinition<'sessionListMetadata', SessionListMetadata>
