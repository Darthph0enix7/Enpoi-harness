/**
 * Default model selection for an Agent without a session-specific selection.
 * A configured pair that names no provider or model resolves to the keyless
 * Kilo Gateway free tier by default, so an Agent is never created without a
 * provider; the owning deployment can opt out with `baseline: off`.
 *
 * @module @deepseek-ai/dsh-agent-default-model
 */
import type {} from '@deepseek-ai/dsh-settings'

import type { Volatile } from '@deepseek-ai/cordis'

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { pruneUnusableChains, type ModelChainRegistry } from '@deepseek-ai/dsh-config-editor'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Default model selection for Agents created without an explicit model. */
    agentDefaultModel: AgentDefaultModelConfig
  }
}

/** Baseline policy for an unset provider or model. */
export type BaselineMode = 'kilo' | 'off'

/** Default model selection supplied by plugin configuration. */
export interface Config {
  /** Registered provider route. */
  provider: Volatile<string>
  /** Provider-owned model id. */
  model: Volatile<string>
  /** Optional model-group id whose links route the default selection's requests. */
  chain?: Volatile<string>
  /** Adapter-owned reasoning effort; omission follows the provider default. */
  reasoningEffort: Volatile<string | undefined>
  /**
   * Fallback for an unset (blank) provider or model. `kilo` (default) resolves
   * each blank field to the keyless Kilo Gateway free tier; `off` keeps blanks
   * blank, so a deployment that configures no route creates Agents without the
   * Kilo fallback.
   */
  baseline: Volatile<BaselineMode>
}

/**
 * Route the baseline selection resolves to when no provider is configured:
 * the keyless Kilo Gateway, which the first-run seed also writes.
 */
export const BASELINE_PROVIDER = 'kilo'
/**
 * Model the baseline selection resolves to. Measured against the live gateway
 * on 2026-11-28: this id answered with tools and structured output (1M
 * context, 921k output), while the retired `poolside/laguna-s-2.1:free`
 * returns 404 and `kilo-auto/free` is an arbitrary rotating router. The
 * first-run seed resolves the same live choice and heals a dead stored id.
 */
export const BASELINE_MODEL = 'baidu/ernie-5.5-flash-preview:free'
/**
 * Model group the baseline pairs with: the shipped `free` selector group, so a
 * dead first attempt escalates through the zero-priced catalogue instead of
 * leaving the Session with nothing. Omitted when the configured model is set.
 */
export const BASELINE_CHAIN = 'free'

/**
 * Whether one model id names a free seat on the shipped keyless route: the
 * baseline id or any gateway `:free` model the first-run seed can resolve (the
 * live choice moves as the gateway catalogue changes). A paid or custom model
 * on the same route is never free.
 * @param model - candidate model id.
 * @returns true for a free model id on the baseline route.
 */
export function isBaselineFreeModel(model: string): boolean {
  return model === BASELINE_MODEL || model.endsWith(':free')
}

/**
 * Resolve a possibly unset provider/model pair against the configured baseline.
 * A blank field is an unset selection, never a route or model id. Under the
 * default `kilo` baseline a deployment that selects nothing still starts every
 * Session on a provider; under `off` the blanks stay blank and the consumer
 * owns the missing route. When the model falls back to {@link BASELINE_MODEL},
 * the resolved selection also carries {@link BASELINE_CHAIN}, the same fallback
 * rung the seed writes; a configured model keeps its own routing and gets no
 * implicit group.
 * @param configured - provider and model as configured; blank means unset.
 * @param baseline - baseline policy; omitted means the shipped `kilo` default.
 * @returns the configured pair, or the Kilo baseline pair plus its free group.
 */
export function resolveBaseline(
  configured: { provider: string; model: string },
  baseline: BaselineMode = 'kilo',
): { provider: string; model: string; chain?: string } {
  if (baseline === 'off') return { provider: configured.provider, model: configured.model }
  return {
    provider: configured.provider === '' ? BASELINE_PROVIDER : configured.provider,
    model: configured.model === '' ? BASELINE_MODEL : configured.model,
    ...configured.model === '' ? { chain: BASELINE_CHAIN } : {},
  }
}

/** Project stored settings onto the Agent-facing selection type. */
function selection(settings: {
  provider: string
  model: string
  chain?: string
  reasoningEffort?: string
}): ModelSelection {
  return {
    provider: settings.provider,
    model: settings.model,
    ...settings.chain === undefined ? {} : { chain: settings.chain },
    ...settings.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: ReasoningEffortId(settings.reasoningEffort) },
  }
}

/** Structural view of the live provider registry the diagnostic reads. */
interface ProviderRouteRegistry {
  listProviders(): readonly { id: string }[]
}

/** Structural view of the settings service (read-only catalogue check). */
interface SettingsReaderLike {
  get?: (ns: string) => unknown
  describeNamespace?: (ns: string) => { value?: unknown } | undefined
  describe?: () => ReadonlyArray<{ ns: string; value?: unknown }>
}

/** Structural view of the optional modelChains registry. */
interface ChainRegistryLike {
  resolve?: (id: string) => { links?: ReadonlyArray<{ provider?: unknown; model?: unknown; effort?: unknown }> } | undefined
}

/** Structural view of the diagnostics incident sink. */
interface DiagnosticsLike {
  report?: (request: { kind?: string; message?: string }) => unknown
}

/** Live catalogue state for one route. */
type CatalogRouteState = 'available' | 'deprecated' | 'missing' | 'unknown'

/** Read one settings document from a pre- or post-0.1.7 settings service. */
function readSettingsDocumentLike(settings: SettingsReaderLike | undefined, ns: string): Record<string, unknown> | undefined {
  try {
    const direct = settings?.get?.(ns)
    if (direct !== undefined) return direct !== null && typeof direct === 'object' ? direct as Record<string, unknown> : undefined
    const narrow = settings?.describeNamespace?.(ns)
    if (narrow !== undefined) return narrow.value !== null && typeof narrow.value === 'object' ? narrow.value as Record<string, unknown> : undefined
    const value = settings?.describe?.().find(entry => entry.ns === ns)?.value
    return value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/** Check one route against the live `llm-pi-ai` catalogue document. */
function catalogRouteState(settings: SettingsReaderLike | undefined, provider: string, model: string): CatalogRouteState {
  const document = readSettingsDocumentLike(settings, 'llm-pi-ai')
  if (document === undefined) return 'unknown'
  const providers = document.providers
  if (providers === null || typeof providers !== 'object' || Array.isArray(providers)) return 'unknown'
  const map = providers as Record<string, unknown>
  if (Object.keys(map).length === 0) return 'unknown'
  const profile = map[provider]
  if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) return 'missing'
  const models = (profile as { models?: unknown }).models
  if (!Array.isArray(models) || models.length === 0) return Array.isArray(models) ? 'unknown' : 'missing'
  for (const raw of models) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const entry = raw as { id?: unknown; deprecated?: unknown }
    if (entry.id !== model) continue
    return entry.deprecated === true ? 'deprecated' : 'available'
  }
  return 'missing'
}

/**
 * Owns the default model selection independently of any Host or transport.
 * Each operation reads the owning Config references.
 */
export class AgentDefaultModelConfig extends Service {
  private saves: Promise<void> = Promise.resolve()
  /** Providers already warned about, so one dangling route warns once. */
  private readonly warnedMissing = new Set<string>()
  /** Stale routes already diagnosed, so one dangling route reports once. */
  private readonly warnedStale = new Set<string>()

  static Config = z.object({
    provider: z.string().default('').volatile(),
    model: z.string().default('').volatile(),
    chain: z.string().volatile(),
    reasoningEffort: z.string().volatile(),
    baseline: z.union(['kilo', 'off'] as const).default('kilo').volatile(),
  })

  constructor(private readonly ownerContext: Context, private config: Config) {
    super(ownerContext, 'agentDefaultModel')

    ownerContext.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ownerContext.fiber)) })
  }

  /**
   * Warn once when a selected provider route is not registered with the live
   * adapter registry. A route that disappeared from the settings document
   * without the Models page's removal cleanup (a hand edit, a composition
   * change, or a host-side teardown) leaves every consumer reading a route the
   * next request cannot reach; this diagnostic names the dangling selection
   * without changing it. Settings are always live, so a later registration of
   * the same provider stops the warning and clears the one-shot record: a
   * second disappearance is a new incident and must warn again.
   * @param provider - the resolved provider route id.
   */
  private diagnoseMissingRoute(provider: string): void {
    if (provider === '') return
    const registry = this.ownerContext.get('llm') as ProviderRouteRegistry | undefined
    if (registry === undefined) return
    if (registry.listProviders().some(candidate => candidate.id === provider)) {
      this.warnedMissing.delete(provider)
      return
    }
    if (this.warnedMissing.has(provider)) return
    this.warnedMissing.add(provider)
    this.ownerContext.logger.warn(
      `agent-default-model: selected provider "${provider}" is not registered; sessions created now will fail until it is re-added or the default model is reset`,
    )
  }

  /** Routes currently cooling in the live LLM runtime, as `provider/model` keys. */
  private coolingKeys(): Set<string> {
    const keys = new Set<string>()
    try {
      const llm = this.ownerContext.get('llm') as { routeHealth?: () => readonly unknown[] } | undefined
      const now = Date.now()
      for (const raw of llm?.routeHealth?.() ?? []) {
        if (raw === null || typeof raw !== 'object') continue
        const entry = raw as { provider?: unknown; model?: unknown; coolingUntil?: unknown }
        if (typeof entry.provider !== 'string' || typeof entry.model !== 'string') continue
        if (typeof entry.coolingUntil !== 'number' || entry.coolingUntil <= now) continue
        keys.add(`${entry.provider}/${entry.model}`)
      }
    } catch {
      // Route health is advisory; a broken view never blocks selection.
    }
    return keys
  }

  /**
   * First usable link of a chain through the live `modelChains` registry,
   * preferring a member that is not currently cooling.
   */
  private firstChainLink(chainId: string | undefined): { provider: string; model: string; effort?: string } | undefined {
    if (chainId === undefined) return undefined
    try {
      const registry = this.ownerContext.get('modelChains') as ChainRegistryLike | undefined
      const group = registry?.resolve?.(chainId)
      const cooling = this.coolingKeys()
      let first: { provider: string; model: string; effort?: string } | undefined
      for (const link of group?.links ?? []) {
        const provider = typeof link.provider === 'string' ? link.provider.trim() : ''
        const model = typeof link.model === 'string' ? link.model.trim() : ''
        if (provider === '' || model === '') continue
        const effort = typeof link.effort === 'string' && link.effort.trim() !== '' ? link.effort.trim() : undefined
        const candidate = { provider, model, ...effort === undefined ? {} : { effort } }
        first ??= candidate
        if (!cooling.has(`${provider}/${model}`)) return candidate
      }
      return first
    } catch {
      // A broken registry fails open to the baseline/default.
    }
    return undefined
  }

  /**
   * Diagnose a default route that is absent or deprecated in the live
   * catalogue and report one diagnostics row naming the stale reference.
   * @param route - the resolved default route.
   * @param state - catalogue verdict.
   */
  private diagnoseStaleRoute(route: ModelSelection, state: 'missing' | 'deprecated'): void {
    const key = `${route.provider}/${route.model}`
    const memo = `${key}\u0000${route.chain ?? ''}`
    if (this.warnedStale.has(memo)) return
    this.warnedStale.add(memo)
    const reason = state === 'deprecated' ? 'deprecated in the live catalogue' : 'not in the live catalogue'
    const message = `agent-default-model: default route "${key}" is stale (${reason}); falling through to the next chain member or session default${route.chain === undefined ? '' : ` (chain "${route.chain}")`}`
    this.ownerContext.logger.warn(message)
    try {
      const diagnostics = this.ownerContext.get('diagnostics') as DiagnosticsLike | undefined
      diagnostics?.report?.({ kind: 'model-routes/stale-default', message })
    } catch {
      // Diagnostics are observability only.
    }
  }

  /**
   * Read the current default model selection.
   * @returns a detached provider, model, and optional reasoning selection.
   */
  currentSelection(): ModelSelection {
    const reasoningEffort = this.config.reasoningEffort.get()
    const configuredProvider = this.config.provider.get()
    const configuredModel = this.config.model.get()
    const configuredChain = this.config.chain?.get()
    const baselineMode = this.config.baseline.get()
    const registry = this.ownerContext.get('modelChains') as ChainRegistryLike | undefined
    // A group-only seat names no model: the group decides which member serves
    // each request. The stored selection stays group-only; a concrete provider
    // and model are resolved here, live, only when a consumer needs them.
    if (configuredProvider === '' && configuredModel === '') {
      const chain = configuredChain ?? (baselineMode === 'kilo' ? BASELINE_CHAIN : undefined)
      if (baselineMode === 'off') {
        return selection({
          provider: '',
          model: '',
          ...chain === undefined ? {} : { chain },
          ...reasoningEffort === undefined ? {} : { reasoningEffort },
        })
      }
      const head = registry === undefined ? undefined : this.firstChainLink(chain)
      if (head !== undefined) {
        const resolved = selection({
          provider: head.provider,
          model: head.model,
          ...chain === undefined ? {} : { chain },
          ...reasoningEffort === undefined
            ? head.effort === undefined ? {} : { reasoningEffort: head.effort }
            : { reasoningEffort },
        })
        this.diagnoseMissingRoute(resolved.provider)
        return resolved
      }
      // No group service is mounted, or the group has no members yet: use the
      // frozen baseline pair for this read only. It is never written back.
      const fallback = selection({
        provider: BASELINE_PROVIDER,
        model: BASELINE_MODEL,
        ...chain === undefined ? {} : { chain },
        ...reasoningEffort === undefined ? {} : { reasoningEffort },
      })
      this.diagnoseMissingRoute(fallback.provider)
      return fallback
    }
    const chain = configuredChain
    const baseline = resolveBaseline({
      provider: configuredProvider,
      model: configuredModel,
    }, baselineMode)
    // The shipped seat names the keyless free pair. A profile write can drop
    // its `chain` (the selector group resolves no links until the catalogue
    // loads), so a stored baseline pair or any live-resolved free model
    // without an explicit group still reads as the FREE group whenever that
    // registry is mounted. An explicit group and a non-baseline or paid route
    // are never second-guessed.
    const implicitFree = chain === undefined
      && baseline.chain === undefined
      && baseline.provider === BASELINE_PROVIDER
      && isBaselineFreeModel(baseline.model)
      && registry !== undefined
    const resolved = selection({
      ...baseline,
      ...chain !== undefined
        ? { chain }
        : implicitFree ? { chain: BASELINE_CHAIN } : {},
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
    })
    const state = catalogRouteState(this.ownerContext.get('settings') as SettingsReaderLike | undefined, resolved.provider, resolved.model)
    if (state === 'missing' || state === 'deprecated') {
      this.diagnoseStaleRoute(resolved, state)
      // Fall through gracefully: next ready chain member, then the baseline
      // pair/group. The stored configuration is never rewritten here.
      const rescued = this.firstChainLink(resolved.chain)
      if (rescued !== undefined) {
        const fallback = selection({
          provider: rescued.provider,
          model: rescued.model,
          ...resolved.chain === undefined ? {} : { chain: resolved.chain },
          ...rescued.effort === undefined ? {} : { reasoningEffort: rescued.effort },
        })
        this.diagnoseMissingRoute(fallback.provider)
        return fallback
      }
      const baselineFallback = resolveBaseline({ provider: '', model: '' }, baselineMode)
      const baselineLink = this.firstChainLink(baselineFallback.chain)
      const fallback = selection({
        provider: baselineLink?.provider ?? baselineFallback.provider,
        model: baselineLink?.model ?? baselineFallback.model,
        ...baselineLink?.effort !== undefined ? { reasoningEffort: baselineLink.effort } : {},
        ...baselineFallback.chain === undefined ? {} : { chain: baselineFallback.chain },
      })
      this.diagnoseMissingRoute(fallback.provider)
      return fallback
    }
    this.diagnoseMissingRoute(resolved.provider)
    return resolved
  }

  /**
   * Save the complete default model selection. A deployment without a configuration
   * editor keeps its composition entry. Saves commit in submission order; a failed
   * save rejects its caller without blocking later saves. A `chain` the optional
   * `modelChains` registry cannot route is dropped before the profile write.
   * The deployment's `baseline` policy is not part of a selection and is carried
   * over from the live entry, so a model pick never silently re-enables the Kilo
   * fallback an owner turned off; an entry that carries no legal policy (a
   * legacy row) records the live Config value, so every saved row has one.
   * The write re-validates the picked route against the live registry: a route
   * removed while the save waited in the queue is not resurrected as a dangling
   * default — the write falls back to the baseline pair instead.
   * @param next - resolved selection accepted by an entry point.
   * @returns fulfillment after the optional profile write settles.
   */
  async saveSelection(next: ModelSelection): Promise<void> {
    const entry = this.ownerContext.fiber.entry
    if (entry === undefined) return
    const editor = this.ctx.get('configEditor')
    if (editor === undefined) return
    // A selection that names a group (with or without its head member) is
    // stored group-only: the group decides which member serves each request.
    let nextProvider = next.provider
    let nextModel = next.model
    if (next.chain !== undefined) {
      const chainId = next.chain
      const chainRegistry = this.ctx.get('modelChains') as ChainRegistryLike | undefined
      const group = (() => { try { return chainRegistry?.resolve?.(chainId) } catch { return undefined } })()
      const first = group?.links?.find(link => typeof link.provider === 'string' && link.provider.trim() !== ''
        && typeof link.model === 'string' && link.model.trim() !== '')
      const matchesHead = first !== undefined
        && first.provider === nextProvider && first.model === nextModel
      if ((nextProvider === '' && nextModel === '') || matchesHead) {
        nextProvider = ''
        nextModel = ''
      }
    }
    const fields = {
      provider: nextProvider, model: nextModel,
      ...next.chain === undefined ? {} : { chain: next.chain },
      ...next.reasoningEffort === undefined ? {} : { reasoningEffort: String(next.reasoningEffort) },
    }
    // A pick can echo the seat's live `chain`; a group the runtime cannot
    // route must not reach the profile through this path either.
    const config = pruneUnusableChains(
      fields,
      this.ctx.get('modelChains') as ModelChainRegistry | undefined,
      (fieldPath, value) => {
        this.ctx.logger.warn(`agent-default-model: dropped unusable chain "${value}" at ${fieldPath}: the model group is disabled, unknown, or unregistered`)
      },
    )
    const saved = this.saves.then(() => editor.edit(entry, (current) => {
      // A legacy row may carry no legal policy at all; prefer the stored one,
      // then the live Config, so the write always records a baseline.
      const stored = current?.baseline
      const baseline = stored === 'kilo' || stored === 'off'
        ? stored
        : this.config.baseline.get() ?? 'kilo'
      // The route may have been removed while this save waited in the queue;
      // re-validate against the live registry so the write cannot resurrect a
      // dangling default. An absent registry leaves nothing to check.
      const registry = this.ownerContext.get('llm') as ProviderRouteRegistry | undefined
      const dangling = nextProvider !== '' && registry !== undefined
        && !registry.listProviders().some(candidate => candidate.id === nextProvider)
      return {
        ...config,
        ...dangling
          ? {
            provider: '',
            model: '',
            ...baseline === 'kilo' ? { chain: BASELINE_CHAIN } : {},
          }
          : {},
        baseline,
      }
    }))
    this.saves = saved.catch(() => {})
    await saved
  }
}

export default AgentDefaultModelConfig
