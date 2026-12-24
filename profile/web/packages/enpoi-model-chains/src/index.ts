/**
 * enpoi-model-chains — settings-defined model failover chains.
 *
 * A chain (UI name: "model group") is an ordered list of `{ provider, model,
 * effort? }` links that mixes providers/models, so a consumer that fails on
 * one link can continue on the next instead of dying. Data lives in the
 * shared `enpoi-orchestration` settings namespace under `chains` (the same
 * host-side settings API every other profile plugin reads; the namespace
 * schema is registered by enpoi-capabilities):
 *
 *   chains:
 *     stable:
 *       label: Stable
 *       links: [ { provider, model, effort? }, … ]   # ordered, explicit members
 *       selectors:                                    # optional, live at resolve
 *         - when: { zeroPrice: true, tools: true, minContextWindow: 32768, noTraining: true }
 *           adopt: true      # opt-in: new matches join; default false = candidates only
 *       attempts: 2        # per link; consumed by the fork's adapter loop
 *       onCut: failover    # failover | continue
 *       disabled: false    # retire switch
 *
 * This plugin provides the `modelChains` service the fork lanes and the
 * one-shot consumers resolve through:
 *
 *   ctx.get('modelChains').resolve('stable')
 *     → { id, label?, links: [{ provider, model, effort? }], attempts?, onCut? }
 *   ctx.get('modelChains').preview('stable')
 *     → { id, links, previous, added, removed, candidates, warnings }
 *
 * Explicit links come first; selector matches are appended, evaluated against
 * the live catalogue through the `catalogRules` service when it is mounted. A
 * selector adopts the matches present at its first evaluation; with
 * `adopt: true` it also continuously adopts new matches (announced on
 * stderr), while the default `adopt: false` reports newer ones as preview-only
 * candidates — auto-adoption is opt-in.
 *
 * `resolve()` answers a FROZEN, detached snapshot: the array and every link
 * are frozen, and the cache is rebuilt only on `settings/document-updated`
 * (and `settings/updated`) for `enpoi-orchestration`. A caller that snapshots
 * at turn/step start therefore keeps one consistent chain across its
 * attempts while an operator edit applies on the next resolution.
 *
 * Failure posture is FAIL-OPEN: an unknown id, `disabled: true`, a malformed
 * document, and an absent service all answer `undefined`, so the caller keeps
 * its inherited/default model. Malformed links (empty provider/model) are
 * dropped, never fatal, with one stderr warning per chain id — this harness's
 * logger drops info/warn, so stderr is the observable channel.
 *
 * Built-in groups (`builtinChains` in this plugin's Config) ship with the
 * composition, so a fresh profile has a working `free` group without any
 * settings write. A built-in is a group like any other: the picker lists it,
 * the runtime resolves it, and the published projection marks it
 * `source: 'builtin'`. A settings row with the same id REPLACES the built-in
 * entirely (including a `disabled: true` opt-out); deleting the row restores
 * the shipped definition.
 *
 * The one exception is a CONTENT FINGERPRINT: an untouched copy of the retired
 * static `chains.free` row (six `opencode/*-free` links, `disabled: true`, no
 * selector, no field the retired row never carried) is ignored for resolution
 * and the shipped group answers instead, marked
 * `{ source: 'builtin', migratedFrom: 'legacy-free' }`. Nothing is written:
 * the settings document keeps the row, so the migration is idempotent and
 * reversible — any operator edit (even `disabled: false`) stops it on the very
 * next resolve, and "Customize" writes a real row that wins outright.
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { readCatalogRouteState, readOrchestrationDocument, type CatalogRouteState, type SettingsDocumentReader } from 'dsh-enpoi-contracts'

export const name = 'enpoi-model-chains'

/** One link as a built-in group declares it. */
export interface BuiltinChainLink {
  /** Provider route id. */
  provider: string
  /** Model id interpreted by that provider. */
  model: string
  /** Adapter-owned reasoning effort, when declared. */
  effort?: string
}

/** One selector as a built-in group declares it. */
export interface BuiltinChainSelector {
  /** Predicate clauses over catalogue entries (ANDed). */
  when: Record<string, unknown>
  /** Continuous auto-adoption of new matches: opt-in (true), default false. */
  adopt?: boolean
  /** Operator-facing label. */
  label?: string
}

/** One built-in group definition; the settings-row vocabulary minus the id. */
export interface BuiltinChain {
  /** Operator-facing label. */
  label?: string
  /** Ordered explicit links. */
  links?: BuiltinChainLink[]
  /** Live selectors evaluated against the catalogue. */
  selectors?: BuiltinChainSelector[]
  /**
   * Frozen cold-start members used only while the selectors match nothing.
   * A fresh home boots before provider discovery has populated the catalogue,
   * so a selector-only group would otherwise resolve to zero links and the LLM
   * runtime would fail open to a single model for the first requests. These
   * defaults cover that window; as soon as the catalogue refreshes and the
   * selectors match, the live matches replace them (they are never merged).
   */
  fallbackLinks?: BuiltinChainLink[]
  /** Per-link attempt budget. */
  attempts?: number
  /** Cut policy. */
  onCut?: 'failover' | 'continue'
  /** Retire switch; a disabled built-in stays listed but never resolves. */
  disabled?: boolean
}

/**
 * Plugin config. `builtinChains` is the shipped group inventory: a profile
 * lists one group here instead of writing the settings document, so the group
 * exists on first boot and follows the catalogue hourly through its selector.
 * A cordis.yml `config:` block may replace the whole map.
 */
export interface Config {
  /** Built-in groups, keyed by group id. */
  builtinChains?: Record<string, BuiltinChain>
}

/** Schema of one built-in selector. */
const BuiltinChainSelectorSchema = Schema.object({
  when: Schema.dict(Schema.any()).required(),
  adopt: Schema.boolean().default(false),
  label: Schema.string(),
})

/** Schema of one built-in link. */
const BuiltinChainLinkSchema = Schema.object({
  provider: Schema.string().required(),
  model: Schema.string().required(),
  effort: Schema.string(),
})

/** Schema of one built-in group. */
export const BuiltinChainSchema = Schema.object({
  label: Schema.string(),
  links: Schema.array(BuiltinChainLinkSchema).default([]),
  selectors: Schema.array(BuiltinChainSelectorSchema).default([]),
  fallbackLinks: Schema.array(BuiltinChainLinkSchema).default([]),
  attempts: Schema.natural().min(1),
  onCut: Schema.union(['failover', 'continue'] as const),
  disabled: Schema.boolean().default(false),
})

/**
 * The Free group's known members from the last discovery pass, frozen as
 * cold-start defaults. On a fresh home the hourly catalogue has not loaded
 * yet, so the selector matches nothing for the first few seconds; these links
 * keep the group routable (and its failover/chain-wait behaviour) until the
 * live catalogue answers, at which point the selector's own matches replace
 * them. They are only a FALLBACK: an explicit settings row or any live match
 * always wins.
 */
export const SHIPPED_FREE_FALLBACK_LINKS: readonly BuiltinChainLink[] = Object.freeze([
  Object.freeze({ provider: 'kilo', model: 'baidu/ernie-5.5-flash-preview:free' }),
  Object.freeze({ provider: 'kilo', model: 'nvidia/nemotron-3-ultra-550b-a55b:free' }),
  Object.freeze({ provider: 'kilo', model: 'nvidia/nemotron-3.5-lightning:free' }),
])

/**
 * The shipped `free` group. Price is the meaning: `zeroPrice` keeps
 * free-of-charge routes in and paid ones out, and a model whose price the
 * catalogue does not know is EXCLUDED — an unknown price cannot be proven
 * zero, and a paid route in a free group is worse than a missing one. The
 * selector re-evaluates against the hourly models.dev catalogue, so new free
 * tool-capable routes join without an operator edit (`adopt: true`), while
 * `visible` keeps hidden manual pins and unknown visibility out.
 *
 * {@link SHIPPED_FREE_FALLBACK_LINKS} fills the boot window before the first
 * catalogue load: the selector is authoritative once it has matches, and the
 * fallback is ignored then.
 */
export const SHIPPED_FREE_CHAIN: BuiltinChain = Object.freeze({
  label: 'Free',
  selectors: Object.freeze([Object.freeze({
    when: Object.freeze({
      zeroPrice: true,
      tools: true,
      gated: false,
      visible: true,
      minContextWindow: 65_536,
    }),
    adopt: true,
  })]),
  fallbackLinks: SHIPPED_FREE_FALLBACK_LINKS as BuiltinChainLink[],
  disabled: false,
})

/** The shipped built-in inventory when the composition declares none. */
export const SHIPPED_BUILTIN_CHAINS: Record<string, BuiltinChain> = Object.freeze({
  free: SHIPPED_FREE_CHAIN,
})

/**
 * Runtime schema for {@link Config}. The default is a detached copy: the
 * schema normalizes the object it is given in place, while the exported
 * shipped inventory stays frozen for readers.
 */
export const Config: Schema<Config> = Schema.object({
  builtinChains: Schema.dict(BuiltinChainSchema).default(structuredClone(SHIPPED_BUILTIN_CHAINS)),
})

/**
 * The built-in inventory this composition ships.
 * @param config - plugin config, absent when the plugin is applied directly.
 * @returns the declared map, or the shipped one.
 */
export function builtinChainsOf(config: Config | undefined): Record<string, unknown> {
  return config?.builtinChains ?? SHIPPED_BUILTIN_CHAINS
}

/** Group id the retired static free row shadowed. */
export const LEGACY_FREE_GROUP_ID = 'free'

/** `migratedFrom` marker for a built-in that replaced the retired static row. */
export const LEGACY_FREE_MIGRATION = 'legacy-free'

/**
 * Model ids known to belong to the retired static `chains.free` row. The row
 * shipped six `opencode/*-free` links; {@link isRetiredFreeModel} also admits
 * any other id of that shape, so a shard that wrote a slightly different
 * `*-free` id still fingerprints as unchanged — the point is that the row
 * carries no non-opencode link.
 */
export const RETIRED_OPENCODE_FREE_MODELS: readonly string[] = Object.freeze([
  'ling-3.0-flash-fin-free',
])

/** Provider every link of the retired row used. */
const RETIRED_OPENCODE_PROVIDER = 'opencode'

/** Row fields the retired row carried; anything else is an operator edit. */
const RETIRED_ROW_FIELDS: ReadonlySet<string> = new Set(['label', 'links', 'attempts', 'onCut', 'disabled'])

/** Link fields the retired row carried; anything else is an operator edit. */
const RETIRED_LINK_FIELDS: ReadonlySet<string> = new Set(['provider', 'model'])

/**
 * Whether one model id belongs to the retired free row: a known retired id, or
 * any other `opencode/*-free` id.
 * @param model - the model id from a link.
 * @returns true when the id has the retired shape.
 */
export function isRetiredFreeModel(model: string): boolean {
  return RETIRED_OPENCODE_FREE_MODELS.includes(model) || model.endsWith('-free')
}

/**
 * The EXACT retired `chains.free` definition, as a content fingerprint. The
 * migration must never touch a row the operator changed, so every deviation
 * fails the match: an extra row or link field (a selector included), a link
 * that is not `opencode`, a model that is not `*-free`, an empty or missing
 * link list, or a `disabled` that is absent or false.
 * @param raw - the raw `chains.free` settings value.
 * @returns true only for the untouched retired row.
 */
export function isRetiredFreeRow(raw: unknown): boolean {
  if (!isRecord(raw)) return false
  if (Object.keys(raw).some(field => !RETIRED_ROW_FIELDS.has(field))) return false
  if (raw.disabled !== true) return false
  const links = raw.links
  if (!Array.isArray(links) || links.length === 0) return false
  return links.every(link => isRecord(link)
    && Object.keys(link).every(field => RETIRED_LINK_FIELDS.has(field))
    && link.provider === RETIRED_OPENCODE_PROVIDER
    && typeof link.model === 'string'
    && isRetiredFreeModel(link.model))
}

/**
 * The single warning line a migrated group carries: what was replaced, and how
 * to keep a custom row instead.
 * @param linkCount - how many retired links the shadowed row carried.
 * @returns one line, newline-terminated, in the plugin's stderr vocabulary.
 */
function legacyFreeWarning(linkCount: number): string {
  return `[enpoi-model-chains] chain "${LEGACY_FREE_GROUP_ID}": ignored the retired static free row `
    + `(${String(linkCount)} ${RETIRED_OPENCODE_PROVIDER}/*-free link(s), disabled) and applied the shipped free group — `
    + `"Customize" writes a real row; editing the legacy row stops the migration\n`
}

/**
 * Required services. `catalogRules` owns the live catalogue view selector
 * groups expand against: without it a mount-order race would publish an empty
 * dynamic group and nothing would republish until the next catalogue edit, so
 * Cordis mounts this plugin only after the rules engine is available.
 */
export const inject = ['settings', 'catalogRules']

/** Namespace that owns `chains` (registered by enpoi-capabilities). */
const ORCH_NS = 'enpoi-orchestration'

/** One chain link: a provider route carrying exactly one model. */
export interface ModelChainLink {
  /** Provider route id (e.g. `antigravity`). */
  provider: string
  /** Model id interpreted by that provider (e.g. `gemini-3.8-flash-tiered`). */
  model: string
  /** Adapter-owned reasoning effort for this link, when declared. */
  effort?: string
}

/** One group selector: a predicate expanded against the live catalogue. */
export interface ChainSelector {
  /** Predicate clauses, validated and expanded by the `catalogRules` service. */
  when: Record<string, unknown>
  /** Continuous auto-adoption of new matches: opt-in (true), default false. */
  adopt: boolean
  /** Operator-facing label, when declared. */
  label?: string
}

/** One selector expansion as answered by the `catalogRules` service. */
export interface SelectorExpansion {
  /** Best-first matches. */
  links: ReadonlyArray<Readonly<ModelChainLink>>
  /** Discipline warnings (an empty selector warns; it never silently empties). */
  warnings?: readonly string[]
}

/** Expands one parsed selector against the live catalogue. */
export type SelectorExpander = (selector: ChainSelector, chainId: string, selectorIndex: number) => SelectorExpansion

/** One resolved chain snapshot; frozen by {@link ModelChainsResolver.resolve}. */
export interface ModelChain {
  /** Chain id as declared under `chains`. */
  id: string
  /** Operator-facing label, when declared. */
  label?: string
  /** Ordered links; may be empty when a declared group has no currently usable member. */
  links: ReadonlyArray<Readonly<ModelChainLink>>
  /** Group selectors evaluated at resolve time (explicit links stay first). */
  selectors?: ReadonlyArray<Readonly<ChainSelector>>
  /**
   * Cold-start members appended only when explicit links plus selectors yield
   * nothing. Live matches replace them, so a frozen default never shadows the
   * catalogue once it is available.
   */
  fallbackLinks?: ReadonlyArray<Readonly<ModelChainLink>>
  /** Per-link attempt budget declared by the operator (absent = caller default). */
  attempts?: number
  /** Cut policy (absent = caller's `failover` default). */
  onCut?: 'failover' | 'continue'
  /** Per-chain first-byte deadline override in milliseconds (absent = runtime default 45 s). */
  firstByteTimeoutMs?: number
  /** Per-chain idle (inter-chunk) deadline override in milliseconds (absent = runtime default 90 s). */
  idleTimeoutMs?: number
  /** Per-chain full-pass count before surfacing an error (absent = runtime default 2). */
  rounds?: number
}

/** One selector's expansion, as the resolved-group artifact carries it. */
export interface ResolvedSelectorMatch {
  /** Selector position in the stored `selectors` array (0-based). */
  index: number
  /** The selector predicate, exactly as stored (raw, for editor display). */
  when: Record<string, unknown>
  /** Whether the selector auto-adopts new matches. */
  adopt: boolean
  /** Operator-facing selector label, when declared. */
  label?: string
  /** Every link this selector matched against the live catalogue (best-first). */
  links: readonly ModelChainLink[]
  /** Expansion warnings for this selector alone. */
  warnings: readonly string[]
}

/**
 * One group's resolved state, published under `modelChains.resolved`. This is
 * a PROJECTION of the settings document — the settings row stays authoritative
 * and every client surface renders from this artifact instead of parsing
 * `chains` itself.
 */
export interface ResolvedModelGroup {
  /** Group id (`chains.<id>`). */
  id: string
  /** Operator-facing label, when declared. */
  label?: string
  /** Explicit links declared on the settings row (ordered, adopted first). */
  links: readonly ModelChainLink[]
  /** Selectors declared on the settings row, unfiltered raw predicates included. */
  selectors: readonly ChainSelector[]
  /** Per-selector expansion, in declaration order. */
  selectorMatches: readonly ResolvedSelectorMatch[]
  /** Resolved members: explicit links plus adopted selector matches, deduped. */
  members: readonly ModelChainLink[]
  /** Selector matches an `adopt: false` selector holds back (opt-in adoption). */
  candidates: readonly ModelChainLink[]
  /** Parse and expansion warnings for this group. */
  warnings: readonly string[]
  /** Per-link attempt budget declared by the operator, when declared. */
  attempts?: number
  /** Cut policy declared by the operator, when declared. */
  onCut?: 'failover' | 'continue'
  /** Per-chain first-byte deadline override in milliseconds, when declared. */
  firstByteTimeoutMs?: number
  /** Per-chain idle (inter-chunk) deadline override in milliseconds, when declared. */
  idleTimeoutMs?: number
  /** Per-chain full-pass count before surfacing an error, when declared. */
  rounds?: number
  /** Retire switch; a disabled group stays visible (as disabled) but never resolves. */
  disabled: boolean
  /** Where the group came from: a settings row, or the composition's built-in inventory. */
  source: 'settings' | 'builtin'
  /**
   * Present on a settings group whose id also names a built-in: the row
   * replaces that built-in, and removing it restores the shipped definition.
   */
  overridesBuiltin?: boolean
  /**
   * Present on a built-in group that answered in place of a settings row which
   * still matches a RETIRED definition (never on `source: 'settings'`). The
   * marker names what was replaced so clients can hint at it; the row itself
   * is left untouched, so an operator edit stops the migration immediately.
   */
  migratedFrom?: string
}

/** The resolved state of every group, keyed by group id. */
export type ResolvedModelGroups = Readonly<Record<string, ResolvedModelGroup>>

/** One chain preview: what it resolves to now, and what changed since the last resolve. */
export interface ChainPreview {
  /** Chain id. */
  id: string
  /** Links `resolve()` would answer right now. */
  links: ReadonlyArray<Readonly<ModelChainLink>>
  /** Links from the last `resolve()` in this process, or null when never resolved. */
  previous: ReadonlyArray<Readonly<ModelChainLink>> | null
  /** `provider/model` keys that joined since the last resolve. */
  added: readonly string[]
  /** `provider/model` keys that left since the last resolve. */
  removed: readonly string[]
  /** Matches a selector with `adopt: false` would add; adoption is opt-in. */
  candidates: ReadonlyArray<Readonly<ModelChainLink>>
  /** Expansion warnings (empty selectors, absent service). */
  warnings: readonly string[]
}

/** The service contract consumers call through `ctx.get('modelChains')`. */
export interface ModelChainsService {
  /**
   * Resolve one chain id to a frozen snapshot.
   * @param id - chain id from `enpoi-orchestration.chains`.
   * @returns the frozen chain, or `undefined` for unknown/disabled/malformed ids.
   */
  resolve(id: string): ModelChain | undefined
  /**
   * Resolve one chain id, waiting (bounded) for the catalogue while a declared
   * selector group has no matches yet. A fresh home starts discovery after the
   * first request arrives; the runtime calls this so that first request still
   * gets the group's links instead of fail-opening to a single model. Unknown,
   * disabled, and non-selector ids answer immediately.
   * @param id - chain id.
   * @param options - wait bound and caller abort signal.
   * @returns the resolved chain, or `undefined` when it stays empty or the wait elapses.
   */
  resolveWhenReady?(id: string, options?: ChainReadinessOptions): Promise<ModelChain | undefined>
  /**
   * Whether one chain id names a declared, enabled group even when it has no
   * usable links right now. A selector group can be declared before the
   * catalogue it matches has loaded; config writes use this to keep such a
   * reference instead of treating it as retired.
   * @param id - chain id.
   * @returns true for a declared, enabled group; false for unknown, disabled, or malformed ids.
   */
  declared(id: string): boolean
  /**
   * Whether the live catalogue still offers one route.
   * @param provider - provider route id.
   * @param model - model id within that route.
   * @returns false only when the catalogue knows the route is missing or deprecated.
   */
  usable(provider: string, model: string): boolean
  /**
   * Preview one chain id: current resolution, previous resolution, and the
   * candidates an `adopt: false` selector is holding back.
   * @param id - chain id.
   * @returns the preview, or undefined for unknown/disabled/malformed ids.
   */
  preview(id: string): ChainPreview | undefined
}

/** Options for a bounded wait on catalogue readiness. */
export interface ChainReadinessOptions {
  /** Longest wait before giving up and letting the caller fail open. */
  timeoutMs?: number
  /** Caller abort signal; a Stop must end the wait immediately. */
  signal?: AbortSignal
}

/** Default bounded wait for a selector group still waiting on discovery. */
export const DEFAULT_CHAIN_READINESS_TIMEOUT_MS = 10_000

/** Optional construction seams (ctx-bound in production, fakes in tests). */
export interface ModelChainsResolverOptions {
  /** Selector expander; absent leaves selector chains on their explicit links only. */
  expandSelector?: SelectorExpander
  /** Warning sink; defaults to stderr. */
  warn?: (line: string) => void
  /**
   * Live catalogue readiness for one route. `missing`/`deprecated` drops the
   * member with a warning so a stale chain link is skipped instead of failing
   * the request; `unknown` keeps the member.
   */
  routeState?: (provider: string, model: string) => CatalogRouteState
  /** Called once per dropped stale member (diagnostics row hook). */
  onStaleMember?: (info: { readonly chainId: string; readonly provider: string; readonly model: string; readonly reason: string }) => void
  /**
   * Built-in group inventory. A settings row with the same id replaces the
   * built-in entirely; an id only here resolves without any settings write.
   */
  builtinChains?: Record<string, unknown>
  /**
   * Await the next catalogue change. Resolves `true` when the catalogue moved
   * (the caller re-resolves) or `false` when the bound elapsed or the signal
   * aborted. Absent disables {@link ModelChainsService.resolveWhenReady}.
   */
  waitForCatalogueChange?: (timeoutMs: number, signal?: AbortSignal) => Promise<boolean>
}

/** Whether one value is a non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A trimmed non-empty string, or undefined. */
function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** Parse one raw selector entry. Malformed entries are dropped with a warning. */
export function parseChainSelector(raw: unknown, warn: (line: string) => void): ChainSelector | undefined {
  if (!isRecord(raw)) {
    warn('selector is not an object — ignored\n')
    return undefined
  }
  if (!isRecord(raw.when) || Object.keys(raw.when).length === 0) {
    warn('selector has no "when" object — ignored\n')
    return undefined
  }
  const label = nonEmptyString(raw.label)
  return Object.freeze({
    when: Object.freeze({ ...raw.when }),
    adopt: raw.adopt === true,
    ...(label !== undefined ? { label } : {}),
  })
}

/** One parsed entry: the usable chain plus the retire switch (kept for the artifact). */
interface ParsedChainEntry {
  chain: ModelChain
  disabled: boolean
}

/**
 * Parse one raw `chains[id]` entry, keeping the `disabled` switch the artifact
 * needs. Malformed links and selectors are dropped (with a warning); shapeless
 * and member-less entries answer `undefined` so callers fail open.
 * @param id - the chain id being parsed (used in warnings and the snapshot).
 * @param raw - the raw `chains[id]` settings value.
 * @param warn - stderr reporter; the resolver dedupes it per id.
 * @returns the parsed entry (disabled included), or undefined when unusable.
 */
function parseChainRaw(
  id: string,
  raw: unknown,
  warn: (line: string) => void,
): ParsedChainEntry | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) {
    warn(`[enpoi-model-chains] chain "${id}" is not an object — ignored\n`)
    return undefined
  }
  const disabled = raw.disabled === true
  const rawLinks = raw.links
  if (rawLinks !== undefined && !Array.isArray(rawLinks)) {
    warn(`[enpoi-model-chains] chain "${id}" has no links array — ignored\n`)
    return undefined
  }
  const links: ModelChainLink[] = []
  let dropped = 0
  for (const candidate of rawLinks ?? []) {
    if (!isRecord(candidate)) {
      dropped += 1
      continue
    }
    const provider = nonEmptyString(candidate.provider)
    const model = nonEmptyString(candidate.model)
    if (provider === undefined || model === undefined) {
      dropped += 1
      continue
    }
    const effort = nonEmptyString(candidate.effort)
    links.push(Object.freeze({ provider, model, ...(effort !== undefined ? { effort } : {}) }))
  }
  if (dropped > 0) {
    warn(`[enpoi-model-chains] chain "${id}": dropped ${dropped} malformed link(s) — provider and model are required\n`)
  }
  const rawFallback = raw.fallbackLinks
  if (rawFallback !== undefined && !Array.isArray(rawFallback)) {
    warn(`[enpoi-model-chains] chain "${id}": fallbackLinks is not an array — ignored\n`)
  }
  const fallbackLinks: ModelChainLink[] = []
  let droppedFallback = 0
  for (const candidate of Array.isArray(rawFallback) ? rawFallback : []) {
    if (!isRecord(candidate)) {
      droppedFallback += 1
      continue
    }
    const provider = nonEmptyString(candidate.provider)
    const model = nonEmptyString(candidate.model)
    if (provider === undefined || model === undefined) {
      droppedFallback += 1
      continue
    }
    const effort = nonEmptyString(candidate.effort)
    fallbackLinks.push(Object.freeze({ provider, model, ...(effort !== undefined ? { effort } : {}) }))
  }
  if (droppedFallback > 0) {
    warn(`[enpoi-model-chains] chain "${id}": dropped ${droppedFallback} malformed fallback link(s) — provider and model are required\n`)
  }
  const selectors: ChainSelector[] = []
  let droppedSelectors = 0
  if (raw.selectors !== undefined) {
    if (!Array.isArray(raw.selectors)) {
      warn(`[enpoi-model-chains] chain "${id}": selectors is not an array — ignored\n`)
    } else {
      for (const candidate of raw.selectors) {
        const selector = parseChainSelector(candidate, line => { warn(`[enpoi-model-chains] chain "${id}": ${line}`) })
        if (selector === undefined) {
          droppedSelectors += 1
          continue
        }
        selectors.push(selector)
      }
      if (droppedSelectors > 0) {
        warn(`[enpoi-model-chains] chain "${id}": dropped ${droppedSelectors} malformed selector(s)\n`)
      }
    }
  }
  if (links.length === 0 && selectors.length === 0 && fallbackLinks.length === 0) {
    warn(`[enpoi-model-chains] chain "${id}" has no usable links or selectors — ignored\n`)
    return undefined
  }
  const label = nonEmptyString(raw.label)
  const attemptsValue = raw.attempts
  const attempts = typeof attemptsValue === 'number' && Number.isFinite(attemptsValue) && attemptsValue >= 1
    ? Math.floor(attemptsValue)
    : undefined
  const onCut = raw.onCut === 'continue' ? 'continue' as const : raw.onCut === 'failover' ? 'failover' as const : undefined
  const millis = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
  const roundsValue = raw.rounds
  const rounds = typeof roundsValue === 'number' && Number.isFinite(roundsValue) && roundsValue >= 1
    ? Math.floor(roundsValue)
    : undefined
  const firstByteTimeoutMs = millis(raw.firstByteTimeoutMs)
  const idleTimeoutMs = millis(raw.idleTimeoutMs)
  return {
    disabled,
    chain: Object.freeze({
      id,
      ...(label !== undefined ? { label } : {}),
      links: Object.freeze(links),
      ...(selectors.length > 0 ? { selectors: Object.freeze(selectors) } : {}),
      ...(fallbackLinks.length > 0 ? { fallbackLinks: Object.freeze(fallbackLinks) } : {}),
      ...(attempts !== undefined ? { attempts } : {}),
      ...(onCut !== undefined ? { onCut } : {}),
      ...(firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs } : {}),
      ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
      ...(rounds !== undefined ? { rounds } : {}),
    }),
  }
}

/**
 * Parse one raw `chains[id]` entry into a frozen snapshot. Malformed links and
 * selectors are dropped (with a warning); disabled, shapeless, and member-less
 * entries answer `undefined` so callers fail open.
 * @param id - the chain id being parsed (used in warnings and the snapshot).
 * @param raw - the raw `chains[id]` settings value.
 * @param warn - stderr reporter; the resolver dedupes it per id.
 * @returns the frozen chain, or undefined when unusable.
 */
export function parseChainEntry(
  id: string,
  raw: unknown,
  warn: (line: string) => void,
): ModelChain | undefined {
  const parsed = parseChainRaw(id, raw, warn)
  if (parsed === undefined || parsed.disabled) return undefined
  return parsed.chain
}

/**
 * Read the raw `enpoi-orchestration.chains` map through the same host-side
 * settings API the other profile plugins use. A missing/malformed map resolves
 * as empty so one bad document cannot brick every consumer.
 * @param ctx - owning plugin context.
 * @returns the raw chain map (possibly empty).
 */
export function readRawChains(ctx: Context): Record<string, unknown> {
  try {
    const doc = readOrchestrationDocument(ctx.get('settings') as SettingsDocumentReader | undefined)
    if (!isRecord(doc)) return {}
    const chains = doc.chains
    if (chains === undefined) return {}
    if (!isRecord(chains)) {
      process.stderr.write(`[enpoi-model-chains] "${ORCH_NS}.chains" is not a map — ignored\n`)
      return {}
    }
    return chains
  } catch (error) {
    process.stderr.write(`[enpoi-model-chains] cannot read "${ORCH_NS}.chains": ${String(error)}\n`)
    return {}
  }
}

/** Warning line for a declared group that currently has no usable member. */
function emptyChainWarning(chainId: string): string {
  return `[enpoi-model-chains] chain "${chainId}": no model is available — no usable links or selector matches; keeping the declared group empty until a member returns\n`
}

/** `provider/model` key used for dedupe and announcements. */
function linkKey(link: Readonly<ModelChainLink>): string {
  return `${link.provider}/${link.model}`
}

/** One expanded chain: merged links plus expansion diagnostics. */
interface ExpandedChain {
  links: ModelChainLink[]
  candidates: ModelChainLink[]
  warnings: string[]
  selectorMatches: ResolvedSelectorMatch[]
}

/**
 * Caching chain resolver. The raw document is read once at construction and
 * rebuilt by {@link refresh} — callers through {@link ModelChainsService.resolve}
 * never see live edits mid-turn, and a malformed chain is reported once per id
 * (until it parses clean, so a re-broken chain warns again). Selector chains
 * re-evaluate against the live catalogue on every resolve.
 */
export class ModelChainsResolver implements ModelChainsService {
  private raw: Record<string, unknown>
  private readonly cache = new Map<string, ModelChain | undefined>()
  private readonly warned = new Set<string>()
  private readonly selectorWarned = new Set<string>()
  private readonly announced = new Set<string>()
  private readonly lastResolved = new Map<string, readonly ModelChainLink[]>()
  private readonly baselines = new Map<string, Set<string>>()
  private readonly staleReported = new Set<string>()
  /** Built-in groups: a settings row with the same id replaces one entirely. */
  private readonly builtin: Record<string, unknown>
  /** Memoized resolved-group projection; cleared whenever an input moves. */
  private resolved: ResolvedModelGroups | undefined

  /**
   * @param readRaw - reader for the raw `chains` map (ctx-bound in production).
   * @param options - optional selector expander, warning sink, and built-in inventory.
   */
  constructor(
    private readonly readRaw: () => Record<string, unknown>,
    private readonly options: ModelChainsResolverOptions = {},
  ) {
    this.raw = this.readRaw()
    this.builtin = options.builtinChains ?? {}
  }

  /** Re-read the settings document; the next resolve builds fresh snapshots. */
  refresh(): void {
    this.raw = this.readRaw()
    this.cache.clear()
    this.resolved = undefined
    // An operator edit re-baselines `adopt: false` selectors: the edited
    // document is the operator's latest adoption decision.
    this.baselines.clear()
  }

  /**
   * Refresh once when the constructor read an empty document.
   *
   * The plugin can be mounted before the Loader has materialized the settings
   * document, so the constructor may legitimately see `{}`. The first real
   * resolve then re-reads once; without this a chain would keep answering the
   * shipped built-in until some unrelated settings event fired.
   * @returns true when a fresh read produced a non-empty document.
   */
  private refreshIfEmpty(): boolean {
    if (Object.keys(this.raw).length > 0) return false
    this.refresh()
    return Object.keys(this.raw).length > 0
  }

  /**
   * Drop the memoized projection without re-baselining selectors. A catalogue
   * change moves what the selectors match but is not an operator adoption
   * decision, so `adopt: false` baselines must survive it.
   */
  invalidateResolvedGroups(): void {
    this.resolved = undefined
  }

  /**
   * Why one route link is stale in the live catalogue, or undefined when it is
   * usable (or the catalogue cannot prove it). A dropped link is reported
   * once through `onStaleMember`.
   * @param chainId - owning chain id (or the route string for a plain pair).
   * @param link - candidate link.
   * @returns a short stale reason, or undefined.
   */
  private staleReason(chainId: string, link: Readonly<ModelChainLink>): string | undefined {
    if (this.options.routeState === undefined) return undefined
    let state: CatalogRouteState
    try {
      state = this.options.routeState(link.provider, link.model)
    } catch {
      return undefined
    }
    if (state !== 'missing' && state !== 'deprecated') return undefined
    const key = `${chainId}\u0000${linkKey(link)}`
    if (!this.staleReported.has(key)) {
      this.staleReported.add(key)
      try {
        this.options.onStaleMember?.({
          chainId, provider: link.provider, model: link.model,
          reason: state === 'deprecated' ? 'deprecated in the live catalogue' : 'not in the live catalogue',
        })
      } catch {
        // A diagnostics sink must never break resolution.
      }
    }
    return state === 'deprecated' ? 'deprecated in the live catalogue' : 'not in the live catalogue'
  }

  /** Filter stale links out of one ordered list, collecting warning lines. */
  private filterLinks(chainId: string, links: readonly Readonly<ModelChainLink>[], warnings: string[]): ModelChainLink[] {
    const out: ModelChainLink[] = []
    for (const link of links) {
      const reason = this.staleReason(chainId, link)
      if (reason !== undefined) {
        warnings.push(`[enpoi-model-chains] chain "${chainId}": skipped stale member "${linkKey(link)}" (${reason})\n`)
        continue
      }
      out.push(link)
    }
    return out
  }

  /**
   * Project every stored group into its resolved state for the published
   * artifact. Disabled groups are included (clients render them as disabled)
   * and the projection never records an adoption baseline, so publishing it
   * cannot change what a later `resolve()` answers.
   * @returns the resolved state of every usable group, keyed by group id.
   */
  resolvedGroups(): ResolvedModelGroups {
    if (this.resolved !== undefined) return this.resolved
    const groups: Record<string, ResolvedModelGroup> = {}
    const project = (id: string, raw: unknown, source: ResolvedModelGroup['source']): void => {
      // An untouched retired row is projected as the built-in that replaced
      // it; the settings document is read, never rewritten.
      const migration = source === 'settings' ? this.migrationOf(id) : undefined
      const effective = migration === undefined ? raw : this.builtin[id]
      const parseWarnings: string[] = []
      const parsed = parseChainRaw(id, effective, line => parseWarnings.push(line))
      if (parsed === undefined) return
      const { chain, disabled } = parsed
      const expanded = this.expandChain(chain, false, false)
      groups[id] = Object.freeze({
        id,
        ...(chain.label !== undefined ? { label: chain.label } : {}),
        links: chain.links,
        selectors: chain.selectors ?? Object.freeze([]),
        selectorMatches: Object.freeze(expanded.selectorMatches),
        members: Object.freeze(expanded.links),
        candidates: Object.freeze(expanded.candidates),
        warnings: Object.freeze([
          ...(migration !== undefined ? [legacyFreeWarning(migration.linkCount)] : []),
          ...parseWarnings,
          ...expanded.warnings,
        ]),
        ...(chain.attempts !== undefined ? { attempts: chain.attempts } : {}),
        ...(chain.onCut !== undefined ? { onCut: chain.onCut } : {}),
        ...(chain.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: chain.firstByteTimeoutMs } : {}),
        ...(chain.idleTimeoutMs !== undefined ? { idleTimeoutMs: chain.idleTimeoutMs } : {}),
        ...(chain.rounds !== undefined ? { rounds: chain.rounds } : {}),
        disabled,
        source: migration === undefined ? source : 'builtin',
        ...migration === undefined && source === 'settings' && Object.hasOwn(this.builtin, id)
          ? { overridesBuiltin: true }
          : {},
        ...(migration !== undefined ? { migratedFrom: LEGACY_FREE_MIGRATION } : {}),
      })
    }
    for (const [id, raw] of Object.entries(this.raw)) project(id, raw, 'settings')
    // A settings row replaces its built-in entirely, disabled included: the
    // built-in is projected only for ids the document does not mention.
    for (const [id, raw] of Object.entries(this.builtin)) {
      if (Object.hasOwn(this.raw, id)) continue
      project(id, raw, 'builtin')
    }
    this.resolved = Object.freeze(groups)
    return this.resolved
  }

  /**
   * Whether the document's row for `id` is the untouched retired free
   * definition a built-in now answers for. Requires both the row and the
   * built-in, so a composition without a `free` built-in keeps the row.
   * @param id - group id being resolved.
   * @returns the retired row's link count when it must be ignored, else undefined.
   */
  private migrationOf(id: string): { linkCount: number } | undefined {
    if (id !== LEGACY_FREE_GROUP_ID) return undefined
    if (!Object.hasOwn(this.raw, id) || !Object.hasOwn(this.builtin, id)) return undefined
    const row = this.raw[id]
    if (!isRetiredFreeRow(row)) return undefined
    const links = isRecord(row) && Array.isArray(row.links) ? row.links : []
    return { linkCount: links.length }
  }

  /** The warning sink: injected in tests, stderr in production. */
  private warn(line: string): void {
    ;(this.options.warn ?? ((text: string) => { process.stderr.write(text) }))(line)
  }

  /**
   * Parse (and cache) one chain, with per-id warning dedupe. A settings row
   * with the id wins outright — including one that is malformed or disabled,
   * so a row never silently falls back to the built-in it replaced. The one
   * exception is the untouched retired free row, which is ignored so the
   * built-in answers; any operator edit stops that on the next refresh.
   */
  private chainOf(key: string): ModelChain | undefined {
    if (this.cache.has(key)) return this.cache.get(key)
    const hasRow = Object.hasOwn(this.raw, key)
    const raw = hasRow && this.migrationOf(key) !== undefined
      ? this.builtin[key]
      : hasRow
        ? this.raw[key]
        : Object.hasOwn(this.builtin, key) ? this.builtin[key] : undefined
    let reported = false
    const chain = parseChainEntry(key, raw, (line) => {
      if (reported || this.warned.has(key)) return
      reported = true
      this.warned.add(key)
      this.warn(line)
    })
    if (chain !== undefined) this.warned.delete(key)
    this.cache.set(key, chain)
    return chain
  }

  /**
   * Merge explicit links with selector matches.
   * @param chain - parsed chain.
   * @param announce - whether newly joined links should be announced.
   * @param persist - whether an `adopt: false` baseline may be recorded (the
   *   published artifact projects without touching resolve state).
   * @returns merged links, candidates held back by `adopt: false`, warnings,
   *   and the per-selector expansion the artifact carries.
   */
  private expandChain(chain: ModelChain, announce: boolean, persist = true): ExpandedChain {
    const links: ModelChainLink[] = []
    const seen = new Set<string>()
    const warnings: string[] = []
    const candidates: ModelChainLink[] = []
    const selectorMatches: ResolvedSelectorMatch[] = []
    const add = (link: ModelChainLink): void => {
      const key = linkKey(link)
      if (seen.has(key)) return
      seen.add(key)
      links.push(link)
    }
    const explicitLinks = this.filterLinks(chain.id, chain.links, warnings)
    for (const link of explicitLinks) add(link)
    const selectors = chain.selectors ?? []
    selectors.forEach((selector, index) => {
      const selectorWarnings: string[] = []
      if (this.options.expandSelector === undefined) {
        const line = `[enpoi-model-chains] chain "${chain.id}" selector #${String(index + 1)}: catalogRules service absent — selector ignored\n`
        selectorWarnings.push(line)
        warnings.push(line)
        selectorMatches.push(Object.freeze({
          index, when: selector.when, adopt: selector.adopt,
          ...(selector.label !== undefined ? { label: selector.label } : {}),
          links: Object.freeze([]), warnings: Object.freeze(selectorWarnings),
        }))
        return
      }
      const selectionKey = `${chain.id}#${String(index)}`
      let expansion: SelectorExpansion
      try {
        expansion = this.options.expandSelector(selector, chain.id, index)
      } catch (error) {
        const line = `[enpoi-model-chains] chain "${chain.id}" selector #${String(index + 1)} failed: ${error instanceof Error ? error.message : String(error)}\n`
        selectorWarnings.push(line)
        warnings.push(line)
        selectorMatches.push(Object.freeze({
          index, when: selector.when, adopt: selector.adopt,
          ...(selector.label !== undefined ? { label: selector.label } : {}),
          links: Object.freeze([]), warnings: Object.freeze(selectorWarnings),
        }))
        return
      }
      for (const line of expansion.warnings ?? []) {
        selectorWarnings.push(line)
        warnings.push(line)
      }
      const rawMatches = expansion.links.map(link => Object.freeze({ provider: link.provider, model: link.model }))
      const matches = this.filterLinks(chain.id, rawMatches, warnings)
      selectorMatches.push(Object.freeze({
        index,
        when: selector.when,
        adopt: selector.adopt,
        ...(selector.label !== undefined ? { label: selector.label } : {}),
        links: Object.freeze(matches),
        warnings: Object.freeze(selectorWarnings),
      }))
      if (selector.adopt === false) {
        let baseline = this.baselines.get(selectionKey)
        if (baseline === undefined) {
          baseline = new Set(matches.map(linkKey))
          if (persist) this.baselines.set(selectionKey, baseline)
        }
        for (const link of matches) {
          if (baseline.has(linkKey(link))) add(link)
          else candidates.push(link)
        }
      } else {
        for (const link of matches) add(link)
      }
    })
    // Cold-start default: only when neither explicit links nor any selector
    // produced a member. Once discovery populates the catalogue the selectors
    // answer and these frozen links are never reached.
    if (links.length === 0 && chain.fallbackLinks !== undefined) {
      const fallback = this.filterLinks(chain.id, chain.fallbackLinks, warnings)
      for (const link of fallback) add(link)
    }
    if (candidates.length > 0) {
      const names = candidates.map(linkKey).join(', ')
      warnings.push(`[enpoi-model-chains] chain "${chain.id}": ${String(candidates.length)} new selector match(es) awaiting adoption (adopt: false): ${names}\n`)
    }
    if (links.length === 0) warnings.push(emptyChainWarning(chain.id))
    if (announce) {
      const previous = this.lastResolved.get(chain.id)
      if (previous !== undefined) {
        const previousKeys = new Set(previous.map(linkKey))
        for (const link of links) {
          const key = linkKey(link)
          const memo = `${chain.id}\u0000${key}`
          if (previousKeys.has(key) || this.announced.has(memo)) continue
          this.announced.add(memo)
          warnings.push(`[enpoi-model-chains] a new model joined chain "${chain.id}": ${key}\n`)
        }
      }
    }
    return { links, candidates, warnings, selectorMatches }
  }

  /** Write each expansion warning once per selector position. */
  private reportWarnings(chainId: string, warnings: readonly string[]): void {
    for (const line of warnings) {
      if (this.selectorWarned.has(line)) continue
      this.selectorWarned.add(line)
      this.warn(line)
    }
  }

  /**
   * Whether one chain id is declared and enabled, ignoring whether its
   * selectors match anything yet. A settings row and a built-in group both
   * count; a disabled or malformed entry does not.
   * @param id - chain id.
   * @returns true for a declared, enabled group.
   */
  declared(id: string): boolean {
    const key = typeof id === 'string' ? id.trim() : ''
    if (key === '') return false
    return this.chainOf(key) !== undefined
  }

  /**
   * Whether the live catalogue still offers one route. An unknown state or a
   * failing catalogue read counts as usable.
   * @param provider - provider route id.
   * @param model - model id within that route.
   * @returns false only for a missing or deprecated route.
   */
  usable(provider: string, model: string): boolean {
    try {
      const state = this.options.routeState?.(provider, model)
      return state !== 'missing' && state !== 'deprecated'
    } catch {
      return true
    }
  }

  /**
   * Resolve one chain id against the current snapshot.
   * @param id - chain id.
   * @returns the frozen chain, or undefined (unknown/disabled/malformed).
   */
  resolve(id: string): ModelChain | undefined {
    this.refreshIfEmpty()
    const key = typeof id === 'string' ? id.trim() : ''
    if (key === '') return undefined
    const chain = this.chainOf(key)
    if (chain === undefined) return this.routeChain(key)
    if (chain.selectors === undefined) {
      const warnings: string[] = []
      let links = this.filterLinks(key, chain.links, warnings)
      if (links.length === 0 && chain.fallbackLinks !== undefined) {
        links = this.filterLinks(key, chain.fallbackLinks, warnings)
      }
      if (links.length === 0) warnings.push(emptyChainWarning(key))
      if (warnings.length > 0) this.reportWarnings(key, warnings)
      if (links.length === chain.links.length) return chain
      const frozenLinks = Object.freeze(links.map(link => Object.freeze(link)))
      this.lastResolved.set(key, frozenLinks)
      return Object.freeze({ ...chain, links: frozenLinks })
    }
    const expanded = this.expandChain(chain, true)
    this.reportWarnings(key, expanded.warnings)
    const frozenLinks = Object.freeze(expanded.links.map(link => Object.freeze(link)))
    this.lastResolved.set(key, frozenLinks)
    return Object.freeze({ ...chain, links: frozenLinks })
  }


  /**
   * Treat a plain `provider/model` string as a one-link route chain.
   *
   * The Keeper and the summariser seats accept either a declared group id or a
   * plain pair. Group ids always win (a declared id is resolved first), so this
   * fallback only fires for a string no group claims. Splitting on the FIRST
   * slash keeps model ids that themselves contain slashes (for example
   * `openrouter/anthropic/claude`) intact.
   * @param key - trimmed seat value.
   * @returns a frozen single-link chain, or undefined when it is not a pair.
   */
  private routeChain(key: string): ModelChain | undefined {
    // A declared row (including a disabled or malformed one) owns its id: it
    // must never silently turn into a route pair.
    if (Object.hasOwn(this.raw, key) || Object.hasOwn(this.builtin, key)) return undefined
    const slash = key.indexOf('/')
    if (slash <= 0 || slash === key.length - 1) return undefined
    const provider = key.slice(0, slash).trim()
    const model = key.slice(slash + 1).trim()
    if (provider === '' || model === '') return undefined
    const link = Object.freeze({ provider, model })
    const stale = this.staleReason(key, link)
    if (stale !== undefined) {
      this.warn(`[enpoi-model-chains] route "${key}": skipped stale route (${stale})\n`)
      return undefined
    }
    return Object.freeze({ id: key, label: key, links: Object.freeze([link]) })
  }

  /**
   * Resolve one chain, waiting in bounded steps for the catalogue while a
   * declared selector group is still empty. The empty result is never cached
   * at the resolver level (selectors already re-expand on every resolve), and
   * each catalogue change gets a fresh resolve; the wait ends as soon as a
   * member appears, the timeout elapses, or the caller aborts.
   * @param id - chain id.
   * @param options - wait bound and caller abort signal.
   * @returns the resolved chain, or `undefined` when it stays empty.
   */
  async resolveWhenReady(id: string, options: ChainReadinessOptions = {}): Promise<ModelChain | undefined> {
    const immediate = this.resolve(id)
    if (immediate !== undefined && immediate.links.length > 0) return immediate
    if (!this.declared(id)) return immediate
    const wait = this.options.waitForCatalogueChange
    if (wait === undefined) return immediate
    const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_CHAIN_READINESS_TIMEOUT_MS)
    const deadline = performance.now() + timeoutMs
    const signal = options.signal
    while (signal?.aborted !== true) {
      const remaining = deadline - performance.now()
      if (remaining <= 0) break
      const moved = await wait(remaining, signal)
      if (!moved || signal?.aborted === true) break
      // A sibling catalogue listener refreshes `catalogRules`; yield one
      // microtask so this resolve expands against the refreshed view.
      this.invalidateResolvedGroups()
      await Promise.resolve()
      const resolved = this.resolve(id)
      if (resolved !== undefined && resolved.links.length > 0) return resolved
    }
    // The group is still declared with no usable member: return the empty
    // group so callers keep the selection on the group and report it plainly.
    return this.resolve(id)
  }

  /**
   * Preview one chain id without changing what the next resolve answers.
   * @param id - chain id.
   * @returns current/previous links, added/removed keys, held-back candidates.
   */
  preview(id: string): ChainPreview | undefined {
    const key = typeof id === 'string' ? id.trim() : ''
    if (key === '') return undefined
    const chain = this.chainOf(key)
    if (chain === undefined) return undefined
    if (chain.selectors === undefined) {
      return Object.freeze({
        id: key,
        links: chain.links,
        previous: this.lastResolved.get(key) ?? null,
        added: Object.freeze([]),
        removed: Object.freeze([]),
        candidates: Object.freeze([]),
        warnings: Object.freeze([]),
      })
    }
    const expanded = this.expandChain(chain, false)
    const previous = this.lastResolved.get(key) ?? null
    const currentKeys = expanded.links.map(linkKey)
    const previousKeys = (previous ?? []).map(linkKey)
    const currentSet = new Set(currentKeys)
    const previousSet = new Set(previousKeys)
    return Object.freeze({
      id: key,
      links: Object.freeze(expanded.links.map(link => Object.freeze(link))),
      previous,
      added: Object.freeze(currentKeys.filter(candidate => !previousSet.has(candidate))),
      removed: Object.freeze(previousKeys.filter(candidate => !currentSet.has(candidate))),
      candidates: Object.freeze(expanded.candidates.map(link => Object.freeze(link))),
      warnings: Object.freeze(expanded.warnings),
    })
  }
}

/** The `catalogRules` seam as this plugin consumes it. */
interface CatalogRulesSeam {
  /** Parses and expands one raw selector against the live catalogue. */
  expandRawSelector?(raw: unknown): SelectorExpansion
  /** Typed expansion path used by hosts that already parsed the selector. */
  expandSelector?(selector: { when: unknown; adopt?: boolean; label?: string }): SelectorExpansion
}

/** The derived-artifact seam the resolved-group projection rides when present. */
interface SettingsArtifacts {
  /** Publish a derived value beside the configuration document; revision moves only when it changes. */
  publishArtifact?: (key: string, value: unknown) => number
}

/**
 * Artifact the resolved-group projection is published under. Clients read it
 * through `settings.describeArtifact` and never parse `chains` themselves.
 */
export const RESOLVED_GROUPS_ARTIFACT = 'modelChains.resolved'

/** The catalogue namespace whose change re-evaluates selectors. */
const CATALOG_NS = 'llm-pi-ai'

/**
 * Artifact the LLM runtime's in-memory route-health view is published under.
 * The ledger itself never enters the settings document or a session event, so
 * this derived value is the status surface the Models page reads.
 */
export const ROUTE_HEALTH_ARTIFACT = 'llm/route-health'

/** Structural face of the LLM runtime's health view (no package dependency). */
interface RouteHealthSource {
  /** The current cooling routes, when the runtime exposes them. */
  routeHealth?: () => readonly unknown[]
}

/**
 * Mount the `modelChains` service and keep it in step with the namespace.
 * @param ctx - profile plugin Context.
 * @param config - plugin config; `builtinChains` is the shipped group inventory.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const expander: SelectorExpander = (selector, chainId, selectorIndex) => {
    const rules = ctx.get('catalogRules') as CatalogRulesSeam | undefined
    if (rules?.expandRawSelector !== undefined) return rules.expandRawSelector(selector)
    if (rules?.expandSelector !== undefined) return rules.expandSelector(selector)
    return {
      links: [],
      warnings: [`[enpoi-model-chains] chain "${chainId}" selector #${String(selectorIndex + 1)}: catalogRules service absent — selector ignored\n`],
    }
  }
  const readSettings = (): SettingsDocumentReader | undefined => ctx.get('settings') as SettingsDocumentReader | undefined
  const resolver = new ModelChainsResolver(() => readRawChains(ctx), {
    expandSelector: expander,
    builtinChains: builtinChainsOf(config),
    routeState: (provider, model) => readCatalogRouteState(readSettings(), provider, model),
    onStaleMember: (info) => {
      const line = `[enpoi-model-chains] chain "${info.chainId}" skipped stale member "${info.provider}/${info.model}": ${info.reason}`
      try {
        const diagnostics = ctx.get('diagnostics') as { report?: (request: { kind?: string; message?: string }) => unknown } | undefined
        diagnostics?.report?.({ kind: 'model-routes/stale-member', message: line })
      } catch {
        // Diagnostics are observability only.
      }
    },
    waitForCatalogueChange: (timeoutMs, signal) => new Promise<boolean>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const listen = (event: 'settings/document-updated' | 'settings/updated'): (() => boolean) =>
        ctx.on(event, ((ns: unknown) => {
          if (String(ns) !== CATALOG_NS) return
          finish(true)
        }) as never)
      const offDocument = listen('settings/document-updated')
      const offUpdated = listen('settings/updated')
      const onAbort = (): void => { finish(false) }
      const finish = (moved: boolean): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        offDocument()
        offUpdated()
        signal?.removeEventListener('abort', onAbort)
        resolve(moved)
      }
      timer = setTimeout(() => { finish(false) }, timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted === true) finish(false)
    }),
  })
  /**
   * Publish the resolved-group projection the clients render from. The value
   * is derived (the settings row stays authoritative) and `publishArtifact`
   * keeps the revision when the projection did not move, so republishing on
   * every resolve costs no document write and no revision churn.
   */
  const publishResolvedGroups = (): void => {
    const writer = ctx.get('settings') as SettingsArtifacts | undefined
    writer?.publishArtifact?.(RESOLVED_GROUPS_ARTIFACT, resolver.resolvedGroups())
  }
  /**
   * Project the LLM runtime's in-memory cooldown view. The runtime owns the
   * ledger (it is not settings data and never a session event); this plugin
   * only republishes the read through the artifact channel a client can read,
   * and publishes nothing when no runtime is mounted.
   */
  const publishRouteHealth = (): void => {
    const llm = ctx.get('llm') as RouteHealthSource | undefined
    if (typeof llm?.routeHealth !== 'function') return
    let view: readonly unknown[]
    try {
      view = llm.routeHealth()
    } catch {
      return
    }
    const writer = ctx.get('settings') as SettingsArtifacts | undefined
    writer?.publishArtifact?.(ROUTE_HEALTH_ARTIFACT, view)
  }
  // Plain-object facade: the contract's methods are this-bound to nothing, so
  // a caller that destructures them (`const { resolve } = service`) still works.
  ctx.provide('modelChains', {
    resolve: (id: string) => {
      const resolved = resolver.resolve(id)
      publishResolvedGroups()
      return resolved
    },
    resolveWhenReady: async (id: string, options?: ChainReadinessOptions) => {
      const resolved = await resolver.resolveWhenReady(id, options)
      publishResolvedGroups()
      return resolved
    },
    declared: (id: string) => resolver.declared(id),
    usable: (provider: string, model: string) => resolver.usable(provider, model),
    preview: (id: string) => resolver.preview(id),
  })
  // Coalesce the derive work off the emitting describe's synchronous stack.
  // The refresh reads the whole catalogue and republishes resolved groups;
  // running it inside `settings.describe` would add that cost to every
  // settings write's response. One deferred run per tick is enough — it reads
  // the namespace's current state either way.
  const pendingNamespaces = new Set<string>()
  let refreshScheduled = false
  const runNamespaceChange = (): void => {
    refreshScheduled = false
    const keys = new Set(pendingNamespaces)
    pendingNamespaces.clear()
    if (keys.has(ORCH_NS)) {
      resolver.refresh()
      publishResolvedGroups()
    }
    if (!keys.has(CATALOG_NS)) return
    // The catalogue moved but the document did not: re-evaluate selectors
    // without re-baselining `adopt: false` groups. The publish defers one
    // microtask so the `catalogRules` engine (a sibling listener) has already
    // refreshed the catalogue it expands against.
    resolver.invalidateResolvedGroups()
    queueMicrotask(publishResolvedGroups)
  }
  const onNamespaceChange = ((ns: unknown) => {
    const key = String(ns)
    if (key !== ORCH_NS && key !== CATALOG_NS) return
    pendingNamespaces.add(key)
    if (refreshScheduled) return
    refreshScheduled = true
    setImmediate(runNamespaceChange)
  }) as (...args: unknown[]) => unknown
  ctx.on('settings/document-updated', onNamespaceChange)
  ctx.on('settings/updated', onNamespaceChange)
  ctx.on('llm/route-health-updated', publishRouteHealth)
  publishResolvedGroups()
  publishRouteHealth()
  process.stderr.write('[enpoi-model-chains] mounted\n')
}
