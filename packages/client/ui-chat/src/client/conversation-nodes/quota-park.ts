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
  readonly windowMinutes?: unknown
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

/** Accept one recorded identifier, dropping blanks and the legacy unknown placeholder. */
function identifier(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.toLowerCase() === 'unknown') return undefined
  return trimmed
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** Positive finite quota window minutes, when the event carries them. */
function minutes(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** One recorded route field pair, omitting absent values from the state. */
function routeFields(data: QuotaEventData): { provider?: string; model?: string } {
  const provider = identifier(data.provider)
  const model = identifier(data.model)
  return {
    ...provider === undefined ? {} : { provider },
    ...model === undefined ? {} : { model },
  }
}

function parkedState(match: ConversationMatch, event: ReturnType<typeof quotaEvent>): QuotaParkState | undefined {
  if (event?.type !== 'quota/parked') return undefined
  const data = event.data
  const source = identifier(data.source)
  const windowMinutes = minutes(data.windowMinutes)
  return {
    phase: 'parked',
    ...routeFields(data),
    resetAt: count(data.resetAt),
    ...source === undefined ? {} : { source },
    ...windowMinutes === undefined ? {} : { windowMinutes },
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
        const resumedAt = count(data.resumedAt) || event.time
        return {
          phase: 'resumed',
          ...routeFields(data),
          resetAt: count(data.resetAt),
          turn: count(data.turn),
          step: count(data.step),
          seq: event.seq,
          time: event.time,
          ...resumedAt > 0 ? { resumedAt } : {},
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
    const provider = identifier(data.provider) ?? context.state.provider
    const model = identifier(data.model) ?? context.state.model
    const windowMinutes = minutes(data.windowMinutes) ?? context.state.windowMinutes
    const resumedAt = count(data.resumedAt) || event.time
    return {
      phase: 'resumed',
      ...provider === undefined ? {} : { provider },
      ...model === undefined ? {} : { model },
      resetAt: count(data.resetAt) || context.state.resetAt,
      ...context.state.source === undefined ? {} : { source: context.state.source },
      ...windowMinutes === undefined ? {} : { windowMinutes },
      ...resumedAt > 0 ? { resumedAt } : {},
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
