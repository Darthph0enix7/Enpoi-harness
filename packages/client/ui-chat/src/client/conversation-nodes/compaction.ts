import type { Context } from '@deepseek-ai/cordis'
import type { CompactionSummaryNode, ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-compaction/types'

declare module '../contract/chat-nodes.ts' {
  interface ChatNodeDataMap {
    /** Row payload supported by the keyed renderer, but not emitted for automatic compaction. */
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

/** Automatic compaction is model-only; manual `/compact` owns its command row. */
export const compactionDefinition: ConversationNodeDefinition<Record<string, never>> = {
  kind: 'compaction',
  target: 'chat',
  match: () => null,
  start: () => ({}),
  update: context => context.state,
  buildViewNode: () => null,
}

export function registerCompactionConversationNode(ctx: Context): void {
  ctx.uiConversation.events.register(compactionDefinition)
}
