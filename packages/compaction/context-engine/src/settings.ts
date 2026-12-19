/**
 * The `context.*` settings namespace and its shipped defaults (D3 §13).
 *
 * The schema is declared with the repository's schemastery library, so a plugin
 * entry can expose it exactly like every other loader namespace. The pure
 * helpers in this package read resolved values; they never perform I/O.
 *
 * @module @deepseek-ai/dsh-context-engine/settings
 */

import z from '@deepseek-ai/schemastery'

/** Engine selector; legacy stays the fallback until v2 is released. */
export type ContextEngineMode = 'legacy' | 'v2'

/** `auto` asks the resolver to scale a value from the soft budget. */
export type AutoNumber = number | 'auto'

/** Embedding model, dimension, thread, or RSS selection. */
export type AutoString = string

/** Budget override fields. Any field replaces the curve output for its scope. */
export interface ContextBudgetOverride {
  soft?: number
  hard?: number
  target?: number
  tail?: number
  board?: number
  keeper?: number
  digestBatch?: number
  tailToolKeep?: AutoNumber
  spillInline?: AutoNumber
}

/** Budget settings. */
export interface ContextBudgetSettings {
  rMax: number
  rMin: number
  w0: number
  w1: number
  /**
   * Exponent shaping the soft-limit curve between `w0` and `w1`.
   *
   * `1` keeps the D3 linear-in-log2 interpolation; values above 1 hold the
   * share higher across small/medium windows and drop closer to `rMin` only at
   * the far end, below 1 the inverse. It is a pure shape knob: the endpoints
   * `rMax`/`rMin` still pin the curve at `w0`/`w1`.
   */
  exponent: number
  /** @deprecated Hard is now a window share; kept for stored-config compat. */
  hardFactor: number
  safetyMarginRatio: number
  /** Hard limit as a share of the effective window (owner-facing). */
  hardRatio: number
  /** @deprecated Use {@link targetRatio}; kept for stored-config compat. */
  postFoldRatio: number
  /** Working-set target after a fold as a share of soft (owner-facing). */
  targetRatio: number
  tailRatio: number
  tailToolKeep: AutoNumber
  digestBatchRatio: number
  /**
   * Minimum working room above the measured fixed layers (system, tools, L3,
   * board). When the configured soft limit is below `fixed + minWorkingTokens`
   * the live budget raises soft/hard so a fold has a reachable target.
   */
  minWorkingTokens: number
  /**
   * Smallest reclaim a soft-limit fold must make to be worth applying, as a
   * share of the effective soft limit. When fixed layers dominate the surface
   * the target is unreachable and the oldest finished turns may only reclaim a
   * few thousand tokens; applying that fold would repeat again almost
   * immediately (W59 fold churn). Such a fold is skipped and reported instead.
   */
  minFoldReclaimRatio: number
  /**
   * Turns a soft-limit fold must wait after the previous applied fold. Hard,
   * overflow and model-switch folds ignore it. A fixed-dominated surface that
   * still reclaims a meaningful span therefore folds at a bounded cadence
   * instead of once per message.
   */
  minFoldIntervalTurns: number
  overrides: Record<string, ContextBudgetOverride>
}

/** Keeper settings. */
export interface ContextKeeperSettings {
  enabled: boolean
  chain: string
  holdTimeoutSec: number
  /**
   * Per-attempt wall-clock ceiling: a link that has not completed its reply
   * within this many seconds is aborted and the chunk fails over to the next
   * chain member. Keeps one stalled provider from consuming `holdTimeoutSec`.
   */
  requestTimeoutSec: number
  /**
   * Per-attempt first-byte deadline: a link that yields no stream chunk within
   * this many seconds is aborted and the chunk moves to the next member. `0`
   * disables the separate deadline (only the total attempt ceiling applies).
   */
  firstByteTimeoutSec: number
  /**
   * Per-attempt idle deadline: once a link has started answering, this many
   * seconds without another chunk aborts the attempt and fails over. `0`
   * disables the separate deadline.
   */
  idleTimeoutSec: number
  /**
   * Cooldown for a Keeper chain link that failed with a dead-seat error
   * (authentication, permission, or an ended subscription). A dead link is
   * skipped immediately by later folds/chunks until the cooldown expires and
   * failover continues down the chain instead of falling back to deterministic.
   */
  deadLinkCooldownSec: number
  /**
   * Short cooldown for a soft failure (per-attempt timeout/idle expiry or
   * rate limit): the link is skipped for later chunks/folds while a healthy
   * member may carry the work, but it is never marked dead.
   */
  softFailureCooldownSec: number
  /**
   * How many full passes across the resolved Keeper link list (configured
   * chain members, then summariser seat, then the session route) run before
   * the chunk is declared failed.
   */
  failoverRounds: number
  /**
   * Per-attempt output token cap for one Keeper chunk reply. Reasoning models
   * spend tokens before the JSON, so a small cap yields an empty or truncated
   * reply that fails JSON parsing and falls back to the deterministic floor.
   */
  maxOutputTokens: number
  retries: number
  /**
   * Target input tokens per Keeper chunk. A large folded span is split into
   * chunks of at most this size (and never above the answering member's input
   * budget) so the Keeper finishes well inside `holdTimeoutSec`; the chunks run
   * with `concurrency` parallel calls and their outputs merge back into the
   * compartment set.
   */
  chunkTokens: number
  /** Maximum Keeper chunk calls in flight at once. */
  concurrency: number
  /** Chunks at or below this size skip the "output smaller than chunk" rule. */
  outputFloorTokens: number
  inputBudgetRatio: number
  upgradeDeterministic: boolean
  blockRatio: number
  blockMin: number
  blockMax: number
}

/** Model-switch compaction settings. */
export interface ContextModelSwitchSettings {
  /** Overall Keeper budget for a synchronous switch fold; 0 disables the wait. */
  keeperTimeoutMs: number
}

/** Subagent context settings. */
export interface ContextSubagentSettings {
  /** Child folds use the deterministic floor by default (no Keeper spend). */
  keeper: 'deterministic' | 'keeper'
}

/** Compartment settings. */
export interface ContextCompartmentSettings {
  budgetRatio: number
  tierMinAgeEpochs: number
  tierMaxDepth: number
  pasteKeepChars: number
  detReportChars: number
  /** Separate budget for the deterministic facts appendix of one compartment. */
  factsTokens: number
}

/** Board settings. */
export interface ContextBoardSettings {
  ratio: number
  min: number
  max: number
  subagentsWrite: boolean
}

/** Recall settings. */
export interface ContextRecallSettings {
  hints: boolean
  hintCount: number
  hintTokens: number
  snippetChars: number
  preEditHints: boolean
  recencyHalfLifeDays: number
  supersedeSim: number
  expandMaxRatio: number
  annThreshold: number
}

/** Embedding settings. */
export interface ContextEmbeddingSettings {
  model: AutoString
  dims: AutoNumber
  threads: AutoNumber
  idleUnloadSec: number
  requestTimeoutMs: number
  maxRssMB: AutoNumber
  indexDuringTurns: boolean
  mirror: string | null
}

/** Media settings. */
export interface ContextMediaSettings {
  index: 'captions' | 'none'
  maxMB: number
}

/** Storage settings. */
export interface ContextStorageSettings {
  maxProjectMB: number
}

/** Spill settings. */
export interface ContextSpillSettings {
  inlineTokens: AutoNumber
  expireUnreferencedDays: number
}

/** Complete `context.*` settings document. */
export interface ContextSettings {
  enabled: boolean
  engine: ContextEngineMode
  budget: ContextBudgetSettings
  keeper: ContextKeeperSettings
  modelSwitch: ContextModelSwitchSettings
  subagents: ContextSubagentSettings
  compartments: ContextCompartmentSettings
  board: ContextBoardSettings
  recall: ContextRecallSettings
  embeddings: ContextEmbeddingSettings
  media: ContextMediaSettings
  storage: ContextStorageSettings
  spill: ContextSpillSettings
}

/** One budget override schema. */
export const BudgetOverrideSchema = z.object({
  soft: z.natural(),
  hard: z.natural(),
  target: z.natural(),
  tail: z.natural(),
  board: z.natural(),
  keeper: z.natural(),
  digestBatch: z.natural(),
  tailToolKeep: z.union([z.const('auto'), z.natural()]),
  spillInline: z.union([z.const('auto'), z.natural()]),
})

/** Schemastery validation for {@link ContextSettings}. */
export const contextSettingsSchema: z<ContextSettings> = z.object({
  enabled: z.boolean().default(true),
  engine: z.union([z.const('legacy'), z.const('v2')]).default('legacy'),
  budget: z.object({
    rMax: z.number().min(0).max(1).default(0.65),
    rMin: z.number().min(0).max(1).default(0.20),
    w0: z.natural().min(1).default(65_536),
    w1: z.natural().min(1).default(1_048_576),
    exponent: z.number().min(0.1).max(4).default(1),
    hardFactor: z.number().min(1).default(1.4),
    safetyMarginRatio: z.number().min(0).max(1).default(0.02),
    hardRatio: z.number().min(0.1).max(1).default(0.8),
    postFoldRatio: z.number().min(0).max(1).default(0.5),
    targetRatio: z.number().min(0.1).max(1).default(0.5),
    tailRatio: z.number().min(0).max(1).default(0.2),
    tailToolKeep: z.union([z.const('auto'), z.natural()]).default('auto'),
    digestBatchRatio: z.number().min(0).max(1).default(0.15),
    minWorkingTokens: z.natural().default(8_192),
    minFoldReclaimRatio: z.number().min(0).max(0.5).default(0.05),
    minFoldIntervalTurns: z.natural().default(3),
    overrides: z.dict(BudgetOverrideSchema).default({}),
  }).default({}),
  keeper: z.object({
    enabled: z.boolean().default(true),
    chain: z.string().default('free'),
    holdTimeoutSec: z.natural().default(600),
    requestTimeoutSec: z.natural().default(180),
    firstByteTimeoutSec: z.natural().default(45),
    idleTimeoutSec: z.natural().default(60),
    deadLinkCooldownSec: z.natural().default(1_800),
    softFailureCooldownSec: z.natural().default(60),
    failoverRounds: z.natural().min(1).default(2),
    maxOutputTokens: z.natural().default(16_000),
    retries: z.natural().default(1),
    chunkTokens: z.natural().min(100).default(16_000),
    concurrency: z.natural().min(1).max(8).default(2),
    /** Chunks at or below this size skip the "output smaller than chunk" rule. */
    outputFloorTokens: z.natural().default(768),
    inputBudgetRatio: z.number().min(0).max(1).default(0.5),
    upgradeDeterministic: z.boolean().default(true),
    blockRatio: z.number().min(0).max(1).default(0.04),
    blockMin: z.natural().default(2_000),
    blockMax: z.natural().default(16_000),
  }).default({}),
  modelSwitch: z.object({
    keeperTimeoutMs: z.natural().default(120_000),
  }).default({}),
  subagents: z.object({
    keeper: z.union([z.const('deterministic'), z.const('keeper')]).default('deterministic'),
  }).default({}),
  compartments: z.object({
    budgetRatio: z.number().min(0).max(1).default(0.18),
    tierMinAgeEpochs: z.natural().default(3),
    tierMaxDepth: z.natural().default(2),
    pasteKeepChars: z.natural().default(2_000),
    detReportChars: z.natural().default(2_000),
    factsTokens: z.natural().default(4_000),
  }).default({}),
  board: z.object({
    ratio: z.number().min(0).max(1).default(0.01),
    min: z.natural().default(600),
    max: z.natural().default(3_000),
    subagentsWrite: z.boolean().default(false),
  }).default({}),
  recall: z.object({
    hints: z.boolean().default(true),
    hintCount: z.natural().default(4),
    hintTokens: z.natural().default(800),
    snippetChars: z.natural().default(320),
    preEditHints: z.boolean().default(true),
    recencyHalfLifeDays: z.natural().default(30),
    supersedeSim: z.number().min(0).max(1).default(0.86),
    expandMaxRatio: z.number().min(0).max(1).default(0.05),
    annThreshold: z.natural().default(300_000),
  }).default({}),
  embeddings: z.object({
    model: z.union([z.const('auto'), z.string()]).default('auto'),
    dims: z.union([z.const('auto'), z.natural()]).default('auto'),
    threads: z.union([z.const('auto'), z.natural()]).default('auto'),
    idleUnloadSec: z.natural().default(300),
    requestTimeoutMs: z.natural().default(15_000),
    maxRssMB: z.union([z.const('auto'), z.natural()]).default('auto'),
    indexDuringTurns: z.boolean().default(false),
    mirror: z.union([z.string(), z.const(null)]).default(null),
  }).default({}),
  media: z.object({
    index: z.union([z.const('captions'), z.const('none')]).default('captions'),
    maxMB: z.natural().default(200),
  }).default({}),
  storage: z.object({
    maxProjectMB: z.natural().default(512),
  }).default({}),
  spill: z.object({
    inlineTokens: z.union([z.const('auto'), z.natural()]).default('auto'),
    expireUnreferencedDays: z.natural().default(30),
  }).default({}),
})

/** Validate and resolve a complete settings document with shipped defaults. */
export function resolveContextSettings(value: unknown = {}): ContextSettings {
  return contextSettingsSchema(value as ContextSettings | null | undefined)
}

/**
 * Prepared default-on switch for the v2 context engine **on new installs
 * only**. Existing installs keep their stored `context.engine`; an upgrade
 * never flips an engine the operator has not chosen. Flip this constant when
 * the v2 rollout is approved.
 */
export const V2_DEFAULT_FOR_NEW_INSTALLS = false

/**
 * Resolve settings for a brand-new install. When the new-install default is
 * enabled and the document does not name an engine, v2 is selected; any
 * explicit stored engine (legacy or v2) always wins.
 * @param value - the fresh settings document, usually `fresh-settings.yaml`.
 * @param enableV2Default - test seam; production reads {@link V2_DEFAULT_FOR_NEW_INSTALLS}.
 */
export function resolveNewInstallContextSettings(
  value: unknown = {},
  enableV2Default: boolean = V2_DEFAULT_FOR_NEW_INSTALLS,
): ContextSettings {
  const resolved = resolveContextSettings(value)
  if (!enableV2Default) return resolved
  const document = value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
  if (Object.hasOwn(document, 'engine')) return resolved
  return { ...resolved, engine: 'v2' }
}

/** Shipped defaults as a detached plain value. */
export function defaultContextSettings(): ContextSettings {
  return resolveContextSettings({})
}
