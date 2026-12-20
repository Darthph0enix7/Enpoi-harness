/**
 * Compaction vocabulary: the result type and the `compaction/*` session events.
 * Those declaration-merged events record the lock and summary inputs without entering the surface, so they are not
 * surface events; a separate replacement `user/message` carries the summary.
 * Backend packages own configuration and retention policy; see the
 * [compaction reference](../README.md#understand-the-implementation).
 * @module @deepseek-ai/dsh-compaction/types
 */

import type { ContentBlock, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { CompactionId } from './brand.ts'

export type { CompactionId }

/** Why one compaction transaction ran. */
export type CompactionTelemetryTrigger = 'pressure' | 'soft' | 'hard' | 'overflow' | 'modelSwitch' | 'manual'

/** Why a fold could not lower the working set to the effective target. */
export type CompactionTargetUnreachableReason = 'fixed-layers' | 'protected-tail' | 'barrier' | 'history'

/**
 * Bounded, independently readable compaction telemetry. This event is log-only
 * and always written with the `ignorable` envelope marker, so a reader that
 * does not know it resumes the session unchanged. `phase: 'end'` carries the
 * decision inputs and measured result; `phase: 'after'` is appended lazily by
 * the first completed request after the compaction and reports its provider
 * cache counters under the same `compactionId`.
 */
/** Fixed-layer floor breakdown in the same provider token scale as the fold. */
export interface CompactionFixedFloor {
  /** Total fixed layers that survive a fold. */
  total: number
  /** System prompt nodes. */
  systemPrompt: number
  /** Request tool-schema envelope. */
  toolSchemas: number
  /** Workspace/user instruction blocks. */
  instructions: number
  /** Runtime/reminder/skill-catalog/recall/keeper snapshot blocks. */
  reminders: number
  /** Older compartments/digests still on the surface. */
  derivedHistory: number
  /** Everything else that is not foldable in this plan. */
  other: number
}

/** Why the Keeper produced no compartment for a fold. */
export interface CompactionKeeperFailure {
  /** First failing provider/model (or the configured seat), when known. */
  provider?: string
  model?: string
  /** Human-readable failure chain across every attempted link. */
  reason: string
}

export interface CompactionTelemetryData {
  /** Stable identity shared with the compaction lifecycle events. */
  compactionId: CompactionId
  /** `end` is written with the transaction; `after` when the next request settles. */
  phase: 'end' | 'after'
  /** Trigger class that selected this transaction. */
  trigger: CompactionTelemetryTrigger
  /** Measured total prompt tokens before the cut, when known. */
  totalTokensBefore?: number
  /** Measured total prompt tokens after the committed cut, when known. */
  totalTokensAfter?: number
  /**
   * Provider-equivalent post-fold working set: the remaining surface plus tool
   * schemas priced under the pre-fold provider/heuristic token ratio. The
   * immediate meter reuses the previous request's usage anchor, so it can sit
   * above the next request's actual size; this is the honest target check.
   */
  projectedTokensAfter?: number
  /** Routed conversation window the pressure policy was resolved against. */
  contextWindow?: number
  /** Resolved pressure threshold for the routed conversation window. */
  thresholdTokens?: number
  /** Resolved retained-tail budget for the routed conversation window. */
  retainTokens?: number
  /** Measured fixed layers (system, tools, Keeper block, board) at plan time. */
  fixedTokens?: number
  /** Configured post-fold target before the fixed-layer floor was applied. */
  configuredTargetTokens?: number
  /** Whether the applied span can reach the effective target. */
  targetReached?: boolean
  /**
   * Why the post-fold working set stayed above the effective target:
   * `fixed-layers` (fixed layers alone exceed it), `protected-tail` (fixed
   * layers plus the protected recent turns exceed it), `barrier` (a live
   * instruction/step boundary split the planned span), or `history` (not
   * enough foldable history remained).
   */
  targetUnreachableReason?: CompactionTargetUnreachableReason
  /** Finished L4 turns available to the plan. */
  eligibleTurns?: number
  /** Surface tokens the applied span reclaimed (raw minus compartment). */
  reclaimTokens?: number
  /** Fold outcome tier (`Keeper`, `mixed`, or `deterministic`). */
  foldTier?: 'Keeper' | 'deterministic' | 'mixed'
  /**
   * Whether the Keeper produced compartments, failed with a recorded reason,
   * was skipped, timed out on the hold timer (deterministic floor applied while
   * the Keeper was still running), or finished late and upgraded an already
   * applied deterministic fold in place.
   */
  keeperStatus?: 'finished' | 'failed' | 'skipped' | 'timed-out' | 'late-upgrade'
  /** Failure facts when every Keeper link failed and the deterministic floor was used. */
  keeperFailure?: CompactionKeeperFailure
  /** Provider-scale breakdown of the irreducible fixed layers for this plan. */
  fixedFloor?: CompactionFixedFloor
  /** Which layer supplied the effective policy: `default`, `settings`, or `modelPolicy`. */
  policySource?: string
  /**
   * Which seat supplied the Keeper route and, when it was not the configured
   * seat, the group/provider the fallback used. Absent on historical records.
   */
  keeperRoute?: {
    /** `configured` = `context.keeper.chain`, `summarizer` = `personas.compaction`, `session` = conversation route. */
    source: 'configured' | 'summarizer' | 'session'
    /** Group id the configured or summariser seat named, when one did. */
    chain?: string
    /** First link of the resolved route. */
    provider?: string
    model?: string
  }
  /** Summarizer route the engine requested, before provider failover. */
  requestedProvider?: string
  requestedModel?: string
  /** Summarizer route that actually answered. Empty for a model-free stub. */
  answeredProvider?: string
  answeredModel?: string
  /** Wall-clock duration of the `compaction/start`…`compaction/end` bracket. */
  durationMs?: number
  /** Provider cache-read tokens of the last completed request before the cut. */
  cacheReadBefore?: number
  /** Provider cache-write tokens of the last completed request before the cut. */
  cacheWriteBefore?: number
  /** Provider cache-read tokens of the first completed request after the cut. */
  cacheReadAfter?: number
  /** Provider cache-write tokens of the first completed request after the cut. */
  cacheWriteAfter?: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Marks the start of a compaction — log-only, holds the lock until
     * `compaction/end`. A numbered owner is strictly enclosed by that open turn;
     * `null` identifies a standalone manual transaction between turns.
     */
    'compaction/start': {
      compactionId: CompactionId
      sourceCommandId?: CommandId
      turn: number | null
      /**
       * Set for the synchronous model-switch compaction: the target route the
       * fold is making room for, so the trajectory can label the transient row
       * instead of showing a bare compaction bracket.
       */
      modelSwitch?: { provider: string; model: string }
    }
    /**
     * Completed summary, its inputs, and its model call facts — log-only, no surfaceOp.
     * The summary content is in `data.summary`; the actual surface replacement
     * is performed by the immediately following `user/message` event that
     * shadows the compacted range. That adjacency is contractual — the
     * shadowed pricing fields are the replacement's shadow price, so a
     * consumer may pair a replacement with the metering event directly
     * before it (`compaction/prune` documents the shared protocol).
     */
    'compaction/summary': {
      compactionId: CompactionId
      sourceCommandId?: CommandId
      summary: ContentBlock[]
      shadowedRange: { start: SessionSeq; end: SessionSeq }
      shadowedSeqs: SessionSeq[]
      shadowedTokenCount: number
      /** The provider route that wrote the summary; empty for a deterministic model-free stub. */
      provider: string
      /**
       * The model that wrote the summary — the summarize call's envelope,
       * reported by the backend that made the call, logged so the one-shot
       * request is reconstructable from log + code and "which model wrote
       * this summary" has a durable answer (the reconstructability Agent Note).
       * Empty when the checkpoint came from a deterministic mechanical stub
       * (the failure ladder's model-free level) rather than a model.
       */
      model: string
      /** The generation cap the summarize call sent, when one applied. */
      maxTokens?: number
      /** Provider-reported token usage for the summarization request, when emitted. */
      usage?: TokenUsage
      /**
       * Bounded cause recorded when the summarizer failed and the deterministic
       * model-free stub replaced it — absent on every model-written summary and
       * on historical records. `code` is the stable failure class: the thrown
       * error's own `code` when it carried one (an `LlmError`/`HarnessError`
       * code), otherwise its constructor name, or `UNKNOWN` for a non-Error
       * throw. `message` is the rendered cause chain, truncated to a durable
       * audit length. Together they explain why a mechanical stub exists after
       * the fact, without the live journal.
       */
      summarizationFailure?: {
        /** Stable failure class: the error's own `code` when present, else its constructor name. */
        code: string
        /** Rendered failure message with its cause chain, truncated to a durable audit length. */
        message: string
      }
    } & (
      | {
        /** Complete provider output before the backend's safe summary projection. */
        rawOutput: ContentBlock[]
        /** Identifies exactly one call through this context's `ctx.llm.stream()`. */
        llmStreamCall: true
      }
      | {
        /** Optional complete output from an unmarked template, remote, or other summarizer. */
        rawOutput?: ContentBlock[]
        /** An unmarked summary does not identify a call through this context's LLM seam. */
        llmStreamCall?: never
      }
    )
    /**
     * Marks the end of a compaction — log-only, releases the lock. Its owner
     * matches `compaction/start`; `error` records an unsuccessful attempt.
     */
    'compaction/end': { compactionId: CompactionId; sourceCommandId?: CommandId; turn: number | null; error?: string }
    /**
     * Additive compaction telemetry, log-only and ignorable. Old readers skip
     * it; new projections that do not name it ignore it by default.
     */
    'compaction/telemetry': CompactionTelemetryData
    /**
     * Shadow price of one model-free prune replacement — log-only, no
     * surfaceOp. The shared shadow-price protocol: a surface `replace` event
     * is priced by the metering event immediately before it (`compaction/summary`
     * for a summarizing compaction, this event for a prune), which states the
     * heuristic token price of the exact replaced range so a pure consumer
     * can subtract it without retaining per-node prices. The replacement MUST
     * be appended synchronously right after this event.
     */
    'compaction/prune': {
      /** The replaced range's first and last surface-node seqs (a surface-position span, like {@link CompactionResult.shadowedRange}). */
      shadowedRange: { start: SessionSeq; end: SessionSeq }
      /** The seqs of all shadowed surface nodes, in surface order. */
      shadowedSeqs: SessionSeq[]
      /** Heuristic price of the shadowed content under the token-meter's fixed estimator. */
      shadowedTokenCount: number
    }
  }
}

/** Result of a successful compaction operation. */
export interface CompactionResult {
  /** Stable identity shared by this compaction's complete durable lifecycle. */
  compactionId: CompactionId
  /** Human command that initiated this compaction, when it was manual. */
  sourceCommandId?: CommandId
  /** The seq of the appended `compaction/start` event. */
  startSeq: SessionSeq
  /** The seq of the appended `compaction/summary` event. */
  summarySeq: SessionSeq
  /** The seq of the appended `compaction/end` event. */
  endSeq: SessionSeq
  /** The summary content blocks produced by the backend. */
  summary: ContentBlock[]
  /**
   * The surface-boundary pair that was shadowed: the seqs of the first
   * (`start`) and last (`end`) surface nodes of the replaced range. A
   * surface-POSITION span, not a numeric seq interval — after a prior replace
   * lands a fresh high-seq summary node at an older range's position, `start`
   * can be GREATER than `end`. {@link CompactionResult.shadowedSeqs} is the
   * authoritative set of shadowed nodes, in surface order.
   */
  shadowedRange: { start: SessionSeq; end: SessionSeq }
  /** The seqs of all shadowed surface nodes, in surface order. */
  shadowedSeqs: SessionSeq[]
  /** Estimated token count of the shadowed content. */
  shadowedTokenCount: number
}
