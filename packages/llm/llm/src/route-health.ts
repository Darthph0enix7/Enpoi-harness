/**
 * In-memory route-health ledger for model-group failover.
 *
 * A provider can answer and still be useless: a degenerate completion
 * (`EMPTY_RESPONSE`), a credential gate, a rate limit, or a server/timeout
 * failure means the next request on that route will likely waste a turn.
 * The ledger remembers those failures per `provider/model` and lets the chain
 * order DEMOTE a cooling member to the back of the request's attempt order.
 * Membership never changes: a group still holds every declared link, and a
 * request whose every member is cooling still tries them in their declared
 * order.
 *
 * State is process-local and never persisted: a restart clears every cooldown,
 * and nothing here is a settings write or a session event. Failure classes
 * outside {@link RouteHealthClass} (a bad request, an unknown model, a context
 * overflow) carry no cooldown — another request would fail identically, and
 * demotion would not repair it.
 *
 * @module @deepseek-ai/dsh-llm/route-health
 */

import { EMPTY_RESPONSE_CODE } from './error.ts'
import type { LlmPoolFailureCategory } from './types.ts'

/**
 * Failure classes this ledger cools down. `rate_limit` prefers the provider's
 * own reset hint; every other class uses its configured cooldown.
 */
export type RouteHealthClass =
  | 'empty'
  | 'auth'
  | 'subscription'
  | 'quota'
  | 'rate_limit'
  | 'timeout'
  | 'idle'
  | 'provider_5xx'
  | 'invalid'

/** Alias used by the classified-failure seam: one failure category per class. */
export type RouteFailureCategory = RouteHealthClass

/** Cooldown durations (milliseconds) for every failure class. */
export interface RouteHealthPolicy {
  /** Cooldown after a completed response with no answer content. */
  readonly emptyResponseCooldownMs: number
  /** Cooldown after an auth/sign-in gate. */
  readonly authCooldownMs: number
  /** Cooldown after a subscription/entitlement/quota gate. */
  readonly subscriptionCooldownMs: number
  /** Fallback cooldown after a rate limit with no provider reset hint. */
  readonly rateLimitCooldownMs: number
  /** Cooldown after a provider timeout (first-byte or attempt ceiling). */
  readonly timeoutCooldownMs: number
  /** Cooldown after an idle/inter-chunk stall. */
  readonly idleCooldownMs: number
  /** Cooldown after a provider 5xx/server/transport failure. */
  readonly serverCooldownMs: number
  /** Cooldown after a malformed/invalid provider response (0 disables cooling). */
  readonly invalidCooldownMs: number
}

/** Shipped defaults: 10 min empty, 6 h auth, 1 h subscription, 60 s rate limit, 3 min timeout/idle/5xx, 60 s invalid. */
export const DEFAULT_ROUTE_HEALTH_POLICY: RouteHealthPolicy = Object.freeze({
  emptyResponseCooldownMs: 10 * 60_000,
  authCooldownMs: 6 * 60 * 60_000,
  subscriptionCooldownMs: 60 * 60_000,
  rateLimitCooldownMs: 60_000,
  timeoutCooldownMs: 3 * 60_000,
  idleCooldownMs: 3 * 60_000,
  serverCooldownMs: 3 * 60_000,
  invalidCooldownMs: 60_000,
})

/** One route as the ledger keys it. */
export interface RouteHealthLink {
  /** Provider route id. */
  readonly provider: string
  /** Model id within that route. */
  readonly model: string
}

/** One cooling (or previously failed, now expired) route, as the status view reports it. */
export interface RouteHealthEntry {
  /** Provider route id. */
  readonly provider: string
  /** Model id within that route. */
  readonly model: string
  /** Failure class (category) of the latest consecutive run. */
  readonly class: RouteHealthClass
  /** Human-readable reason for the cooldown (`rate limit`, `auth`, `timeout`, ...). */
  readonly reason: string
  /** Consecutive failures of that class since the last success. */
  readonly failures: number
  /** Failure code of the latest attempt. */
  readonly code: string
  /** Epoch milliseconds at which the cooldown ends (also the classified-failure `resetAt`). */
  readonly coolingUntil: number
  /** Whether the cooldown still holds when the view was read (always true in {@link RouteHealthLedger.snapshot}). */
  readonly cooling: boolean
}

/** One stored ledger row. */
interface RouteHealthRecord {
  readonly provider: string
  readonly model: string
  readonly class: RouteHealthClass
  readonly failures: number
  readonly code: string
  readonly coolingUntil: number
}

/** Human-readable status reason for one failure class. */
export function routeHealthReasonOf(failureClass: RouteHealthClass): string {
  switch (failureClass) {
    case 'empty': return 'empty response'
    case 'auth': return 'auth'
    case 'subscription': return 'subscription'
    case 'quota': return 'quota'
    case 'rate_limit': return 'rate limit'
    case 'timeout': return 'timeout'
    case 'idle': return 'idle stall'
    case 'provider_5xx': return 'provider 5xx'
    case 'invalid': return 'invalid response'
  }
}

/** `provider/model` ledger key. */
function routeKey(link: RouteHealthLink): string {
  return `${link.provider}/${link.model}`
}

/**
 * Classify one failure code. Codes outside the cooled set answer `undefined`.
 * `PROVIDER_POOL_EXHAUSTED` joins `RATE_LIMIT`, so
 * {@link RouteHealthLedger.recordFailure} honors its provider reset hint.
 * @param code - stable provider-neutral failure code.
 * @returns the failure class, or undefined when the code carries no cooldown.
 */
export function routeHealthClassOf(
  code: string,
  poolCategory?: LlmPoolFailureCategory,
): RouteHealthClass | undefined {
  switch (code) {
    case EMPTY_RESPONSE_CODE: return 'empty'
    // A sign-in gate is a property of the route, not a transient failure.
    case 'AUTH':
    case 'MISSING_CREDENTIAL':
    case 'INVALID_CREDENTIAL':
    case 'ACCOUNT_SIGN_IN_REQUIRED':
    case 'ACCOUNT_TOKEN_INVALID': return 'auth'
    // Subscription / entitlement / quota gates carry their own class and
    // cooldown so a gated plan is not treated like a broken credential.
    case 'FREE_TIER_GATED':
    case 'ENTITLEMENT_GATED': return 'subscription'
    case 'QUOTA':
    case 'ACCOUNT_QUOTA': return 'quota'
    case 'RATE_LIMIT': return 'rate_limit'
    // A credential-pool exhaustion carries the pool's dominant category; map
    // by cause instead of flattening every exhaustion into a rate limit.
    case 'PROVIDER_POOL_EXHAUSTED':
      return poolFailureHealthClass(poolCategory)
    case 'TIMEOUT': return 'timeout'
    case 'IDLE_TIMEOUT': return 'idle'
    case 'SERVER':
    case 'TRANSPORT':
    case 'PROVIDER_MODEL_OUTAGE':
    case 'STREAM_CLOSED':
    case 'STREAM_CUT': return 'provider_5xx'
    case 'INVALID_RESPONSE':
    case 'MALFORMED_RESPONSE':
    case 'UNKNOWN_MODEL':
    case 'NO_ADAPTER':
    case 'INVALID_CONFIG': return 'invalid'
    default:
      if (/^HTTP_5\d\d$/u.test(code)) return 'provider_5xx'
      if (code === 'HTTP_401' || code === 'HTTP_403') return 'auth'
      if (code === 'HTTP_429') return 'rate_limit'
      return undefined
  }
}

/** Route-health class for the dominant category of an exhausted pool. */
function poolFailureHealthClass(category: LlmPoolFailureCategory | undefined): RouteHealthClass | undefined {
  switch (category) {
    case 'auth': return 'auth'
    case 'subscription':
    case 'entitlement': return 'subscription'
    case 'quota': return 'quota'
    case 'rate_limit':
    case undefined: return 'rate_limit'
    case 'timeout': return 'timeout'
    case 'idle': return 'idle'
    case 'malformed': return 'invalid'
    case 'model_unavailable': return undefined
    case 'provider_5xx':
    case 'stream_closed':
    case 'unknown': return 'provider_5xx'
  }
}

/** Validate one configured duration, falling back to the shipped default. */
function duration(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/** One partial policy as a caller may supply it (plugin config, tests). */
export interface RouteHealthPolicyInput {
  emptyResponseCooldownMs?: number
  authCooldownMs?: number
  subscriptionCooldownMs?: number
  rateLimitCooldownMs?: number
  timeoutCooldownMs?: number
  idleCooldownMs?: number
  serverCooldownMs?: number
  invalidCooldownMs?: number
}

/**
 * Resolve one policy: every present, finite, non-negative duration wins; the
 * rest keep the shipped default. A zero duration is a legal opt-out (the
 * cooldown expires immediately).
 * @param input - partial policy from plugin config or a test.
 * @returns the effective policy.
 */
export function resolveRouteHealthPolicy(input: RouteHealthPolicyInput = {}): RouteHealthPolicy {
  return Object.freeze({
    emptyResponseCooldownMs: duration(input.emptyResponseCooldownMs, DEFAULT_ROUTE_HEALTH_POLICY.emptyResponseCooldownMs),
    authCooldownMs: duration(input.authCooldownMs, DEFAULT_ROUTE_HEALTH_POLICY.authCooldownMs),
    subscriptionCooldownMs: duration(input.subscriptionCooldownMs, DEFAULT_ROUTE_HEALTH_POLICY.subscriptionCooldownMs),
    rateLimitCooldownMs: duration(input.rateLimitCooldownMs, DEFAULT_ROUTE_HEALTH_POLICY.rateLimitCooldownMs),
    timeoutCooldownMs: duration(input.timeoutCooldownMs, DEFAULT_ROUTE_HEALTH_POLICY.timeoutCooldownMs),
    idleCooldownMs: duration(input.idleCooldownMs, DEFAULT_ROUTE_HEALTH_POLICY.idleCooldownMs),
    serverCooldownMs: duration(input.serverCooldownMs, DEFAULT_ROUTE_HEALTH_POLICY.serverCooldownMs),
    invalidCooldownMs: duration(input.invalidCooldownMs, DEFAULT_ROUTE_HEALTH_POLICY.invalidCooldownMs),
  })
}

/**
 * Consecutive-failure ledger keyed `provider/model`. Successful attempts reset
 * the run; a failure of a different class restarts the count at one.
 */
export class RouteHealthLedger {
  private readonly records = new Map<string, RouteHealthRecord>()

  /**
   * @param policy - cooldown durations per failure class.
   * @param now - clock seam; the wall clock in production, frozen in tests.
   */
  constructor(
    private readonly policy: RouteHealthPolicy = DEFAULT_ROUTE_HEALTH_POLICY,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Record one failed attempt. An unclassified code leaves the ledger
   * untouched; a cooldown that already expired restarts the consecutive count.
   * @param provider - provider route id the attempt ran on.
   * @param model - model id the attempt ran on.
   * @param code - stable provider-neutral failure code.
   * @param providerRetryAfterMs - provider reset hint, honored for `RATE_LIMIT`.
   * @param poolCategory - dominant pool failure category when `code` is `PROVIDER_POOL_EXHAUSTED`.
   * @returns whether the ledger changed.
   */
  recordFailure(
    provider: string,
    model: string,
    code: string,
    providerRetryAfterMs?: number,
    poolCategory?: LlmPoolFailureCategory,
  ): boolean {
    const failureClass = routeHealthClassOf(code, poolCategory)
    if (failureClass === undefined) return false
    this.recordClassified(provider, model, failureClass, {
      code,
      ...(providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs }),
    })
    return true
  }

  /**
   * Record one already-classified failure. Shared ledger writers that classify
   * outside the runtime (Keeper, background helpers) call this with the
   * category they derived and an optional absolute `resetAt` epoch given by the
   * provider.
   * @param provider - provider route id the attempt ran on.
   * @param model - model id the attempt ran on.
   * @param category - failure class to cool the route under.
   * @param options - optional code, message, relative hint, and absolute reset epoch.
   * @returns whether the ledger changed.
   */
  recordCategory(
    provider: string,
    model: string,
    category: RouteFailureCategory,
    options: {
      readonly code?: string
      readonly providerRetryAfterMs?: number
      readonly resetAt?: number
      /** Explicit cooldown when no reset instant or provider hint applies (e.g. a billing-period quota). */
      readonly cooldownMs?: number
    } = {},
  ): boolean {
    this.recordClassified(provider, model, category, options)
    return true
  }

  /** Shared write path for both code-classified and caller-classified failures. */
  private recordClassified(
    provider: string,
    model: string,
    failureClass: RouteHealthClass,
    options: {
      readonly code?: string
      readonly providerRetryAfterMs?: number
      readonly resetAt?: number
      readonly cooldownMs?: number
    },
  ): void {
    const key = `${provider}/${model}`
    const at = this.now()
    const previous = this.records.get(key)
    const active = previous !== undefined && previous.coolingUntil > at ? previous : undefined
    const failures = active !== undefined && active.class === failureClass ? active.failures + 1 : 1
    const hint = options.providerRetryAfterMs !== undefined
      && Number.isFinite(options.providerRetryAfterMs) && options.providerRetryAfterMs > 0
      ? options.providerRetryAfterMs
      : undefined
    const resetAt = options.resetAt !== undefined && Number.isFinite(options.resetAt) && options.resetAt > at
      ? options.resetAt
      : undefined
    const explicitCooldown = options.cooldownMs !== undefined
      && Number.isFinite(options.cooldownMs) && options.cooldownMs >= 0
      ? options.cooldownMs
      : undefined
    const cooldown = resetAt !== undefined
      ? resetAt - at
      : (failureClass === 'rate_limit' || failureClass === 'quota') && hint !== undefined
        ? hint
        : explicitCooldown ?? this.cooldownOf(failureClass)
    this.records.set(key, Object.freeze({
      provider,
      model,
      class: failureClass,
      failures,
      code: options.code ?? failureClass.toUpperCase(),
      coolingUntil: resetAt ?? at + cooldown,
    }))
  }

  /** The configured cooldown for one failure class. */
  private cooldownOf(failureClass: RouteHealthClass): number {
    switch (failureClass) {
      case 'empty': return this.policy.emptyResponseCooldownMs ?? DEFAULT_ROUTE_HEALTH_POLICY.emptyResponseCooldownMs
      case 'auth': return this.policy.authCooldownMs ?? DEFAULT_ROUTE_HEALTH_POLICY.authCooldownMs
      case 'subscription': return this.policy.subscriptionCooldownMs ?? DEFAULT_ROUTE_HEALTH_POLICY.subscriptionCooldownMs
      case 'quota': return this.policy.subscriptionCooldownMs ?? DEFAULT_ROUTE_HEALTH_POLICY.subscriptionCooldownMs
      case 'rate_limit': return this.policy.rateLimitCooldownMs ?? DEFAULT_ROUTE_HEALTH_POLICY.rateLimitCooldownMs
      case 'timeout': return this.policy.timeoutCooldownMs ?? DEFAULT_ROUTE_HEALTH_POLICY.timeoutCooldownMs
      case 'idle': return this.policy.idleCooldownMs ?? DEFAULT_ROUTE_HEALTH_POLICY.idleCooldownMs
      case 'provider_5xx': return this.policy.serverCooldownMs ?? DEFAULT_ROUTE_HEALTH_POLICY.serverCooldownMs
      case 'invalid': return this.policy.invalidCooldownMs ?? DEFAULT_ROUTE_HEALTH_POLICY.invalidCooldownMs
    }
  }

  /**
   * Record one answered attempt: the run breaks, so the route carries no
   * cooldown and no consecutive count.
   * @param provider - provider route id the attempt ran on.
   * @param model - model id the attempt ran on.
   * @returns whether the ledger changed.
   */
  recordSuccess(provider: string, model: string): boolean {
    return this.records.delete(`${provider}/${model}`)
  }

  /**
   * Stable-partition an attempt order: cooling members move to the back and
   * every other member keeps its relative position. When nothing is cooling,
   * or every member is, the input order is returned unchanged — a fully
   * cooling group still tries its members in order.
   * @param links - the request's attempt order.
   * @param linkOf - reads the provider/model route of one member.
   * @returns the same members, cooling ones last.
   */
  order<T>(links: readonly T[], linkOf: (member: T) => RouteHealthLink): readonly T[] {
    if (this.records.size === 0) return links
    const at = this.now()
    const healthy: T[] = []
    const cooling: T[] = []
    for (const link of links) {
      const record = this.records.get(routeKey(linkOf(link)))
      if (record !== undefined && record.coolingUntil > at) cooling.push(link)
      else healthy.push(link)
    }
    if (cooling.length === 0 || healthy.length === 0) return links
    return [...healthy, ...cooling]
  }

  /**
   * Whether one route is cooling right now.
   * @param link - provider/model route.
   * @returns whether its cooldown still holds.
   */
  isCooling(link: RouteHealthLink): boolean {
    const record = this.records.get(routeKey(link))
    return record !== undefined && record.coolingUntil > this.now()
  }

  /**
   * Remaining cooldown of one route, in milliseconds.
   * @param link - provider/model route.
   * @returns milliseconds until the cooldown ends, or 0 when the route is healthy or expired.
   */
  cooldownRemainingMs(link: RouteHealthLink): number {
    const record = this.records.get(routeKey(link))
    if (record === undefined) return 0
    return Math.max(0, record.coolingUntil - this.now())
  }

  /**
   * The current cooling routes, sorted by `provider/model`. Expired rows are
   * omitted; they stay in memory only until the next attempt on that route.
   * @returns the status view, safe to publish as an artifact.
   */
  snapshot(): readonly RouteHealthEntry[] {
    const at = this.now()
    const entries: RouteHealthEntry[] = []
    for (const key of [...this.records.keys()].sort()) {
      const record = this.records.get(key)
      if (record === undefined || record.coolingUntil <= at) continue
      entries.push(Object.freeze({
        provider: record.provider,
        model: record.model,
        class: record.class,
        reason: routeHealthReasonOf(record.class),
        failures: record.failures,
        code: record.code,
        coolingUntil: record.coolingUntil,
        cooling: true,
      }))
    }
    return Object.freeze(entries)
  }
}
