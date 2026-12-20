/**
 * Exact scalar surface-token fold shared by the context-pressure and
 * context-breakdown projections.
 *
 * Both projections keep the ordered list of surviving surface nodes with their
 * fixed-heuristic price. That is O(current surface), not O(log), and lets a
 * replacement compute its exact signed delta from the nodes it actually
 * shadows — regardless of which producer wrote the replacement. Producer
 * shadow-price events (`compaction/summary` / `compaction/prune`) remain
 * log-only telemetry and are intentionally not required for correctness.
 *
 * @module @deepseek-ai/dsh-token-meter/surface-projection
 */

import { deriveEventMessage, isSurfaceEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { estimateMessage } from './estimate.ts'

/** One surviving surface node's durable identity and heuristic price. */
export interface PricedSurfaceNode {
  readonly seq: SessionSeq
  readonly tokens: number
}

/** Result of folding one committed event onto the priced surface. */
export interface PricedSurfaceFold<N extends PricedSurfaceNode> {
  /** Surface nodes after the event (same reference when unchanged). */
  readonly nodes: N[]
  /** Signed change in the surface token total. */
  readonly deltaTokens: number
  /** Whether the event appended or replaced a surface node. */
  readonly changed: boolean
  /** Price of the inserted node, 0 when the event is not a surface change. */
  readonly insertedTokens: number
  /** Nodes removed by a replacement, in current surface order. */
  readonly removed: N[]
}

/**
 * Price one surface event with the fixed heuristic.
 * @param event - committed surface event.
 * @returns heuristic token count of the message the event contributes.
 */
export function estimateSurfaceEventTokens(event: SessionEvent): number {
  const message = deriveEventMessage(event)
  return message === null ? 0 : estimateMessage(message)
}

/**
 * Fold one event onto the ordered priced surface.
 *
 * Appends add the event's heuristic price. Replacements locate the exact
 * current surface range, subtract the surviving nodes it shadows, insert the
 * new node in place, and return the signed delta. Non-surface events leave the
 * surface unchanged.
 * @param nodes - current ordered surface node prices.
 * @param event - next committed event.
 * @param makeNode - build the consumer's node value for the new surface event.
 * @returns the updated nodes and exact signed token movement.
 * @throws when a replacement names a range absent from the current surface.
 */
export function foldSurfaceTokenNodes<N extends PricedSurfaceNode>(
  nodes: readonly N[],
  event: SessionEvent,
  makeNode: (tokens: number, seq: SessionSeq, event: SessionEvent) => N,
): PricedSurfaceFold<N> {
  if (!isSurfaceEvent(event)) {
    return { nodes: nodes as N[], deltaTokens: 0, changed: false, insertedTokens: 0, removed: [] }
  }
  const tokens = estimateSurfaceEventTokens(event)
  const node = makeNode(tokens, event.seq, event)
  const op = event.surfaceOp
  if (op === 'append') {
    return {
      nodes: [...nodes, node],
      deltaTokens: tokens,
      changed: true,
      insertedTokens: tokens,
      removed: [],
    }
  }
  const startIdx = nodes.findIndex(candidate => candidate.seq === op.startSeq)
  const endIdx = nodes.findIndex(candidate => candidate.seq === op.endSeq)
  if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
    throw new Error(
      `token surface: replace at seq ${String(event.seq)} has invalid current range ${String(op.startSeq)}-${String(op.endSeq)}`,
    )
  }
  const removed = nodes.slice(startIdx, endIdx + 1)
  const removedTokens = removed.reduce((total, candidate) => total + candidate.tokens, 0)
  const next = [...nodes]
  next.splice(startIdx, endIdx - startIdx + 1, node)
  return {
    nodes: next,
    deltaTokens: tokens - removedTokens,
    changed: true,
    insertedTokens: tokens,
    removed,
  }
}
