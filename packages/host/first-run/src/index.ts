/**
 * First-run product defaults. On the first settled boot of a fresh settings
 * document the seed writes the keyless Kilo Gateway route and points the
 * default model at a free model the gateway actually serves, so a new machine
 * can talk to a model with no key and no setup. That model is the first
 * attempt and the shipped `free` model group is the fallback: the seed names
 * both, so one dead free id escalates through the group instead of leaving the
 * session with nothing. The same write pins the keeper and compaction personas
 * to the seeded route: they name a provider, so they are route state and ship
 * through this seed rather than the tracked profile template. The write goes
 * into the user layer, which keeps the route removable from the Models page:
 * removing it unsets the path, and the marker below stops any later boot from
 * re-adding it. The route names the public Kilo gateway endpoint, never a
 * machine-local server.
 *
 * The seed is idempotent per piece, not all-or-nothing: the route, the default
 * seat, and each persona are checked and written independently, and the marker
 * lands last. A boot that crashed after the route write therefore still writes
 * the missing seat and personas next time. An existing route or a persona the
 * operator assigned is never overwritten.
 * @module @deepseek-ai/dsh-host-first-run
 */

import { Context, type Volatile } from '@deepseek-ai/cordis'
// Empty type imports carry the `settings` and `loader` Context merges for the reads below.
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import z from '@deepseek-ai/schemastery'
import { resolveKeylessDefault, type KeylessDefault } from './keyless.ts'

/** Route id seeded on a fresh install. */
export const KILO_ROUTE_ID = 'kilo'
/**
 * Offline fallback for the keyless default model. The seed normally resolves
 * the live choice from the provider catalogue ({@link resolveKeylessDefault});
 * this constant is used only when neither a listing nor the cached answer is
 * available. It must stay a model the gateway actually serves: measured on
 * 2026-11-28, `baidu/ernie-5.5-flash-preview:free` answered with tools and
 * structured output (1M context, 921k output), while the retired
 * `poolside/laguna-s-2.1:free` returns 404 and `kilo-auto/free` is an
 * arbitrary rotating router. A deployment that overrides the model keeps the
 * shipped `free` group as its fallback rung.
 */
export const KILO_MODEL_ID = 'baidu/ernie-5.5-flash-preview:free'
/** Display name the seeded route carries for {@link KILO_MODEL_ID}. */
export const KILO_MODEL_NAME = 'Baidu: ERNIE-5.5-Flash-Preview (free)'
/**
 * The Free group's known members from the last discovery pass, seeded into the
 * Kilo route so a fresh home can route the group before provider discovery has
 * run. The model-chain group ships the same ids as its frozen fallback; keeping
 * the route entries here is what makes those links dispatchable (an id absent
 * from the route resolves `UNKNOWN_MODEL`). Each entry carries the metadata the
 * shipped `free` selector requires (zero price, tools, ≥64k context), so the
 * selector matches them immediately and discovery later refreshes the facts.
 */
export const KILO_FREE_SEED_MODELS: readonly { id: string; name: string }[] = Object.freeze([
  Object.freeze({ id: KILO_MODEL_ID, name: KILO_MODEL_NAME }),
  Object.freeze({ id: 'nvidia/nemotron-3-ultra-550b-a55b:free', name: 'NVIDIA: Nemotron 3 Ultra 550B (free)' }),
  Object.freeze({ id: 'nvidia/nemotron-3.5-lightning:free', name: 'NVIDIA: Nemotron 3.5 Lightning (free)' }),
])
/**
 * Shipped model group seeded as the default route's fallback. `free` is the
 * built-in group the composition ships (zero-price, tool-capable, ungated,
 * visible, ≥64k context), so a fresh install gets the live free catalogue as
 * the rung after {@link KILO_MODEL_ID} without any settings write of its own.
 */
export const KILO_FREE_CHAIN_ID = 'free'
/** Public gateway endpoint; a machine-local server is never assumed. */
export const KILO_BASE_URL = 'https://api.kilo.ai/api/gateway'
/** Credential reference the route names; keyless keeps it optional. */
export const KILO_KEY_REF = 'KILO_API_KEY'
/** Display name the seeded route carries. */
export const KILO_DISPLAY_NAME = 'Kilo Gateway'
/** llm-pi-ai wire protocol the seeded route declares. */
export const KILO_API = 'openai-completions'
/** Persona ids the seed points at the seeded route. */
export const KILO_PERSONA_IDS: readonly string[] = ['keeper', 'compaction']
/** Settings namespace owning the fleet document the personas live in. */
export const ORCHESTRATION_NAMESPACE = 'enpoi-orchestration'
/** Marker value written after a successful seed. */
export const FIRST_RUN_SEED_VERSION = '2026-09-28.1'

/** Plugin config: the seeded route, and the marker read back on later boots. */
export interface Config {
  /** Run the seed when no marker is stored. */
  enabled: boolean
  /** Route id to seed. */
  provider: string
  /** Model the route serves and the session default points at. */
  model: string
  /** Model group id seeded as the session default's fallback. */
  chain: string
  /** Display name written into the route profile. */
  displayName: string
  /** llm-pi-ai wire protocol the route profile declares. */
  api: string
  /** Gateway endpoint the route profile names. */
  baseURL: string
  /** Credential reference the route profile names. */
  apiKeyEnv: string
  /** Whether the route accepts keyless requests. */
  keyless: boolean
  /** Marker; any stored value means the seed already ran. */
  seedVersion: Volatile<string | undefined>
  /**
   * Ordered model ids preferred over the structural rule when resolving the
   * keyless default from the live catalogue. The first id that is present,
   * free, and tools-capable wins; when none matches, the widest-context
   * eligible free model is chosen.
   */
  freeModelPreference: Volatile<string[]>
  /** Wall-clock budget for the catalogue request that resolves the default; defaults to 10000 ms. */
  discoveryTimeoutMs: Volatile<number>
}

/** Validated seed configuration. */
export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  provider: z.string().default(KILO_ROUTE_ID),
  model: z.string().default(KILO_MODEL_ID),
  chain: z.string().default(KILO_FREE_CHAIN_ID),
  displayName: z.string().default(KILO_DISPLAY_NAME),
  api: z.string().default(KILO_API),
  baseURL: z.string().default(KILO_BASE_URL),
  apiKeyEnv: z.string().default(KILO_KEY_REF),
  keyless: z.boolean().default(true),
  seedVersion: z.string().volatile(),
  freeModelPreference: z.array(z.string()).default([KILO_MODEL_ID]).volatile(),
  discoveryTimeoutMs: z.number().step(1).min(1).max(2 ** 31 - 1).default(10_000).volatile(),
}) as z<Config>

/** Route fields an operator may override; each falls back to the shipped default. */
export interface KiloRouteOverrides {
  /** Route id the seed is writing; the shipped Free members are Kilo-only. */
  provider?: string
  /** Display name written into the route profile. */
  displayName?: string
  /** llm-pi-ai wire protocol the route profile declares. */
  api?: string
  /** Gateway endpoint the route profile names. */
  baseURL?: string
  /** Credential reference the route profile names. */
  apiKeyEnv?: string
  /** Whether the route accepts keyless requests. */
  keyless?: boolean
  /** Display name written for the model entry; defaults to the resolved id. */
  modelName?: string
  /** Whether the model entry is a zero-priced keyless choice. */
  freeModel?: boolean
}

/** The provider route value written into the `llm-pi-ai` user section. */
export function kiloRouteValue(model: string = KILO_MODEL_ID, route: KiloRouteOverrides = {}): Record<string, unknown> {
  const routeId = route.provider ?? KILO_ROUTE_ID
  const models: Record<string, unknown>[] = []
  const add = (id: string, name: string, free: boolean): void => {
    if (models.some(entry => entry.id === id)) return
    models.push({
      id,
      name,
      // The shipped `free` group selects zero-priced, tool-capable models with
      // a ≥64k window. Stating that metadata here is what lets the selector
      // match the seeded members before the first discovery pass; discovery
      // later replaces these facts with the provider's own disclosure.
      ...free ? { cost: { input: 0, output: 0 }, tools: true, contextWindow: 131_072 } : {},
    })
  }
  const configuredFree = route.freeModel === true || model === KILO_MODEL_ID || KILO_FREE_SEED_MODELS.some(seed => seed.id === model)
  add(model, route.modelName ?? (model === KILO_MODEL_ID ? KILO_MODEL_NAME : model), configuredFree)
  // Only the shipped Kilo route gets the frozen Free members: an operator's
  // custom provider has its own catalogue and must not inherit Kilo ids.
  if (routeId === KILO_ROUTE_ID) for (const seed of KILO_FREE_SEED_MODELS) add(seed.id, seed.name, true)
  return {
    displayName: route.displayName ?? KILO_DISPLAY_NAME,
    api: route.api ?? KILO_API,
    baseURL: route.baseURL ?? KILO_BASE_URL,
    apiKeyEnv: route.apiKeyEnv ?? KILO_KEY_REF,
    keyless: route.keyless ?? true,
    models,
  }
}

/**
 * The persona seeds written into the `enpoi-orchestration` user section. A
 * blank chain is "no group", so it is omitted rather than written empty.
 */
export function kiloPersonaSeeds(
  provider: string,
  model: string,
  chain: string = KILO_FREE_CHAIN_ID,
): Record<string, { provider: string; model: string; chain?: string }> {
  const seeds: Record<string, { provider: string; model: string; chain?: string }> = {}
  // A group-only seat names the group, never one member: the group decides
  // which model serves each request. Without a configured group the concrete
  // pair is the only route left, so it is written instead.
  for (const id of KILO_PERSONA_IDS) {
    seeds[id] = chain === ''
      ? { provider, model }
      : { provider: '', model: '', chain }
  }
  return seeds
}

/** The settings operations the seed needs; `ctx.settings` satisfies this structurally. */
export interface SeedSettings {
  /**
   * Project one namespace's user section.
   * @param ns - settings namespace identity.
   * @returns the descriptor's user projection, or undefined when the namespace is not mounted.
   */
  describeNamespace(ns: string): { user?: unknown } | undefined
  /**
   * Merge fields into a namespace's user section.
   * @param ns - settings namespace identity.
   * @param patch - fields to merge.
   * @returns settlement after the write was persisted.
   */
  update(ns: string, patch: object): Promise<void>
}

/** What one seed attempt decided. */
export type SeedOutcome =
  /** At least one missing piece (route, seat, or persona) and the marker were written. */
  | 'seeded'
  /** Every seeded piece was already present (a configured install); only the marker moved. */
  | 'present'
  /** The settings namespaces are not mounted in this composition. */
  | 'unavailable'

/** Seed request after config resolution. */
export interface SeedOptions extends KiloRouteOverrides {
  provider: string
  model: string
  /** Model group id written onto the default seat and the personas. */
  chain: string
  version: string
}

/** The plain-object member a settings projection carries, or undefined. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Whether a string field carries a value. */
function filled(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

/** Whether one settings projection carries any configured provider route. */
function hasProviderRoutes(user: unknown): boolean {
  const providers = recordOf(recordOf(user)?.providers)
  return providers !== undefined && Object.keys(providers).length > 0
}

/** Whether the provider route named by the seed is already stored. */
function hasRoute(user: unknown, provider: string): boolean {
  const providers = recordOf(recordOf(user)?.providers)
  return providers !== undefined && Object.hasOwn(providers, provider)
}

/** Whether one stored persona assignment names a provider and a model. */
function hasPersonaAssignment(value: unknown): boolean {
  const entry = recordOf(value)
  return entry !== undefined
    && ((filled(entry.provider) && filled(entry.model)) || filled(entry.chain))
}

/**
 * Seed the missing first-run defaults, then store the marker. A document that
 * carries other provider routes and not the seeded one is a configured
 * install: it gets the marker only, never the Kilo route back.
 * @param settings - the live settings service, or undefined when it is not mounted.
 * @param options - resolved route fields, model, chain, and marker version.
 * @returns what this attempt decided.
 * @throws When the settings service refuses a write; the caller logs and continues.
 */
export async function seedFirstRun(
  settings: SeedSettings | undefined,
  options: SeedOptions,
): Promise<SeedOutcome> {
  if (settings === undefined) return 'unavailable'
  const providerSection = settings.describeNamespace('llm-pi-ai')
  if (providerSection === undefined) return 'unavailable'
  let wrote = false
  // Each piece is checked on its own so a boot that stopped after an earlier
  // write still fills what is missing. The route write never touches a route
  // key that is already stored.
  const routesPresent = hasProviderRoutes(providerSection.user)
  const routePresent = hasRoute(providerSection.user, options.provider)
  if (!routesPresent) {
    await settings.update('llm-pi-ai', { providers: { [options.provider]: kiloRouteValue(options.model, options) } })
    wrote = true
  }
  // A configured install (other routes, not this one) keeps its own routing;
  // the seat and personas are only repaired when the seed owns the route.
  if (!routesPresent || routePresent) {
    const seat = recordOf(settings.describeNamespace('agent-default-model')?.user)
    const seatPatch: Record<string, string> = {}
    const providerFilled = filled(seat?.provider)
    const modelFilled = filled(seat?.model)
    // A fresh seat names the model group only: the group decides which member
    // serves each request. A projection that already names the seeded pair
    // without a group is the composition's default, not an operator choice, so
    // the seed rewrites it group-only. A blank configured group means "no
    // group": keep the concrete pair instead. An operator's own provider or
    // model is never overwritten.
    const storedChain = seat !== undefined && filled(seat.chain) ? seat.chain : undefined
    const ownsSeatRoute = (!providerFilled || seat?.provider === options.provider)
      && (!modelFilled || seat?.model === options.model || seat?.model === KILO_MODEL_ID)
    if (storedChain === undefined && ownsSeatRoute) {
      if (options.chain === '') {
        if (!providerFilled) seatPatch.provider = options.provider
        if (!modelFilled) seatPatch.model = options.model
      } else {
        seatPatch.provider = ''
        seatPatch.model = ''
        seatPatch.chain = options.chain
      }
    } else if (storedChain !== undefined && options.chain !== ''
      && seat?.provider === options.provider && isSeedOwnedFreeModel(seat?.model, [options.model])) {
      // A row seeded before group-only defaults kept the concrete pair beside
      // the group; rewrite it to name only the group.
      seatPatch.provider = ''
      seatPatch.model = ''
    }
    if (Object.keys(seatPatch).length > 0) {
      await settings.update('agent-default-model', seatPatch)
      wrote = true
    }
    // The personas name the seeded route. A profile without the fleet
    // namespace (a non-Enpoi composition) skips them instead of failing the
    // seed, and an assignment the operator already made is left alone.
    const fleetSection = settings.describeNamespace(ORCHESTRATION_NAMESPACE)
    if (fleetSection !== undefined) {
      const storedPersonas = recordOf(recordOf(fleetSection.user)?.personas)
      const missing = Object.fromEntries(
        Object.entries(kiloPersonaSeeds(options.provider, options.model, options.chain))
          .filter(([id]) => !hasPersonaAssignment(storedPersonas?.[id])),
      )
      if (Object.keys(missing).length > 0) {
        await settings.update(ORCHESTRATION_NAMESPACE, { personas: missing })
        wrote = true
      }
    }
  }
  // The marker lands last: a failed earlier write leaves it unset, so the next
  // boot retries the missing pieces instead of treating the document as seeded.
  await settings.update('first-run', { seedVersion: options.version })
  return wrote ? 'seeded' : 'present'
}

/**
 * Whether one stored model id names a free seat on the seeded route: a
 * configured/seed id, one of the frozen Free members, or any gateway `:free`
 * model the live resolver can pick. A paid model on the same route is never
 * seed-owned.
 * @param model - stored model id.
 * @param configured - extra ids the seed is configured to write.
 * @returns true for a seed-owned free model id.
 */
function isSeedOwnedFreeModel(model: unknown, configured: readonly string[]): model is string {
  if (typeof model !== 'string' || model === '') return false
  return configured.includes(model)
    || model === KILO_MODEL_ID
    || KILO_FREE_SEED_MODELS.some(seed => seed.id === model)
    || model.endsWith(':free')
}

/**
 * Rewrite seed-owned default rows to group-only. A row is seed-owned only when
 * it names the seeded keyless provider, a free model, and the shipped free
 * group; it then keeps only the group id. An operator's provider, paid model,
 * another group, or a deliberate single-model pick is left untouched. A
 * seed-owned free row whose `chain` is missing cannot be told apart from a
 * deliberate single free pick, so it is left alone and reported.
 * @param settings - live settings service.
 * @param options - seeded provider, group id, extra model ids, and logger.
 * @returns true when at least one row was rewritten.
 */
export async function migrateGroupOnlyDefaults(
  settings: SeedSettings,
  options: {
    provider: string
    chain: string
    models?: readonly string[]
    logger?: { info: (message: string, ...args: unknown[]) => void }
  },
): Promise<boolean> {
  if (options.chain === '') return false
  const configured = options.models ?? []
  const isSeedRow = (entry: Record<string, unknown>): boolean =>
    entry.provider === options.provider && isSeedOwnedFreeModel(entry.model, configured)
  let wrote = false
  const ambiguous: string[] = []
  const seat = recordOf(settings.describeNamespace('agent-default-model')?.user)
  if (seat !== undefined && isSeedRow(seat)) {
    if (seat.chain === options.chain) {
      if (seat.provider !== '' || seat.model !== '') {
        await settings.update('agent-default-model', { provider: '', model: '', chain: options.chain })
        wrote = true
      }
    } else if (!filled(seat.chain)) ambiguous.push('agent-default-model')
  }
  const personas = recordOf(recordOf(settings.describeNamespace(ORCHESTRATION_NAMESPACE)?.user)?.personas)
  if (personas !== undefined) {
    const patch: Record<string, unknown> = {}
    for (const [id, raw] of Object.entries(personas)) {
      const entry = recordOf(raw)
      if (entry === undefined || !isSeedRow(entry)) continue
      if (entry.chain === options.chain) {
        if (entry.provider !== '' || entry.model !== '') {
          patch[id] = { ...entry, provider: '', model: '', chain: options.chain }
        }
      } else if (!filled(entry.chain)) ambiguous.push(`personas.${id}`)
    }
    if (Object.keys(patch).length > 0) {
      await settings.update(ORCHESTRATION_NAMESPACE, { personas: patch })
      wrote = true
    }
  }
  for (const path of ambiguous) {
    options.logger?.info(
      'first-run: left "%s" alone: a seed-owned free row without a chain cannot be told apart from a deliberate single free pick',
      path,
    )
  }
  return wrote
}

/**
 * Re-attach the shipped model group to a seeded default seat/persona row whose
 * `chain` went missing. A profile patch row replaces the entry's whole config
 * (no inheritance), so a write whose `chain` was pruned while the model-chain
 * service was unavailable — or a seed written before the chain shipped — would
 * otherwise leave the seat on the bare model forever after the marker is set.
 * Only the seed-owned route/model pair is touched: an operator's route, model,
 * or explicit group is never changed, and a blank configured group (no
 * fallback) is respected.
 * @param settings - live settings service.
 * @param options - seeded provider, group id, and extra model ids the seed may write.
 * @returns true when a missing chain was written back.
 */
export async function healDefaultChain(
  settings: SeedSettings,
  options: { provider: string; chain: string; models?: readonly string[] },
): Promise<boolean> {
  if (options.chain === '') return false
  const configured = options.models ?? []
  let healed = false
  const seat = recordOf(settings.describeNamespace('agent-default-model')?.user)
  if (seat !== undefined && seat.provider === options.provider
    && isSeedOwnedFreeModel(seat.model, configured) && !filled(seat.chain)) {
    await settings.update('agent-default-model', { chain: options.chain })
    healed = true
  }
  const personas = recordOf(recordOf(settings.describeNamespace(ORCHESTRATION_NAMESPACE)?.user)?.personas)
  if (personas !== undefined) {
    const missing: Record<string, { chain: string }> = {}
    for (const id of KILO_PERSONA_IDS) {
      const entry = recordOf(personas[id])
      if (entry !== undefined && entry.provider === options.provider
        && isSeedOwnedFreeModel(entry.model, configured) && !filled(entry.chain)) {
        missing[id] = { chain: options.chain }
      }
    }
    if (Object.keys(missing).length > 0) {
      await settings.update(ORCHESTRATION_NAMESPACE, { personas: missing })
      healed = true
    }
  }
  return healed
}

/**
 * Replace a stored keyless default whose model the live catalogue no longer
 * lists. Only the seed-owned route is touched: a seat or persona naming another
 * provider, or naming a model the listing still carries, is left alone. The
 * dead id stays in the route's model list (operator data is never deleted) and
 * the resolved replacement is appended so the route can serve it immediately.
 * @param settings - live settings service.
 * @param provider - seeded keyless route id.
 * @param resolved - live resolution carrying the catalogue ids it saw.
 * @param logger - optional boot logger; the healing reason is always recorded.
 * @returns the dead model id that was replaced, or undefined when nothing was.
 */
export async function healKeylessDefault(
  settings: SeedSettings,
  provider: string,
  resolved: KeylessDefault,
  logger?: { info: (message: string, ...args: unknown[]) => void },
): Promise<string | undefined> {
  if (resolved.catalogIds === undefined) return undefined
  const live = new Set(resolved.catalogIds)
  const dead = (value: unknown): value is string => filled(value) && !live.has(value)
  const seat = recordOf(settings.describeNamespace('agent-default-model')?.user)
  let healed: string | undefined
  if (recordOf(seat)?.provider === provider && dead(seat?.model) && seat.model !== resolved.model) {
    healed = seat.model
    await settings.update('agent-default-model', { model: resolved.model })
  }
  const fleetSection = settings.describeNamespace(ORCHESTRATION_NAMESPACE)
  if (fleetSection !== undefined) {
    const storedPersonas = recordOf(recordOf(fleetSection.user)?.personas)
    const replacements = Object.fromEntries(KILO_PERSONA_IDS.flatMap((id) => {
      const entry = recordOf(storedPersonas?.[id])
      if (entry?.provider !== provider || !dead(entry.model) || entry.model === resolved.model) return []
      healed ??= entry.model
      return [[id, { ...entry, model: resolved.model }]]
    }))
    if (Object.keys(replacements).length > 0) {
      await settings.update(ORCHESTRATION_NAMESPACE, { personas: replacements })
    }
  }
  const route = recordOf(recordOf(recordOf(settings.describeNamespace('llm-pi-ai')?.user)?.providers)?.[provider])
  if (route !== undefined && Array.isArray(route.models)
    && !route.models.some(model => recordOf(model)?.id === resolved.model)) {
    await settings.update('llm-pi-ai', {
      providers: {
        [provider]: {
          models: [...route.models, {
            id: resolved.model,
            ...resolved.name === undefined ? {} : { name: resolved.name },
            cost: { input: 0, output: 0 },
          }],
        },
      },
    })
  }
  if (healed !== undefined) {
    logger?.info(
      'first-run: replaced dead keyless default "%s" with "%s": the provider catalogue no longer lists it',
      healed, resolved.model,
    )
  }
  return healed
}

/** Stable Cordis plugin name. */
export const name = 'first-run'

/** The seed reads and writes the settings document. */
export const inject = ['settings']

/**
 * Register the seed after the Loader settles every entry, so the namespaces it
 * writes exist; a refused or failed seed logs one warning and never blocks boot.
 * @param ctx - host context carrying the settings service.
 * @param config - resolved seed configuration.
 */
export function apply(ctx: Context, config: Config): void {
  // The marker is an internal fact, not a user-editable setting.
  ctx.effect(() => ctx.settings.configure({ auto: false }, ctx.fiber), 'first-run: hide the seed marker')
  if (!config.enabled) return
  const seedPending = (config.seedVersion.get() ?? '') === ''
  void ctx[Context.root].loader.await()
    .then(async () => {
      // The provider's free catalogue moves; resolve the shipped keyless
      // default from the live listing instead of trusting a frozen id. An
      // operator-configured model or route is never second-guessed.
      const shippedDefault = config.provider === KILO_ROUTE_ID && config.model === KILO_MODEL_ID
      const resolved = shippedDefault
        ? await resolveKeylessDefault({
          baseURL: config.baseURL,
          preference: config.freeModelPreference.get(),
          fallback: { model: KILO_MODEL_ID, name: KILO_MODEL_NAME },
          timeoutMs: config.discoveryTimeoutMs.get(),
          logger: ctx.logger,
        })
        : undefined
      if (seedPending) {
        const model = resolved?.model ?? config.model
        const outcome = await seedFirstRun(ctx.settings, {
          provider: config.provider,
          model,
          chain: config.chain,
          version: FIRST_RUN_SEED_VERSION,
          displayName: config.displayName,
          api: config.api,
          baseURL: config.baseURL,
          apiKeyEnv: config.apiKeyEnv,
          keyless: config.keyless,
          ...resolved?.name === undefined ? {} : { modelName: resolved.name },
          ...resolved === undefined ? {} : { freeModel: true },
        })
        if (outcome === 'seeded') {
          ctx.logger.info(
            'first-run: seeded the keyless %s route (%s from %s, group %s)',
            config.provider, model, resolved?.source ?? 'configured model', config.chain,
          )
        }
        else if (outcome === 'unavailable') ctx.logger.debug('first-run: settings namespaces are not mounted; seed skipped')
        return
      }
      if (resolved !== undefined) {
        await healKeylessDefault(ctx.settings, config.provider, resolved, ctx.logger)
      }
      const migrated = await migrateGroupOnlyDefaults(ctx.settings, {
        provider: config.provider,
        chain: config.chain,
        models: [config.model, ...resolved === undefined ? [] : [resolved.model]],
        logger: ctx.logger,
      })
      if (migrated) {
        ctx.logger.info('first-run: rewrote seed-owned default rows to the "%s" model group', config.chain)
      }
    })
    .catch((error: unknown) => {
      ctx.logger.warn('first-run: seed did not complete:', error)
    })
}
