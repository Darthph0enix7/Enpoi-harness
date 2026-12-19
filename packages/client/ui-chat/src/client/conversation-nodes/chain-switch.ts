import type { Context } from '@deepseek-ai/cordis'
import type {
  ConversationNodeDefinition, ChainSwitchNode,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-llm'
import { chatNode } from './common.ts'

declare module '../contract/chat-nodes.ts' {
  interface ChatNodeDataMap {
    /** Visible notice that a stalled stream was retried on another group member. */
    'chain-switch': ChainSwitchNode
  }
}

interface ChainSwitchState {
  readonly node: ChainSwitchNode
}

function isChainSwitchEvent(event: { type: string; data: unknown }): boolean {
  if (event.type !== 'llm/chain-switched') return false
  const data = event.data as Record<string, unknown> | null
  return data !== null && typeof data === 'object'
    && typeof data['message'] === 'string'
    && typeof data['turn'] === 'number'
    && typeof data['step'] === 'number'
}

/** Model-group stall-switch notice Definition. */
export const chainSwitchDefinition: ConversationNodeDefinition<ChainSwitchState> = {
  kind: 'chain-switch',
  target: 'chat',
  match: (event) => {
    if (!isChainSwitchEvent(event)) return null
    return { id: `chain-switch:${String(event.seq)}`, role: 'start' }
  },
  start: (_context, match) => {
    const data = match.event.data as {
      chain?: unknown
      turn: number
      step: number
      message: string
      from?: { provider?: unknown; model?: unknown }
      to?: { provider?: unknown; model?: unknown }
    }
    const route = (value: { provider?: unknown; model?: unknown } | undefined) => ({
      provider: typeof value?.provider === 'string' ? value.provider : '',
      model: typeof value?.model === 'string' ? value.model : '',
    })
    return {
      node: {
        kind: 'chain-switch',
        seq: match.event.seq,
        time: match.event.time,
        turn: data.turn,
        step: data.step,
        chain: typeof data.chain === 'string' ? data.chain : '',
        message: data.message,
        from: route(data.from),
        to: route(data.to),
      },
    }
  },
  update: context => context.state,
  buildViewNode: (context) => {
    const node = context.state?.node
    if (node === undefined) return null
    return chatNode(context, 'chain-switch', node.seq, node, { groupTree: 'process' })
  },
}

/** Register the model-group stall-switch notice node. */
export function registerChainSwitchConversationNode(ctx: Context): void {
  ctx.uiConversation.events.register(chainSwitchDefinition)
}
