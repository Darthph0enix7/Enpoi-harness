import type { Context } from '@deepseek-ai/cordis'
import type {
  ConversationMatch, ConversationNodeContext, ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { QuotaParkChatData } from '../contract/chat-nodes.ts'
import { chatNode } from './common.ts'

declare module '../contract/chat-nodes.ts' {
  interface ChatNodeDataMap {
    /** Deterministic quota-reset park wait and its automatic resumption. */
    'quota-park': QuotaParkChatData
  }
}

interface QuotaEventData {
  readonly provider?: unknown
  readonly model?: unknown
  readonly resetAt?: unknown
  readonly source?: unknown
  readonly turn?: unknown
  readonly step?: unknown
  readonly outcome?: unknown
  readonly resumedAt?: unknown
}

interface QuotaParkState extends QuotaParkChatData {
  readonly active: boolean
}

/** Read one quota/parked or quota/resumed event structurally. */
function quotaEvent(event: ConversationMatch['event']): {
  type: 'quota/parked' | 'quota/resumed'
  data: QuotaEventData
  seq: number
  time: number
} | undefined {
  const raw = event as unknown as { type?: unknown; data?: unknown; seq?: number; time?: number }
  if (raw.type !== 'quota/parked' && raw.type !== 'quota/resumed') return undefined
  const data = typeof raw.data === 'object' && raw.data !== null ? raw.data as QuotaEventData : {}
  return {
    type: raw.type,
    data,
    seq: typeof raw.seq === 'number' ? raw.seq : 0,
    time: typeof raw.time === 'number' ? raw.time : 0,
  }
}

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function parkedState(match: ConversationMatch, event: ReturnType<typeof quotaEvent>): QuotaParkState | undefined {
  if (event?.type !== 'quota/parked') return undefined
  const data = event.data
  return {
    phase: 'parked',
    provider: text(data.provider, 'provider'),
    model: text(data.model, 'model'),
    resetAt: count(data.resetAt),
    source: text(data.source, 'provider-reset'),
    turn: count(data.turn),
    step: count(data.step),
    seq: event.seq,
    time: event.time,
    active: match.location.kind === 'unresolved',
  }
}

/** Quota-reset park wait Definition. */
export const quotaParkDefinition: ConversationNodeDefinition<QuotaParkState> = {
  kind: 'quota-park',
  target: 'chat',
  match: (event) => {
    const raw = event as unknown as { type?: unknown }
    if (raw.type !== 'quota/parked' && raw.type !== 'quota/resumed') return null
    return { id: 'quota-park', role: raw.type === 'quota/parked' ? 'start' : 'update' }
  },
  start: (context, match) => {
    const event = quotaEvent(match.event)
    const state = event === undefined ? undefined
      : event.type === 'quota/parked' ? parkedState(match, event)
        : undefined
    if (state === undefined) {
      // A resumed event without a prior parked record (truncated page) still
      // renders a compact resumed row.
      if (event?.type === 'quota/resumed') {
        const data = event.data
        return {
          phase: 'resumed',
          provider: text(data.provider, 'provider'),
          model: text(data.model, 'model'),
          resetAt: count(data.resetAt),
          source: text(data.source, 'provider-reset'),
          turn: count(data.turn),
          step: count(data.step),
          seq: event.seq,
          time: event.time,
          ...(data.outcome === 'cancelled' ? { outcome: 'cancelled' as const } : { outcome: 'reset' as const }),
          active: false,
        }
      }
      throw new Error('quota-park start requires a quota/parked event')
    }
    if (context.matches.length > 0) {
      // A later parked record replaces the previous wait state.
    }
    return state
  },
  update: (context, match) => {
    const event = quotaEvent(match.event)
    if (event === undefined) return context.state
    const data = event.data
    return {
      phase: 'resumed',
      provider: text(data.provider, context.state.provider),
      model: text(data.model, context.state.model),
      resetAt: count(data.resetAt) || context.state.resetAt,
      source: context.state.source,
      turn: count(data.turn) || context.state.turn,
      step: count(data.step) || context.state.step,
      seq: event.seq,
      time: event.time,
      ...(data.outcome === 'cancelled' ? { outcome: 'cancelled' as const } : { outcome: 'reset' as const }),
      active: false,
    }
  },
  buildViewNode: (context: ConversationNodeContext<QuotaParkState>) => {
    const state = context.state
    if (state === undefined) return null
    const { active: _active, ...data } = state
    return chatNode(context, 'quota-park', state.seq, data, { groupTree: 'turn' })
  },
}

/**
 * Register the quota-park conversation node.
 * @param ctx - owning UI Conversation context.
 */
export function registerQuotaParkConversationNode(ctx: Context): void {
  ctx.uiConversation.events.register(quotaParkDefinition)
}
