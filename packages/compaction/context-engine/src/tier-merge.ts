/**
 * Tier merge for old compartments (M5, D3 §4 M5).
 *
 * When L2 compartments exceed `compartmentBudget`, the oldest adjacent
 * compartments are merged into one coarser compartment. A merge keeps every
 * user directive verbatim (paste rule), the union of seq ranges, dates and the
 * original compartment ids (which stay expandable). Compartments younger than
 * `tierMinAgeEpochs` and merges deeper than `tierMaxDepth` are never merged;
 * beyond the depth limit the merge degrades to a deterministic title-only stub.
 *
 * @module @deepseek-ai/dsh-context-engine/tier-merge
 */

import { pasteHead } from './digest.ts'

/** One compartment eligible for tier merging. */
export interface MergeableCompartment {
  id: string
  epoch: number
  depth: number
  tier: string
  title: string
  seqFrom: number
  seqTo: number
  createdAt: string
  tokens: number
  /** User directives, verbatim. */
  directives: readonly { seq: number; quote: string }[]
  files: readonly string[]
  commits: readonly string[]
  /** Ids of the compartments this one was built from (expandable). */
  originalIds: readonly string[]
  deterministic?: boolean
}

/** A merged compartment. */
export interface MergedCompartment extends MergeableCompartment {
  merged: true
  mergedFrom: readonly [string, string]
  /** Set when the depth limit forced a deterministic title-only stub. */
  titleOnly: boolean
}

/** Options shared by the merge and the planner. */
export interface TierMergeOptions {
  /** Never merge compartments younger than this many epochs (default 3). */
  tierMinAgeEpochs?: number
  /** Never re-summarise beyond this depth (default 2). */
  tierMaxDepth?: number
  /** Paste bound for directives (default 2 000). */
  pasteKeepChars?: number
  /** Title bound (default 80). */
  titleMaxChars?: number
  /** Epoch used for the age test. */
  currentEpoch?: number
}

/** Input for {@link planTierMerge}. */
export interface TierMergeInput extends TierMergeOptions {
  compartments: readonly MergeableCompartment[]
  /** L2 token budget; merging stops at or below this. */
  compartmentBudget: number
}

/** Result of a deterministic tier-merge plan. */
export interface TierMergePlan {
  /** Merged compartments that replace their inputs, in creation order. */
  merges: readonly MergedCompartment[]
  /** The resulting compartment list (unmerged items plus merges). */
  resulting: readonly MergeableCompartment[]
  tokensBefore: number
  tokensAfter: number
  /** How many pairwise merges ran. */
  mergeCount: number
}

/** Token price of one compartment, from its explicit price or its content. */
export function compartmentPrice(compartment: MergeableCompartment): number {
  return Math.max(0, Math.round(compartment.tokens))
}

function mergeDirectives(
  a: MergeableCompartment,
  b: MergeableCompartment,
  pasteKeepChars: number,
): { seq: number; quote: string }[] {
  const bySeq = new Map<number, string>()
  for (const directive of [...a.directives, ...b.directives]) {
    if (!bySeq.has(directive.seq)) {
      bySeq.set(directive.seq, pasteHead(directive.quote, pasteKeepChars, directive.seq as never))
    }
  }
  return [...bySeq.entries()]
    .sort(([left], [right]) => left - right)
    .map(([seq, quote]) => ({ seq, quote }))
}

function union(left: readonly string[], right: readonly string[]): string[] {
  return [...new Set([...left, ...right])]
}

/**
 * Merge two adjacent compartments.
 *
 * The depth of the merged result is `max(a.depth, b.depth) + 1`. When that
 * exceeds `tierMaxDepth`, the body degrades to a deterministic title-only stub
 * (directives still survive; the ledger carries the substance).
 */
export function mergeCompartments(
  a: MergeableCompartment,
  b: MergeableCompartment,
  options: TierMergeOptions = {},
): MergedCompartment {
  const pasteKeepChars = options.pasteKeepChars ?? 2_000
  const titleMax = options.titleMaxChars ?? 80
  const maxDepth = options.tierMaxDepth ?? 2
  const depth = Math.max(a.depth, b.depth) + 1
  const titleOnly = depth > maxDepth
  const directives = mergeDirectives(a, b, pasteKeepChars)
  const files = union(a.files, b.files)
  const commits = union(a.commits, b.commits)
  const titleRaw = titleOnly
    ? `${a.title} + ${b.title} (tier stub)`
    : `${a.title} + ${b.title}`
  const title = titleRaw.length > titleMax ? `${titleRaw.slice(0, titleMax - 1)}…` : titleRaw
  const directiveTokens = directives.reduce((total, directive) => total + Math.ceil(directive.quote.length / 4) + 8, 0)
  // A coarser merge compresses the non-directive substance; directives stay
  // verbatim. Without this the merged row would never shrink.
  const contentTokens = titleOnly
    ? 0
    : Math.max(0, Math.round(((a.tokens - priceDirectives(a)) + (b.tokens - priceDirectives(b))) * 0.5))
  const tokens = Math.ceil(title.length / 4) + 24 + directiveTokens
    + Math.ceil(files.join(', ').length / 4) + Math.ceil(commits.join(', ').length / 4)
    + contentTokens
  return {
    id: `merge-${a.id}-${b.id}`,
    epoch: options.currentEpoch ?? Math.max(a.epoch, b.epoch),
    depth,
    tier: titleOnly ? 'tier-stub' : 'tier-merged',
    title,
    seqFrom: Math.min(a.seqFrom, b.seqFrom),
    seqTo: Math.max(a.seqTo, b.seqTo),
    createdAt: b.createdAt > a.createdAt ? b.createdAt : a.createdAt,
    tokens,
    directives,
    files,
    commits,
    originalIds: [...new Set([...a.originalIds, ...b.originalIds, a.id, b.id])],
    deterministic: true,
    merged: true,
    mergedFrom: [a.id, b.id],
    titleOnly,
  }
}

function priceDirectives(compartment: MergeableCompartment): number {
  return compartment.directives
    .reduce((total, directive) => total + Math.ceil(directive.quote.length / 4) + 8, 0)
}

function eligible(a: MergeableCompartment, b: MergeableCompartment, options: TierMergeOptions): boolean {
  const minAge = options.tierMinAgeEpochs ?? 3
  const epoch = options.currentEpoch ?? Math.max(a.epoch, b.epoch)
  return epoch - a.epoch >= minAge && epoch - b.epoch >= minAge
}

/**
 * Merge the oldest adjacent eligible compartments until L2 fits the budget.
 *
 * Only adjacent pairs in seq order are merged; a pair is eligible when both
 * members are at least `tierMinAgeEpochs` old. Merging stops when the total is
 * at or below `compartmentBudget`, when no eligible pair remains, or when the
 * result would not shrink.
 */
export function planTierMerge(input: TierMergeInput): TierMergePlan {
  const maxDepth = input.tierMaxDepth ?? 2
  const items = [...input.compartments].sort((a, b) => a.seqFrom - b.seqFrom)
  const tokensBefore = items.reduce((total, item) => total + compartmentPrice(item), 0)
  const merges: MergedCompartment[] = []
  let total = tokensBefore
  let guard = items.length + 1
  while (total > input.compartmentBudget && guard > 0) {
    guard -= 1
    let best = -1
    for (let index = 0; index + 1 < items.length; index += 1) {
      const a = items[index]
      const b = items[index + 1]
      if (a === undefined || b === undefined) continue
      if (!eligible(a, b, input)) continue
      if (a.depth >= maxDepth && b.depth >= maxDepth) continue
      const merged = mergeCompartments(a, b, { ...input, currentEpoch: input.currentEpoch ?? Math.max(a.epoch, b.epoch) })
      if (merged.tokens >= a.tokens + b.tokens) continue
      best = index
      break
    }
    if (best < 0) break
    const a = items[best]
    const b = items[best + 1]
    if (a === undefined || b === undefined) break
    const merged = mergeCompartments(a, b, input)
    merges.push(merged)
    items.splice(best, 2, merged)
    total = total - a.tokens - b.tokens + merged.tokens
  }
  return { merges, resulting: items, tokensBefore, tokensAfter: total, mergeCount: merges.length }
}

/* ------------------------------------------------------------------ */
/* LLM-request variant (the live Keeper may summarise a merge)         */
/* ------------------------------------------------------------------ */

/** Input for the LLM tier-merge request. */
export interface TierMergeRequestInput {
  a: MergeableCompartment
  b: MergeableCompartment
  pasteKeepChars?: number
}

/** A prompt asking the Keeper to merge two compartments, plus the fallback. */
export interface TierMergeRequest {
  system: string
  user: string
  /** Deterministic merge applied when the model fails validation. */
  fallback: MergedCompartment
}

/** Build the LLM-request variant of a tier merge. */
export function buildTierMergeRequest(input: TierMergeRequestInput): TierMergeRequest {
  const fallback = mergeCompartments(input.a, input.b, {
    ...input.pasteKeepChars === undefined ? {} : { pasteKeepChars: input.pasteKeepChars },
  })
  const system = [
    'You merge two adjacent context compartments into one coarser compartment.',
    'Keep every user directive verbatim, the union of seq ranges, dates and the original ids.',
    'Reply with JSON only: {"title": string, "summary": string[], "directives": [{"seq": number, "quote": string}]}.',
    'Never invent a path, commit or decision. Write in the language of the quoted conversation.',
  ].join('\n')
  const user = [
    'COMPARTMENT A (data):',
    JSON.stringify(input.a),
    '',
    'COMPARTMENT B (data):',
    JSON.stringify(input.b),
    '',
    'DETERMINISTIC FALLBACK:',
    JSON.stringify({ title: fallback.title, directives: fallback.directives, files: fallback.files, commits: fallback.commits }),
  ].join('\n')
  return { system, user, fallback }
}
