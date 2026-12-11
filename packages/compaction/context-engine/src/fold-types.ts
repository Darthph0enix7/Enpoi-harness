/**
 * Shared shapes for the Phase-3 fold modules (M3/M4/M5).
 *
 * A fold operates on the *surfaced* view of the session after digests and L5
 * stubs have been planned: one node per visible message with its retention
 * kind, text and token price. The modules are pure; a live caller (or the
 * replay bench) builds these records from the real surface.
 *
 * @module @deepseek-ai/dsh-context-engine/fold-types
 */

import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'

/** Visible node class after digest/stub planning. */
export type FoldNodeKind = 'U' | 'R' | 'S' | 'E' | 'trace' | 'N' | 'T' | 'K' | 'X'

/** One visible message inside a turn. */
export interface FoldNode {
  seq: SessionSeq
  kind: FoldNodeKind
  /** Surfaced text exactly as the model will see it. */
  text: string
  /** Token price supplied by the caller's meter. */
  tokens: number
  /** Original event, when the caller kept it for trace/appendix extraction. */
  event?: SessionEvent
}

/** One visible turn. */
export interface FoldTurn {
  turn: number
  nodes: readonly FoldNode[]
  finished: boolean
  startedAt?: number
  endedAt?: number
  /** Pre-built trace line; overrides event-derived tracing. */
  traceLine?: string
  /** Raw turn events, for trace/appendix and task-unit cut detection. */
  events?: readonly SessionEvent[]
}

/** One task-unit boundary that a span may prefer to cut at. */
export type TaskUnitCut = 'commit' | 'settledSubagent' | 'todoCompleted' | 'topicChange'

/** A contiguous run of oldest L4 turns selected for folding. */
export interface FoldSpan {
  turns: readonly FoldTurn[]
  fromTurn: number
  toTurn: number
  fromSeq: SessionSeq
  toSeq: SessionSeq
  /** Every visible node seq covered by the span. */
  seqs: readonly SessionSeq[]
  /** Raw token price of the visible span. */
  rawTokens: number
  /** Estimated compartment cost after the fold. */
  projectedTokens: number
  /** Cut preference that produced `toTurn`, when one applied. */
  cut?: TaskUnitCut
}

/** One chunk handed to the Keeper (or the deterministic builder). */
export interface FoldChunk {
  index: number
  turns: readonly FoldTurn[]
  fromSeq: SessionSeq
  toSeq: SessionSeq
  /** Every visible node seq covered by the chunk. */
  seqs: readonly SessionSeq[]
  tokens: number
}

/** Sum the token prices of a turn's visible nodes. */
export function turnTokens(turn: FoldTurn): number {
  return turn.nodes.reduce((total, node) => total + node.tokens, 0)
}

/** Sum the token prices of a span's visible nodes. */
export function spanTokens(turns: readonly FoldTurn[]): number {
  return turns.reduce((total, turn) => total + turnTokens(turn), 0)
}

/** First visible seq of a turn, when it has one. */
export function firstSeq(turns: readonly FoldTurn[]): SessionSeq | undefined {
  for (const turn of turns) {
    const node = turn.nodes[0]
    if (node !== undefined) return node.seq
  }
  return undefined
}

/** Last visible seq of a turn, when it has one. */
export function lastSeq(turns: readonly FoldTurn[]): SessionSeq | undefined {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const nodes = turns[index]?.nodes
    const node = nodes?.[nodes.length - 1]
    if (node !== undefined) return node.seq
  }
  return undefined
}

/** Every visible seq of a turn list, in surface order. */
export function collectSeqs(turns: readonly FoldTurn[]): SessionSeq[] {
  const seqs: SessionSeq[] = []
  for (const turn of turns) for (const node of turn.nodes) seqs.push(node.seq)
  return seqs
}
