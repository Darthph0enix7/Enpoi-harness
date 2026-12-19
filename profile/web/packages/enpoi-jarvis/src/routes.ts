/**
 * Shared model-route resolution for Jarvis jobs, roles and stale references.
 *
 * A route reference is either a `provider/model` pair (the first slash splits
 * provider from model, so model ids that contain slashes stay intact) or a
 * model-group/chain id (e.g. `free`). Chain ids resolve through the same
 * `modelChains` service `peer_switch_model` and session model selection use:
 * the first ready member becomes the concrete session route while the chain id
 * itself is carried on the session selection so the runtime keeps its failover.
 * A stale or unknown reference is refused with a reason; callers decide
 * whether that refusal is reported to the job or falls through to the session
 * default.
 */
import type { Context } from '@deepseek-ai/cordis'

/** One chain link as the model-chains service answers it. */
export interface RouteChainLink {
  readonly provider: string
  readonly model: string
  readonly effort?: string
}

/** A chain as the model-chains service resolves it. */
export interface RouteChainSnapshot {
  readonly id: string
  readonly links: readonly RouteChainLink[]
}

/** Structural view of the optional `modelChains` service. */
export interface ModelChainsLike {
  resolve?: (id: string) => RouteChainSnapshot | undefined
  resolveWhenReady?: (id: string, options?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<RouteChainSnapshot | undefined>
  declared?: (id: string) => boolean
}

interface CatalogEntryLike {
  readonly provider: string
  readonly id: string
  readonly deprecated?: boolean
}

interface CatalogRulesLike {
  catalogue?: () => readonly CatalogEntryLike[]
  decide?: (provider: string, model: string) => { readonly deprecated?: boolean } | undefined
}

interface LlmLike {
  resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<unknown>
  routeHealth?: () => readonly { readonly provider?: unknown; readonly model?: unknown; readonly coolingUntil?: unknown }[]
}

/** A resolved route ready to select on a session. */
export interface ResolvedRoute {
  readonly ok: true
  readonly provider: string
  readonly model: string
  /** Chain/group id carried for runtime failover, when the reference was a chain. */
  readonly chain?: string
  readonly effort?: string
  readonly source: 'route' | 'chain'
  /** Concrete `provider/model` selected. */
  readonly route: string
}

/** A refused route reference with a human-readable reason. */
export interface RefusedRoute {
  readonly ok: false
  readonly reason: string
  /** Whether the reference named a declared chain that resolved to nothing ready. */
  readonly chain?: string
}

/** Result of route resolution. */
export type RouteResolution = ResolvedRoute | RefusedRoute

/** Whether `name` matches one exact or `*`-wildcard route pattern. */
export function matchesRoutePattern(name: string, pattern: string): boolean {
  if (pattern === name) return true
  if (pattern === '*') return true
  if (!pattern.includes('*')) return false
  const escaped = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('.*')
  return new RegExp(`^${escaped}$`, 'u').test(name)
}

/**
 * Whether a requested route is permitted by the configured `allowedRoutes`.
 * An empty list allows every harness-visible route. A chain id is accepted
 * when the list names the chain id, a wildcard, or the concrete member route
 * the chain resolved to (so an operator listing a model route does not have to
 * repeat every chain that runs on it).
 * @param requested - requested route reference.
 * @param allowed - configured allowlist patterns.
 * @param resolved - successful resolution, when available.
 * @returns true when the route is allowed.
 */
export function routeAllowedByPatterns(requested: string, allowed: readonly string[], resolved?: ResolvedRoute): boolean {
  const patterns = allowed.map(pattern => pattern.trim()).filter(pattern => pattern !== '')
  if (patterns.length === 0) return true
  if (patterns.some(pattern => matchesRoutePattern(requested, pattern))) return true
  if (resolved !== undefined) {
    if (patterns.some(pattern => matchesRoutePattern(resolved.route, pattern))) return true
    if (resolved.chain !== undefined && patterns.some(pattern => matchesRoutePattern(resolved.chain as string, pattern))) return true
  }
  return false
}

/** Read the session's cooling routes as `provider/model` keys. */
function coolingRoutes(ctx: Context, now: number): Set<string> {
  const out = new Set<string>()
  try {
    const llm = ctx.get('llm') as LlmLike | undefined
    const rows = llm?.routeHealth?.() ?? []
    for (const row of rows) {
      const provider = typeof row.provider === 'string' ? row.provider : ''
      const model = typeof row.model === 'string' ? row.model : ''
      const until = typeof row.coolingUntil === 'number' ? row.coolingUntil : 0
      if (provider !== '' && model !== '' && until > now) out.add(`${provider}/${model}`)
    }
  } catch {
    // Health is advisory; an unavailable view reports no cooldown.
  }
  return out
}

/**
 * Check one route against the live catalogue and provider registry. Returns
 * `true` when ready, `false` when known stale (absent or deprecated), and
 * `undefined` when no catalogue is available to prove it either way.
 * @param ctx - owning context.
 * @param entry - provider and model.
 * @param signal - optional deadline for the adapter check.
 * @returns readiness verdict.
 */
export async function routeCatalogVerdict(
  ctx: Context,
  entry: { readonly provider: string; readonly model: string },
  signal?: AbortSignal,
): Promise<{ readonly state: 'ready' | 'stale' | 'unknown'; readonly reason?: string }> {
  try {
    const rules = ctx.get('catalogRules') as CatalogRulesLike | undefined
    if (rules?.decide !== undefined) {
      const decision = rules.decide(entry.provider, entry.model)
      if (decision !== undefined) {
        if (decision.deprecated === true) return { state: 'stale', reason: 'deprecated in the live catalogue' }
        return { state: 'ready' }
      }
      if (rules.catalogue !== undefined) {
        const catalogue = rules.catalogue()
        if (catalogue.length > 0) return { state: 'stale', reason: 'not in the live catalogue' }
      }
    }
  } catch {
    // Fall through to the adapter check.
  }
  try {
    const llm = ctx.get('llm') as LlmLike | undefined
    if (llm?.resolveModelInfo !== undefined) {
      await llm.resolveModelInfo(entry.provider, entry.model, signal)
      return { state: 'ready' }
    }
  } catch (error) {
    return { state: 'stale', reason: `not available: ${error instanceof Error ? error.message : String(error)}` }
  }
  return { state: 'unknown' }
}

/**
 * Resolve one route reference to a concrete session route.
 * @param ctx - owning context (reads `modelChains`, `catalogRules`, `llm`).
 * @param reference - chain id or `provider/model` route.
 * @param options - readiness wait bound and abort signal.
 * @returns a ready route (with chain id when a chain was named) or a refusal reason.
 */
export async function resolveRouteReference(
  ctx: Context,
  reference: string,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
): Promise<RouteResolution> {
  const trimmed = reference.trim()
  if (trimmed === '') return { ok: false, reason: 'empty route reference' }
  const chains = ctx.get('modelChains') as ModelChainsLike | undefined
  const now = Date.now()
  const cooling = coolingRoutes(ctx, now)
  const slash = trimmed.indexOf('/')
  const declaredChain = chains?.declared?.(trimmed) === true || chains?.resolve?.(trimmed) !== undefined
  if (chains !== undefined && (slash <= 0 || declaredChain)) {
    let snapshot: RouteChainSnapshot | undefined
    try {
      const timeoutMs = Math.max(0, options.timeoutMs ?? 10_000)
      snapshot = chains.resolveWhenReady !== undefined
        ? await chains.resolveWhenReady(trimmed, { timeoutMs, ...options.signal === undefined ? {} : { signal: options.signal } })
        : chains.resolve?.(trimmed)
    } catch (error) {
      return { ok: false, reason: `chain "${trimmed}" could not be resolved: ${error instanceof Error ? error.message : String(error)}`, chain: trimmed }
    }
    if (snapshot === undefined) {
      if (chains.declared?.(trimmed) === true) {
        return { ok: false, reason: `chain "${trimmed}" has no ready member`, chain: trimmed }
      }
      if (slash <= 0) return { ok: false, reason: `unknown chain or route "${trimmed}"` }
    } else {
      const links = Array.isArray(snapshot.links) ? snapshot.links : []
      if (links.length === 0) return { ok: false, reason: `chain "${trimmed}" has no ready member`, chain: trimmed }
      // First ready member: not cooling, and (when the catalogue can prove it)
      // not stale. A chain whose members are all stale is refused with its
      // stale detail instead of failing on the first request.
      const stale: string[] = []
      for (const link of links) {
        const provider = typeof link.provider === 'string' ? link.provider.trim() : ''
        const model = typeof link.model === 'string' ? link.model.trim() : ''
        if (provider === '' || model === '') continue
        const key = `${provider}/${model}`
        if (cooling.has(key)) continue
        const verdict = await routeCatalogVerdict(ctx, { provider, model }, options.signal)
        if (verdict.state === 'stale') {
          stale.push(`${key} (${verdict.reason ?? 'stale'})`)
          continue
        }
        return {
          ok: true, provider, model, chain: trimmed, source: 'chain', route: key,
          ...typeof link.effort === 'string' && link.effort.trim() !== '' ? { effort: link.effort.trim() } : {},
        }
      }
      const staleNote = stale.length > 0 ? ` (stale: ${stale.join(', ')})` : ''
      return { ok: false, reason: `chain "${trimmed}" has no ready member${staleNote}`, chain: trimmed }
    }
  }
  if (slash <= 0) {
    return { ok: false, reason: `unknown chain or route "${trimmed}"` }
  }
  if (slash === trimmed.length - 1) {
    return { ok: false, reason: `route "${trimmed}" is not a provider/model pair` }
  }
  const provider = trimmed.slice(0, slash).trim()
  const model = trimmed.slice(slash + 1).trim()
  if (provider === '' || model === '') return { ok: false, reason: `route "${trimmed}" is not a provider/model pair` }
  const verdict = await routeCatalogVerdict(ctx, { provider, model }, options.signal)
  if (verdict.state === 'stale') {
    return { ok: false, reason: `route "${trimmed}" is ${verdict.reason ?? 'stale'}` }
  }
  return { ok: true, provider, model, source: 'route', route: `${provider}/${model}` }
}

/**
 * Report one route diagnostic row in the diagnostics incident store and log
 * it. Best effort: a missing diagnostics service never changes the caller.
 * @param ctx - owning context.
 * @param kind - incident kind (prefixed `model-routes/`).
 * @param message - bounded human-readable detail naming the stale reference.
 * @param log - optional logger.
 */
export function reportRouteDiagnostic(
  ctx: Context,
  kind: string,
  message: string,
  log?: (line: string) => void,
): void {
  const bounded = message.replaceAll('\n', ' ').slice(0, 1000)
  try { log?.(`[enpoi-jarvis] ${bounded}`) } catch { /* logging is best effort */ }
  try {
    const diagnostics = ctx.get('diagnostics') as { report?: (request: { kind?: string; message?: string }) => unknown } | undefined
    if (typeof diagnostics?.report === 'function') diagnostics.report({ kind, message: bounded })
  } catch {
    // Diagnostics are observability only.
  }
}
