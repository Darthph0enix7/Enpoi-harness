/**
 * Provider identity pool engine.
 *
 * One provider route may carry several credentials (API keys today; OAuth
 * accounts later). The engine owns the routing state that makes multi-
 * credential routes behave like one endpoint: per-identity × per-model
 * cooldowns driven by a failure classifier, priority-sticky ordering with
 * optimistic probing when everything looks exhausted, and durable state so
 * cooldowns survive restarts.
 *
 * Design debts consciously taken (P1):
 * - Identity kinds: API keys referenced through the credentials service only.
 * - Cooldown durations are fixed constants (documented below) rather than
 *   per-route configuration; QUOTA always defers to a parsed upstream reset
 *   hint when the error body carries one.
 *
 * @module dsh-llm-pi-ai/pool
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  isContextWindowExceededError,
  isCredentialExpiredError,
  isEntitlementGatedError,
  isFreeTierGatedError,
  isModelUnavailableError,
  isSubscriptionEndedError,
  POLICY_REFUSAL_CODE,
} from '@deepseek-ai/dsh-llm'
import type {
  LlmPoolAttemptFailure,
  LlmPoolFailureCategory,
  LlmPoolFailureScope,
  LlmPoolFailureSummary,
  LlmPoolIdentityStatus,
} from '@deepseek-ai/dsh-llm'
import type { PiAiPoolIdentity, PoolStrategy } from './config.ts'

/** Why one attempt failed, and what the pool should do about it. */
export type PoolFailureClass =
  | 'AUTH'
  | 'AUTH_DEAD'
  | 'SUBSCRIPTION'
  | 'QUOTA'
  | 'CAPACITY'
  | 'ENTITLEMENT'
  | 'GATEWAY_OUTAGE'
  | 'MODEL_UNAVAILABLE'
  | 'INVALID_REQUEST'
  | 'POLICY'
  | 'REFUSAL'
  | 'UPSTREAM'

/**
 * Failure classes that justify moving to the next identity. ENTITLEMENT /
 * SUBSCRIPTION / AUTH_DEAD are identity-specific (sibling identities have
 * served the same model while one account was gated/expired), so the pool must
 * reach a working identity rather than failing the whole request.
 */
export const ROTATING_CLASSES: ReadonlySet<PoolFailureClass> = new Set([
  'AUTH', 'AUTH_DEAD', 'SUBSCRIPTION', 'QUOTA', 'CAPACITY', 'ENTITLEMENT', 'UPSTREAM',
])

/** Progressive same-identity retry delays for capacity exhaustion (ms). */
export const CAPACITY_BACKOFF_TIERS_MS: readonly number[] = [5000, 10_000, 20_000, 30_000, 60_000]

/** Cooldown applied per failure class when no reset hint refines it (ms). */
export const CLASS_COOLDOWN_MS: Readonly<Record<PoolFailureClass, number>> = {
  AUTH: 15 * 60_000,
  // Expired/revoked credentials and ended subscriptions are account properties
  // that do not self-heal on a 30 s retry: park the identity for six hours so
  // siblings serve the route instead of one dead key collecting thousands of
  // consecutive failures.
  AUTH_DEAD: 6 * 3600_000,
  SUBSCRIPTION: 6 * 3600_000,
  QUOTA: 30_000,
  CAPACITY: 60_000,
  ENTITLEMENT: 6 * 3600_000,
  GATEWAY_OUTAGE: 0,
  MODEL_UNAVAILABLE: 0,
  INVALID_REQUEST: 0,
  POLICY: 0,
  REFUSAL: 0,
  UPSTREAM: 30_000,
}

/** Classes whose repeated same-class failures back off exponentially and mark the identity dead. */
const DEAD_BACKOFF_CLASSES: ReadonlySet<PoolFailureClass> = new Set([
  'AUTH_DEAD', 'SUBSCRIPTION', 'ENTITLEMENT',
])

/** Upper bound for repeated same-class dead-key backoff (7 days). */
export const DEFAULT_DEAD_BACKOFF_MAX_MS = 7 * 24 * 3600_000

/** Human-safe short cause shown when an identity is marked dead. */
function deadReasonOf(failureClass: PoolFailureClass): string {
  switch (failureClass) {
    case 'SUBSCRIPTION': return 'subscription ended'
    case 'AUTH_DEAD': return 'key expired'
    case 'ENTITLEMENT': return 'entitlement gated'
    default: return 'credential rejected'
  }
}

/** Shared predicate names available to the pattern table. */
export type PoolClassifierPredicate =
  | 'contextWindowExceeded'
  | 'freeTierGated'
  | 'entitlementGated'
  | 'subscriptionEnded'
  | 'credentialExpired'
  | 'modelUnavailable'

/** One ordered row of the data-driven failure pattern table. */
export interface PoolClassifierRule {
  /** Stable row id for diagnostics/tests; optional for operator-added rows. */
  readonly id?: string
  /** Structured category reported to the chain and status surfaces. */
  readonly category: LlmPoolFailureCategory
  /** Scope the failure belongs to (key, model, or whole provider). */
  readonly scope: LlmPoolFailureScope
  /** Pool failure class driving rotation/cooldown. */
  readonly failureClass: PoolFailureClass
  /** Regular-expression sources (case-insensitive) matched against the failure text. */
  readonly patterns?: readonly string[]
  /** Shared vocabulary predicates ORed with {@link patterns}. */
  readonly predicates?: readonly PoolClassifierPredicate[]
}

/**
 * Shipped pattern table, ordered from most specific to catch-all. A deployment
 * may override it with `poolClassifierRules` in plugin configuration; every
 * row names its class, structured category, and scope so adding a provider's
 * drifted wording needs no code change.
 */
export const DEFAULT_POOL_CLASSIFIER_RULES: readonly PoolClassifierRule[] = Object.freeze([
  {
    id: 'gateway-model-rejection',
    category: 'model_unavailable',
    scope: 'model',
    failureClass: 'GATEWAY_OUTAGE',
    patterns: ['supported api model names', 'model is unavailable'],
  },
  {
    id: 'free-tier-gated',
    category: 'unknown',
    scope: 'provider',
    failureClass: 'POLICY',
    patterns: ['FreeTierError', 'free tier can only be used'],
    predicates: ['freeTierGated'],
  },
  {
    id: 'subscription-ended',
    category: 'subscription',
    scope: 'key',
    failureClass: 'SUBSCRIPTION',
    patterns: [
      '\\bsubscription\\b[^\\n]{0,120}\\b(?:has\\s+)?ended\\b',
      '\\bsubscription\\b[^\\n]{0,80}\\b(?:expired|inactive|cancell?ed|terminated|suspended)\\b',
      '\\bpermission_error\\b[^\\n]{0,120}\\bsubscription\\b',
    ],
    predicates: ['subscriptionEnded'],
  },
  {
    id: 'credential-expired',
    category: 'auth',
    scope: 'key',
    failureClass: 'AUTH_DEAD',
    patterns: [
      '\\bapi[_-]?key[_-]?expired\\b',
      '\\b(?:this\\s+)?api\\s*key\\s+(?:has\\s+|is\\s+)?expired\\b',
      '\\binvalid_grant\\b',
      '\\bpermission_error\\b[^\\n]{0,120}\\b(?:expired|expire[sd]?|revoked)\\b',
    ],
    predicates: ['credentialExpired'],
  },
  {
    id: 'entitlement-gated',
    category: 'entitlement',
    scope: 'key',
    failureClass: 'ENTITLEMENT',
    patterns: [
      '\\bsubscription\\s+(?:is\\s+)?required\\b',
      '\\b(?:need|requires?)\\s+(?:an?\\s+)?active\\s+subscription\\b',
      '\\bnot\\s+entitled\\b',
      "\\bplan\\s+(?:does\\s+not|doesn'?t)\\s+include\\b",
      '\\bupgrade\\s+(?:your\\s+)?plan\\b',
    ],
    predicates: ['entitlementGated'],
  },
  {
    id: 'model-unavailable',
    category: 'model_unavailable',
    scope: 'model',
    failureClass: 'MODEL_UNAVAILABLE',
    patterns: [
      '(?:^|[^0-9])410(?:$|[^0-9])',
      '\\bModelDeprecated\\b',
      '\\bmodel\\b[^\\n]{0,80}\\b(?:has\\s+been\\s+|was\\s+)?deprecated\\b',
      '\\b(?:not|un)\\s*available\\b[^\\n]{0,80}\\b(?:region|country|location|territory)\\b',
      '\\bregion\\b[^\\n]{0,40}\\b(?:blocked|unsupported|not\\s+allowed|restricted)\\b',
      '\\bunknown\\s+model\\b',
      '\\bmodel\\b[^\\n]{0,60}\\b(?:does\\s+not\\s+exist|not\\s+found|is\\s+unknown|not\\s+supported)\\b',
    ],
    predicates: ['modelUnavailable'],
  },
  {
    id: 'capacity-status',
    category: 'provider_5xx',
    scope: 'provider',
    failureClass: 'CAPACITY',
    patterns: ['\\b503\\b', '\\b529\\b'],
  },
  {
    id: 'quota',
    category: 'quota',
    scope: 'key',
    failureClass: 'QUOTA',
    patterns: ['\\bquota\\b', 'usage limit', 'resource_exhausted', 'insufficient[ _]quota', 'exceeded[^\\n]{0,40}quota'],
  },
  {
    id: 'rate-limit',
    category: 'rate_limit',
    scope: 'key',
    failureClass: 'QUOTA',
    patterns: ['\\b429\\b', 'rate[ -]?limit', 'too many requests'],
  },
  {
    id: 'capacity-vocabulary',
    category: 'provider_5xx',
    scope: 'provider',
    failureClass: 'CAPACITY',
    patterns: ['overloaded', 'capacity', 'server is busy', 'model_capacity'],
  },
  {
    id: 'provider-5xx',
    category: 'provider_5xx',
    scope: 'provider',
    failureClass: 'UPSTREAM',
    patterns: ['\\b5\\d\\d\\b'],
  },
  {
    id: 'timeout',
    category: 'timeout',
    scope: 'key',
    failureClass: 'UPSTREAM',
    patterns: ['\\btime(?:d)?\\s*out\\b', 'timeout'],
  },
  {
    id: 'auth',
    category: 'auth',
    scope: 'key',
    failureClass: 'AUTH',
    // The provider-code clauses (`auth_required`, `authentication`,
    // `invalid_token`, `invalid…api…key`) match the `CODE: message` detail
    // the stream mapper carries for an AUTH failure, where the original
    // 401/403 status text is no longer part of the message.
    patterns: [
      '\\b401\\b|\\b402\\b|\\b403\\b|unauthorized|invalid.{0,4}api.{0,4}key|incorrect[_ ]api[_ ]key|permission denied|insufficient (?:credits|balance)|\\bauth\\b|auth_required|authentication|invalid[_ ]token|api_key_expired|invalid_grant',
    ],
  },
  {
    id: 'invalid-request',
    category: 'unknown',
    scope: 'provider',
    failureClass: 'INVALID_REQUEST',
    // Deliberately narrow: several gateways stamp every error envelope
    // (including 401s) with `invalid_request_error`, so that string alone must
    // never decide the class. Auth is checked before this rule.
    patterns: ['\\b400\\b|\\b413\\b|invalid argument|context (?:window|length)|maximum context|token limit exceeded'],
    predicates: ['contextWindowExceeded'],
  },
  {
    id: 'transport',
    category: 'stream_closed',
    scope: 'key',
    failureClass: 'UPSTREAM',
    patterns: ['terminated', 'premature close', 'network', 'econn', 'socket', 'fetch failed', 'other side closed', 'http2'],
  },
])

const PREDICATES: Readonly<Record<PoolClassifierPredicate, (detail: string) => boolean>> = {
  contextWindowExceeded: isContextWindowExceededError,
  freeTierGated: isFreeTierGatedError,
  entitlementGated: isEntitlementGatedError,
  subscriptionEnded: isSubscriptionEndedError,
  credentialExpired: isCredentialExpiredError,
  modelUnavailable: isModelUnavailableError,
}

interface CompiledRule {
  readonly rule: PoolClassifierRule
  readonly patterns: readonly RegExp[]
}

const compiledRuleCache = new WeakMap<readonly PoolClassifierRule[], readonly CompiledRule[]>()

function compileRules(rules: readonly PoolClassifierRule[]): readonly CompiledRule[] {
  const cached = compiledRuleCache.get(rules)
  if (cached !== undefined) return cached
  const compiled: CompiledRule[] = []
  for (const rule of rules) {
    const patterns: RegExp[] = []
    for (const source of rule.patterns ?? []) {
      try {
        patterns.push(new RegExp(source, 'i'))
      } catch {
        // A malformed operator override row is skipped rather than breaking
        // every request's classification.
      }
    }
    compiled.push({ rule, patterns })
  }
  compiledRuleCache.set(rules, compiled)
  return compiled
}

function ruleMatches(compiled: CompiledRule, message: string): boolean {
  if (compiled.patterns.some(pattern => pattern.test(message))) return true
  for (const name of compiled.rule.predicates ?? []) {
    const predicate = PREDICATES[name]
    if (predicate !== undefined && predicate(message)) return true
  }
  return false
}

/**
 * Parse an upstream reset hint ("Resets in 46min", "Resets in 4hr 53min",
 * "Resets in 14 days", Command Code's shorthand "Resets in 3h 25m") into
 * milliseconds. Only the first duration phrase directly after "resets in" is
 * taken — the longest contiguous run of number+unit pairs immediately
 * following the anchor (e.g. "4hr 53min" → 4h+53m is one phrase, but
 * "Resets in 46min. ... 5 per hour" → only 46min). Never sums distant
 * numbers. Single-letter units (`d`/`h`/`m`/`w`/`s`) are accepted beside the
 * full words; a bare `m` never matches a longer word because the unit must
 * end at a word boundary. Clamped to [30s, 24h].
 * @param message - the flattened upstream error text.
 * @returns the parsed duration clamped to [30_000, 24h], or undefined when
 *   no hint follows the phrase.
 */
export function parseResetMs(message: string): number | undefined {
  const anchor = message.match(/resets?\s+in\s+/i)
  if (anchor === null || anchor.index === undefined) return undefined
  const tail = message.slice(anchor.index + anchor[0].length)
  const UNIT: Record<string, number> = {
    days: 86_400_000, day: 86_400_000, d: 86_400_000,
    hours: 3_600_000, hour: 3_600_000, hr: 3_600_000, h: 3_600_000,
    minutes: 60_000, minute: 60_000, min: 60_000, m: 60_000,
    weeks: 604_800_000, week: 604_800_000, w: 604_800_000,
    months: 2_592_000_000, month: 2_592_000_000,
    seconds: 1000, second: 1000, sec: 1000, s: 1000,
  }
  const trimmed = tail.trimStart()
  if (trimmed.length === 0) return undefined
  // Longest unit spelling first so `min` wins over `m` and `hr` over `h`.
  const re = /(\d+)\s*(days|day|d|hours|hour|hr|h|minutes|minute|min|m|weeks|week|w|months|month|seconds|second|sec|s)\b/gi
  let total = 0
  let count = 0
  let pos = 0
  while (true) {
    re.lastIndex = pos
    const match = re.exec(trimmed)
    if (match === null || match.index === undefined) break
    const gap = trimmed.slice(pos, match.index)
    if (gap.length > 0 && !/^\s*$/.test(gap)) break
    const unit = UNIT[match[2]?.toLowerCase() ?? '']
    const amount = Number.parseInt(match[1] ?? '0', 10)
    if (unit !== undefined && Number.isFinite(amount)) {
      total += amount * unit
      count += 1
    }
    pos = match.index + match[0].length
  }
  if (count === 0 || total <= 0) return undefined
  return Math.min(Math.max(total, 30_000), 24 * 3600_000)
}

/** Structured facts accompanying a flattened provider failure. */
export interface PoolFailureFacts {
  /** Provider-neutral machine code from the terminal failure. */
  code?: string | undefined
  /** Provider HTTP status when the failing callsite has one. */
  status?: number | undefined
  /** Parsed provider reset hint in milliseconds, when available. */
  providerRetryAfterMs?: number | undefined
}

/** Classifier options: a custom pattern table and clock for reset timestamps. */
export interface PoolClassifierOptions {
  /** Override pattern table; defaults to {@link DEFAULT_POOL_CLASSIFIER_RULES}. */
  readonly rules?: readonly PoolClassifierRule[] | undefined
  /** Injectable clock; defaults to Date.now. */
  readonly now?: (() => number) | undefined
}

/** Classification outcome for one failure, including structured scope/category. */
export interface PoolFailureClassification {
  readonly failureClass: PoolFailureClass
  readonly category: LlmPoolFailureCategory
  readonly scope: LlmPoolFailureScope
  /** Parsed reset hint in milliseconds, when the text/facts carried one. */
  readonly resetHintMs?: number
  /** Matching rule id, when a table row matched. */
  readonly ruleId?: string
}

/**
 * Classify one failure through the ordered pattern table, keeping the
 * structured category and scope alongside the rotation class. A structured
 * {@link POLICY_REFUSAL_CODE} wins over every prose and status signal.
 * @param message - the failure text (pi-ai flattens status + body into it).
 * @param facts - optional structured code/status/reset hint from the failure.
 * @param options - optional pattern-table override and clock.
 * @returns class, structured category/scope, and parsed reset hint.
 */
export function classifyPoolFailure(
  message: string,
  facts?: PoolFailureFacts,
  options?: PoolClassifierOptions,
): PoolFailureClassification {
  if (facts?.code === POLICY_REFUSAL_CODE) {
    return { failureClass: 'REFUSAL', category: 'unknown', scope: 'provider' }
  }
  const rules = options?.rules ?? DEFAULT_POOL_CLASSIFIER_RULES
  for (const compiled of compileRules(rules)) {
    if (!ruleMatches(compiled, message)) continue
    const rule = compiled.rule
    const hint = facts?.providerRetryAfterMs ?? parseResetMs(message)
    return {
      failureClass: rule.failureClass,
      category: rule.category,
      scope: rule.scope,
      ...rule.id === undefined ? {} : { ruleId: rule.id },
      ...hint === undefined ? {} : { resetHintMs: hint },
    }
  }
  return { failureClass: 'UPSTREAM', category: 'unknown', scope: 'key' }
}

/**
 * Classify a flattened upstream failure into its rotation class. Backwards
 * compatible wrapper over {@link classifyPoolFailure}.
 * @param message - the failure text (pi-ai flattens status + body into it).
 * @param facts - optional structured code/status/reset hint from the failure.
 * @param rules - optional pattern-table override.
 * @returns the failure class driving rotation/cooldown decisions.
 */
export function classifyFailure(
  message: string,
  facts?: PoolFailureFacts,
  rules?: readonly PoolClassifierRule[],
): PoolFailureClass {
  return classifyPoolFailure(message, facts, rules === undefined ? undefined : { rules }).failureClass
}

/** One attempted identity's structured failure record. */
export interface PoolAttemptRecord {
  /** Identity attempted. */
  readonly identity: string
  /** Structured failure category. */
  readonly category: LlmPoolFailureCategory
  /** Scope of this failure. */
  readonly scope: LlmPoolFailureScope
  /** Pool rotation class. */
  readonly failureClass: PoolFailureClass
  /** Human-readable failure detail. */
  readonly detail: string
  /** Provider HTTP status when known. */
  readonly status?: number
  /** Epoch milliseconds of this attempt's cooldown/reset, when applied. */
  readonly resetAt?: number
}

/**
 * Project per-attempt records onto the structured failure carried by the
 * terminating pool error: dominant category (most frequent, tie -> latest
 * attempt), its scope, soonest reset, and the identity list.
 * @param records - attempts in attempt order.
 * @param now - epoch milliseconds for filtering expired resets.
 * @returns structured failure summary.
 */
export function summarizePoolFailure(
  records: readonly PoolAttemptRecord[],
  now: number = Date.now(),
): LlmPoolFailureSummary {
  const counts = new Map<LlmPoolFailureCategory, number>()
  for (const record of records) counts.set(record.category, (counts.get(record.category) ?? 0) + 1)
  let max = 0
  for (const count of counts.values()) max = Math.max(max, count)
  // Tie: the latest attempt's category wins.
  let category: LlmPoolFailureCategory = records.at(-1)?.category ?? 'unknown'
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]
    if (record !== undefined && (counts.get(record.category) ?? 0) === max) {
      category = record.category
      break
    }
  }
  const last = records.at(-1)
  const scope: LlmPoolFailureScope = last?.category === category
    ? last.scope
    : dominantScope(records, category)
  let resetAt: number | undefined
  for (const record of records) {
    if (record.resetAt === undefined || record.resetAt <= now) continue
    if (resetAt === undefined || record.resetAt < resetAt) resetAt = record.resetAt
  }
  const attempts: LlmPoolAttemptFailure[] = records.map(record => Object.freeze({
    identity: record.identity,
    category: record.category,
    detail: record.detail,
  }))
  return Object.freeze({
    category,
    scope,
    ...resetAt === undefined ? {} : { resetAt },
    attempts: Object.freeze(attempts),
  })
}

function dominantScope(records: readonly PoolAttemptRecord[], category: LlmPoolFailureCategory): LlmPoolFailureScope {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]
    if (record?.category === category) return record.scope
  }
  return defaultScopeForCategory(category)
}

/** Default scope for one structured failure category. */
export function defaultScopeForCategory(category: LlmPoolFailureCategory): LlmPoolFailureScope {
  switch (category) {
    case 'model_unavailable': return 'model'
    case 'provider_5xx': return 'provider'
    default: return 'key'
  }
}

/** Quota metadata for one identity on one model. */
export interface IdentityQuotaState {
  remainingFraction?: number | null | undefined
  resetTime?: string | number | null | undefined
  source?: string | undefined
}

/**
 * Extract remaining fraction and reset time from standard rate-limit response headers
 * (OpenAI, Anthropic, OpenRouter, Google).
 */
export function parseQuotaHeaders(headers: Record<string, string | undefined> | Headers): IdentityQuotaState | undefined {
  const get = (name: string): string | undefined => {
    if (typeof (headers as Headers).get === 'function') {
      return (headers as Headers).get(name) ?? undefined
    }
    const rec = headers as Record<string, string | undefined>
    return rec[name] ?? rec[name.toLowerCase()] ?? undefined
  }

  // 1. Requests remaining / limit
  const reqRemStr = get('x-ratelimit-remaining-requests') ?? get('anthropic-ratelimit-requests-remaining')
  const reqLimStr = get('x-ratelimit-limit-requests') ?? get('anthropic-ratelimit-requests-limit')
  const reqReset = get('x-ratelimit-reset-requests') ?? get('anthropic-ratelimit-requests-reset')

  // 2. Tokens remaining / limit
  const tokRemStr = get('x-ratelimit-remaining-tokens') ?? get('anthropic-ratelimit-tokens-remaining')
  const tokLimStr = get('x-ratelimit-limit-tokens') ?? get('anthropic-ratelimit-tokens-limit')
  const tokReset = get('x-ratelimit-reset-tokens') ?? get('anthropic-ratelimit-tokens-reset')

  let remainingFraction: number | undefined
  const reqRem = reqRemStr !== undefined ? Number.parseFloat(reqRemStr) : Number.NaN
  const reqLim = reqLimStr !== undefined ? Number.parseFloat(reqLimStr) : Number.NaN
  const tokRem = tokRemStr !== undefined ? Number.parseFloat(tokRemStr) : Number.NaN
  const tokLim = tokLimStr !== undefined ? Number.parseFloat(tokLimStr) : Number.NaN

  if (!Number.isNaN(reqRem) && !Number.isNaN(reqLim) && reqLim > 0) {
    remainingFraction = Math.max(0, Math.min(1, reqRem / reqLim))
  }
  if (!Number.isNaN(tokRem) && !Number.isNaN(tokLim) && tokLim > 0) {
    const tokFrac = Math.max(0, Math.min(1, tokRem / tokLim))
    remainingFraction = remainingFraction !== undefined ? Math.min(remainingFraction, tokFrac) : tokFrac
  }

  const resetTime = reqReset ?? tokReset
  if (remainingFraction === undefined && resetTime === undefined) {
    return undefined
  }

  return {
    ...remainingFraction !== undefined ? { remainingFraction } : {},
    ...resetTime !== undefined ? { resetTime } : {},
    source: 'headers',
  }
}

/** Routing-relevant state for one identity on one model. Counters are
 *  deliberately NOT persisted: they feed observability only, and a restart
 *  must not resurrect stale traffic counts into routing decisions. */
export interface IdentityModelState {
  cooldownUntil: number
  consecutiveFailures: number
  lastStatus?: number | undefined
  lastError?: string | undefined
  quota?: IdentityQuotaState | undefined
  /** Last failure class recorded for this identity×model. */
  lastFailureClass?: PoolFailureClass | undefined
  /** Consecutive failures of {@link lastFailureClass} without an intervening success. */
  sameClassFailures?: number | undefined
  /** Present while a long-cooldown auth/subscription failure marks this entry dead. */
  dead?: {
    readonly failureClass: PoolFailureClass
    readonly reason: string
    readonly since: number
  } | undefined
}

interface PersistedProviderState {
  version: 1
  identities: Record<string, Record<string, IdentityModelState>>
}

function emptyModelState(): IdentityModelState {
  return { cooldownUntil: 0, consecutiveFailures: 0 }
}

const VALID_POOL_FAILURE_CLASSES: ReadonlySet<PoolFailureClass> = new Set(Object.keys(CLASS_COOLDOWN_MS) as PoolFailureClass[])

function sanitizeDead(value: unknown): IdentityModelState['dead'] {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as { failureClass?: unknown; reason?: unknown; since?: unknown }
  if (typeof candidate.failureClass !== 'string'
    || !VALID_POOL_FAILURE_CLASSES.has(candidate.failureClass as PoolFailureClass)
    || typeof candidate.reason !== 'string'
    || typeof candidate.since !== 'number' || !Number.isFinite(candidate.since)) return undefined
  return Object.freeze({
    failureClass: candidate.failureClass as PoolFailureClass,
    reason: candidate.reason,
    since: candidate.since,
  })
}

/** Keep only well-typed quota fields from a loaded state file. */
function sanitizeQuota(value: unknown): IdentityQuotaState | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Partial<IdentityQuotaState>
  const quota: IdentityQuotaState = {}
  if (typeof candidate.remainingFraction === 'number' && Number.isFinite(candidate.remainingFraction)) {
    quota.remainingFraction = candidate.remainingFraction
  }
  if (typeof candidate.resetTime === 'string' || typeof candidate.resetTime === 'number') {
    quota.resetTime = candidate.resetTime
  }
  if (typeof candidate.source === 'string') quota.source = candidate.source
  return Object.keys(quota).length > 0 ? quota : undefined
}

export interface PoolEngineOptions {
  /** Directory holding `<provider>.json` state files. */
  stateDir: string
  /** Injectable clock (tests). */
  now?: () => number
  /** Injectable delay (tests); must honour an abort signal. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  /** Diagnostic sink; defaults to silence. */
  log?: (message: string) => void
  /** Debounce window for persisted writes (tests shrink it). */
  saveDebounceMs?: number
  /** Per-class cooldown overrides (e.g. subscription/auth-expired 6 h windows). */
  cooldownOverrides?: Partial<Record<PoolFailureClass, number>>
  /** Cap for repeated same-class dead-key exponential backoff; defaults to 7 days. */
  deadBackoffMaxMs?: number
}

/** Optional classification hints passed with one failure record. */
export interface PoolFailureRecordOptions {
  /** Structured category from {@link classifyPoolFailure}. */
  category?: LlmPoolFailureCategory
  /** Parsed reset hint (ms) from the failure or its Retry-After header. */
  resetHintMs?: number
}

const DEFAULT_SAVE_DEBOUNCE_MS = 500

/**
 * The pool engine. One instance per plugin mount; all methods are safe to
 * call concurrently (Node's single thread serialises the synchronous state
 * transitions; writes are debounced, serialized per state file, and atomic).
 * State files assume one harness process per state directory: the per-file
 * write queue below keeps this process's concurrent flushes from racing their
 * renames, while two processes writing one file still end last-writer-wins.
 */
export class PoolEngine {
  readonly #stateDir: string
  readonly #now: () => number
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>
  readonly #log: (message: string) => void
  readonly #saveDebounceMs: number
  readonly #cooldownOverrides: Partial<Record<PoolFailureClass, number>>
  readonly #deadBackoffMaxMs: number
  /** Providers/identities whose dead-state diagnostic row was already emitted. */
  readonly #loggedDead = new Set<string>()
  readonly #providers = new Map<string, PersistedProviderState>()
  readonly #loaded = new Set<string>()
  /** In-flight (or finished) hydration per provider; concurrent callers share it. */
  readonly #hydrations = new Map<string, Promise<void>>()
  readonly #saveTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Providers whose state changed since their last successful write. */
  readonly #dirty = new Set<string>()
  /** Tail of the serialized write chain per state file; each new write queues behind it. */
  readonly #writeChains = new Map<string, Promise<void>>()
  /**
   * Writes enqueued but not yet started, per provider. Their snapshot is taken
   * when they start, so one is enough to persist every change recorded before
   * that point; `flush()` must not queue a duplicate behind it.
   */
  readonly #queuedWrites = new Map<string, number>()

  /** Round-robin cursor per `provider:model` for the `balanced` strategy.
   *  In-memory only: a restart restarts rotation at the first identity, which
   *  is harmless (balanced ordering carries no correctness weight). */
  readonly #rotation = new Map<string, number>()

  constructor(options: PoolEngineOptions) {
    this.#stateDir = options.stateDir
    this.#now = options.now ?? Date.now
    this.#sleep = options.sleep ?? ((ms, signal) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      const onAbort = (): void => {
        clearTimeout(timer)
        reject(signal.reason instanceof Error ? signal.reason : new Error('pool backoff aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }))
    this.#log = options.log ?? (() => {})
    this.#saveDebounceMs = options.saveDebounceMs ?? DEFAULT_SAVE_DEBOUNCE_MS
    const overrides: Partial<Record<PoolFailureClass, number>> = {}
    for (const [failureClass, value] of Object.entries(options.cooldownOverrides ?? {})) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        overrides[failureClass as PoolFailureClass] = value
      }
    }
    this.#cooldownOverrides = overrides
    this.#deadBackoffMaxMs = typeof options.deadBackoffMaxMs === 'number'
      && Number.isFinite(options.deadBackoffMaxMs) && options.deadBackoffMaxMs > 0
      ? options.deadBackoffMaxMs
      : DEFAULT_DEAD_BACKOFF_MAX_MS
  }

  /** Cooldown base for one class, honoring configured overrides. */
  #cooldownOf(failureClass: PoolFailureClass): number {
    return this.#cooldownOverrides[failureClass] ?? CLASS_COOLDOWN_MS[failureClass]
  }

  /** Attempt order for one request: enabled identities, healthy ones first —
   *  in priority order (`priority-sticky`) or rotated per model (`balanced`);
   *  when none are healthy, ALL enabled identities ordered by priority first,
   *  cooldown as tiebreak (optimistic probing — a cached cooldown is a guess,
   *  a live attempt is the only truth). Only the healthy path advances the
   *  rotation cursor, and only when not peeking, so introspection call sites
   *  (e.g. CAPACITY backoff check) can order without perturbing rotation.
   *  For the all-cooling path, never advance the cursor.
   * @param peek - when true, do not advance the balanced rotation cursor
   *   (introspection must not perturb ordering). */
  orderFor(
    provider: string,
    identities: ReadonlyArray<{ id: string; priority?: number; enabled?: boolean }>,
    modelId: string,
    strategy?: PoolStrategy,
    peek?: boolean,
  ): Array<{ id: string; priority?: number }> {
    const effectiveStrategy = strategy ?? 'priority-sticky'
    const effectivePeek = peek ?? false
    const allEnabled = identities
      .filter(identity => identity.enabled !== false)
      .map(identity => ({ id: identity.id, ...identity.priority === undefined ? {} : { priority: identity.priority } }))
    const state = this.#providers.get(provider)
    const cooldownOf = (id: string): number =>
      state?.identities[id]?.[modelId]?.cooldownUntil ?? 0
    const deadOf = (id: string): boolean => {
      const entry = state?.identities[id]?.[modelId]
      // Dead only while its long backoff still holds; once the cooldown
      // expires the identity is probed again (and backed off further if it
      // fails the same way).
      return entry?.dead !== undefined && entry.cooldownUntil > this.#now()
    }
    // A dead identity (long-cooldown auth/subscription failure) never shadows a
    // live sibling; when every enabled identity is dead the pool still probes
    // them optimistically as a last resort.
    const anyLive = allEnabled.some(identity => !deadOf(identity.id))
    const enabled = anyLive ? allEnabled.filter(identity => !deadOf(identity.id)) : allEnabled
    const healthy = enabled.filter(identity => cooldownOf(identity.id) <= this.#now())
    if (healthy.length > 0) {
      const byPriority = healthy.sort((a, b) =>
        (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER))
      if (effectiveStrategy !== 'balanced') return byPriority
      const key = `${provider}:${modelId}`
      const offset = (this.#rotation.get(key) ?? 0) % byPriority.length
      if (!effectivePeek) this.#rotation.set(key, offset + 1)
      return [...byPriority.slice(offset), ...byPriority.slice(0, offset)]
    }
    // All-cooling: live identities first, priority next, then soonest cooldown.
    // Never advance rotation on this optimistic probe path.
    return [...enabled].sort((a, b) => {
      const da = deadOf(a.id) ? 1 : 0
      const db = deadOf(b.id) ? 1 : 0
      if (da !== db) return da - db
      const pa = a.priority ?? Number.MAX_SAFE_INTEGER
      const pb = b.priority ?? Number.MAX_SAFE_INTEGER
      if (pa !== pb) return pa - pb
      return cooldownOf(a.id) - cooldownOf(b.id)
    })
  }

  /** Remaining cooldown for one identity × model (0 when ready). */
  cooldownRemaining(provider: string, identityId: string, modelId: string): number {
    const until = this.#providers.get(provider)?.identities[identityId]?.[modelId]?.cooldownUntil ?? 0
    return Math.max(0, until - this.#now())
  }

  /** Introspection snapshot (observability surfaces; not a hot path). */
  snapshot(provider: string): Record<string, Record<string, IdentityModelState>> {
    const raw = this.#providers.get(provider)?.identities ?? {}
    return structuredClone(raw)
  }

  /** A success proves the identity works right now: clear routing state. */
  recordSuccess(provider: string, identityId: string, modelId: string, status = 200): void {
    const entry = this.#entry(provider, identityId, modelId)
    entry.cooldownUntil = 0
    entry.consecutiveFailures = 0
    entry.lastStatus = status
    entry.lastError = undefined
    entry.lastFailureClass = undefined
    entry.sameClassFailures = undefined
    entry.dead = undefined
    this.#loggedDead.delete(`${provider}\u0000${identityId}`)
    this.#scheduleSave(provider)
  }

  /** Record quota information for one identity on one model. */
  recordQuota(provider: string, identityId: string, modelId: string, quota: IdentityQuotaState): void {
    const entry = this.#entry(provider, identityId, modelId)
    entry.quota = { ...entry.quota, ...quota }
    this.#scheduleSave(provider)
  }

  /** Reset cooldowns for one identity or all identities under a provider. */
  resetCooldown(provider: string, identityId?: string): void {
    const providerState = this.#providers.get(provider)
    if (providerState === undefined) return
    const targets = identityId !== undefined
      ? (providerState.identities[identityId] ? [providerState.identities[identityId]] : [])
      : Object.values(providerState.identities)
    for (const models of targets) {
      if (!models) continue
      for (const entry of Object.values(models)) {
        if (!entry) continue
        entry.cooldownUntil = 0
        entry.consecutiveFailures = 0
        entry.lastError = undefined
        entry.lastFailureClass = undefined
        entry.sameClassFailures = undefined
        entry.dead = undefined
      }
    }
    const clearedIdentities = identityId !== undefined ? [identityId] : Object.keys(providerState.identities)
    for (const id of clearedIdentities) this.#loggedDead.delete(`${provider}\u0000${id}`)
    this.#scheduleSave(provider)
  }

  /** Status view of all identities configured under a provider route. */
  identitiesStatus(provider: string, identitiesConfig: readonly PiAiPoolIdentity[]): LlmPoolIdentityStatus[] {
    const providerState = this.#providers.get(provider)
    const now = this.#now()
    return identitiesConfig.map((config) => {
      const models = providerState?.identities[config.id] ?? {}
      const entries = Object.values(models)
      let maxCooldown = 0
      let maxFailures = 0
      let lastStatus: number | undefined
      let lastError: string | undefined
      let quota: IdentityQuotaState | undefined
      let dead: { reason: string; since: number } | undefined

      for (const entry of entries) {
        if (!entry) continue
        if (entry.cooldownUntil > maxCooldown) maxCooldown = entry.cooldownUntil
        if (entry.consecutiveFailures > maxFailures) maxFailures = entry.consecutiveFailures
        if (entry.lastStatus !== undefined) lastStatus = entry.lastStatus
        if (entry.lastError !== undefined) lastError = entry.lastError
        if (entry.quota !== undefined) quota = entry.quota
        if (entry.dead !== undefined && (dead === undefined || entry.dead.since < dead.since)) {
          dead = { reason: entry.dead.reason, since: entry.dead.since }
        }
      }

      const cooling = maxCooldown > now
      return {
        id: config.id,
        credentialRef: config.credentialRef,
        ...config.priority === undefined ? {} : { priority: config.priority },
        ...config.enabled === undefined ? {} : { enabled: config.enabled },
        cooldownUntil: cooling ? maxCooldown : 0,
        consecutiveFailures: maxFailures,
        ...lastStatus === undefined ? {} : { lastStatus },
        ...lastError === undefined ? {} : { lastError },
        state: dead !== undefined ? 'dead' : cooling ? 'cooling' : 'ready',
        ...dead === undefined ? {} : { stateDetail: dead.reason, deadSince: dead.since },
        ...quota !== undefined ? {
          quota: {
            ...quota.remainingFraction !== undefined ? { remainingFraction: quota.remainingFraction } : {},
            ...quota.resetTime !== undefined ? { resetTime: quota.resetTime } : {},
            ...quota.source !== undefined ? { source: quota.source } : {},
          },
        } : {},
      }
    })
  }

  /**
   * Record one failure and apply its cooldown.
   * @returns the class assigned and the cooldown applied (0 for classes that
   *   never cool down).
   */
  recordFailure(
    provider: string,
    identityId: string,
    modelId: string,
    failureClass: PoolFailureClass,
    message: string,
    status?: number,
    options?: PoolFailureRecordOptions,
  ): { failureClass: PoolFailureClass; cooldownUntil: number } {
    const entry = this.#entry(provider, identityId, modelId)
    const now = this.#now()
    entry.consecutiveFailures += 1
    entry.lastStatus = status
    entry.lastError = message.slice(0, 500)
    const sameClassFailures = entry.lastFailureClass === failureClass
      ? (entry.sameClassFailures ?? 0) + 1
      : 1
    entry.lastFailureClass = failureClass
    entry.sameClassFailures = sameClassFailures
    let cooldownMs = this.#cooldownOf(failureClass)
    if (failureClass === 'QUOTA') {
      // A parsed reset hint is authoritative — the gateway told us exactly
      // when its window rolls over, so cooling longer would idle a working
      // key. Generic 429 rate limits (category `rate_limit`) keep the short
      // default even when text mentions a reset; quota exhaustion honors the
      // parsed/header window clamped to [30s, 24h].
      const hint = options?.resetHintMs ?? (options?.category === 'rate_limit' ? undefined : parseResetMs(message))
      if (options?.category === 'rate_limit') {
        cooldownMs = this.#cooldownOf('QUOTA')
      } else if (hint !== undefined) {
        cooldownMs = Math.min(Math.max(hint, 30_000), 24 * 3600_000)
      }
    }
    if (DEAD_BACKOFF_CLASSES.has(failureClass) && sameClassFailures > 1) {
      const factor = 2 ** Math.min(sameClassFailures - 1, 20)
      cooldownMs = Math.min(cooldownMs * factor, this.#deadBackoffMaxMs)
    }
    const deadClass = DEAD_BACKOFF_CLASSES.has(failureClass)
    if (deadClass) {
      if (entry.dead === undefined || entry.dead.failureClass !== failureClass) {
        entry.dead = Object.freeze({
          failureClass,
          reason: deadReasonOf(failureClass),
          since: now,
        })
      }
      const deadKey = `${provider}\u0000${identityId}`
      if (!this.#loggedDead.has(deadKey)) {
        this.#loggedDead.add(deadKey)
        this.#log(
          `credential pool identity "${identityId}" for provider "${provider}" is dead:`
          + ` ${entry.dead.reason} since ${new Date(entry.dead.since).toISOString()}`
          + ` (${message.slice(0, 120)})`,
        )
      }
    }
    entry.cooldownUntil = cooldownMs > 0 ? now + cooldownMs : 0
    this.#scheduleSave(provider)
    return { failureClass, cooldownUntil: entry.cooldownUntil }
  }

  /** Abort-aware backoff sleep (capacity tiers). */
  backoff(ms: number, signal: AbortSignal): Promise<void> {
    return this.#sleep(ms, signal)
  }

  /**
   * Completion barrier for persisted state (tests, shutdown).
   *
   * Resolves only when no provider is dirty and every write already in flight
   * has finished. Each pass drains debounce timers, queues at most one write
   * per dirty provider behind the current tail, and awaits every tail. A
   * mutation during the awaits re-dirties its provider and schedules a timer,
   * and a concurrent flush may append a new tail, so the pass repeats until
   * neither dirt nor an unawaited tail remains. Repeating on tail identity is
   * what keeps a write that started before this call from escaping the
   * barrier, and skipping the queue while a write is already waiting to start
   * keeps that pass from duplicating it: the queued write snapshots the state
   * after the change. The per-provider chain still serializes all writes.
   */
  async flush(): Promise<void> {
    for (;;) {
      const providers = new Set([...this.#dirty, ...this.#writeChains.keys()])
      for (const provider of providers) {
        const timer = this.#saveTimers.get(provider)
        if (timer !== undefined) {
          clearTimeout(timer)
          this.#saveTimers.delete(provider)
        }
        // A queued write has not taken its snapshot yet, so it will include
        // the current dirt; queueing another behind it would duplicate it.
        if (this.#dirty.has(provider) && (this.#queuedWrites.get(provider) ?? 0) === 0) {
          void this.#enqueueWrite(provider)
        }
      }
      const tails = new Map<string, Promise<void>>()
      for (const provider of providers) {
        const tail = this.#writeChains.get(provider)
        if (tail !== undefined) tails.set(provider, tail)
      }
      await Promise.all(tails.values())
      const drained = this.#dirty.size === 0
        && [...this.#writeChains].every(([provider, tail]) => tails.get(provider) === tail)
      if (drained) return
    }
  }

  #entry(provider: string, identityId: string, modelId: string): IdentityModelState {
    let providerState = this.#providers.get(provider)
    if (providerState === undefined) {
      providerState = { version: 1, identities: {} }
      this.#providers.set(provider, providerState)
      // First touch primes an empty cache; the async hydrate fills routing
      // state from disk before the next decision point (orderFor tolerates
      // absent state either way).
      void this.hydrate(provider)
    }
    providerState.identities[identityId] ??= {}
    providerState.identities[identityId][modelId] ??= emptyModelState()
    return providerState.identities[identityId][modelId]
  }

  /**
   * Load one provider's persisted routing state. Concurrent callers share the
   * same in-flight read, so `await hydrate(p)` after a first touch waits for
   * the merge instead of returning early.
   * @param provider - the provider route key.
   */
  hydrate(provider: string): Promise<void> {
    const pending = this.#hydrations.get(provider)
    if (pending !== undefined) return pending
    if (this.#loaded.has(provider)) return Promise.resolve()
    const run = this.#load(provider)
    this.#hydrations.set(provider, run)
    return run
  }

  async #load(provider: string): Promise<void> {
    this.#loaded.add(provider)
    let raw: string
    try {
      raw = await readFile(join(this.statePath(provider)), 'utf8')
    } catch {
      return
    }
    try {
      const parsed = JSON.parse(raw) as PersistedProviderState
      if (parsed.version !== 1 || typeof parsed.identities !== 'object' || parsed.identities === null) {
        this.#log(`pool state for "${provider}" has an unknown shape; starting clean`)
        return
      }
      // Sanitize into fresh objects so hand-edited files cannot inject
      // prototype keys or wrong-typed fields into routing decisions.
      const identities: PersistedProviderState['identities'] = {}
      for (const [identityId, models] of Object.entries(parsed.identities)) {
        if (typeof models !== 'object' || models === null) continue
        identities[identityId] = {}
        for (const [modelId, entry] of Object.entries(models)) {
          if (typeof entry !== 'object' || entry === null) continue
          const candidate = entry as Partial<IdentityModelState>
          const quota = sanitizeQuota(candidate.quota)
          const failureClass = typeof candidate.lastFailureClass === 'string'
            && VALID_POOL_FAILURE_CLASSES.has(candidate.lastFailureClass as PoolFailureClass)
            ? candidate.lastFailureClass as PoolFailureClass
            : undefined
          const dead = sanitizeDead(candidate.dead)
          identities[identityId][modelId] = {
            cooldownUntil: typeof candidate.cooldownUntil === 'number' && Number.isFinite(candidate.cooldownUntil)
              ? candidate.cooldownUntil
              : 0,
            consecutiveFailures: typeof candidate.consecutiveFailures === 'number'
              && Number.isInteger(candidate.consecutiveFailures)
              && candidate.consecutiveFailures >= 0
              ? candidate.consecutiveFailures
              : 0,
            ...typeof candidate.lastStatus === 'number' ? { lastStatus: candidate.lastStatus } : {},
            ...typeof candidate.lastError === 'string' ? { lastError: candidate.lastError } : {},
            ...quota === undefined ? {} : { quota },
            ...failureClass === undefined ? {} : { lastFailureClass: failureClass },
            ...typeof candidate.sameClassFailures === 'number'
              && Number.isInteger(candidate.sameClassFailures) && candidate.sameClassFailures >= 0
              ? { sameClassFailures: candidate.sameClassFailures }
              : {},
            ...dead === undefined ? {} : { dead },
          }
        }
      }
      const existing = this.#providers.get(provider)
      if (existing === undefined) {
        this.#providers.set(provider, { version: 1, identities })
        return
      }
      if (!this.#dirty.has(provider)) {
        existing.identities = identities
        return
      }
      // Dirty: a failure or success was recorded before this read finished.
      // Memory is authoritative for the keys it already touched; disk
      // restores every other identity/model, so early traffic cannot drop
      // persisted routing state.
      let adopted = false
      for (const [identityId, models] of Object.entries(identities)) {
        const memoryModels = existing.identities[identityId] ?? {}
        existing.identities[identityId] = memoryModels
        for (const [modelId, entry] of Object.entries(models)) {
          if (memoryModels[modelId] === undefined) {
            memoryModels[modelId] = entry
            adopted = true
          }
        }
      }
      // A debounced write may have raced this read; persist the merged state.
      if (adopted) this.#scheduleSave(provider)
    } catch (error) {
      this.#log(`pool state for "${provider}" is unreadable (${String(error)}); starting clean`)
    }
  }

  statePath(provider: string): string {
    return join(this.#stateDir, `${provider}.json`)
  }

  #scheduleSave(provider: string): void {
    this.#dirty.add(provider)
    if (this.#saveTimers.has(provider)) return
    const timer = setTimeout(() => {
      this.#saveTimers.delete(provider)
      void this.#enqueueWrite(provider)
    }, this.#saveDebounceMs)
    this.#saveTimers.set(provider, timer)
  }

  async #persist(
    provider: string,
    path: string,
    tmp: string,
    state: PersistedProviderState,
  ): Promise<void> {
    try {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(tmp, JSON.stringify(state), 'utf8')
      await rename(tmp, path)
    } catch (error) {
      this.#log(`pool state write for "${provider}" failed: ${String(error)}`)
    }
  }

  /**
   * Serialize one write behind every write already queued for the same state
   * file. tmp+rename is atomic against readers and crashes, but two
   * overlapping snapshots race at rename and the older one can land last,
   * dropping the newer deltas; the per-file chain keeps the final rename the
   * newest snapshot. The chain promise never rejects: `#persist` absorbs
   * every error and reports it through the log.
   */
  #enqueueWrite(provider: string): Promise<void> {
    const previous = this.#writeChains.get(provider) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(() => this.#writeNow(provider))
    this.#queuedWrites.set(provider, (this.#queuedWrites.get(provider) ?? 0) + 1)
    this.#writeChains.set(provider, next)
    return next
  }

  async #writeNow(provider: string): Promise<void> {
    const queued = (this.#queuedWrites.get(provider) ?? 0) - 1
    if (queued > 0) this.#queuedWrites.set(provider, queued)
    else this.#queuedWrites.delete(provider)
    const state = this.#providers.get(provider)
    if (state === undefined) return
    this.#dirty.delete(provider)
    const path = this.statePath(provider)
    const tmp = `${path}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`
    // Atomic last-writer-wins across processes; inside this process the queue
    // above makes the last writer the newest state.
    await this.#persist(provider, path, tmp, state)
  }
}
