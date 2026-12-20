/**
 * Heuristic composition of the current retained surface, independent of route
 * image pricing and provider usage. The state keeps every surviving surface
 * node's fixed-heuristic price (and whether it is a system prompt) plus the
 * running surface total, so every replacement — compartment fold, digest,
 * stub, tier merge, system rewrite, runtime-context snapshot — computes its
 * exact signed movement from the nodes it actually shadows.
 */

import { z } from 'zod'
import { canonicalHeader, isSurfaceEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
// Type-only: the `compaction/*` SessionEventMap merges (shadow-price events).
import type {} from '@deepseek-ai/dsh-compaction'
import { estimateToolsTokens } from './estimate.ts'
import { foldSurfaceTokenNodes } from './surface-projection.ts'
// Type-only: the client projection key and value declaration.
import type {} from './projection.ts'

const tokenCount = z.number().int().nonnegative()
const sessionSeq = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).transform(SessionSeq)

const breakdownSchema = z.object({
  systemTokens: tokenCount,
  toolsTokens: tokenCount,
  messageTokens: tokenCount,
}).strict()

/** One surviving surface node: its durable seq, heuristic price, and system role. */
const surfaceNodeSchema = z.object({
  seq: sessionSeq,
  tokens: tokenCount,
  system: z.boolean(),
}).strict()

/** Plain-JSON checkpoint: ordered surviving node prices and the published breakdown. */
const contextBreakdownStateSchema = z.object({
  nodes: z.array(surfaceNodeSchema),
  surfaceTokens: tokenCount,
  breakdown: breakdownSchema,
}).strict()
type ContextBreakdownState = z.infer<typeof contextBreakdownStateSchema>
type BreakdownNode = ContextBreakdownState['nodes'][number]

/**
 * Context composition with every surviving nonempty system message classified
 * as system tokens; all other visible prices are messages. Appends and every
 * replacement update the ordered node list and derive the published split from
 * the exact surviving prices. Tools are priced from the latest request header.
 * No route pricing applies.
 */
export const contextBreakdownProjectionDefinition = {
  key: 'contextBreakdown',
  stateVersion: 8,
  stateSchema: contextBreakdownStateSchema,
  init: (): ContextBreakdownState => ({
    nodes: [],
    surfaceTokens: 0,
    breakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 0 },
  }),
  apply: (state, event) => {
    if (event.type === 'request/header') {
      const toolsTokens = estimateToolsTokens(canonicalHeader(event.data.header))
      if (toolsTokens === state.breakdown.toolsTokens) return state
      return { ...state, breakdown: { ...state.breakdown, toolsTokens } }
    }
    if (!isSurfaceEvent(event)) return state
    const fold = foldSurfaceTokenNodes<BreakdownNode>(
      state.nodes,
      event,
      (tokens, seq, nodeEvent) => ({ seq, tokens, system: nodeEvent.type === 'system/message' }),
    )
    if (!fold.changed) return state
    const surfaceTokens = Math.max(0, state.surfaceTokens + fold.deltaTokens)
    const removedSystem = fold.removed.reduce((sum, node) => sum + (node.system ? node.tokens : 0), 0)
    const insertedSystem = event.type === 'system/message' ? fold.insertedTokens : 0
    const systemTokens = Math.max(0, state.breakdown.systemTokens - removedSystem + insertedSystem)
    const messageTokens = Math.max(0, surfaceTokens - systemTokens)
    const breakdown = systemTokens === state.breakdown.systemTokens
      && messageTokens === state.breakdown.messageTokens
      ? state.breakdown
      : { systemTokens, toolsTokens: state.breakdown.toolsTokens, messageTokens }
    return { ...state, nodes: fold.nodes, surfaceTokens, breakdown }
  },
  wire: {
    viewSchema: breakdownSchema,
    view: state => state.breakdown,
    summary: false,
  },
} satisfies ProjectionDefinition<'contextBreakdown', ContextBreakdownState>
