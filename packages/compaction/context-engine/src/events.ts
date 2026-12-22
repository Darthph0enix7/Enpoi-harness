/**
 * Additive `context/fold-prepared` session event (D3 §4 M3, §16.6).
 *
 * A prepared fold is persisted so a host restart mid-preparation can validate
 * it for staleness and either apply it at the next apply moment or discard it.
 * The payload is log-only and always written with the `ignorable` envelope
 * marker, exactly like the `context/*` events from the context store.
 *
 * @module @deepseek-ai/dsh-context-engine/events
 */

import type { KeeperOutput } from './keeper-schema.ts'

/** Trigger that started a fold (D3 §14). */
export type ContextFoldTrigger =
  | 'soft'
  | 'hard'
  | 'holdTimeout'
  | 'modelSwitch'
  | 'overflow'
  | 'manual'

/** One prepared span turn. */
export interface ContextFoldPreparedTurn {
  turn: number
  seqs: number[]
  tokens: number
}

/** The span a prepared fold will replace. */
export interface ContextFoldPreparedSpan {
  fromTurn: number
  toTurn: number
  fromSeq: number
  toSeq: number
  seqs: number[]
  turns: ContextFoldPreparedTurn[]
  rawTokens: number
  /** Content digest of the spanned surface nodes; detects changed content. */
  digest?: string
}

/** One prepared chunk: a validated Keeper output or a deterministic body. */
export interface ContextFoldPreparedChunk {
  index: number
  /** Index into `spans` (defaults to the legacy single `span`, 0). */
  spanIndex?: number
  fromSeq: number
  toSeq: number
  seqs: number[]
  tokens: number
  /** Present when the LLM Keeper produced a validated result. */
  keeper?: KeeperOutput
  /** Present when the deterministic builder produced the compartment. */
  deterministic?: {
    id: string
    title: string
    tokens: number
  }
}

/** Complete `context/fold-prepared` payload. */
export interface ContextFoldPreparedEventData {
  trigger: ContextFoldTrigger
  window: number
  soft: number
  hard: number
  target: number
  /** Combined span summary; old logs carry only this field. */
  span: ContextFoldPreparedSpan
  /**
   * All spans folded by one transaction, oldest first. Optional for old logs
   * with a single `span`; when absent the reader uses `[span]`.
   */
  spans?: ContextFoldPreparedSpan[]
  chunks: ContextFoldPreparedChunk[]
  deterministic: boolean
  /** Spans prepared after a stale discard; used for the one-retry rule. */
  attempt: number
  preparedAt: number
  /** Measured fixed layers (system, tools, L3, board) at plan time. */
  fixedTokens?: number
  /** Configured post-fold target before the fixed-layer floor was applied. */
  configuredTarget?: number
  /** Whether the planned span can reach the (raised) target. */
  targetReached?: boolean
  /** Finished L4 turns available to the plan. */
  eligibleTurns?: number
  /** Surface tokens the span would reclaim (raw minus compartment). */
  reclaimTokens?: number
  /** Resolved raw-tail budget the plan was prepared with. */
  tail?: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * One prepared (not yet applied) fold. Log-only and ignorable; a restarted
     * host validates the span against the current surface before applying it.
     */
    'context/fold-prepared': { readonly prepared: ContextFoldPreparedEventData }
  }
}
