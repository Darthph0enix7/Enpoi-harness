/**
 * Deterministic budget resolver (D3 §3).
 *
 * Every derived limit is a pure function of the effective input window, the
 * output reservation, the `context.budget` settings, and validated overrides.
 * Overrides replace the curve output for their scope; they are never multiplied
 * with it.
 *
 * @module @deepseek-ai/dsh-context-engine/budget
 */

import type {
  AutoNumber,
  ContextBudgetOverride,
  ContextBudgetSettings,
  ContextSettings,
} from './settings.ts'

/** Resolved per-session budgets. */
export interface ResolvedBudget {
  /** Effective input window the limits were resolved against. */
  window?: number
  /** Physical provider input ceiling (window - output reserve - safety). */
  maxHard?: number
  /** Soft pressure limit. */
  soft: number
  /** Absolute limit the working set must never exceed. */
  hard: number
  /** Working-set target after a fold. */
  target: number
  /** Raw tail (L5) budget. */
  tail: number
  /** Board (L6) block budget. */
  board: number
  /** Keeper (L3) block budget. */
  keeper: number
  /** Collapsible surplus that makes a digest batch worthwhile. */
  digestBatch: number
  /** Newest tool results kept verbatim inside a long turn. */
  tailToolKeep: number
  /** Inline spill threshold for one tool result. */
  spillInline: number
}

/** Budget after accounting for fixed layers that cannot be folded. */
export interface FixedLayerBudget {
  /** Effective limits to hand to the fold/digest planners. */
  budget: ResolvedBudget
  /** Whether soft/hard/target were raised above the configured values. */
  raised: boolean
  /** Configured soft limit before the fixed-layer floor. */
  configuredSoft: number
  /** Effective soft limit (`max(soft, floor + minWorking)`). */
  effectiveSoft: number
  /** Measured fixed layers (system + tools + L3 + board). */
  fixedTokens: number
  /** Protected raw tail that survives every fold (capped by `budget.tail`). */
  protectedTailTokens: number
  /** Minimum reachable post-fold surface (`fixedTokens + protectedTailTokens`). */
  floorTokens: number
  /** Whether target < soft < hard all fit inside the physical ceiling. */
  fits: boolean
  /** Protected tail tokens dropped to make the limits fit. */
  shrunkTailTokens: number
  /** Tokens by which fixed + working still overflow the ceiling (`0` when fits). */
  overflowTokens: number
}

/**
 * Raise a budget so its fold target is reachable above everything a fold
 * cannot reclaim, without ever exceeding the physical input ceiling.
 *
 * Fixed layers and the protected raw tail survive every fold. When their sum
 * leaves less than `minWorkingTokens` below soft, the protected tail is shrunk
 * first to fit the ceiling; soft/target are then lifted only inside the room
 * that remains. If fixed layers alone leave no working room, the returned
 * budget is clamped to the ceiling, `fits` is false and `overflowTokens` reports
 * the shortfall instead of emitting a hard limit above the model window.
 * @param budget - configured budget (with `maxHard`/`window` when available).
 * @param fixedTokens - measured fixed-layer price.
 * @param minWorkingTokens - desired working room above the protected floor.
 * @param protectedTailTokens - protected raw tail price (capped tail).
 * @returns effective budget, shrink/overflow facts and whether it was raised.
 */
export function raiseBudgetForFixedLayers(
  budget: ResolvedBudget,
  fixedTokens: number,
  minWorkingTokens: number,
  protectedTailTokens = 0,
): FixedLayerBudget {
  const fixed = Math.max(0, Math.round(fixedTokens))
  const requestedTail = Math.max(0, Math.round(protectedTailTokens))
  const working = Math.max(1, Math.round(minWorkingTokens))
  const margin = Math.max(1_280, working)
  const gap = Math.max(1, budget.hard - budget.soft)
  const ceiling = budget.maxHard ?? budget.window ?? Number.POSITIVE_INFINITY
  const compose = (tailTokens: number): {
    floor: number
    target: number
    soft: number
    hard: number
  } => {
    const floor = fixed + tailTokens
    const target = budget.target > floor
      ? budget.target
      : floor + margin
    const soft = Math.max(budget.soft, floor + working, target + margin)
    const hard = Math.max(budget.hard, soft + gap)
    return { floor, target, soft, hard }
  }
  let tail = requestedTail
  let shrunkTailTokens = 0
  let composed = compose(tail)
  if (Number.isFinite(ceiling) && composed.hard > ceiling) {
    // Shrink the protected tail first, keeping the largest tail whose raised
    // limits still fit the physical ceiling.
    let low = 0
    let high = tail
    let best = -1
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      if (compose(mid).hard <= ceiling) { best = mid; low = mid + 1 }
      else high = mid - 1
    }
    tail = best >= 0 ? best : 0
    shrunkTailTokens = requestedTail - tail
    composed = compose(tail)
  }
  const { floor } = composed
  let { target, soft, hard } = composed
  let fits = true
  if (Number.isFinite(ceiling) && hard > ceiling) {
    const max = Math.max(0, Math.floor(ceiling))
    hard = max
    if (soft >= hard) soft = Math.max(0, hard - 1)
    if (target >= soft) target = Math.max(0, soft - 1)
    if (floor >= hard || target < floor || target >= soft || soft >= hard) fits = false
  }
  const overflowTokens = fits
    ? 0
    : Math.max(1, Math.ceil(floor - Math.max(0, (Number.isFinite(ceiling) ? Math.floor(ceiling) : floor) - 2)))
  const raised = soft !== budget.soft || hard !== budget.hard || target !== budget.target
  return {
    budget: { ...budget, soft, hard, target },
    raised,
    configuredSoft: budget.soft,
    effectiveSoft: soft,
    fixedTokens: fixed,
    protectedTailTokens: tail,
    floorTokens: floor,
    fits,
    shrunkTailTokens,
    overflowTokens,
  }
}

/** One override scope. Later entries win only inside their own precedence. */
export interface BudgetOverrideScope {
  /** Session-scoped values (highest precedence). */
  session?: ContextBudgetOverride
  /** Agent-preset-scoped values. */
  preset?: ContextBudgetOverride
  /** Exact `<provider>/<model>` keyed values. */
  keyed?: Readonly<Record<string, ContextBudgetOverride>>
  /** Model-scoped values. */
  model?: ContextBudgetOverride
  /** Provider-scoped values (lowest precedence). */
  provider?: ContextBudgetOverride
  /** Provider/model identity used to select keyed/provider/model overrides. */
  identity?: { provider?: string; model?: string; preset?: string; session?: string }
}

/** Settings accepted by the resolver: the budget block alone or the full document. */
export type BudgetSettings = ContextBudgetSettings | ContextSettings

/** Input accepted by {@link resolveBudget}. */
export interface ResolveBudgetInput {
  /** Effective input window of the answering route, in tokens. */
  window: number
  /** Output reservation subtracted from the hard limit. */
  outputReserve?: number
  /** Validated `context.budget` settings (or the full `context` document). */
  settings: BudgetSettings
  /** Validated override scopes from model/provider/preset/session. */
  overrides?: BudgetOverrideScope
}

function budgetBlock(settings: BudgetSettings): ContextBudgetSettings {
  return 'budget' in settings ? settings.budget : settings
}

function blockRatio(settings: BudgetSettings, key: 'board' | 'keeper', field: string, fallback: number): number {
  if (!('board' in settings)) return fallback
  const block = settings[key] as unknown as Record<string, unknown>
  const value = block[field]
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function finiteNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0
}

/** Compute the soft-limit share `r(W)` from the log2 curve. */
export function budgetRatio(window: number, settings: BudgetSettings): number {
  const budget = budgetBlock(settings)
  const w = finiteNonNegative(window)
  if (w === 0 || budget.w1 <= budget.w0) return budget.rMax
  const progress = clamp(Math.log2(w / budget.w0) / Math.log2(budget.w1 / budget.w0), 0, 1)
  const exponent = typeof budget.exponent === 'number' && budget.exponent > 0 ? budget.exponent : 1
  const shaped = exponent === 1 ? progress : Math.pow(progress, exponent)
  return budget.rMax - (budget.rMax - budget.rMin) * shaped
}

/** Resolve the winning override object from every supplied scope. */
export function winningOverride(
  settings: BudgetSettings,
  overrides: BudgetOverrideScope | undefined,
): ContextBudgetOverride {
  if (overrides === undefined) return {}
  const budget = budgetBlock(settings)
  const identity = overrides.identity ?? {}
  const exactKey = identity.provider !== undefined && identity.model !== undefined
    ? `${identity.provider}/${identity.model}`
    : undefined
  return {
    ...(overrides.provider ?? {}),
    ...(identity.provider === undefined ? {} : budget.overrides[identity.provider]),
    ...(overrides.model ?? {}),
    ...(identity.model === undefined ? {} : budget.overrides[identity.model]),
    ...(exactKey === undefined ? {} : budget.overrides[exactKey]),
    ...(overrides.keyed === undefined || exactKey === undefined ? {} : overrides.keyed[exactKey]),
    ...(overrides.preset ?? {}),
    ...(identity.preset === undefined ? {} : budget.overrides[identity.preset]),
    ...(overrides.session ?? {}),
    ...(identity.session === undefined ? {} : budget.overrides[identity.session]),
  }
}

function resolveAuto(value: AutoNumber, fallback: number): number {
  return value === 'auto' ? fallback : Math.round(value)
}

/**
 * Resolve every budget key for one route.
 *
 * The soft limit is the curve value, or the winning override. Derived limits use
 * the effective soft limit and their own override where supplied. `hard` is
 * always capped by the physical input budget `window - outputReserve - safety`.
 */
export function resolveBudget(input: ResolveBudgetInput): ResolvedBudget {
  const settings = input.settings
  const budget = budgetBlock(settings)
  const window = finiteNonNegative(input.window)
  const reserve = finiteNonNegative(input.outputReserve ?? 0)
  const safety = Math.round(window * budget.safetyMarginRatio)
  const override = winningOverride(settings, input.overrides)

  const curveSoft = Math.round(window * budgetRatio(window, settings))
  const soft = Math.max(0, Math.round(override.soft ?? curveSoft))

  const physical = Math.max(0, Math.round(window - reserve - safety))
  // Hard is a window share (owner-facing setting), never above the physical
  // input budget and never below soft.
  const ratioHard = Math.round(window * budget.hardRatio)
  const curveHard = Math.min(Math.max(ratioHard, soft), physical)
  const hard = Math.max(0, Math.min(Math.round(override.hard ?? curveHard), physical))

  const targetRatio = budget.targetRatio ?? budget.postFoldRatio
  const target = Math.max(0, Math.round(override.target ?? soft * targetRatio))
  const tail = Math.max(0, Math.round(override.tail ?? soft * budget.tailRatio))
  const boardMin = blockRatio(settings, 'board', 'min', 2_000)
  const boardMax = blockRatio(settings, 'board', 'max', 12_000)
  const keeperMin = blockRatio(settings, 'keeper', 'blockMin', 2_000)
  const keeperMax = blockRatio(settings, 'keeper', 'blockMax', 16_000)
  const boardValue = Math.round(override.board
    ?? clamp(soft * blockRatio(settings, 'board', 'ratio', 0.05), boardMin, boardMax))
  const keeperValue = Math.round(override.keeper
    ?? clamp(soft * blockRatio(settings, 'keeper', 'blockRatio', 0.04), keeperMin, keeperMax))
  const digestBatch = Math.max(0, Math.round(
    override.digestBatch ?? soft * budget.digestBatchRatio,
  ))
  const tailToolKeep = Math.max(0, resolveAuto(
    override.tailToolKeep ?? budget.tailToolKeep,
    clamp(Math.round(soft / 5_200), 8, 32),
  ))
  const spillInline = Math.max(0, resolveAuto(
    override.spillInline ?? 'auto',
    // D3 §4 M1: a single result spills at min(12.5k, soft·0.06). The corpus
    // result-size distribution (p95 ≈ 1.5k, p99 ≈ 3.6k tokens) puts this curve
    // between p99 and p99.9 per window; the old 2% curve spilled ~3× as many
    // results, each a separate surface replace.
    Math.round(Math.min(12_500, soft * 0.06)),
  ))

  return {
    window: Math.round(window),
    maxHard: physical,
    soft,
    hard,
    target,
    tail,
    board: Math.max(0, boardValue),
    keeper: Math.max(0, keeperValue),
    digestBatch,
    tailToolKeep,
    spillInline,
  }
}
