/**
 * Pure derivation for the `/model` provider tabs, with a pinned
 * "recently used" pseudo-provider first. Kept free of React/channel/i18n state so
 * `scripts/verify-model-picker-groups.mjs` can drive it headless. Renderers
 * derive the localized recents label from its provider key.
 *
 * @module dsh-tui/modelGroups
 */

import type { LlmModelInfo, LlmProviderInfo } from './adapter/ports/channel-view.js'

/**
 * The pseudo provider key of the pinned "recently used" group. Provider
 * route ids cannot contain underscores (`PROVIDER_ROUTE_ID`), so this can
 * never collide with a real route.
 */
export const RECENTS_GROUP_PROVIDER = '__recents__'

/** Placeholder for pure group data; the UI labels recents by provider key. */
export const RECENTS_LABEL_PLACEHOLDER = '__recent__'

/** Pseudo provider key of the first-class model-group/chain tab. */
export const MODEL_GROUPS_PROVIDER = '__model_groups__'

/** Placeholder for the model-group tab label (renderers localize it). */
export const MODEL_GROUPS_LABEL_PLACEHOLDER = '__model_groups_label__'

/** One recent-model reference (same shape as modelRecents' persisted ref). */
export interface ModelRef {
  readonly provider: string
  readonly id: string
}

/** One provider tab with its picker-facing identity. */
export interface ModelGroupRow {
  /** Harness route key (also the grouping key over `LlmModelInfo.provider`). */
  readonly provider: string
  /** Display label — the registry's provider name, falling back to the route key. */
  readonly label: string
  /** How many of the listed models belong to this provider. */
  readonly count: number
}

/**
 * The recent refs that the current catalog still lists, most-recent-first —
 * the model list of the recents tab. Refs whose model vanished from the
 * catalog (provider removed, or an OAuth provider signed out and
 * credential-gated away) drop out here, so the group never offers a row the
 * picker could not switch to.
 */
export function recentCatalogModels(
  recents: readonly ModelRef[],
  models: readonly LlmModelInfo[],
): readonly LlmModelInfo[] {
  const listed: LlmModelInfo[] = []
  for (const ref of recents) {
    const found = models.find(model => model.provider === ref.provider && model.id === ref.id)
    if (found === undefined) continue
    if (listed.some(seen => seen.provider === found.provider && seen.id === found.id)) continue
    listed.push(found)
    if (listed.length >= 10) break
  }
  return listed
}

/**
 * Group a flat model catalog into provider rows, first-appearance order
 * (the registry's own listing order), labels resolved through
 * `providerInfos` with a route-key fallback. Supplying recent refs pins an
 * extra pseudo-group at the top, including an empty tab.
 */
export function deriveModelGroups(
  models: readonly LlmModelInfo[],
  providerInfos: readonly LlmProviderInfo[],
  recents?: readonly ModelRef[],
): readonly ModelGroupRow[] {
  const order: string[] = []
  const counts = new Map<string, number>()
  for (const model of models) {
    if (!counts.has(model.provider)) {
      order.push(model.provider)
      counts.set(model.provider, 0)
    }
    counts.set(model.provider, counts.get(model.provider)! + 1)
  }
  const groups: ModelGroupRow[] = order.map(provider => ({
    provider,
    label: providerInfos.find(info => info.id === provider)?.name ?? provider,
    count: counts.get(provider)!,
  }))
  if (recents !== undefined) {
    const recentCount = recentCatalogModels(recents, models).length
    groups.unshift({ provider: RECENTS_GROUP_PROVIDER, label: RECENTS_LABEL_PLACEHOLDER, count: recentCount })
  }
  return groups
}

/** Where `/model` should open. */
export interface ModelPickerLanding {
  /** Active provider tab; undefined only for an empty catalog without recents. */
  readonly group: string | undefined
  /** Focus index within that tab's model list. */
  readonly index: number
}

/**
 * Open on the first recent model when the recents tab is present. Otherwise
 * open the current provider and focus its current model, falling back to the
 * first provider/model when the current route is absent.
 */
export function modelPickerLanding(
  models: readonly LlmModelInfo[],
  currentProvider: string | undefined,
  currentModel: string | undefined,
  recents?: readonly ModelRef[],
): ModelPickerLanding {
  if (recents !== undefined) return { group: RECENTS_GROUP_PROVIDER, index: 0 }
  const providers: string[] = []
  for (const model of models) {
    if (!providers.includes(model.provider)) providers.push(model.provider)
  }
  if (providers.length === 0) return { group: undefined, index: 0 }
  const group = providers.includes(currentProvider ?? '') ? currentProvider! : providers[0]!
  const index = models.filter(model => model.provider === group).findIndex(model => model.id === currentModel && model.provider === currentProvider)
  return { group, index: Math.max(0, index) }
}

/** One contiguous matched range inside a rendered string. */
export interface MatchRange {
  readonly start: number
  readonly end: number
}

/** A fuzzy hit: higher scores are better; ranges feed the renderer's highlight. */
export interface FuzzyMatch {
  readonly score: number
  readonly ranges: readonly MatchRange[]
}

function rangeOf(start: number, length: number): MatchRange {
  return { start, end: start + length }
}

/**
 * Case-insensitive fuzzy match used by the model picker. A contiguous
 * substring wins (and scores higher the earlier it starts); otherwise the
 * query characters must appear in order. Returns the matched ranges so the
 * renderer can highlight exactly what matched, or undefined for no hit.
 * @param text - Searchable text (provider, id, name, group label).
 * @param query - User query, already trimmed.
 * @returns the match, or undefined.
 */
export function fuzzyMatch(text: string, query: string): FuzzyMatch | undefined {
  const needle = query.trim().toLowerCase()
  if (needle === '') return { score: 0, ranges: [] }
  const haystack = text.toLowerCase()
  const at = haystack.indexOf(needle)
  if (at >= 0) {
    // Prefer a hit at a word boundary; earlier positions still rank first.
    const boundary = at === 0 || /[\s/._:-]/u.test(haystack[at - 1] ?? '')
    return { score: 10_000 - at + (boundary ? 500 : 0), ranges: [rangeOf(at, needle.length)] }
  }
  const ranges: MatchRange[] = []
  let cursor = 0
  let score = 0
  let previous = -2
  for (const char of needle) {
    if (char === ' ') continue
    const found = haystack.indexOf(char, cursor)
    if (found < 0) return undefined
    score += found === previous + 1 ? 8 : 1
    if (found === 0 || /[\s/._:-]/u.test(haystack[found - 1] ?? '')) score += 4
    ranges.push(rangeOf(found, 1))
    previous = found
    cursor = found + 1
  }
  return { score, ranges: mergeRanges(ranges) }
}

function mergeRanges(ranges: readonly MatchRange[]): MatchRange[] {
  const sorted = [...ranges].sort((left, right) => left.start - right.start)
  const out: MatchRange[] = []
  for (const range of sorted) {
    const last = out.at(-1)
    if (last !== undefined && range.start <= last.end) {
      out[out.length - 1] = { start: last.start, end: Math.max(last.end, range.end) }
    } else out.push(range)
  }
  return out
}

/**
 * Highlight ranges for the text a picker row actually paints. The full query
 * is tried first; when it does not sit contiguously, every whitespace term is
 * matched independently so a multi-word query still lights up each word.
 * @param text - Rendered row text.
 * @param query - User query.
 * @returns merged ranges, empty when nothing matches.
 */
export function matchRanges(text: string, query: string): readonly MatchRange[] {
  const trimmed = query.trim()
  if (trimmed === '') return []
  const whole = fuzzyMatch(text, trimmed)
  if (whole !== undefined && whole.ranges.length > 0) return whole.ranges
  const ranges: MatchRange[] = []
  for (const term of trimmed.split(/\s+/u)) {
    const hit = fuzzyMatch(text, term)
    if (hit !== undefined) ranges.push(...hit.ranges)
  }
  return mergeRanges(ranges)
}

/** The text a model row exposes to the picker's search. */
export function modelSearchText(model: LlmModelInfo): string {
  return `${model.provider}/${model.id} ${model.name} ${model.groupLabel ?? ''} ${model.group ?? ''} ${model.description ?? ''}`
}

/**
 * Filter a model catalog by a fuzzy query. Every whitespace term must match
 * somewhere in the provider/id/name/group text; original catalog order is
 * preserved so the picker never reshuffles under the user's fingers.
 * @param models - catalog rows.
 * @param query - raw query.
 * @returns matching rows in catalog order.
 */
export function filterModelCatalog(models: readonly LlmModelInfo[], query: string): readonly LlmModelInfo[] {
  const terms = query.trim().split(/\s+/u).filter(term => term !== '')
  if (terms.length === 0) return models
  return models.filter(model => {
    const text = modelSearchText(model)
    return terms.every(term => fuzzyMatch(text, term) !== undefined)
  })
}

/**
 * Collapse chain rows into one group head plus members revealed only for the
 * expanded groups. A member whose group has no head row is kept, so an older
 * backend cannot hide a route behind a head it never emitted.
 * @param models - catalog rows (heads, members, plain routes).
 * @param expanded - group ids the user opened.
 * @returns rows in picker order.
 */
export function collapseModelRows(
  models: readonly LlmModelInfo[],
  expanded: ReadonlySet<string>,
): readonly LlmModelInfo[] {
  const headed = new Set(models.flatMap(model => model.chainHead === true && model.group !== undefined ? [model.group] : []))
  const members = new Map<string, LlmModelInfo[]>()
  for (const model of models) {
    if (model.chainHead === true || model.group === undefined) continue
    const list = members.get(model.group)
    if (list === undefined) members.set(model.group, [model])
    else list.push(model)
  }
  const out: LlmModelInfo[] = []
  for (const model of models) {
    if (model.chainHead === true) {
      out.push(model)
      if (model.group !== undefined && expanded.has(model.group)) out.push(...(members.get(model.group) ?? []))
      continue
    }
    if (model.group !== undefined && headed.has(model.group)) continue
    out.push(model)
  }
  return out
}
