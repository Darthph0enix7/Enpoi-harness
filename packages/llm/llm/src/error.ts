/**
 * LLM failure codes and helpers over the shared Harness error base. The base
 * class lives in `@deepseek-ai/dsh-error` and is re-exported here, so both
 * import paths name the same class.
 * @module @deepseek-ai/dsh-llm/error
 */

import { HarnessError } from '@deepseek-ai/dsh-error'
import type { LlmFailure } from './types.ts'

export { HarnessError }

/**
 * Every failure code the built-in providers and the LLM runtime raise. An entry
 * marked `retryChoice` is offered as a choice for a provider retry policy's
 * `retryableCodes`; being a choice does not make a code retried by default.
 */
export const LLM_FAILURE_CODES = {
  ABORTED: {},
  ACCOUNT_QUOTA: {},
  ACCOUNT_SIGN_IN_REQUIRED: {},
  ACCOUNT_TOKEN_INVALID: {},
  AUTH: {},
  CLIENT_UPGRADE_REQUIRED: {},
  CONTENT_REFUSED: {},
  CONTEXT_WINDOW_EXCEEDED: {},
  DISCOVERY_FAILED: {},
  DISCOVERY_UNSUPPORTED: {},
  DUPLICATE_ADAPTER: {},
  DUPLICATE_DIRECTORY: {},
  DUPLICATE_DISCOVERY: {},
  EMPTY_RESPONSE: { retryChoice: true },
  FILES_API: {},
  IMAGE_OFFLOAD_REQUIRED: {},
  INVALID_ADAPTER: {},
  INVALID_CATALOG: {},
  INVALID_CONFIG: {},
  INVALID_CREDENTIAL: {},
  INVALID_DIRECTORY: {},
  INVALID_DISCOVERY: {},
  INVALID_MODEL_CONTEXT: {},
  INVALID_MODEL_INFO: {},
  INVALID_MODEL_MAX_TOKENS: {},
  INVALID_MODEL_REASONING: {},
  INVALID_PREPARED_CALL: {},
  INVALID_REPLAY_STATE: {},
  INVALID_REQUEST: {},
  INVALID_RESPONSE: {},
  MALFORMED_RESPONSE: { retryChoice: true },
  MISSING_CREDENTIAL: {},
  MODEL_SWITCH_COMPACTION_FAILED: {},
  MODEL_UNSUPPORTED: {},
  NO_ADAPTER: {},
  NO_CREDENTIAL_STORE: {},
  NO_DISCOVERY: {},
  PI_AI_ERROR: {},
  QUOTA: { retryChoice: true },
  RATE_LIMIT: { retryChoice: true },
  RATE_LIMIT_REFUSED: {},
  REGISTRATION_DISPOSED: {},
  REQUEST_EXTENSION: {},
  REQUEST_HEADERS: {},
  SERVER: { retryChoice: true },
  STREAM_CLOSED: { retryChoice: true },
  TIMEOUT: { retryChoice: true },
  TRANSPORT: { retryChoice: true },
  UNKNOWN: {},
  UNKNOWN_MODEL: {},
  UNSTORABLE_PROVIDER_ID: {},
  UNSUPPORTED_CONTENT: {},
  UNSUPPORTED_OPTION: {},
  UNSUPPORTED_REASONING_EFFORT: {},
} as const satisfies Readonly<Record<string, { readonly retryChoice?: true }>>

/** A failure code from {@link LLM_FAILURE_CODES}, or an unclassified provider HTTP status. */
export type BuiltinLlmFailureCode = keyof typeof LLM_FAILURE_CODES | `HTTP_${number}`

/**
 * Code raised when a committed stream stalls past its idle (inter-chunk)
 * deadline. A committed link cannot be reissued inside the chain loop — its
 * partial output already reached the consumer — so the agent loop retries the
 * step on the next ready member after emitting a visible switch notice.
 */
export const IDLE_TIMEOUT_CODE = 'IDLE_TIMEOUT' satisfies EnpoiLlmFailureCode

/**
 * Stable failure codes this fork adds to the provider-neutral vocabulary: a
 * provider policy refusal, the OpenCode free-tier and account-entitlement
 * gates, and the summariser's private-reasoning and empty-region framing
 * failures. Each is named and routed on by retry policy, route health, or an
 * adapter, so it belongs in the vocabulary beside the built-in set.
 */
export type EnpoiLlmFailureCode =
  | 'IDLE_TIMEOUT'
  | 'ENTITLEMENT_GATED'
  | 'FREE_TIER_GATED'
  | 'POLICY_REFUSAL'
  | 'SUMMARIZER_NO_REGION_CONTENT'
  | 'SUMMARIZER_PRIVATE_REASONING'

/**
 * Any code an llm layer may raise: the built-in vocabulary, a fork-added code,
 * or an open provider-owned code. `LlmFailure.code` stays a plain string
 * because adapters re-raise whatever class a provider library assigned, so
 * `LlmError` accepts the same open vocabulary while the enumerated members
 * keep editor completion for codes raised here.
 */
export type LlmFailureCode = BuiltinLlmFailureCode | EnpoiLlmFailureCode | (string & {})

/** The {@link LLM_FAILURE_CODES} entries marked as retry-policy choices, in definition order. */
export const RETRY_CODE_CHOICES: readonly BuiltinLlmFailureCode[] = Object.freeze(
  (Object.keys(LLM_FAILURE_CODES) as (keyof typeof LLM_FAILURE_CODES)[])
    .filter(code => 'retryChoice' in LLM_FAILURE_CODES[code]),
)

/** Canonical provider-neutral code for a model request rejected because its context window was exceeded. */
export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED' satisfies BuiltinLlmFailureCode

/** Canonical provider-neutral code for an exhausted account quota or balance. */
export const QUOTA_EXCEEDED_CODE = 'QUOTA' satisfies BuiltinLlmFailureCode

/** Account-token quota that can be replenished through the first-party billing page. */
export const ACCOUNT_QUOTA_EXCEEDED_CODE = 'ACCOUNT_QUOTA' satisfies BuiltinLlmFailureCode

/**
 * Canonical provider-neutral code for a response that completed normally but
 * carried no content blocks at all. Providers occasionally emit a degenerate
 * completion (a terminal stop with zero output); adapters classify it as this
 * failure instead of yielding an empty assistant message, because an empty
 * message silently ends the turn with nothing for the user or the loop to act
 * on. The attempt produced nothing durable, so retry policy treats it as safe
 * to repeat.
 */
export const EMPTY_RESPONSE_CODE = 'EMPTY_RESPONSE' satisfies BuiltinLlmFailureCode

/**
 * Code carried by every adapter whose provider stream ended without a terminal
 * event. A truncated stream is a provider-side failure, so retry and model-chain
 * escalation treat this code like {@link ../assembler.ts STREAM_CUT_CODE}.
 */
export const STREAM_CLOSED_CODE = 'STREAM_CLOSED'

/**
 * Canonical provider-neutral code for a credential that was supplied but
 * cannot be used — malformed rather than absent. Distinct from
 * `MISSING_CREDENTIAL` because the fix differs: correct the stored value
 * rather than supply one. Deliberately outside the default retryable set —
 * a malformed credential fails identically on every attempt.
 */
export const INVALID_CREDENTIAL_CODE = 'INVALID_CREDENTIAL' satisfies BuiltinLlmFailureCode

/** Structured codes and plain phrases that explicitly name a context bound being exceeded. */
const STRUCTURED_CONTEXT_OVERFLOW = new RegExp(
  String.raw`(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-]`
  + String.raw`(?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])`,
  'i',
)

/** Request-size wording that ties "too large" directly to model context capacity. */
const TOO_LARGE_FOR_CONTEXT = new RegExp(
  String.raw`\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?`
  + String.raw`too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?`
  + String.raw`(?:model(?:'s)?\s+)?context(?:\s+window)?\b`,
  'i',
)

/** "Exceeds" wording is safe only when its object is explicitly the model context. */
const EXCEEDS_MODEL_CONTEXT = new RegExp(
  String.raw`\b(?:input|prompt|request|messages?)\b.{0,40}`
  + String.raw`\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}`
  + String.raw`\b(?:the\s+)?(?:model(?:'s)?\s+)?context(?:\s+(?:length|window))?\b`,
  'i',
)

/**
 * Recognize the context-overflow wording used by OpenAI-compatible providers
 * and library adapters. Adapters pass all available provider code, type, and
 * message text so both thrown and in-band delivery styles share one classifier.
 * @param detail - provider error code/type/message text joined into one string.
 * @returns true when the detail identifies a request exceeding the model context window.
 */
export function isContextWindowExceededError(detail: string): boolean {
  return STRUCTURED_CONTEXT_OVERFLOW.test(detail)
    || /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i.test(detail)
    || TOO_LARGE_FOR_CONTEXT.test(detail)
    || /\b(?:input|prompt|request)\s+(?:is\s+)?too\s+(?:long|large)\s+for\s+(?:this|the)\s+model\b/i.test(detail)
    || EXCEEDS_MODEL_CONTEXT.test(detail)
}

/**
 * Client-payload vocabulary: the request itself is unserviceable because of its
 * size. This is the exact set the pi-ai pool classifies as `INVALID_REQUEST`
 * (`packages/llm/llm-pi-ai/src/pool.ts`) plus the payload-size wording its
 * stream mapper adds; it lives here so every consumer of a summarisation or
 * retry decision shares one vocabulary instead of private regex copies.
 */
// One line keeps the auditable pattern readable; the payload clauses mirror the
// pi-ai stream mapper's oversized-body wording.
// eslint-disable-next-line @stylistic/max-len -- the vocabulary literal must stay one line.
const REQUEST_SIZE_RE = /\b400\b|\b413\b|invalid argument|context (?:window|length)|maximum context|token limit exceeded|payload too large|request body too large|failed to buffer the request body/i

/** Failure codes whose class is a rejected request size/payload rather than a route fault. */
const REQUEST_SIZE_CODES: ReadonlySet<string> = new Set([
  CONTEXT_WINDOW_EXCEEDED_CODE,
  // The pi-ai pool's class for 400/413-shaped refusals, carried as the LlmError
  // code when that adapter exhausts its own failover.
  'INVALID_REQUEST',
])

/**
 * Recognize provider wording that identifies a request rejected for its size or
 * payload: HTTP 400/413, context length, token limit, or an oversized body.
 * A caller retrying with a smaller request (summarisation framing, region
 * shrink) routes on this plus {@link isRequestSizeFailure}.
 * @param detail - provider error code/type/message text joined into one string.
 * @returns true when the detail identifies an unserviceable request size.
 */
export function isRequestSizeExceededError(detail: string): boolean {
  return REQUEST_SIZE_RE.test(detail) || isContextWindowExceededError(detail)
}

/**
 * Recognize a thrown failure whose class is a rejected request size, reading
 * both the rendered cause chain and each link's own `code`. Adapters that
 * already classified a 400-for-size refusal (such as the pi-ai pool's
 * `INVALID_REQUEST`) keep the class even when the provider body is empty.
 * @param value - the caught value (`unknown` in catch clauses).
 * @returns true when any link of the failure identifies a request-size class.
 */
export function isRequestSizeFailure(value: unknown): boolean {
  if (isRequestSizeExceededError(errorChain(value))) return true
  const seen = new Set<unknown>()
  let current: unknown = value
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current)
    try {
      const descriptor = Object.getOwnPropertyDescriptor(current, 'code')
      if (descriptor !== undefined && 'value' in descriptor
        && typeof descriptor.value === 'string'
        && REQUEST_SIZE_CODES.has(descriptor.value)) return true
    } catch (_hostileCodeAccessor) {
      // The rendered chain above still classifies the failure.
    }
    current = current.cause
  }
  return false
}

/**
 * Recognize provider wording that identifies an exhausted account quota rather
 * than a transient request-rate limit.
 * @param detail - provider error code/type/message text joined into one string.
 * @returns true only for terminal quota, balance, credit, budget, or usage-limit wording.
 */
export function isQuotaExceededError(detail: string): boolean {
  return /\binsufficient[\s_-]+(?:quota|balance|credits?)\b/i.test(detail)
    || /\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b/i.test(detail)
    || /\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b/i.test(detail)
    || /\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b/i.test(detail)
    || /\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/i.test(detail)
    || /\b(?:credits?|limit|quota|allowance)\s+(?:is|are|has\s+been|have\s+been)\s+used\s+up\b/i.test(detail)
}

/**
 * Terminal failure code for a provider that answered a request with a
 * rate-limit response (429) without any reset information, and then failed the
 * one allowed retry on the same route. The refusal is a property of the
 * request or client, not a quota window: retrying or parking cannot repair it.
 */
export const RATE_LIMIT_REFUSED_CODE = 'RATE_LIMIT_REFUSED' satisfies BuiltinLlmFailureCode

/**
 * Whether one failure is a rate-limit answer (429, quota, or a rate-limit pool
 * category), regardless of whether it carries a reset hint.
 * @param failure - failure code, status, and optional pool summary.
 * @returns true for a rate-limit answer.
 */
export function isRateLimitFailure(
  failure: Pick<LlmFailure, 'code' | 'status' | 'pool'>,
): boolean {
  if (failure.code === 'RATE_LIMIT' || failure.code === 'QUOTA'
    || failure.code === 'ACCOUNT_QUOTA' || failure.code === 'HTTP_429') return true
  if (failure.status === 429) return true
  const category = failure.pool?.category
  return category === 'rate_limit' || category === 'quota'
}

/**
 * Longest reset that may still be a proxy cooldown caused by the refused
 * request itself. A longer reset names a real provider window.
 */
export const REFUSAL_COOLDOWN_MAX_MS = 60_000

/**
 * Whether one failure is a rate-limit answer that carries no reset time. A
 * provider reset hint (Retry-After, RetryInfo, reset field, or reset phrase)
 * makes the answer a real window; its absence is the refusal shape that must
 * not be retried or parked indefinitely.
 * @param failure - failure code, status, reset hint, and optional pool summary.
 * @returns true for a rate-limit answer without reset information.
 */
export function isRateLimitWithoutReset(
  failure: Pick<LlmFailure, 'code' | 'status' | 'providerRetryAfterMs' | 'pool'>,
): boolean {
  if (failure.code === RATE_LIMIT_REFUSED_CODE) return false
  if (!isRateLimitFailure(failure)) return false
  const hint = failure.providerRetryAfterMs
  if (hint !== undefined && Number.isFinite(hint) && hint > 0) return false
  // Only an actual 429 answer is the refusal shape; a plain quota/balance
  // error or a rate-limit code without a 429 status is a different failure.
  if (failure.status === 429 || failure.code === 'HTTP_429') return true
  // A credential pool that exhausted on a rate-limit/quota category without a
  // provider hint is the same refusal shape on that route.
  return failure.code === 'PROVIDER_POOL_EXHAUSTED'
    && (failure.pool?.category === 'rate_limit' || failure.pool?.category === 'quota')
}

/**
 * Honest operator-facing explanation for a rate-limit refusal without a reset
 * time: the provider refused the request, the cause may be an exhausted quota
 * or a request/client the provider does not accept, and another model can be
 * chosen.
 * @param provider - provider route id.
 * @param model - model id.
 * @param detail - original provider answer, when available.
 * @returns the explanation.
 */
export function rateLimitRefusedMessage(provider: string, model: string, detail?: string): string {
  const route = provider !== '' && model !== '' ? `${provider}/${model}` : provider || model || 'the provider'
  const suffix = detail !== undefined && detail.trim() !== '' ? ` Provider answer: ${detail.trim()}` : ''
  return `${route} refused the request with a rate-limit answer (429) without a reset time; `
    + 'this can mean the quota is exhausted or that the provider does not accept this request or client. '
    + `Choose another model to continue.${suffix}`
}

/**
 * Convert one rate-limit failure into the terminal refusal failure: the reset
 * hint is dropped (it was a proxy cooldown, not a provider window), the code
 * becomes {@link RATE_LIMIT_REFUSED_CODE}, and the message states the honest
 * cause and the way forward.
 * @param failure - the rate-limit failure that stopped the route.
 * @param provider - provider route id.
 * @param model - model id.
 * @returns the terminal refusal failure.
 */
export function rateLimitRefusedFailure(failure: LlmFailure, provider: string, model: string): LlmFailure {
  const { providerRetryAfterMs: _providerRetryAfterMs, providerRetryAfterSource: _providerRetryAfterSource, ...rest } = failure
  return Object.freeze({
    ...rest,
    message: rateLimitRefusedMessage(provider, model, failure.message),
    code: RATE_LIMIT_REFUSED_CODE,
    ...failure.provider === undefined && provider !== '' ? { provider } : {},
    ...failure.model === undefined && model !== '' ? { model } : {},
  })
}

/**
 * Default cooldown for a plan-period allowance that is used up with no stated
 * reset instant: six hours, matching the long account-state cooldowns the
 * credential pools and route-health ledger already use for subscription,
 * entitlement, and expired-credential failures. A later successful request
 * clears it.
 */
export const PLAN_QUOTA_COOLDOWN_MS = 6 * 60 * 60_000

/**
 * Provider-neutral explanation carried for a plan-period allowance failure:
 * the plan's monthly allowance is spent and only the next billing period
 * restores it. Generic wording, no vendor name.
 */
export const PLAN_QUOTA_EXPLANATION =
  "the plan's usage allowance for this billing period is used up;"
  + ' it resets at the start of the next billing period.'

/**
 * Recognize wording that names a plan's billing-period allowance rather than a
 * short request window: the allowance is used up until the next billing period,
 * or a monthly/billing-period quota is exhausted. A 5-hour or per-minute limit
 * stays rate/quota vocabulary and is not matched here.
 * @param detail - provider error code/type/message text joined into one string.
 * @returns true when the detail identifies a billing-period plan allowance exhaustion.
 */
export function isPlanPeriodQuotaExceededError(detail: string): boolean {
  // oxlint-disable-next-line @stylistic/max-len -- one readable billing-period quota phrase literal.
  const periodQuotaUsed = /\b(?:monthly|billing[\s_-]+period)\s+(?:allowance|quota|credits?|usage[\s_-]+limit)\b[^\n]{0,60}\b(?:used\s+up|exhausted|reached|exceeded)\b/i
  // oxlint-disable-next-line @stylistic/max-len -- one readable billing-period quota reset phrase literal.
  const periodQuotaResets = /\b(?:monthly|billing[\s_-]+period)\s+(?:allowance|quota|credits?)\b[^\n]{0,60}\b(?:resets?|renews?)\b/i
  return /\bnext\s+billing\s+(?:cycle|period)\b/i.test(detail)
    || periodQuotaUsed.test(detail)
    || periodQuotaResets.test(detail)
}

/**
 * Render a thrown value with its full `cause` chain and AggregateError
 * members, so transport wrappers like undici's `TypeError: fetch failed`
 * surface the underlying failure instead of masking it. Plain structured
 * failures render their own data-backed `message`. Diagnostic-surface
 * rendering only (messages, notices, logs) — never parse the result; route on
 * {@link HarnessError.code}.
 * @param value - the caught value (`unknown` in catch clauses).
 * @returns the outermost message first, each cause appended with `: ` (skipped
 * when it repeats the wrapper message verbatim), and AggregateError members
 * bracketed and `; `-joined.
 */
export function errorChain(value: unknown): string {
  // Tracks the active recursion path (entries removed on exit), so only true
  // cycles are flagged and a diamond-shared cause still renders in full.
  const path = new Set<unknown>()
  const render = (current: unknown): string => {
    if (path.has(current)) return '<circular cause>'
    path.add(current)
    try {
      if (!(current instanceof Error)) {
        if (typeof current === 'object' && current !== null) {
          const descriptor = Object.getOwnPropertyDescriptor(current, 'message')
          if (descriptor !== undefined && 'value' in descriptor && typeof descriptor.value === 'string') {
            return descriptor.value
          }
        }
        return String(current)
      }
      const message = current.message === '' ? current.name : current.message
      const members = current instanceof AggregateError && current.errors.length > 0
        ? ` [${current.errors.map(render).join('; ')}]`
        : ''
      const causeText = current.cause === undefined || current.cause === null
        ? ''
        : render(current.cause)
      // Wrappers like `new HarnessError(String(value), code, { cause: value })`
      // repeat their cause verbatim; rendering it again would only add noise.
      const cause = causeText === '' || causeText === message ? '' : `: ${causeText}`
      return `${message}${members}${cause}`
    } catch {
      // Only hostile coercion or hostile accessors (a throwing toString /
      // Symbol.toPrimitive on a non-Error, or a throwing message/name/cause/
      // errors getter on an Error subclass): this renderer feeds UI notices
      // and logs, so nothing may escape. Inner frames catch their own throws,
      // so only the hostile node collapses, not the whole chain.
      return '<unrenderable value>'
    } finally {
      path.delete(current)
    }
  }
  return render(value)
}

/**
 * Narrow an arbitrary thrown value to a HarnessError (for `instanceof` at runtime boundaries).
 * @param value - the caught value (`unknown` in catch clauses).
 * @returns true only for real instances; duck-typed or cross-realm errors do not narrow.
 */
export function isHarnessError(value: unknown): value is HarnessError {
  return value instanceof HarnessError
}

/**
 * Canonical code for a request an image-capable route cannot send until more
 * of its images are offloaded. The failure's `offloadImages` names how many
 * more of the oldest retained occurrences must be offloaded;
 * `dsh-compaction-image-offload` records an `image/offload` selection before
 * the agent or summarizer retries with freshly derived input.
 */
export const IMAGE_OFFLOAD_REQUIRED_CODE = 'IMAGE_OFFLOAD_REQUIRED' satisfies BuiltinLlmFailureCode

/**
 * Canonical code for a server-side policy rejection that no retry, credential
 * rotation, or route change can satisfy. OpenCode's console service gates its
 * `-free` models to OpenCode's own clients; the team states the rule directly:
 * "You cannot use the free tier in other harnesses (this is only a limitation
 * for the free tier nothing else)" (rekram1-node, anomalyco/opencode#49621,
 * 2026-09-18). The paid OpenCode Go route is the sanctioned client path. A
 * failure carrying this code must not cycle the pool's keys, cool an identity
 * down, or quarantine the route. A model group may skip the rest of that
 * provider's links, because a different provider is the only route that can
 * serve the request.
 */
export const FREE_TIER_GATED_CODE = 'FREE_TIER_GATED'

/**
 * User-facing explanation carried with {@link FREE_TIER_GATED_CODE}: the
 * rejection is policy, not an account or key defect, so the caller switches to
 * a paid route or another provider instead of retrying the gated one.
 */
export const FREE_TIER_GATED_EXPLANATION =
  "OpenCode's free tier can only be used from within OpenCode (server-side policy);"
  + ' use a paid OpenCode Go key or another provider.'

/**
 * Recognize the `403 FreeTierError` body OpenCode returns to third-party
 * harnesses. Deliberately narrow (`FreeTierError` or the exact policy phrase
 * "free tier can only be used"): a generic mention of some free tier must keep
 * whatever class its own adapter would otherwise assign.
 * @param detail - provider error code/type/message text joined into one string.
 * @returns true when the detail is OpenCode's free-tier client gate.
 */
export function isFreeTierGatedError(detail: string): boolean {
  return /FreeTierError/i.test(detail) || /free tier can only be used/i.test(detail)
}

/**
 * Canonical code for a per-account entitlement rejection: the credential is
 * valid and healthy, but the account's subscription or plan does not grant the
 * requested model. OpenCode Go answers "An active OpenCode Go subscription is
 * required to use Go models." when the account's subscription lapses. The gate
 * is identity-specific: sibling identities on the same route have served the
 * same model, so a credential pool treats this as a rotating failure and cools
 * the gated identity for a long period instead of terminating the request.
 */
export const ENTITLEMENT_GATED_CODE = 'ENTITLEMENT_GATED'

/**
 * User-facing explanation carried with {@link ENTITLEMENT_GATED_CODE}: the
 * rejection is a plan property, not a credential defect, so the caller uses an
 * identity/account whose plan grants the model, upgrades the plan, or fails
 * over to another provider.
 */
export const ENTITLEMENT_GATED_EXPLANATION =
  "the account's plan does not include this model (server-side entitlement gate);"
  + ' use an identity whose plan grants it, upgrade the plan, or fail over to another provider.'

/**
 * Recognize subscription/entitlement gating: the account is valid but its plan
 * does not grant the model. Deliberately narrow so payment and quota wording
 * keeps its own class (a 402 "payment required: insufficient credits" is AUTH
 * vocabulary, not a plan gate).
 * @param detail - provider error code/type/message text joined into one string.
 * @returns true when the detail is an account entitlement gate.
 */
export function isEntitlementGatedError(detail: string): boolean {
  return /\bsubscription\s+(?:is\s+)?required\b/i.test(detail)
    || /\b(?:need|requires?)\s+(?:an?\s+)?active\s+subscription\b/i.test(detail)
    || /\brequires?\s+an?\s+active\b[^\n]{0,40}\b(?:pass|plan|membership)\b/i.test(detail)
    || /\bapi\s+key\s+is\s+scoped\s+to\b[^\n]{0,80}\bcan\s+only\s+be\s+used\s+with\b/i.test(detail)
    || /\bnot\s+entitled\b/i.test(detail)
    || /\bplan\s+(?:does\s+not|doesn'?t)\s+include\b/i.test(detail)
    || /\bupgrade\s+(?:your\s+)?plan\b/i.test(detail)
}

/**
 * Recognize a subscription that has ended (possibly long ago) as delivered by
 * live OpenCode Go responses: `permission_error: The OpenCode Go subscription
 * for this API key's workspace has ended.` and sibling wordings. The identity
 * is credential-specific, so a pool rotates away from it and parks it long.
 * @param detail - provider error code/type/message text joined into one string.
 * @returns true when the detail names an ended/expired subscription.
 */
export function isSubscriptionEndedError(detail: string): boolean {
  return /\bsubscription\b[^\n]{0,120}\b(?:has\s+)?ended\b/i.test(detail)
    || /\bsubscription\b[^\n]{0,80}\b(?:expired|inactive|cancell?ed|terminated|suspended)\b/i.test(detail)
    || /\bpermission_error\b[^\n]{0,120}\bsubscription\b/i.test(detail)
}

/**
 * Recognize an expired or revoked API credential: `api_key_expired`, `This API
 * key has expired`, `invalid_grant`, and `permission_error` with expired
 * wording. There is no transient recovery for the credential itself, so the
 * pool parks the identity for the long auth window and rotates to a sibling.
 * @param detail - provider error code/type/message text joined into one string.
 * @returns true when the detail names an expired/revoked credential.
 */
export function isCredentialExpiredError(detail: string): boolean {
  return /\bapi[_-]?key[_-]?expired\b/i.test(detail)
    || /\b(?:this\s+)?api\s*key\s+(?:has\s+|is\s+)?expired\b/i.test(detail)
    || /\b(?:api\s*key|credential|token)\b[^\n]{0,60}\b(?:has\s+|is\s+)?expired\b/i.test(detail)
    || /\binvalid_grant\b/i.test(detail)
    || /\bpermission_error\b[^\n]{0,120}\b(?:expired|expire[sd]?|revoked)\b/i.test(detail)
}

/** Route failures another attempt on the same route cannot clear. */
const UNRECOVERABLE_ROUTE_CODES: ReadonlySet<string> = new Set([
  'AUTH', 'MISSING_CREDENTIAL', 'UNKNOWN_MODEL', 'NO_ADAPTER', 'FREE_TIER_GATED', 'ENTITLEMENT_GATED',
])

/**
 * Whether a failed route names a model its provider no longer serves. A
 * gateway outage shares the `PROVIDER_MODEL_OUTAGE` code but can recover, so
 * the provider's own wording decides.
 * @param failure - failure code and message of one attempt.
 * @returns true when the model itself is retired, unknown, or region-blocked.
 */
export function isRetiredModelFailure(failure: { readonly code: string; readonly message: string }): boolean {
  return failure.code === 'UNKNOWN_MODEL'
    || (failure.code === 'PROVIDER_MODEL_OUTAGE' && isModelUnavailableError(failure.message))
}

/**
 * Whether waiting cannot bring one failed group member back. Such a member
 * must not decide whether the group waits for the members that can recover.
 * @param failure - failure code and message of one attempt.
 * @returns true when the same route would fail again after any wait.
 */
export function isUnrecoverableRouteFailure(failure: { readonly code: string; readonly message: string }): boolean {
  return UNRECOVERABLE_ROUTE_CODES.has(failure.code) || isRetiredModelFailure(failure)
}

/**
 * Recognize a model-level unavailability that no credential rotation can fix:
 * a retired model (`410`, `ModelDeprecated`), a model route that answers `404`,
 * a model blocked for the region,
 * or an unknown model name. Pools fail fast to the model chain on these and
 * never cool keys for them.
 * @param detail - provider error code/type/message text joined into one string.
 * @returns true when the detail names an unavailable model.
 */
export function isModelUnavailableError(detail: string): boolean {
  return /(?:^|[^0-9])410(?:$|[^0-9])/.test(detail)
    // A leading 404 answers the model route itself; a quoted one may belong to another hop.
    || /^\s*404\b/.test(detail)
    || /\bModelDeprecated\b/i.test(detail)
    || /\bmodel\b[^\n]{0,80}\b(?:has\s+been\s+|was\s+)?deprecated\b/i.test(detail)
    || /\b(?:not|un)\s*available\b[^\n]{0,80}\b(?:region|country|location|territory)\b/i.test(detail)
    || /\bregion\b[^\n]{0,40}\b(?:blocked|unsupported|not\s+allowed|restricted)\b/i.test(detail)
    || /\bunknown\s+model\b/i.test(detail)
    || /\bmodel\b[^\n]{0,80}\b(?:is\s+not|isn['’]t)\s+(?:included|offered|available)\s+(?:in|on|with)\b/i.test(detail)
    || /\bmodel\b[^\n]{0,60}\b(?:does\s+not\s+exist|not\s+found|is\s+unknown|not\s+supported)\b/i.test(detail)
}
