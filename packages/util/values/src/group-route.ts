/**
 * Shared model-group head lookup. A selection that names only a group
 * (`provider: ''`, `model: ''`, `chain`) lets the group decide which member
 * serves a request; host packages and profile plugins resolve the first ready
 * member through this helper instead of duplicating the registry and cooling
 * logic.
 *
 * @module @deepseek-ai/dsh-util-values/group-route
 */

/** One usable model-group link. */
export interface GroupRouteLink {
  /** Provider route id. */
  readonly provider: string
  /** Model id on that route. */
  readonly model: string
  /** Adapter-owned reasoning effort declared by the link, when any. */
  readonly effort?: string
}

/** Structural view of the optional `modelChains` service. */
export interface GroupRouteRegistryLike {
  /** Resolve one group id. */
  resolve?: (id: string) => {
    links?: ReadonlyArray<{ provider?: unknown; model?: unknown; effort?: unknown }>
  } | undefined
}

/** Structural view of the optional live route-health view. */
export interface GroupRouteHealthLike {
  /** Current route-health rows. */
  routeHealth?: () => readonly unknown[]
}

/** Minimal structural context used to read the two optional services. */
export interface GroupRouteContextLike {
  /** Read one service by name. */
  get: (name: string) => unknown
}

/**
 * Read cooling route keys (`provider/model`) from a route-health view.
 * @param view - `ctx.llm.routeHealth()` output.
 * @param now - current epoch milliseconds.
 * @returns keys whose cooldown ends in the future.
 */
export function coolingRouteKeys(view: readonly unknown[] | undefined, now: number = Date.now()): Set<string> {
  const keys = new Set<string>()
  for (const raw of view ?? []) {
    if (raw === null || typeof raw !== 'object') continue
    const entry = raw as { provider?: unknown; model?: unknown; coolingUntil?: unknown }
    if (typeof entry.provider !== 'string' || typeof entry.model !== 'string') continue
    if (typeof entry.coolingUntil !== 'number' || entry.coolingUntil <= now) continue
    keys.add(`${entry.provider}/${entry.model}`)
  }
  return keys
}

/**
 * Normalize one raw link into a usable group link.
 * @param raw - raw registry link.
 * @returns the normalized link, or undefined when malformed.
 */
export function normalizeGroupRouteLink(raw: unknown): GroupRouteLink | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const link = raw as { provider?: unknown; model?: unknown; effort?: unknown }
  const provider = typeof link.provider === 'string' ? link.provider.trim() : ''
  const model = typeof link.model === 'string' ? link.model.trim() : ''
  if (provider === '' || model === '') return undefined
  const effort = typeof link.effort === 'string' && link.effort.trim() !== '' ? link.effort.trim() : undefined
  return { provider, model, ...effort === undefined ? {} : { effort } }
}

/**
 * Pick the first ready link from an ordered link list, skipping cooling
 * members and falling back to the first usable member when all are cooling.
 * @param links - ordered links in group priority order.
 * @param cooling - cooling `provider/model` keys.
 * @returns the selected link, or undefined when the group has no usable link.
 */
export function selectGroupRouteLink(
  links: readonly unknown[] | undefined,
  cooling: ReadonlySet<string>,
): GroupRouteLink | undefined {
  let first: GroupRouteLink | undefined
  for (const raw of links ?? []) {
    const link = normalizeGroupRouteLink(raw)
    if (link === undefined) continue
    first ??= link
    if (!cooling.has(`${link.provider}/${link.model}`)) return link
  }
  return first
}

/**
 * Order links with ready members first (preserving group priority) and cooling
 * members after them, so a pass that tries every link still starts ready.
 * @param links - ordered links in group priority order.
 * @param cooling - cooling `provider/model` keys.
 * @returns the reordered detached links.
 */
export function orderGroupRouteLinks(
  links: readonly unknown[] | undefined,
  cooling: ReadonlySet<string>,
): GroupRouteLink[] {
  const ready: GroupRouteLink[] = []
  const held: GroupRouteLink[] = []
  for (const raw of links ?? []) {
    const link = normalizeGroupRouteLink(raw)
    if (link === undefined) continue
    if (cooling.has(`${link.provider}/${link.model}`)) held.push(link)
    else ready.push(link)
  }
  return [...ready, ...held]
}

/**
 * Read the live cooling keys for one context.
 * @param ctx - context exposing optional `llm`.
 * @returns cooling `provider/model` keys.
 */
export function coolingRouteKeysOf(ctx: GroupRouteContextLike): Set<string> {
  try {
    const llm = ctx.get('llm') as GroupRouteHealthLike | undefined
    return coolingRouteKeys(llm?.routeHealth?.())
  } catch {
    return new Set()
  }
}

/**
 * Resolve the first ready member of a model group through the optional
 * `modelChains` service, skipping cooling routes.
 * @param ctx - context exposing optional `modelChains` and `llm`.
 * @param chain - model-group id.
 * @returns the selected link, or undefined when no service/group/member exists.
 */
export function resolveGroupRouteHead(
  ctx: GroupRouteContextLike,
  chain: string | undefined,
): GroupRouteLink | undefined {
  if (chain === undefined || chain.trim() === '') return undefined
  try {
    const registry = ctx.get('modelChains') as GroupRouteRegistryLike | undefined
    const group = registry?.resolve?.(chain.trim())
    return selectGroupRouteLink(group?.links, coolingRouteKeysOf(ctx))
  } catch {
    return undefined
  }
}
