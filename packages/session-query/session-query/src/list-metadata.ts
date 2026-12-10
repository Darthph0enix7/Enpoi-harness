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
  const participant = event.data.source.participant as {
    readonly kind?: unknown
    readonly name?: unknown
    readonly device?: unknown
    readonly label?: unknown
  } | undefined
  if (participant?.kind !== 'peer') return current
  // The Host writes the pair-store alias it knows the caller by as `label`;
  // older records fall back to the caller's own name, then a short id. A raw
  // peer device UUID is never shown while a readable name exists.
  const label = typeof participant.label === 'string' && participant.label !== '' ? participant.label : undefined
  const name = typeof participant.name === 'string' && participant.name !== '' ? participant.name : undefined
  const device = typeof participant.device === 'string' && participant.device !== '' ? participant.device : undefined
  const display = label ?? name ?? (device === undefined ? undefined : device.slice(0, 8))
  if (display === undefined) return current
  if (current?.includes(display) === true) return current
  const next = [...current ?? [], display].slice(0, PEER_PARTICIPANT_LIMIT)
  return next
}

/** Blankness, latest human-prompt time, and peer display labels; state version 2. */
export const sessionListMetadataDefinition = {
  key: 'sessionListMetadata',
  stateSchema: sessionListMetadataSchema,
  init: () => ({ blank: true, lastPromptAt: null }),
  apply: applySessionListMetadata,
  wire: { viewSchema: sessionListMetadataSchema, view: state => state },
  stateVersion: 2,
} satisfies ProjectionDefinition<'sessionListMetadata', SessionListMetadata>
