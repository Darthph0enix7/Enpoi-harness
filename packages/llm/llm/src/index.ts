/**
 * LLM service: adapter registry with a waterfall-interceptable streaming call
 * API. Exports the `LlmRuntime` default, the abstract `LlmAdapter` for
 * provider backends, and `BlockAssembler` for chunk assembly.
 *
 * @module @deepseek-ai/dsh-llm
 */

import { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type {
  ChainRecoveryState,
  GenerateOptions,
  RequestMessage,
  LlmConfigurableProvider,
  LlmDiscoveredModel,
  LlmEffectiveWindow,
  LlmFailure,
  LlmImageRequestPricing,
  LlmModelCapacitySource,
  LlmModelContext,
  LlmModelDiscoveryRequest,
  LlmModelInfo,
  LlmNativeFileInputs,
  LlmCallValidationResult,
  LlmPoolFailureSummary,
  LlmPoolIdentityStatus,
  LlmPoolOperations,
  LlmResolvedModelInfo,
  LlmProviderInfo,
  LlmValidatedCallOptions,
  LlmValidatedCallResult,
  ModelChainLink,
  ModelChainResolver,
  ModelModality,
  ResolvedModelChain,
  StreamChunk,
  SystemPromptUpdate,
  TokenUsage,
  ToolSchema,
  ToolUpdate,
} from './types.ts'
import { normalizeTokenUsage, validateLlmNativeFileInputs } from './types.ts'
import { effectiveWindowOf } from './effective-window.ts'
import { freezeMessage } from './message.ts'
import { MODEL_CHAIN_EXHAUSTED_CODE, POLICY_REFUSAL_CODE, resolveRetryPolicy } from './retry-policy.ts'
import type { ResolvedRetryPolicy } from './retry-policy.ts'
import { onAttemptActivity } from './attempt-activity.ts'
import type { ProviderRequestId } from './brand.ts'
import { ReasoningEffortId } from './brand.ts'
import { callConfigEquals, isAgentLoopRequest, markAgentLoopRequest } from './call-config.ts'
import type { ConfigureCall, LlmCallConfig, LlmCallConfigAdapterDefaults } from './call-config.ts'
import {
  ACCOUNT_QUOTA_EXCEEDED_CODE,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  EMPTY_RESPONSE_CODE,
  FREE_TIER_GATED_CODE,
  HarnessError,
  IDLE_TIMEOUT_CODE,
  INVALID_CREDENTIAL_CODE,
  isPlanPeriodQuotaExceededError,
  isRateLimitFailure,
  isRateLimitWithoutReset,
  isRetiredModelFailure,
  isUnrecoverableRouteFailure,
  PLAN_QUOTA_COOLDOWN_MS,
  QUOTA_EXCEEDED_CODE,
  RATE_LIMIT_REFUSED_CODE,
  rateLimitRefusedFailure,
  rateLimitRefusedMessage,
  REFUSAL_COOLDOWN_MAX_MS,
  STREAM_CLOSED_CODE,
} from './error.ts'
import type { LlmFailureCode } from './error.ts'
import { contextLimitFacts, fittingCompletionTokens } from './context-limit.ts'
import { STREAM_CUT_CODE } from './assembler.ts'
import { normalizeLlmFailure } from './adapter-failure.ts'
import {
  RouteHealthLedger,
  resolveRouteHealthPolicy,
  routeHealthClassOf,
  type RouteFailureCategory,
  type RouteHealthEntry,
} from './route-health.ts'
import { captureWireRequest } from './wire-sessions.ts'
import { uniqueCallIds } from './unique-call-ids.ts'
import {
  contentHasFile,
  contentHasImage,
  fileHandleText,
  projectEmbeddedBase64Text,
  projectFilesToText,
  projectImagesForTextModel,
  projectToolUpdates,
} from './content.ts'
import type { FileAttachmentRef, ImageAttachmentRef, ImageRequestTarget } from '@deepseek-ai/dsh-attachment'

export * from './attribution.ts'
export * from './brand.ts'
export * from './error.ts'
export { contextLimitFacts, fittingCompletionTokens } from './context-limit.ts'
export type { ContextLimitFacts } from './context-limit.ts'
export * from './types.ts'
export * from './content.ts'
export * from './assistant-stream.ts'
export type * from './message.ts'
export {
  CONTEXT_SUMMARY_MAX_CHARS, boundContextSummary, createAssistantMessage, createDeveloperMessage, createMessage,
  createSystemMessage, createToolResultMessage, createUserMessage, freezeMessage,
} from './message.ts'
export * from './retry-policy.ts'
export * from './route-health.ts'
export * from './wire-sessions.ts'
export * from './provider-retry.ts'
export * from './tool-batch.ts'
export { BlockAssembler, STREAM_CUT_CODE } from './assembler.ts'
export { onAttemptActivity, reportAttemptActivity } from './attempt-activity.ts'
export { callConfigEquals, isAgentLoopRequest, markAgentLoopRequest } from './call-config.ts'
export type { ConfigureCall, LlmCallConfig, LlmCallConfigAdapterDefaults, LlmCallControls } from './call-config.ts'
export { effectiveWindowOf } from './effective-window.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    llm: LlmRuntime
  }

  interface Events {
    /**
     * Waterfall around every streaming model call (retry, replay, routing).
     * Bound to the {@link LlmRuntime}; call `next()` to reach the resolved
     * adapter's stream, or yield your own chunks to short-circuit.
     * @param options - the full request. A LOOP-built request carries the
     *   process-local {@link markAgentLoopRequest} identity and arrives deep-frozen
     *   (mutation throws): its content is a pure function of the session log (the
     *   reconstructability Agent Note), so listeners read it, never rewrite it.
     *   Hand-built calls do not carry that marker; callers own their request
     *   inputs and must keep them unchanged until the stream settles.
     * @mode waterfall
     */
    'llm/stream'(this: LlmRuntime, options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk>

  }
}

/** Structured provider facts and cause accepted by {@link LlmError}. */
export interface LlmErrorOptions extends ErrorOptions {
  /** Valid HTTP status observed at the provider boundary. */
  status?: number
  /** Positive finite provider-requested delay in milliseconds. */
  providerRetryAfterMs?: number
  /** Non-empty source label for the provider reset hint (header or body field). */
  providerRetryAfterSource?: string
  /** Non-empty opaque provider request id. */
  requestId?: ProviderRequestId
  /** Registered provider route the failure came from, when the raiser knows it. */
  provider?: string
  /** Provider-owned model id the failure came from, when the raiser knows it. */
  model?: string
  /** Positive count of additional oldest retained image occurrences to offload; only with `IMAGE_OFFLOAD_REQUIRED`. */
  offloadImages?: number
  /** Structured credential-pool failure summary carried through the error. */
  pool?: LlmPoolFailureSummary
}

/** Characters an HTTP header value carries verbatim; every known provider key uses them. */
const LEGAL_API_KEY = /^[\x21-\x7E]+$/

/** The verdict on one supplied API key. */
export type ApiKeyCheck =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: 'empty' | 'illegalCharacters' }

/**
 * Judge one supplied API key, trimming surrounding whitespace first. Kept here
 * beside {@link LlmError} so the diagnosis is shared by every adapter without a
 * dependency on the credentials package's own copy.
 * @param raw - the key exactly as configured, stored, or typed.
 * @returns the trimmed key, or why it cannot be used.
 */
export function normalizeApiKey(raw: string): ApiKeyCheck {
  const value = raw.trim()
  if (value.length === 0) return { ok: false, reason: 'empty' }
  if (!LEGAL_API_KEY.test(value)) return { ok: false, reason: 'illegalCharacters' }
  return { ok: true, value }
}

/**
 * Accept one supplied credential, or refuse it as unusable.
 *
 * A stored key arrives from the credentials seam, a `.env` line, or a shell
 * export, all of which pick up surrounding whitespace, so trimming is silent.
 * Anything else fails here rather than inside `fetch`, whose ByteString
 * refusal names a UTF-16 code point instead of the setting to change. The key
 * never enters the message: `ref` names where to fix it, and echoing any part
 * of a secret into a log or a UI is the failure this diagnosis avoids.
 * @param raw - the credential exactly as supplied.
 * @param pkg - the refusing package name, prefixed to the diagnostic.
 * @param ref - the credential reference the value resolved through.
 * @returns the trimmed, usable key.
 */
export function assertUsableApiKey(raw: string, pkg: string, ref: string): string {
  const checked = normalizeApiKey(raw)
  if (checked.ok) return checked.value
  // The Models page is named as the writer it usually is, not as the only one:
  // the same value can arrive from a hand-edited .env or a shell export in a
  // composition that mounts no credentials seam at all, where directing the
  // user to a page that deployment does not serve would be a dead end.
  throw new LlmError(
    checked.reason === 'empty'
      ? `${pkg}: the API key resolved from ${ref} is blank; set ${ref} to the raw key`
        + ' (the web Models page writes it) or export it in the launching environment'
      : `${pkg}: the API key resolved from ${ref} contains characters no HTTP header can carry;`
        + ` set ${ref} to the raw key alone (the web Models page writes it)`,
    INVALID_CREDENTIAL_CODE,
  )
}

/**
 * Typed error for LLM-related failures. Extends {@link HarnessError}, so the
 * `code` string (e.g. `AUTH`, `RATE_LIMIT`, `NO_ADAPTER`) is shared taxonomy.
 * The constructor takes the open {@link LlmFailureCode} vocabulary; a failure
 * from another provider, whose code may be any string, is re-raised through
 * {@link LlmError.fromFailure}.
 */
export class LlmError extends HarnessError {
  /** Serializable facts retained beside this live Error. */
  readonly failure: LlmFailure

  /**
   * @param message - non-empty human-readable failure summary.
   * @param code - built-in stable provider-neutral machine code.
   * @param options - optional cause and validated serializable provider facts.
   */
  constructor(message: string, code: LlmFailureCode, options?: LlmErrorOptions) {
    if (typeof message !== 'string' || message.length === 0) throw new Error('LlmError message must be a non-empty string')
    if (typeof code !== 'string' || code.length === 0) throw new Error('LlmError code must be a non-empty string')
    if (options?.status !== undefined
      && (!Number.isInteger(options.status) || options.status < 100 || options.status > 599)) {
      throw new Error('LlmError status must be an integer from 100 through 599')
    }
    if (options?.providerRetryAfterMs !== undefined
      && (!Number.isFinite(options.providerRetryAfterMs) || options.providerRetryAfterMs <= 0)) {
      throw new Error('LlmError providerRetryAfterMs must be a positive finite number')
    }
    if (options?.providerRetryAfterSource !== undefined
      && (typeof options.providerRetryAfterSource !== 'string' || options.providerRetryAfterSource.length === 0)) {
      throw new Error('LlmError providerRetryAfterSource must be a non-empty string')
    }
    if (options?.requestId !== undefined
      && (typeof options.requestId !== 'string' || options.requestId.length === 0)) {
      throw new Error('LlmError requestId must be a non-empty string')
    }
    if (options?.provider !== undefined
      && (typeof options.provider !== 'string' || options.provider.length === 0)) {
      throw new Error('LlmError provider must be a non-empty string')
    }
    if (options?.model !== undefined
      && (typeof options.model !== 'string' || options.model.length === 0)) {
      throw new Error('LlmError model must be a non-empty string')
    }
    if (options?.pool !== undefined
      && (typeof options.pool !== 'object' || options.pool === null
        || typeof options.pool.category !== 'string' || options.pool.category.length === 0
        || typeof options.pool.scope !== 'string' || options.pool.scope.length === 0
        || !Array.isArray(options.pool.attempts))) {
      throw new Error('LlmError pool must be a structured pool failure summary')
    }
    super(message, code, options)
    this.name = 'LlmError'
    this.failure = Object.freeze({
      message,
      code,
      ...options?.status === undefined ? {} : { status: options.status },
      ...options?.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: options.providerRetryAfterMs },
      ...options?.providerRetryAfterSource === undefined ? {} : { providerRetryAfterSource: options.providerRetryAfterSource },
      ...options?.requestId === undefined ? {} : { requestId: options.requestId },
      ...options?.provider === undefined ? {} : { provider: options.provider },
      ...options?.model === undefined ? {} : { model: options.model },
      ...options?.offloadImages === undefined ? {} : { offloadImages: options.offloadImages },
      ...options?.pool === undefined ? {} : {
        pool: Object.freeze({
          ...options.pool,
          attempts: Object.freeze(options.pool.attempts.map(attempt => Object.freeze({ ...attempt }))),
        }),
      },
    })
  }

  /**
   * Raise an observed failure again with its own code, which any provider may have chosen.
   * @param failure - the serializable failure, typically from a stream's terminal chunk.
   * @param options - optional cause.
   * @returns an error carrying the failure's message, code, and provider facts.
   */
  static fromFailure(failure: LlmFailure, options?: ErrorOptions): LlmError {
    // The constructor validates the code at runtime; the open type keeps a
    // provider's own class instead of forcing it into the built-in set.
    return new LlmError(failure.message, failure.code, { ...failure, ...options })
  }
}

/**
 * Plugin config: how long a route stays demoted after one failure class.
 *
 * These are deployment choices, not protocol values, so a composition states
 * them through `cordis.yml` and the shipped defaults below. Cooldowns live in
 * process memory only: no settings document and no session log carries them,
 * and a restart clears every one.
 */
export interface Config {
  /** Cooldown after a completed response that carried no answer (`EMPTY_RESPONSE`), default ~10 min. */
  emptyResponseCooldownMs?: number
  /** Cooldown after an auth/sign-in gate (`AUTH`), default ~6 h. */
  authCooldownMs?: number
  /** Fallback cooldown after a rate limit with no provider reset hint, default ~60 s. */
  rateLimitCooldownMs?: number
  /** Cooldown after a server failure or timeout (`SERVER`/`TIMEOUT`), default ~3 min. */
  serverCooldownMs?: number
  /**
   * Total wall-clock the request may spend waiting between full chain passes
   * after every tried link failed on a transient code. `0` disables the wait
   * and preserves today's immediate `MODEL_CHAIN_EXHAUSTED`; default ~2 min.
   */
  chainRetryBudgetMs?: number
  /**
   * Total wall-clock budget for attempting links across every pass of one
   * request, including time spent on a link already started. `0` disables
   * the cap. Default 10 min, enough for four providers to receive three
   * first-byte attempts each under the shipped deadlines.
   */
  chainAttemptBudgetMs?: number
  /** First local backoff between chain passes; doubles per pass, default ~2 s. */
  chainRetryInitialDelayMs?: number
  /** Ceiling for one local backoff between chain passes, default ~30 s. */
  chainRetryMaxDelayMs?: number
  /**
   * Longest a request waits for a declared selector group whose catalogue is
   * still loading before falling open to its own model, default 10 s. Set `0`
   * to disable the wait.
   */
  chainReadinessTimeoutMs?: number
  /**
   * First-byte deadline for one chain link: the longest a link may stay
   * silent before any semantic output before the chain fails over. Default
   * 45 s for interactive requests; a chain row may override it. `0` disables
   * the separate deadline.
   */
  firstByteTimeoutMs?: number
  /**
   * Idle (inter-chunk) deadline after a link has started answering: the
   * longest it may go without another chunk (reasoning deltas and raw
   * provider activity count) before the attempt is aborted. Default 90 s; a
   * chain row may override it. `0` disables the separate deadline.
   */
  idleTimeoutMs?: number
  /**
   * Full passes across a group's members before surfacing an error. Default 2.
   * `0` or `1` keeps a single pass.
   */
  chainRounds?: number
  /** Cooldown after a subscription/entitlement/quota gate, default ~1 h. */
  subscriptionCooldownMs?: number
  /** Cooldown after a provider timeout, default ~3 min. */
  timeoutCooldownMs?: number
  /** Cooldown after an idle stall, default ~3 min. */
  idleCooldownMs?: number
  /** Cooldown after a malformed/invalid provider response, default ~60 s. */
  invalidCooldownMs?: number
}

/** Runtime schema for {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  emptyResponseCooldownMs: Schema.natural().default(10 * 60_000),
  authCooldownMs: Schema.natural().default(6 * 60 * 60_000),
  rateLimitCooldownMs: Schema.natural().default(60_000),
  serverCooldownMs: Schema.natural().default(3 * 60_000),
  chainRetryBudgetMs: Schema.natural().default(2 * 60_000),
  chainAttemptBudgetMs: Schema.natural().default(10 * 60_000),
  chainRetryInitialDelayMs: Schema.natural().default(2_000),
  chainRetryMaxDelayMs: Schema.natural().default(30_000),
  chainReadinessTimeoutMs: Schema.natural().default(10_000),
  firstByteTimeoutMs: Schema.natural().default(45_000),
  idleTimeoutMs: Schema.natural().default(90_000),
  chainRounds: Schema.natural().default(2),
  subscriptionCooldownMs: Schema.natural().default(60 * 60_000),
  timeoutCooldownMs: Schema.natural().default(3 * 60_000),
  idleCooldownMs: Schema.natural().default(3 * 60_000),
  invalidCooldownMs: Schema.natural().default(60_000),
})

/**
 * Shipped first-byte deadline for one chain link (interactive default). The
 * runtime config may override it and a chain row may override per group.
 */
const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 45_000

/** Shipped idle (inter-chunk) deadline after a link committed its first output. */
const DEFAULT_IDLE_TIMEOUT_MS = 90_000

/** Shipped number of full passes across a group's members before failing. */
const DEFAULT_CHAIN_ROUNDS = 2

/** Shipped total attempt wall-clock cap across all passes of one chain request. */
const DEFAULT_CHAIN_ATTEMPT_BUDGET_MS = 10 * 60_000

/**
 * Wall-clock budget for starting another link in one request's chain. Reaching
 * it never cancels a link already started: that link keeps its own deadlines
 * and a committed generation runs to its end.
 */
const CHAIN_BUDGET_MS = 60_000

/**
 * Failures the caller must repair before any member can answer: the request
 * needs its images offloaded, its replay state rebuilt, or a fresh prepared
 * call, or a local request hook failed. Another member would receive the same
 * broken request. Every other failure before output moves the chain to its
 * next link, including codes this build does not know: a provider can invent
 * an error at any time, and it must not stop a group that has members left.
 */
const CHAIN_CALLER_REPAIR_CODES: ReadonlySet<string> = new Set([
  'ABORTED',
  'IMAGE_OFFLOAD_REQUIRED',
  'INVALID_PREPARED_CALL',
  'INVALID_REPLAY_STATE',
  'MODEL_SWITCH_COMPACTION_FAILED',
  'REQUEST_EXTENSION',
  'REQUEST_HEADERS',
])

/**
 * Failures that condemn every remaining link of the link's provider for this
 * request. Only a different provider can serve it: an auth/sign-in gate (D5)
 * and the free-tier client policy (D6) repeat identically on every model of
 * the same route.
 */
const CHAIN_PROVIDER_SKIP_CODES: ReadonlySet<string> = new Set([
  'AUTH',
  FREE_TIER_GATED_CODE,
])

/**
 * Failures that never move a chain or cool a route. A policy refusal is a
 * property of the request, so the runtime does not reissue it on another
 * link or attribute it to route health. Recognition uses this code
 * alone; an HTTP status or provider prose never classifies a refusal here.
 */
const CHAIN_TERMINAL_CODES: ReadonlySet<string> = new Set([POLICY_REFUSAL_CODE])

/**
 * Failures that may clear on their own. When every link of a chain pass failed
 * with one of these and the retry budget still has room, the chain waits
 * (honoring Retry-After and route-health cooldowns) and runs another pass
 * instead of surfacing `MODEL_CHAIN_EXHAUSTED` immediately. A refusal, a bad
 * request, or an auth gate is absent: another immediate pass cannot change it.
 * `PROVIDER_POOL_EXHAUSTED` joins `RATE_LIMIT` because a credential pool also
 * refuels over time.
 */
const CHAIN_TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'RATE_LIMIT',
  'QUOTA',
  ACCOUNT_QUOTA_EXCEEDED_CODE,
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'PROVIDER_POOL_EXHAUSTED',
  'PROVIDER_MODEL_OUTAGE',
  STREAM_CLOSED_CODE,
  STREAM_CUT_CODE,
  EMPTY_RESPONSE_CODE,
])

/**
 * Choose one member's effort under the group rule: the operator's chosen
 * effort when this model offers it, otherwise the group link's own effort when
 * offered, otherwise undefined so the model's default applies.
 * @param operator - operator-chosen effort, when any.
 * @param linkEffort - the group link's declared effort, when any.
 * @param reasoning - exact model reasoning metadata, when advertised.
 * @returns the effort to send to this member, or undefined for its default.
 */
function chooseMemberEffort(
  operator: ReasoningEffortId | undefined,
  linkEffort: ReasoningEffortId | undefined,
  reasoning: LlmResolvedModelInfo['reasoning'],
): ReasoningEffortId | undefined {
  const offers = (effort: ReasoningEffortId): boolean =>
    reasoning !== undefined && reasoning.efforts.some(candidate => candidate.id === effort)
  if (operator !== undefined && offers(operator)) return operator
  if (linkEffort !== undefined && offers(linkEffort)) return linkEffort
  return undefined
}

/** Failures whose repeated appearance across one provider's members is a provider-wide gate. */
const CHAIN_PROVIDER_WIDE_CODES: ReadonlySet<string> = new Set([
  'RATE_LIMIT',
  'QUOTA',
  ACCOUNT_QUOTA_EXCEEDED_CODE,
  'SERVER',
  'TIMEOUT',
  'PROVIDER_POOL_EXHAUSTED',
])

/** Members that may reject one request before the request itself is treated as invalid. */
const CHAIN_REJECTION_LIMIT = 3

/** How long a model its provider retired stays last in the attempt order. */
const RETIRED_MODEL_COOLDOWN_MS = 6 * 60 * 60_000

/** Members of one provider that must fail with the same gate before the rest move behind other providers. */
const CHAIN_PROVIDER_WIDE_THRESHOLD = 3

/**
 * Durable session record announcing an operator-visible wait between full
 * chain passes. It is non-surface and ignorable: a reader that does not know
 * the type skips it, while TUI/Web status views can render the retry window.
 */
export const LLM_CHAIN_WAITING_EVENT = 'llm/chain-waiting'

/**
 * Durable session record announcing an operator-visible model switch after a
 * committed stream stalled and the step is retried on the next ready member.
 * Ignorable: readers that do not know it skip it.
 */
export const LLM_CHAIN_SWITCHED_EVENT = 'llm/chain-switched'

/** Payload of one {@link LLM_CHAIN_SWITCHED_EVENT} record. */
export interface LlmChainSwitchedEventData {
  /** Model group id the switch happened under. */
  readonly chain: string
  /** Turn of the retried step. */
  readonly turn: number
  /** Step of the retried step. */
  readonly step: number
  /** Member that stalled after partial output. */
  readonly from: { readonly provider: string; readonly model: string }
  /** Member that takes over the retried step. */
  readonly to: { readonly provider: string; readonly model: string }
  /** Short user-visible notice, e.g. `switched to beta after stall`. */
  readonly message: string
}

/** Payload of one {@link LLM_CHAIN_WAITING_EVENT} record. */
export interface LlmChainWaitingEventData {
  /** Model group being retried. */
  readonly chain: string
  /** 1-based retry pass that just completed. */
  readonly round: number
  /** Stable failure code shared by the exhausted links. */
  readonly code: string
  /** Provider/model of the last failed link. */
  readonly provider: string
  /** Model id of the last failed link. */
  readonly model: string
  /** Links attempted in the pass that just failed. */
  readonly attempts: number
  /** Milliseconds the chain will wait before the next pass. */
  readonly waitMs: number
  /** Epoch milliseconds at which the next pass starts. */
  readonly waitUntil: number
  /** Operator-ready status line, e.g. `waiting for rate limit (30s)`. */
  readonly message: string
}

/** Human status line for one bounded chain wait. */
function chainWaitMessage(code: string, waitMs: number): string {
  const seconds = Math.max(1, Math.ceil(waitMs / 1_000))
  const reason = code === 'RATE_LIMIT' ? 'rate limit'
    : code === 'QUOTA' || code === ACCOUNT_QUOTA_EXCEEDED_CODE ? 'quota'
      : code === 'SERVER' ? 'provider server'
        : code === 'TIMEOUT' ? 'provider timeout'
          : 'provider capacity'
  return `waiting for ${reason} (${seconds}s)`
}

/**
 * Durable record appended when a request attempt fails before commit and is
 * left behind: a chain escalates to its next link, or an adapter's credential
 * pool rotates to its next identity. One record per failed attempt, never one
 * per chunk, and never for a committed generation. The append carries the
 * envelope's `ignorable` marker, so a reader that does not know the type skips
 * it.
 */
export const LLM_ATTEMPT_FAILED_EVENT = 'llm/attempt-failed'

/** Facts every {@link LLM_ATTEMPT_FAILED_EVENT} record carries. */
export interface LlmAttemptFailedFacts {
  /** Registered provider route the failed attempt ran on. */
  readonly provider: string
  /** Model id the failed attempt ran on. */
  readonly model: string
  /** Stable provider-neutral failure code. */
  readonly code: string
  /** Human-readable provider or transport failure. */
  readonly message: string
  /** HTTP status returned by the provider, when available. */
  readonly status?: number
  /** Opaque provider-issued request identifier, when available. */
  readonly requestId?: ProviderRequestId
  /** Provider-requested reset delay in milliseconds, when available. */
  readonly providerRetryAfterMs?: number
  /** Field or header that supplied {@link providerRetryAfterMs}, when available. */
  readonly providerRetryAfterSource?: string
}

/** One classified route failure reported to the shared ledger. */
export interface RouteFailureReport {
  /** Provider route id the attempt ran on. */
  readonly provider: string
  /** Model id the attempt ran on. */
  readonly model: string
  /** Failure category; derived from `code` when absent. */
  readonly category?: RouteFailureCategory
  /** Dominant credential-pool category when the failure came from a pool. */
  readonly poolCategory?: import('./types.ts').LlmPoolFailureCategory
  /** Stable provider-neutral failure code; defaults to the category name. */
  readonly code?: string
  /** Provider HTTP status when known. */
  readonly status?: number
  /** Human-readable failure detail. */
  readonly message?: string
  /** Absolute epoch milliseconds when the cooldown ends (provider reset). */
  readonly resetAt?: number
  /** Provider-requested relative reset hint in milliseconds. */
  readonly providerRetryAfterMs?: number
  /** Model-group id the attempt ran under, when carried. */
  readonly chain?: string
}

/** Record of one chain link that failed before commit. */
export interface LlmChainAttemptFailedEventData extends LlmAttemptFailedFacts {
  /** Model-group id the attempt ran under. */
  readonly chain: string
  /** 1-based position of the failed link in the group. */
  readonly link: number
  /** Link the chain escalates to after this record. */
  readonly next: { readonly provider: string; readonly model: string }
}

/**
 * Record of one credential-pool identity rotation caused by a failure before
 * commit. Identity ids are durable routing facts; the credential value never
 * enters the record. At most one record is appended per rotation, bounded by
 * the pool's own attempt cap.
 */
export interface LlmPoolAttemptFailedEventData extends LlmAttemptFailedFacts {
  /** Pool identity id whose attempt failed. */
  readonly identity: string
  /** Identity the pool rotates to after this record. */
  readonly next: { readonly identity: string }
}

/** Payload of one {@link LLM_ATTEMPT_FAILED_EVENT} record. */
export type LlmAttemptFailedEventData = LlmChainAttemptFailedEventData | LlmPoolAttemptFailedEventData

/** One resolved provider/model route. */
interface ModelRoute {
  readonly provider: string
  readonly model: string
}

/**
 * The route one caller-visible attempt runs on: the single source for
 * provenance and failure facts. A chain link and a whole request differ only
 * in extra fields, so both resolve through this one projection.
 */
function linkRoute(source: { readonly provider: string; readonly model: string }): ModelRoute {
  return { provider: source.provider, model: source.model }
}

/**
 * Fill one failure's route facts from the seam's own resolution so a caller
 * can act on a failure that names its route. An adapter that already named its
 * route keeps it; only missing fields are added.
 */
function withRoute(failure: LlmFailure, route: ModelRoute): LlmFailure {
  if (failure.provider !== undefined && failure.model !== undefined) return failure
  return Object.freeze({
    ...failure,
    ...failure.provider === undefined ? { provider: route.provider } : {},
    ...failure.model === undefined ? { model: route.model } : {},
  })
}

/**
 * Structural face of the session store: this package cannot import the
 * session package, which already depends on it. Only the one lookup and
 * append an attempt record needs are named. Adapters whose own pre-commit
 * retries leave an attempt behind outside the seam's chain loop (a credential
 * pool rotating identities) receive this face and write through
 * {@link appendAttemptFailedRecord}.
 */
export interface AttemptRecordSink {
  get(id: string): {
    append(type: string, data: unknown, opts?: { ignorable?: true }): unknown
  } | undefined
}

/**
 * Append one {@link LLM_ATTEMPT_FAILED_EVENT} record best-effort. A deployment
 * without a session store, a request without a session identity, or a refused
 * append never changes the request's outcome.
 * @param sessions - session-store structural face, when the composition mounts one.
 * @param sessionId - session to append the record to.
 * @param record - failed attempt and the attempt it makes way for.
 */
export function appendAttemptFailedRecord(
  sessions: AttemptRecordSink | undefined,
  sessionId: string,
  record: LlmAttemptFailedEventData,
): void {
  try {
    sessions?.get(sessionId)?.append(LLM_ATTEMPT_FAILED_EVENT, record, { ignorable: true })
  } catch (_unwritableAttemptRecord) {
    // Best-effort diagnostics never break a request.
  }
}

/** Chain ids already warned about, so fail-open writes one stderr line per id. */
const warnedChainIds = new Set<string>()

/** One fail-open diagnostic naming why a carried chain fell back to its own route. */
function warnChainFailOpen(chainId: string, reason: string): void {
  if (warnedChainIds.has(chainId)) return
  warnedChainIds.add(chainId)
  process.stderr.write(`[model-chain] ${chainId}: ${reason}; using the request's own model\n`)
}

/** Detach one externally declared link, or `undefined` when the entry is unusable. */
function normalizeChainLink(candidate: unknown): ModelChainLink | undefined {
  if (typeof candidate !== 'object' || candidate === null) return undefined
  const entry = candidate as Partial<ModelChainLink>
  if (typeof entry.provider !== 'string' || entry.provider.length === 0) return undefined
  if (typeof entry.model !== 'string' || entry.model.length === 0) return undefined
  if (entry.effort !== undefined && typeof entry.effort !== 'string') return undefined
  return Object.freeze({
    provider: entry.provider,
    model: entry.model,
    ...entry.effort === undefined ? {} : { effort: entry.effort },
  })
}

/** One escalation audit line: the dead link, why it moved, and where it moved to. */
function writeChainEscalation(
  chainId: string,
  from: number,
  fromLink: ModelChainLink,
  to: number,
  toLink: ModelChainLink,
  failure: LlmFailure,
): void {
  process.stderr.write(
    `[model-chain] ${chainId}: link ${from} ${fromLink.provider}/${fromLink.model}`
    + ` → RETRYABLE (${failure.code}) → link ${to} ${toLink.provider}/${toLink.model}\n`,
  )
}

/** Terminal failure chunk after the chain's links are exhausted. */
/**
 * Derive a relative reset hint from a structured pool summary when the
 * provider facts did not already carry one. Only quota/rate-limit pool
 * failures describe a reset window worth parking on; long auth/key cooldowns
 * must not become a park target.
 */
function retryAfterHintOf(failure: LlmFailure): { delayMs: number; source: string } | undefined {
  if (failure.providerRetryAfterMs !== undefined
    && Number.isFinite(failure.providerRetryAfterMs) && failure.providerRetryAfterMs > 0) {
    return {
      delayMs: failure.providerRetryAfterMs,
      source: failure.providerRetryAfterSource ?? 'provider-reset',
    }
  }
  const pool = failure.pool
  if (pool === undefined || pool.resetAt === undefined) return undefined
  if (pool.category !== 'quota' && pool.category !== 'rate_limit') return undefined
  // A billing-period allowance cooldown is a local default, not a provider
  // reset instant: it must not become a park target or a claimed reset time.
  if (isPlanPeriodQuotaFailure(failure)) return undefined
  const delayMs = pool.resetAt - Date.now()
  if (!Number.isFinite(delayMs) || delayMs <= 0) return undefined
  return { delayMs, source: `pool:${pool.category}` }
}

/**
 * Whether one failure is a billing-period plan allowance exhaustion: the
 * shared wording matched on a quota failure (a direct quota code or a pooled
 * exhaustion whose dominant category is quota).
 * @param failure - classified attempt failure.
 * @returns true when the allowance resets only at the next billing boundary.
 */
function isPlanPeriodQuotaFailure(failure: LlmFailure): boolean {
  if (!isPlanPeriodQuotaExceededError(failure.message)) return false
  return failure.code === QUOTA_EXCEEDED_CODE
    || failure.code === ACCOUNT_QUOTA_EXCEEDED_CODE
    || failure.pool?.category === 'quota'
}

/** Spread-ready retry hint fields for an attempt record or chain failure. */
function retryAfterFields(failure: LlmFailure): { providerRetryAfterMs?: number; providerRetryAfterSource?: string } {
  const hint = retryAfterHintOf(failure)
  return hint === undefined ? {} : { providerRetryAfterMs: hint.delayMs, providerRetryAfterSource: hint.source }
}

function chainFailureChunk(
  chainId: string,
  attempted: readonly { link: ModelChainLink; failure: LlmFailure }[],
  budgetElapsed = false,
): StreamChunk {
  const last = attempted[attempted.length - 1]
  if (last === undefined) {
    return {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          message: `model chain "${chainId}": the failover budget elapsed before any link produced a result`,
          code: MODEL_CHAIN_EXHAUSTED_CODE,
        },
      },
    }
  }
  // One attempted link that failed on its own is today's single-model call:
  // keep its exact failure so consumers route on the same code and facts they
  // already handle. A budget-exhausted stop is a chain outcome even then.
  if (attempted.length === 1 && !budgetElapsed) {
    return { type: 'finish', reason: { kind: 'error', failure: last.failure } }
  }
  // Every member rejected the request: the request is at fault, so the first
  // rejection keeps its own code for consumers that shrink or repair it.
  const first = attempted[0]
  if (first !== undefined && attempted.every(entry => entry.failure.code === 'INVALID_REQUEST')) {
    return { type: 'finish', reason: { kind: 'error', failure: first.failure } }
  }
  // The same holds when the input is too large for every member: compaction
  // only runs when it sees this code, and only has to fit the largest member.
  if (attempted.every(entry => entry.failure.code === CONTEXT_WINDOW_EXCEEDED_CODE)) {
    const limitOf = (entry: { failure: LlmFailure }): number => contextLimitFacts(entry.failure.message)?.limitTokens ?? 0
    const largest = attempted.reduce((best, entry) => limitOf(entry) > limitOf(best) ? entry : best)
    return { type: 'finish', reason: { kind: 'error', failure: largest.failure } }
  }
  // Every recoverable member answered a rate limit without reset information
  // (or a proxy cooldown after one): the request itself is refused, so stop
  // with the honest explanation instead of a chain-exhausted wait.
  const rateLimitRefusals = attempted.filter(entry =>
    entry.failure.code === RATE_LIMIT_REFUSED_CODE || isRateLimitWithoutReset(entry.failure))
  const recoverable = attempted.filter(entry =>
    !isUnrecoverableRouteFailure(entry.failure)
    && entry.failure.code !== RATE_LIMIT_REFUSED_CODE
    && !isRateLimitWithoutReset(entry.failure))
  if (rateLimitRefusals.length > 0 && recoverable.length === 0) {
    const route = rateLimitRefusals[0]?.link ?? last.link
    const detail = rateLimitRefusals
      .map(entry => `${entry.link.provider}/${entry.link.model}: ${entry.failure.message}`)
      .join('; ')
    return {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: withRoute({
          message: rateLimitRefusedMessage(route.provider, route.model, detail),
          code: RATE_LIMIT_REFUSED_CODE,
          ...last.failure.status === undefined ? {} : { status: last.failure.status },
          ...last.failure.requestId === undefined ? {} : { requestId: last.failure.requestId },
        }, linkRoute(route)),
      },
    }
  }
  const named = attempted
    .map((entry, position) =>
      `link ${position + 1} ${entry.link.provider}/${entry.link.model} (${entry.failure.code}: ${entry.failure.message})`)
    .join('; ')
  const linkCount = `${attempted.length} link${attempted.length === 1 ? '' : 's'}`
  const budgetNote = budgetElapsed ? '; the failover budget elapsed' : ''
  // A member that can never recover must not hide the reset of one that can.
  const facts = attempted.findLast(entry =>
    !isUnrecoverableRouteFailure(entry.failure)
    && entry.failure.code !== RATE_LIMIT_REFUSED_CODE
    && !isRateLimitWithoutReset(entry.failure)) ?? last
  const resetHint = retryAfterHintOf(facts.failure)
  return {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: withRoute({
        message: `model chain "${chainId}" failed after ${linkCount}${budgetNote}: ${named}`,
        code: MODEL_CHAIN_EXHAUSTED_CODE,
        ...facts.failure.status === undefined ? {} : { status: facts.failure.status },
        ...resetHint === undefined
          ? {}
          : { providerRetryAfterMs: resetHint.delayMs, providerRetryAfterSource: resetHint.source },
        ...facts.failure.requestId === undefined ? {} : { requestId: facts.failure.requestId },
      }, linkRoute(facts.link)),
    },
  }
}

/** Whether a widened value is a capacity source this build understands. */
function isCapacitySource(value: string): value is LlmModelCapacitySource {
  return value === 'configured' || value === 'discovered' || value === 'installed' || value === 'default'
}

/** One ordered attempt candidate and its 1-based position in the request's link order. */
interface ChainAttempt {
  readonly link: ModelChainLink
  readonly position: number
}

/**
 * Fixed-density request-size estimate used only to prefilter group members
 * against a known context window. Mirrors the token meter's public heuristic
 * (four characters per token) without importing the meter, which depends on
 * this package. Unknown-shaped content is priced by its JSON length, so the
 * estimate errs high rather than low.
 */
function estimateRequestTokens(options: GenerateOptions): number {
  let characters = options.system?.length ?? 0
  for (const message of options.messages) {
    for (const block of message.content) {
      characters += block.type === 'text' ? block.text.length : JSON.stringify(block).length
    }
    characters += 16
  }
  if (options.tools !== undefined) characters += JSON.stringify(options.tools).length
  return Math.ceil(characters / 4)
}

/** Completion-size retries per request; a router may land the first one on a smaller upstream. */
const MAX_COMPLETION_REFITS = 2

/** Smallest completion size chosen from a remembered limit, before the provider refused this request. */
const MIN_PREFITTED_COMPLETION = 32_768

/**
 * Whether one non-usage chunk carries an answer a consumer can retain: text
 * (a non-empty delta or closed block) or a tool call. Reasoning alone is not
 * an answer, so an EMPTY_RESPONSE remains distinguishable from a real turn.
 */
function isAnswerContent(chunk: StreamChunk): boolean {
  switch (chunk.type) {
    case 'text-delta': return chunk.text.length > 0
    case 'tool-call-delta': return true
    case 'block-end':
      // A committed image or file block answers too: an image-only assistant
      // turn is real content, never an empty response.
      return chunk.block.type === 'tool-call'
        || chunk.block.type === 'image'
        || chunk.block.type === 'file'
        || (chunk.block.type === 'text' && chunk.block.text.length > 0)
    default: return false
  }
}

/**
 * Sum one link's reported usage into the chain's single cumulative report.
 *
 * Token counts are disjoint, so input, output, and cache fields add across
 * links. An optional counter survives only when every contributing report
 * carries it: an aggregate cannot recover a missing per-link component, and
 * omitting it is honest where inventing zero would hide usage. Per-link costs
 * therefore remain a provider bill's facts, not derivable from this aggregate.
 * @param total - cumulative usage so far, or undefined before the first report.
 * @param next - usage reported by one link, when it reported any.
 * @returns the cumulative usage, or undefined when neither side has a report.
 */
function addReportedUsage(total: TokenUsage | undefined, next: TokenUsage | undefined): TokenUsage | undefined {
  if (next === undefined) return total
  if (total === undefined) return next
  const sum = (a: number | undefined, b: number | undefined): number | undefined =>
    a === undefined || b === undefined ? undefined : a + b
  const totalTokens = sum(total.totalTokens, next.totalTokens)
  const cacheReadTokens = sum(total.cacheReadTokens, next.cacheReadTokens)
  const cacheWriteTokens = sum(total.cacheWriteTokens, next.cacheWriteTokens)
  const reasoningTokens = sum(total.reasoningTokens, next.reasoningTokens)
  return {
    inputTokens: total.inputTokens + next.inputTokens,
    outputTokens: total.outputTokens + next.outputTokens,
    ...totalTokens === undefined ? {} : { totalTokens },
    ...cacheReadTokens === undefined ? {} : { cacheReadTokens },
    ...cacheWriteTokens === undefined ? {} : { cacheWriteTokens },
    ...reasoningTokens === undefined ? {} : { reasoningTokens },
  }
}

/** Route key used by the shared step recovery record. */
function linkRouteKey(link: { readonly provider: string; readonly model: string }): string {
  return `${link.provider}/${link.model}`
}

/**
 * Initialize or reuse the step-scoped recovery record. Direct callers get one
 * record for their call; the agent loop shares one across every retry layer of
 * a step. The absolute active-call deadline is set once, so a reissued step
 * never receives a fresh search budget.
 */
function ensureChainRecovery(
  options: GenerateOptions,
  attemptBudgetMs: number,
  retryBudgetMs: number,
): ChainRecoveryState {
  const recovery: ChainRecoveryState = options.chainRecovery ?? {
    attempted: new Set<string>(),
    permanent: new Set<string>(),
    noResetRateLimit: new Set<string>(),
  }
  if (recovery.deadlineAt === undefined) {
    recovery.deadlineAt = attemptBudgetMs > 0 && Number.isFinite(attemptBudgetMs)
      ? performance.now() + attemptBudgetMs
      : Number.POSITIVE_INFINITY
  }
  if (recovery.retryDeadlineAt === undefined) {
    recovery.retryDeadlineAt = retryBudgetMs > 0 && Number.isFinite(retryBudgetMs)
      ? performance.now() + retryBudgetMs
      : Number.POSITIVE_INFINITY
  }
  return recovery
}

/** Smallest remaining search budget worth starting a member with; timers can fire a fraction early. */
const MIN_SEARCH_BUDGET_MS = 1

/** Whether the absolute search deadline has elapsed. An absent or infinite deadline never does. */
function searchBudgetElapsed(deadlineAt: number | undefined): boolean {
  return deadlineAt !== undefined && Number.isFinite(deadlineAt)
    && deadlineAt - performance.now() < MIN_SEARCH_BUDGET_MS
}

/**
 * Clamp one link's pre-commit silence budget to the absolute active-call
 * deadline. The total budget bounds searching for a working member, never an
 * actively answering (committed) stream; a non-positive result means no
 * silence limit applies. Callers check {@link searchBudgetElapsed} first.
 */
function clampPrecommitBudget(budgetMs: number, deadlineAt: number | undefined): number {
  if (deadlineAt === undefined || !Number.isFinite(deadlineAt)) return budgetMs
  const remaining = deadlineAt - performance.now()
  if (!(budgetMs > 0)) return remaining
  return Math.min(budgetMs, remaining)
}

/** Result of racing caller-owned validation against abort and a deadline. */
type ValidationRaceOutcome =
  | { readonly kind: 'ok'; readonly validation: LlmCallValidationResult }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'error'; readonly error: unknown }

/** Race one async/sync validator against caller abort and an optional deadline. */
function raceValidation(
  run: () => LlmCallValidationResult | Promise<LlmCallValidationResult>,
  signal: AbortSignal | undefined,
  deadlineAt: number | undefined,
): Promise<ValidationRaceOutcome> {
  return new Promise<ValidationRaceOutcome>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (outcome: ValidationRaceOutcome): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(outcome)
    }
    const onAbort = (): void => { finish({ kind: 'aborted' }) }
    if (signal?.aborted === true) {
      finish({ kind: 'aborted' })
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (deadlineAt !== undefined) {
      const remaining = deadlineAt - performance.now()
      if (remaining <= 0) {
        finish({ kind: 'timeout' })
        return
      }
      timer = setTimeout(() => { finish({ kind: 'timeout' }) }, Math.min(remaining, 2_147_483_647))
    }
    let result: LlmCallValidationResult | Promise<LlmCallValidationResult>
    try {
      result = run()
    } catch (error: unknown) {
      finish({ kind: 'error', error })
      return
    }
    void Promise.resolve(result).then(
      validation => finish({ kind: 'ok', validation }),
      (error: unknown) => finish({ kind: 'error', error }),
    )
  })
}

/** One link's terminal outcome inside the chain loop. */
type ChainLinkOutcome =
  /** The link is terminal; its finish has not reached the consumer yet. */
  | {
    readonly kind: 'answered'
    readonly finish: Extract<StreamChunk, { type: 'finish' }>
    readonly usage?: TokenUsage
  }
  /** Nothing reached the consumer; the chain may move on or report the failure. */
  | {
    readonly kind: 'failed'
    readonly failure: LlmFailure
    readonly retryable: boolean
    readonly usage?: TokenUsage
  }

/** Return value used only to close a link whose consumer stopped early. */
const CHAIN_LINK_CLOSED: ChainLinkOutcome = Object.freeze({
  kind: 'failed',
  failure: Object.freeze({ message: 'chain link closed by the consumer', code: 'ABORTED' }),
  retryable: false,
})

/** One model call whose config and adapter registration were resolved together. */
export interface PreparedLlmCall {
  /** Detached, deep-frozen config with any adapter-owned default materialized. */
  readonly config: LlmCallConfig
  /** Immutable retry policy captured with the adapter registration. */
  readonly retryPolicy: ResolvedRetryPolicy
  /** Detached context metadata resolved with the registration-bound call. */
  readonly context?: LlmModelContext
  /** Exact model modalities captured with the adapter dispatch generation. */
  readonly inputModalities?: readonly ModelModality[]
  /** Disclosure-only advertised input types captured with the adapter dispatch generation. */
  readonly advertisedInputModalities?: readonly ModelModality[]
  /** Exact output-token capability captured with the adapter dispatch generation. */
  readonly maxOutputTokens?: number
  /** Whether the exact route accepts tool declarations, when a source stated it. */
  readonly tools?: boolean
  /** Advertised effort identifiers outside the selectable ladder, captured for diagnostics. */
  readonly unsupportedReasoningEfforts?: readonly string[]
  /** Exact model system prompt update mode captured with the adapter dispatch generation. */
  readonly systemPromptUpdate?: SystemPromptUpdate
  /** Exact model tool update mode captured with the adapter dispatch generation. */
  readonly toolUpdate?: ToolUpdate
  /** Native-file policy copied from the adapter generation that will dispatch this call. */
  readonly nativeFileInputs?: LlmNativeFileInputs
  /** Config fields materialized by the captured adapter rather than proposed by the caller. */
  readonly adapterDefaults: LlmCallConfigAdapterDefaults
  /**
   * Dispatch this call once through the registration captured during
   * preparation. The request's call-config fields must match {@link config};
   * reuse or mismatch fails with `INVALID_PREPARED_CALL`.
   * @param options - fully assembled request carrying the prepared config.
   * @returns the chunk stream, including the `llm/stream` waterfall.
   */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

/** One adapter-owned model-resolution generation bound to its eventual stream call. */
export interface PreparedAdapterCall {
  /** Exact model metadata from the same adapter generation as {@link stream}. */
  readonly model: LlmResolvedModelInfo
  /** Dispatch through that generation without re-reading dynamic connection facts. */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

/**
 * Provider-wire adapter for the harness message and stream vocabulary. Register implementations
 * with `ctx.llm.registerAdapter(providers, adapter)`. Every provider HTTP request must include
 * `attributionHeaders()`; prove the headers are added in the wire request or library header hook. The direct-fetch
 * DeepSeek and library-backed pi-ai adapters meet this contract through different internals.
 */
export abstract class LlmAdapter {
  /**
   * Describe one provider route owned by this adapter.
   * @param provider - a route passed to `registerAdapter()` for this instance.
   * @returns detached display metadata whose id must equal `provider`.
   */
  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: provider }
  }

  /**
   * Return the provider-owned retry policy captured with this route.
   * @param _provider - a route passed to `registerAdapter()` for this instance.
   * @returns a resolved policy, or `undefined` to use the normal defaults.
   */
  providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    return undefined
  }

  /**
   * Resolve provider-side request-image pricing for one exact model route.
   * The default declares none, so consumers fall back to their own neutral
   * estimate. Implementations must answer synchronously without I/O; the
   * token meter resolves this per measurement.
   * @param _provider - a route passed to `registerAdapter()` for this instance.
   * @param _model - exact model id passed to {@link GenerateOptions.model}.
   * @returns route-owned image pricing, or `undefined` when the route declares none.
   */
  imageRequestPricing(_provider: string, _model: string): LlmImageRequestPricing | undefined {
    return undefined
  }

  /**
   * Resolve the maximum image dimensions and byte budgets this adapter uses for the model.
   * The default preserves normalized images; adapters that resize must override it.
   * @param _provider - registered provider route.
   * @param _model - exact model id.
   * @param image - normalized image whose request projection is being resolved.
   * @returns the target used by request serialization; encoded images can be smaller to satisfy the hard byte limit.
   */
  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
  }

  /**
   * Resolve this route's explicit native-file policy synchronously. The default
   * declares none, so request assembly keeps every file as handle text.
   * Implementations must not perform I/O; the token meter resolves this per
   * measurement.
   * @param _provider - a route passed to `registerAdapter()` for this instance.
   * @param _model - exact model id passed to {@link GenerateOptions.model}.
   * @returns the route's descriptor, or `undefined` when media is not enabled.
   */
  nativeFileInputs(_provider: string, _model: string): LlmNativeFileInputs | undefined {
    return undefined
  }

  /**
   * Synchronous native-file request pricing for one exact route. The descriptor
   * carries the explicit token reserve; routes that override only
   * {@link nativeFileInputs} inherit this alias unchanged.
   * @param provider - a route passed to `registerAdapter()` for this instance.
   * @param model - exact model id passed to {@link GenerateOptions.model}.
   * @returns the route's descriptor, or `undefined` when media is not enabled.
   */
  nativeFileRequestPricing(provider: string, model: string): LlmNativeFileInputs | undefined {
    return this.nativeFileInputs(provider, model)
  }

  /**
   * List models this adapter can currently advertise for one owned provider.
   * Core routing accepts unlisted model ids; catalog-driven entry points such
   * as the GUI may require membership. Adapters used there must advertise
   * their available models; the base empty catalog offers no GUI selection.
   * @param _provider - one provider route owned by this adapter.
   * @returns discoverable models in adapter-preferred order.
   */
  listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([])
  }

  /**
   * Resolve all metadata available for one exact model. This query is
   * independent of the advisory catalog and does not validate request routing.
   * @param provider - one provider route owned by this adapter.
   * @param model - exact model id passed to {@link GenerateOptions.model}.
   * @param _signal - cancellation for this exact-model lookup; asynchronous
   *   implementations must settle promptly after it aborts.
   * @returns provider/model identity plus any context, call-default, and reasoning metadata.
   */
  resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  /**
   * Bind exact model metadata and the eventual request dispatch to one adapter generation.
   * Dynamic adapters override this so settings changes between preparation and
   * dispatch cannot combine one generation's capabilities with another's endpoint.
   * @param provider - registered provider route.
   * @param model - exact model id.
   * @param signal - cancellation for model resolution.
   * @returns model metadata and a one-generation stream entry point.
   */
  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: options => this.stream(options),
    }
  }

  /**
   * Stream one model call as raw chunks. The only required method.
   * @param options - the fully-assembled request; implementations must honor `options.signal`.
   * @returns the chunk stream, obeying the adapter contract documented on `StreamChunk`.
   */
  abstract stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

/**
 * What {@link LlmRuntime.registerAdapter} returns: the disposer, plus an
 * atomic route replacement for the same adapter instance.
 */
export interface AdapterRegistrationHandle {
  /** Release every route this registration currently holds. */
  (): void
  /**
   * Replace this registration's routes with `providers`, keeping the same
   * adapter instance. The candidate set is validated in full first — a
   * conflict with another adapter, an invalid name, or bad provider metadata
   * throws and leaves the current routes untouched — and the swap itself is
   * one synchronous section, so no request can observe a gap. An empty array
   * is legal here (a settings section that emptied holds zero routes while
   * staying registered), unlike an empty initial registration.
   *
   * Throws `LlmError` with code `REGISTRATION_DISPOSED` once the registration
   * has been released: its routes are gone and its disposer has already run,
   * so anything registered afterwards would have no owner left to release it.
   * @param providers - the complete next route set for this registration.
   */
  replace(providers: string[]): void
}

/**
 * A live configurable-provider registration, disposable and atomically
 * replaceable — the directory counterpart of {@link AdapterRegistrationHandle}.
 */
export interface DirectoryRegistrationHandle {
  /** Withdraw every entry this registration currently holds. */
  (): void
  /**
   * Replace this registration's entries with `entries`. The candidate set is
   * validated in full first — an entry another registration already declares,
   * a duplicate within the set, or invalid metadata throws and leaves the
   * current entries untouched — and the swap is one synchronous section, so no
   * reader observes a gap. An empty array is legal here, unlike an empty
   * initial registration.
   *
   * Throws `LlmError` with code `REGISTRATION_DISPOSED` once the registration
   * has been disposed.
   */
  replace(entries: readonly LlmConfigurableProvider[]): void
}

/**
 * Project tool-call history into plain text for a route that declared no tool
 * support. No tool schemas are sent, so assistant `tool-call` blocks become
 * text and every tool-role result becomes a user message carrying the call id,
 * name, arguments, and result text in order; the provider never receives an
 * undeclared tool-call grammar.
 * @param messages - request history after content projection.
 * @returns the original list when it carries no tool history, otherwise copies.
 */
function projectToolHistoryForUnsupportedRoute(
  messages: readonly RequestMessage[],
): readonly RequestMessage[] {
  return messages.map((message): RequestMessage => {
    if (message.role === 'tool') {
      const result = message.content
        .map(block => block.type === 'text' ? block.text : `[${block.type}]`)
        .join('\n')
      return {
        role: 'user',
        content: [{
          type: 'text',
          text: `Tool result for ${message.toolCallId}${message.isError === true ? ' (error)' : ''}:\n${result}`,
        }],
      }
    }
    if (message.role !== 'assistant' || !message.content.some(block => block.type === 'tool-call')) {
      return message
    }
    return {
      ...message,
      content: message.content.map(block => block.type === 'tool-call'
        ? { type: 'text' as const, text: `Tool call ${block.name} (${block.id}): ${block.arguments}` }
        : block),
    }
  })
}

/**
 * The abstract `llm` service: an adapter registry plus a streaming model-call
 * API, interceptable via the `llm/stream` waterfall.
 */

export class LlmRuntime extends TypertRemoteService {
  static Config: Schema<Config> = Config

  private adapters = new Map<string, AdapterRegistration>()
  private directory = new Map<string, LlmConfigurableProvider>()
  private discoveries = new Map<
    string,
    (request: LlmModelDiscoveryRequest, signal?: AbortSignal) => Promise<readonly LlmDiscoveredModel[]>
  >()
  private poolOperations = new Map<string, LlmPoolOperations>()
  /** Process-local demotion state; never persisted, never a settings write. */
  private readonly health: RouteHealthLedger
  /** Smaller context limits that routes stated while refusing a request, by route key. */
  private readonly statedContextLimits = new Map<string, number>()
  /** Serialized health view last announced, so an unchanged ledger emits nothing. */
  private routeHealthAnnounced: string | undefined
  /** Total wait budget for retrying a transiently exhausted chain. */
  private readonly chainRetryBudgetMs: number
  /** Total wall-clock attempt budget across every pass of one chain request. */
  private readonly chainAttemptBudgetMs: number
  /** First local backoff between chain passes. */
  private readonly chainRetryInitialDelayMs: number
  /** Ceiling for one local backoff between chain passes. */
  private readonly chainRetryMaxDelayMs: number
  /** Longest wait for a declared selector group whose catalogue is still loading. */
  private readonly chainReadinessTimeoutMs: number
  /** Default per-attempt first-byte deadline for chain links. */
  private readonly firstByteTimeoutMs: number
  /** Default per-attempt idle (inter-chunk) deadline after commit. */
  private readonly idleTimeoutMs: number
  /** Default full passes across a group's members before surfacing an error. */
  private readonly chainRounds: number

  constructor(ctx: Context, config: Partial<Config> = {}) {
    super(ctx, 'llm')
    this.health = new RouteHealthLedger(resolveRouteHealthPolicy(config))
    this.chainRetryBudgetMs = config.chainRetryBudgetMs ?? 2 * 60_000
    this.chainAttemptBudgetMs = config.chainAttemptBudgetMs ?? DEFAULT_CHAIN_ATTEMPT_BUDGET_MS
    this.chainRetryInitialDelayMs = config.chainRetryInitialDelayMs ?? 2_000
    this.chainRetryMaxDelayMs = config.chainRetryMaxDelayMs ?? 30_000
    this.chainReadinessTimeoutMs = config.chainReadinessTimeoutMs ?? 10_000
    this.firstByteTimeoutMs = config.firstByteTimeoutMs ?? DEFAULT_FIRST_BYTE_TIMEOUT_MS
    this.idleTimeoutMs = config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.chainRounds = Math.max(1, Math.floor(config.chainRounds ?? DEFAULT_CHAIN_ROUNDS))
  }

  /**
   * The in-memory route-health view: every `provider/model` whose latest
   * failures still hold a cooldown, sorted by route. It is the status surface
   * a host artifact projects (the model-chains plugin publishes it as
   * `llm/route-health`); reading it performs no settings write.
   * @returns the frozen cooling entries, empty when every route is healthy.
   */
  routeHealth(): readonly RouteHealthEntry[] {
    return this.health.snapshot()
  }

  /** Announce a ledger change to status observers, once per distinct view. */
  private publishRouteHealth(): void {
    const serialized = JSON.stringify(this.health.snapshot())
    if (serialized === this.routeHealthAnnounced) return
    this.routeHealthAnnounced = serialized
    try {
      this.ctx.emit('llm/route-health-updated')
    } catch (error: unknown) {
      // A status listener must never change a request's outcome.
      this.ctx.logger.warn('llm: an llm/route-health-updated listener failed')
      this.ctx.logger.warn(error)
    }
  }

  /** Notify topology observers without letting one broken listener veto the commit. */
  private emitAdaptersUpdated(): void {
    // Cordis emit uses Array.map: one synchronous throw starves later
    // listeners. Registry notifications are non-vetoing, so contain each
    // callback independently.
    for (const listener of this.ctx.events.dispatch('emit', ['llm/adapters-updated']) as Array<() => unknown>) {
      try {
        const returned = listener()
        if (returned != null && typeof (returned as PromiseLike<unknown>).then === 'function') {
          // An emit listener may still be an async function; its rejection
          // is contained here instead of becoming an unhandled rejection.
          void Promise.resolve(returned as PromiseLike<unknown>).then(undefined, (error: unknown) => {
            this.warnAdaptersListenerFailure(error)
          })
        }
      } catch (error) {
        this.warnAdaptersListenerFailure(error)
      }
    }
  }

  /** Contained-listener diagnostic shared by the sync and async failure paths. */
  private warnAdaptersListenerFailure(error: unknown): void {
    this.ctx.logger.warn('llm: an llm/adapters-updated listener failed')
    this.ctx.logger.warn(error)
  }

  /**
   * Register an adapter for the given provider routes. Throws `LlmError` with code
   * `DUPLICATE_ADAPTER` if any provider already has an adapter (all-or-nothing).
   * Disposed with the fiber.
   * @param providers - every provider route this adapter should serve.
   * @param adapter - the adapter that streams calls for those providers.
   * @returns the disposer, carrying {@link AdapterRegistrationHandle.replace}.
   */
  registerAdapter(providers: string[], adapter: LlmAdapter): AdapterRegistrationHandle {
    // The routes this registration currently holds; `replace` rewrites it, and
    // the disposer releases whatever it holds at disposal time.
    const owned = new Set<string>()
    // The disposer has run: `owned` being empty cannot say so on its own,
    // because `replace([])` legally leaves a live registration holding none.
    let released = false
    const dispose = this.ctx.effect(function* (this: LlmRuntime) {
      if (providers.length === 0) throw new LlmError('an adapter must register at least one provider', 'INVALID_ADAPTER')
      this.commitRoutes(owned, this.prepareRoutes(providers, adapter, owned))
      yield () => {
        released = true
        for (const provider of owned) this.adapters.delete(provider)
        owned.clear()
        this.emitAdaptersUpdated()
      }
    }.bind(this), 'llm.registerAdapter()')
    // ctx.effect's disposer returns Promise<void>; our disposer API is
    // synchronous fire-and-forget — discard the (always-resolved) promise.
    const handle = (() => void dispose()) as AdapterRegistrationHandle
    handle.replace = (next: string[]): void => {
      // Registering here would leak: the effect's disposer already ran, so
      // nothing remains to release whatever this call would put in the map.
      if (released) {
        throw new LlmError('a disposed adapter registration cannot replace its routes', 'REGISTRATION_DISPOSED')
      }
      this.commitRoutes(owned, this.prepareRoutes(next, adapter, owned))
    }
    return handle
  }

  /**
   * Validate one candidate route set for `adapter`, treating routes this
   * registration already holds as available. Nothing is mutated: a rejected
   * candidate leaves the registry exactly as it was.
   */
  private prepareRoutes(providers: string[], adapter: LlmAdapter, owned: ReadonlySet<string>): AdapterRegistration[] {
    const unique = new Set<string>()
    const registrations: AdapterRegistration[] = []
    for (const provider of providers) {
      if (provider.length === 0) throw new LlmError('adapter provider names must be non-empty', 'INVALID_ADAPTER')
      if (unique.has(provider) || (this.adapters.has(provider) && !owned.has(provider))) {
        throw new LlmError(`an adapter for provider "${provider}" is already registered`, 'DUPLICATE_ADAPTER')
      }
      const info = adapter.providerInfo(provider)
      if (typeof info.id !== 'string' || info.id !== provider || typeof info.name !== 'string' || info.name.length === 0) {
        throw new LlmError(`adapter metadata for provider "${provider}" must preserve its id and have a non-empty name`, 'INVALID_ADAPTER')
      }
      unique.add(provider)
      const retryPolicy = adapter.providerRetryPolicy(provider)
        ?? resolveRetryPolicy(undefined, `llm: provider "${provider}" retryPolicy`)
      registrations.push({
        adapter,
        provider: { id: info.id, name: info.name },
        retryPolicy,
      })
    }
    return registrations
  }

  /**
   * Swap this registration's routes for the prepared ones in one synchronous
   * section, so no observer can see the registry between the release and the
   * re-registration. The route set's one mutation point is also where
   * `llm/adapters-updated` is published, so a `replace` announces itself
   * exactly like a first registration.
   */
  private commitRoutes(owned: Set<string>, registrations: readonly AdapterRegistration[]): void {
    for (const provider of owned) this.adapters.delete(provider)
    owned.clear()
    for (const registration of registrations) {
      this.adapters.set(registration.provider.id, registration)
      owned.add(registration.provider.id)
    }
    this.emitAdaptersUpdated()
  }

  /**
   * Describe provider routes with a registered adapter.
   * @returns detached provider metadata in registration order.
   */
  @Remote
  listProviders(): LlmProviderInfo[] {
    return [...this.adapters.values()].map(({ provider }) => ({ ...provider }))
  }

  /**
   * Declare provider routes an adapter plugin can activate through
   * configuration. Registration is all-or-nothing: an empty list, invalid
   * entry, or a provider already declared by any registration throws
   * `LlmError` without registering the rest. Disposed with the fiber.
   * @param entries - every configurable provider this plugin owns.
   * @returns a handle that withdraws all of them, and can atomically replace them.
   */
  registerConfigurableProviders(entries: readonly LlmConfigurableProvider[]): DirectoryRegistrationHandle {
    let held: LlmConfigurableProvider[] = []
    let disposed = false
    /**
     * Validate a candidate set in full against everything this registration
     * does not already hold, then publish it. Nothing is written until the
     * whole set passes, so a refused candidate leaves the current entries in
     * place — the property that makes `replace` a swap rather than a
     * delete-then-add that can strand the directory empty.
     */
    const commit = (candidates: readonly LlmConfigurableProvider[]): void => {
      const detached: LlmConfigurableProvider[] = []
      const own = new Set(held.map(entry => entry.provider))
      for (const entry of candidates) {
        if (entry.provider.length === 0 || entry.displayName.length === 0 || entry.settingsNs.length === 0) {
          throw new LlmError('configurable providers need a non-empty provider, displayName, and settingsNs', 'INVALID_DIRECTORY')
        }
        if (entry.settingsPath.some(segment => segment.length === 0)) {
          throw new LlmError(`configurable provider "${entry.provider}" has an empty settingsPath segment`, 'INVALID_DIRECTORY')
        }
        if ((this.directory.has(entry.provider) && !own.has(entry.provider))
          || detached.some(seen => seen.provider === entry.provider)) {
          throw new LlmError(`configurable provider "${entry.provider}" is already declared`, 'DUPLICATE_DIRECTORY')
        }
        detached.push(detachDirectoryEntry(entry))
      }
      for (const entry of held) this.directory.delete(entry.provider)
      for (const entry of detached) this.directory.set(entry.provider, entry)
      held = detached
      this.emitAdaptersUpdated()
    }

    const dispose = this.ctx.effect(function* (this: LlmRuntime) {
      if (entries.length === 0) {
        throw new LlmError('a configurable-provider registration must declare at least one provider', 'INVALID_DIRECTORY')
      }
      commit(entries)
      yield () => {
        disposed = true
        for (const entry of held) this.directory.delete(entry.provider)
        held = []
        this.emitAdaptersUpdated()
      }
    }.bind(this), 'llm.registerConfigurableProviders()')

    const handle = ((): void => void dispose()) as DirectoryRegistrationHandle
    handle.replace = (next: readonly LlmConfigurableProvider[]): void => {
      if (disposed) {
        throw new LlmError('this configurable-provider registration was disposed', 'REGISTRATION_DISPOSED')
      }
      commit(next)
    }
    return handle
  }

  /**
   * List every declared configurable provider, registered or dormant.
   * @returns detached directory entries in declaration order.
   */
  @Remote
  listConfigurableProviders(): LlmConfigurableProvider[] {
    return [...this.directory.values()].map(detachDirectoryEntry)
  }

  /**
   * Offer to interrogate provider endpoints on behalf of the settings
   * namespace this plugin owns. The namespace is the key because that is what
   * a configuration surface already holds from the configurable-provider
   * directory, and because a provider being *added* has no route to name yet.
   * Disposed with the fiber.
   * @param settingsNs - the namespace whose profiles this discovery serves.
   * @param discover - interrogates one endpoint and must honor the supplied signal.
   * @returns the disposer that withdraws the offer.
   */
  registerModelDiscovery(
    settingsNs: string,
    discover: (
      request: LlmModelDiscoveryRequest,
      signal?: AbortSignal,
    ) => Promise<readonly LlmDiscoveredModel[]>,
  ): () => void {
    const dispose = this.ctx.effect(function* (this: LlmRuntime) {
      if (settingsNs.length === 0) {
        throw new LlmError('model discovery needs a non-empty settings namespace', 'INVALID_DISCOVERY')
      }
      if (this.discoveries.has(settingsNs)) {
        throw new LlmError(`model discovery for "${settingsNs}" is already registered`, 'DUPLICATE_DISCOVERY')
      }
      this.discoveries.set(settingsNs, discover)
      yield () => {
        this.discoveries.delete(settingsNs)
      }
    }.bind(this), 'llm.registerModelDiscovery()')
    return () => void dispose()
  }

  /**
   * Interrogate one provider endpoint for the models it advertises. The
   * request describes a draft, not a stored route, so nothing here reads or
   * writes settings or credentials — the caller owns both, and the reply is
   * candidate metadata a surface may offer for adoption.
   * @param settingsNs - namespace whose registered discovery serves this draft.
   * @param request - the endpoint, protocol, and one-shot credential to use.
   * @param signal - caller cancellation.
   * @returns the advertised models, deduplicated in endpoint order.
   */
  async discoverModels(
    settingsNs: string,
    request: LlmModelDiscoveryRequest,
    signal?: AbortSignal,
  ): Promise<LlmDiscoveredModel[]> {
    const discover = this.discoveries.get(settingsNs)
    if (discover === undefined) {
      throw new LlmError(`no model discovery is registered for "${settingsNs}"`, 'NO_DISCOVERY')
    }
    // One of the two identifies what to describe: a route the adapter knows, or
    // an endpoint to ask. Neither leaves nothing to answer about.
    if ((request.provider ?? '').length === 0 && (request.baseURL ?? '').length === 0) {
      throw new LlmError('model discovery needs a provider route or a baseURL', 'INVALID_DISCOVERY')
    }
    const discovered = signal === undefined
      ? await discover(request)
      : await discover(request, signal)
    const seen = new Set<string>()
    const models: LlmDiscoveredModel[] = []
    for (const model of discovered) {
      if (typeof model.id !== 'string' || model.id.length === 0 || seen.has(model.id)) continue
      seen.add(model.id)
      // Spread, never enumerate: an adapter may disclose fields this build's
      // LlmDiscoveredModel does not name yet (tools, reasoning, cost, gated),
      // and the configuration surface adopts what it can express. The boundary
      // dedupes and detaches the modality list; it does not redact.
      models.push({
        ...model,
        ...model.inputModalities === undefined ? {} : { inputModalities: [...model.inputModalities] },
        ...model.unsupportedReasoningEfforts === undefined
          ? {}
          : { unsupportedReasoningEfforts: [...model.unsupportedReasoningEfforts] },
      })
    }
    return models
  }

  /**
   * Register provider pool management operations on behalf of a settings namespace.
   * @param settingsNs - namespace whose pool this operations set manages.
   * @param ops - pool operations implementation.
   * @returns disposer.
   */
  registerPoolOperations(
    settingsNs: string,
    ops: LlmPoolOperations,
  ): () => void {
    const dispose = this.ctx.effect(function* (this: LlmRuntime) {
      if (settingsNs.length === 0) {
        throw new LlmError('pool operations need a non-empty settings namespace', 'INVALID_DISCOVERY')
      }
      this.poolOperations.set(settingsNs, ops)
      yield () => {
        this.poolOperations.delete(settingsNs)
      }
    }.bind(this), 'llm.registerPoolOperations()')
    return () => void dispose()
  }

  /**
   * Get pool identities status for a provider route.
   * @param settingsNs - provider settings namespace.
   * @param provider - provider route id.
   * @returns per-identity pool status rows.
   */
  @Remote
  async poolStatus(settingsNs: string, provider: string): Promise<LlmPoolIdentityStatus[]> {
    const ops = this.poolOperations.get(settingsNs)
    if (ops === undefined) return []
    return ops.status(provider)
  }

  /**
   * Reset cooldowns for one identity or all identities under a provider route.
   * @param settingsNs - provider settings namespace.
   * @param provider - provider route id.
   * @param identityId - optional identity to reset; omitted resets all.
   */
  @Remote
  async poolResetCooldown(settingsNs: string, provider: string, identityId?: string): Promise<void> {
    const ops = this.poolOperations.get(settingsNs)
    if (ops === undefined) return
    return ops.resetCooldown(provider, identityId)
  }

  /**
   * Test an individual identity in a provider route pool.
   * @param settingsNs - provider settings namespace.
   * @param provider - provider route id.
   * @param identityId - identity to probe.
   * @param apiKey - optional override credential for the probe.
   * @returns probe outcome with status, latency, and error detail.
   */
  @Remote
  async poolTestIdentity(
    settingsNs: string,
    provider: string,
    identityId: string,
    apiKey?: string,
  ): Promise<{ ok: boolean; status?: number; latencyMs?: number; error?: string; modelsCount?: number }> {
    const ops = this.poolOperations.get(settingsNs)
    if (ops === undefined) {
      return { ok: false, error: `No pool operations registered for namespace "${settingsNs}"` }
    }
    return ops.testIdentity(provider, identityId, apiKey)
  }

  /**
   * Remote adapter for one draft provider interrogation.
   * @param settingsNs - namespace whose registered discovery serves this draft.
   * @param request - endpoint, protocol, and one-shot credential to use.
   * @param signal - caller cancellation supplied by the Remote carrier.
   * @returns advertised models in endpoint order.
   * @throws RemoteError with `llm/model-discovery-rejected` when discovery refuses or fails.
   */
  @Remote('discoverModels')
  async remoteDiscoverModels(
    settingsNs: string,
    request: LlmModelDiscoveryRequest,
    signal: AbortSignal,
  ): Promise<LlmDiscoveredModel[]> {
    try {
      return await this.discoverModels(settingsNs, request, signal)
    } catch (error: unknown) {
      throw new RemoteError(
        'llm/model-discovery-rejected',
        error instanceof Error ? error.message : String(error),
        {
          settingsNs,
          ...request.baseURL === undefined ? {} : { baseURL: request.baseURL },
        },
        { cause: error },
      )
    }

  }

  /**
   * Resolve the retry policy captured when one provider route was registered.
   * @param provider - registered provider route to inspect.
   * @returns the provider-owned policy, with normal defaults already resolved.
   */
  providerRetryPolicy(provider: string): ResolvedRetryPolicy {
    return this.registration(provider).retryPolicy
  }

  /**
   * Resolve provider-side request-image pricing for one exact route, or
   * `undefined` when the provider is unregistered or declares none. Unknown
   * providers degrade to `undefined` rather than throwing because callers
   * price durable history whose route may no longer be mounted.
   * @param provider - provider route named by a request header.
   * @param model - exact model id named by the same header.
   * @returns the owning adapter's image pricing for the route, when declared.
   */
  imageRequestPricing(provider: string, model: string): LlmImageRequestPricing | undefined {
    return this.adapters.get(provider)?.adapter.imageRequestPricing(provider, model)
  }

  /**
   * Resolve the image projection for an exact registered model route.
   * @param provider - registered provider route.
   * @param model - exact model id.
   * @param image - normalized image reference.
   * @returns maximum dimensions and byte budgets used by the request serializer; readImageRequest returns the actual encoded dimensions.
   */
  imageRequestTarget(provider: string, model: string, image: ImageAttachmentRef): ImageRequestTarget {
    return this.registration(provider).adapter.imageRequestTarget(provider, model, image)

  }

  /**
   * Resolve the exact route's explicit native-file policy, or `undefined` when
   * the provider is unregistered or does not enable native media. Unknown
   * providers degrade to `undefined`, mirroring image pricing for durable
   * history whose route may no longer be mounted.
   * @param provider - provider route named by a request header.
   * @param model - exact model id named by the same header.
   * @returns the owning adapter's descriptor, when declared.
   */
  nativeFileInputs(provider: string, model: string): LlmNativeFileInputs | undefined {
    return this.adapters.get(provider)?.adapter.nativeFileInputs(provider, model)
  }

  /**
   * Resolve the exact route's synchronous native-file request pricing.
   * @param provider - provider route named by a request header.
   * @param model - exact model id named by the same header.
   * @returns the owning adapter's descriptor, when declared.
   */
  nativeFileRequestPricing(provider: string, model: string): LlmNativeFileInputs | undefined {
    return this.adapters.get(provider)?.adapter.nativeFileRequestPricing(provider, model)
  }

  /**
   * Resolve the exact text one durable file occurrence contributes to every
   * provider request in the current execution environment.
   * @param ref - durable verbatim file reference from model history.
   * @returns the same deterministic handle text used at adapter dispatch.
   */
  fileRequestText(ref: FileAttachmentRef): string {
    return fileHandleText(ref, this.fileReadPath(ref))
  }

  /** Detach typed adapter-owned modality metadata. */
  private detachedModalities(modalities: readonly ModelModality[] | undefined): ModelModality[] | undefined {
    return modalities === undefined ? undefined : [...modalities]
  }

  /** Detach an adapter-owned diagnostic list. */
  private detachedEfforts(efforts: readonly string[] | undefined): string[] | undefined {
    return efforts === undefined ? undefined : [...efforts]
  }

  /**
   * Discover models advertised by one registered provider. Catalog membership
   * does not constrain core routing. Catalog-driven entry points may restrict
   * selection and submission to the advertised models.
   * @param provider - registered provider route to inspect.
   * @returns detached model metadata in adapter-preferred order.
   */
  async listModels(provider: string): Promise<LlmModelInfo[]> {
    const adapter = this.registration(provider).adapter
    const models = await adapter.listModels(provider)
    const seen = new Set<string>()
    return models.map((model) => {
      if (
        typeof model.provider !== 'string'
        || model.provider !== provider
        || typeof model.id !== 'string'
        || model.id.length === 0
        || typeof model.name !== 'string'
        || model.name.length === 0
        || (model.description !== undefined && typeof model.description !== 'string')
        || seen.has(model.id)
      ) {
        throw new LlmError(`adapter returned invalid or duplicate model metadata for provider "${provider}"`, 'INVALID_CATALOG')
      }
      seen.add(model.id)
      const inputModalities = this.detachedModalities(model.inputModalities)
      const advertisedInputModalities = this.detachedModalities(model.advertisedInputModalities)
      const unsupportedReasoningEfforts = this.detachedEfforts(model.unsupportedReasoningEfforts)
      const badge = model.badge
      return {
        provider: model.provider,
        id: model.id,
        name: model.name,
        ...model.description === undefined ? {} : { description: model.description },
        ...inputModalities === undefined ? {} : { inputModalities },
        ...advertisedInputModalities === undefined ? {} : { advertisedInputModalities },
        ...model.tools === undefined ? {} : { tools: model.tools },
        ...unsupportedReasoningEfforts === undefined ? {} : { unsupportedReasoningEfforts },
        ...badge === undefined ? {} : {
          badge: { text: typeof badge.text === 'string' ? badge.text : { ...badge.text }, tone: badge.tone },
        },
      }
    })
  }

  /**
   * Resolve and validate all metadata from the adapter that owns one exact
   * route. The result is detached from adapter-owned objects; catalog
   * membership remains advisory and does not control request routing.
   * @param provider - registered provider route to inspect.
   * @param model - exact model id passed to the adapter.
   * @param signal - optional cancellation for adapter-owned asynchronous lookup.
   * @returns exact model identity plus available context and reasoning metadata.
   */
  async resolveModelInfo(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return this.resolveModelInfoFor(this.registration(provider), model, signal)
  }

  /**
   * The one effective context window every surface must read for one route.
   *
   * This resolves the exact model the same way a request does and then applies
   * the canonical rule in {@link effectiveWindowOf}: a `default`-source window
   * never binds on its own, and a separately disclosed input-only cap wins over
   * the combined window. Callers that already hold a
   * {@link LlmResolvedModelInfo} should use `effectiveWindowOf(info)` directly
   * to avoid a second adapter resolution.
   * @param provider - registered provider route to inspect.
   * @param model - exact model id passed to the adapter.
   * @param signal - optional cancellation for adapter-owned asynchronous lookup.
   * @returns the route's effective window, with provenance for diagnostics.
   */
  async effectiveWindow(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmEffectiveWindow> {
    return effectiveWindowOf(await this.resolveModelInfo(provider, model, signal))
  }

  private async resolveModelInfoFor(
    registration: AdapterRegistration,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const resolved = await registration.adapter.resolveModel(registration.provider.id, model, signal)
    return this.normalizeModelInfo(registration, model, resolved)
  }

  /** Validate and detach one adapter-returned exact model result. */
  private normalizeModelInfo(
    registration: AdapterRegistration,
    model: string,
    resolved: LlmResolvedModelInfo,
  ): LlmResolvedModelInfo {
    const provider = registration.provider.id
    if (
      typeof resolved.provider !== 'string'
      || resolved.provider !== provider
      || typeof resolved.id !== 'string'
      || resolved.id !== model
      || typeof resolved.name !== 'string'
      || resolved.name.length === 0
      || (resolved.description !== undefined && typeof resolved.description !== 'string')
    ) {
      throw new LlmError(
        `adapter returned invalid exact model metadata for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_INFO',
      )
    }
    const context = resolved.context
    if (context !== undefined && (!Number.isInteger(context.contextWindow) || context.contextWindow <= 0)) {
      throw new LlmError(
        `adapter returned invalid context metadata for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_CONTEXT',
      )
    }
    if (context?.maxInputTokens !== undefined
      && (!Number.isSafeInteger(context.maxInputTokens) || context.maxInputTokens <= 0)) {
      throw new LlmError(
        `adapter returned invalid maxInputTokens for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_CONTEXT',
      )
    }
    // Widened: an adapter may supply this provenance from configuration text.
    const contextSource: string | undefined = context?.source
    if (contextSource !== undefined && !isCapacitySource(contextSource)) {
      throw new LlmError(
        `adapter returned invalid context source for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_INFO',
      )
    }
    const maxInputTokensSource: string | undefined = context?.maxInputTokensSource
    if (maxInputTokensSource !== undefined && !isCapacitySource(maxInputTokensSource)) {
      throw new LlmError(
        `adapter returned invalid maxInputTokens source for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_INFO',
      )
    }
    // Capability metadata rides through: an explicit modality omission is
    // negative capability downstream preflights act on (image admission).
    const inputModalities = this.detachedModalities(resolved.inputModalities)
    const advertisedInputModalities = this.detachedModalities(resolved.advertisedInputModalities)
    const unsupportedReasoningEfforts = this.detachedEfforts(resolved.unsupportedReasoningEfforts)
    // Widened: adapters derive this mode from catalog config, so the value is checked as a string.
    const systemPromptUpdate: string | undefined = resolved.systemPromptUpdate
    if (systemPromptUpdate !== undefined && systemPromptUpdate !== 'in-history') {
      throw new LlmError(
        `adapter returned invalid system prompt update mode for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_INFO',
      )
    }
    // Widened for the same reason: catalog config supplies the tool update mode as text.
    const toolUpdate: string | undefined = resolved.toolUpdate
    if (toolUpdate !== undefined && toolUpdate !== 'in-history' && toolUpdate !== 'addition-only') {
      throw new LlmError(
        `adapter returned invalid tool update mode for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_INFO',
      )
    }
    let nativeFileInputs: LlmNativeFileInputs | undefined
    if (resolved.nativeFileInputs !== undefined) {
      try {
        nativeFileInputs = validateLlmNativeFileInputs(resolved.nativeFileInputs)
      } catch (error) {
        throw new LlmError(
          `adapter returned invalid native file inputs for provider "${provider}" model "${model}": ${(error as Error).message}`,
          'INVALID_MODEL_INFO',
          { cause: error },
        )
      }
    }
    const defaultMaxTokens = resolved.defaultMaxTokens
    if (defaultMaxTokens !== undefined
      && (!Number.isSafeInteger(defaultMaxTokens) || defaultMaxTokens <= 0)) {
      throw new LlmError(
        `adapter returned invalid default maxTokens for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_MAX_TOKENS',
      )
    }
    const maxOutputTokens = resolved.maxOutputTokens
    if (maxOutputTokens !== undefined
      && (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0)) {
      throw new LlmError(
        `adapter returned invalid maxOutputTokens for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_MAX_TOKENS',
      )
    }
    // Widened for the same reason as the context source.
    const maxOutputTokensSource: string | undefined = resolved.maxOutputTokensSource
    if (maxOutputTokensSource !== undefined && !isCapacitySource(maxOutputTokensSource)) {
      throw new LlmError(
        `adapter returned invalid maxOutputTokens source for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_INFO',
      )
    }
    const info: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: resolved.name,
      ...resolved.description === undefined ? {} : { description: resolved.description },
      ...inputModalities === undefined ? {} : { inputModalities },
      ...advertisedInputModalities === undefined ? {} : { advertisedInputModalities },
      ...resolved.tools === undefined ? {} : { tools: resolved.tools },
      ...unsupportedReasoningEfforts === undefined ? {} : { unsupportedReasoningEfforts },
      ...context === undefined ? {} : {
        context: {
          contextWindow: context.contextWindow,
          ...context.maxInputTokens === undefined ? {} : { maxInputTokens: context.maxInputTokens },
          ...maxInputTokensSource === undefined ? {} : { maxInputTokensSource },
          ...contextSource === undefined ? {} : { source: contextSource },
        },
      },
      ...maxOutputTokens === undefined ? {} : { maxOutputTokens },
      ...maxOutputTokensSource === undefined ? {} : { maxOutputTokensSource },
      ...defaultMaxTokens === undefined ? {} : { defaultMaxTokens },
      ...resolved.systemPromptUpdate === undefined ? {} : { systemPromptUpdate: resolved.systemPromptUpdate },
      ...resolved.toolUpdate === undefined ? {} : { toolUpdate: resolved.toolUpdate },
      ...nativeFileInputs === undefined ? {} : { nativeFileInputs },
    }
    const reasoning = resolved.reasoning
    if (reasoning === undefined) return info
    if (reasoning.efforts.length === 0) {
      throw new LlmError(
        `adapter returned invalid reasoning metadata for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_REASONING',
      )
    }
    const seen = new Set<string>()
    const efforts = reasoning.efforts.map((effort) => {
      if (
        typeof effort.id !== 'string'
        || effort.id.length === 0
        || typeof effort.name !== 'string'
        || effort.name.length === 0
        || (effort.description !== undefined && typeof effort.description !== 'string')
        || seen.has(effort.id)
      ) {
        throw new LlmError(
          `adapter returned invalid or duplicate reasoning effort metadata for provider "${provider}" model "${model}"`,
          'INVALID_MODEL_REASONING',
        )
      }
      seen.add(effort.id)
      return {
        id: effort.id,
        name: effort.name,
        ...effort.description === undefined ? {} : { description: effort.description },
      }
    })
    if (reasoning.defaultEffort !== undefined && !seen.has(reasoning.defaultEffort)) {
      throw new LlmError(
        `adapter returned an unknown default reasoning effort for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_REASONING',
      )
    }
    return {
      ...info,
      reasoning: {
        efforts,
        ...reasoning.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort },
      },
    }
  }

  /**
   * Validate a conversation call config against its exact model capability and
   * materialize adapter-configured defaults. Unsupported explicit efforts
   * reject before provider I/O; no clamping or aliasing is performed. This
   * standalone query does not bind a later dispatch; use {@link prepareCall}
   * when logging and streaming must share one adapter registration.
   * @param config - provider/model route and optional request controls.
   * @param signal - optional cancellation for adapter-owned capability lookup.
   * @returns a detached config only when a default must be materialized.
   */
  async resolveCallConfig(config: LlmCallConfig, signal?: AbortSignal): Promise<LlmCallConfig> {
    return (await this.resolveCallFor(this.registration(config.provider), config, signal)).config
  }

  private async resolveCallFor(
    registration: AdapterRegistration,
    config: LlmCallConfig,
    signal?: AbortSignal,
  ): Promise<{ config: LlmCallConfig; context?: LlmModelContext; modelInfo: LlmResolvedModelInfo }> {
    const info = await this.resolveModelInfoFor(registration, config.model, signal)
    return this.resolveCallWithInfo(config, info)
  }

  /** Validate request controls against one already-bound exact model result. */
  private resolveCallWithInfo(
    config: LlmCallConfig,
    info: LlmResolvedModelInfo,
  ): { config: LlmCallConfig; context?: LlmModelContext; modelInfo: LlmResolvedModelInfo } {
    const defaulted = config.maxTokens === undefined && info.defaultMaxTokens !== undefined
      ? { ...config, maxTokens: info.defaultMaxTokens }
      : config
    const reasoning = info.reasoning
    const requested = defaulted.reasoningEffort
    let resolvedConfig = defaulted
    if (reasoning === undefined) {
      if (requested !== undefined) {
        throw new LlmError(
          `provider "${config.provider}" model "${config.model}" does not support reasoning effort "${requested}"`,
          'UNSUPPORTED_REASONING_EFFORT',
        )
      }
    } else {
      const effective = requested ?? reasoning.defaultEffort
      if (effective !== undefined) {
        if (!reasoning.efforts.some(effort => effort.id === effective)) {
          throw new LlmError(
            `provider "${config.provider}" model "${config.model}" does not support reasoning effort "${effective}"`,
            'UNSUPPORTED_REASONING_EFFORT',
          )
        }
        if (requested !== effective) resolvedConfig = { ...defaulted, reasoningEffort: effective }
      }
    }
    return {
      config: resolvedConfig,
      ...info.context === undefined ? {} : { context: info.context },
      modelInfo: info,
    }
  }

  /**
   * Resolve one call under its current adapter registration. The returned
   * one-shot handle keeps that registration across header logging and dispatch,
   * so HMR cannot combine one adapter's capability result with another adapter.
   * An optional synchronous callback selects concrete controls using captured
   * model metadata. Defaults and validation apply to its result. Callback
   * failures and cancellation reject preparation before dispatch.
   * @param config - provider/model route and optional concrete request controls.
   * @param signal - optional cancellation for adapter-owned capability lookup.
   * @param configure - pure control selection, called once before defaults and validation.
   * @returns a prepared config and its registration-bound stream entry point.
   */
  async prepareCall(
    config: LlmCallConfig,
    signal?: AbortSignal,
    configure?: ConfigureCall,
  ): Promise<PreparedLlmCall> {
    signal?.throwIfAborted()
    const { provider, model, ...controls } = config
    const registration = this.registration(provider)
    const adapterCall = await registration.adapter.prepareCall(provider, model, signal)
    signal?.throwIfAborted()
    const modelInfo = this.normalizeModelInfo(registration, model, adapterCall.model)
    const proposed = configure === undefined
      ? config
      : { ...configure(deepFreeze(structuredClone(controls)), deepFreeze(modelInfo)), provider, model }
    signal?.throwIfAborted()
    const chainId = (proposed as LlmCallConfig & { chain?: string }).chain
    let proposedForResolve: LlmCallConfig = proposed
    let chainEffortFromOperator = false
    let resolvedChain: ResolvedModelChain | undefined
    if (chainId !== undefined) {
      // Resolve the group once for this prepare/stream pair. Any request
      // carrying a chain never fails because of an effort: an unsupported
      // operator effort falls back to the link effort or the member default,
      // also while the group is unresolved (cold start, deleted or empty).
      resolvedChain = await this.resolveChain(chainId, signal)
      const linkEffort = resolvedChain?.links.find(candidate =>
        candidate.provider === provider && candidate.model === model)?.effort
      const chosen = chooseMemberEffort(
        proposed.reasoningEffort,
        linkEffort === undefined ? undefined : ReasoningEffortId(linkEffort),
        modelInfo.reasoning,
      )
      const { reasoningEffort: _proposedEffort, ...withoutEffort } = proposed
      proposedForResolve = chosen === undefined ? withoutEffort : { ...withoutEffort, reasoningEffort: chosen }
      chainEffortFromOperator = proposed.reasoningEffort !== undefined && chosen === proposed.reasoningEffort
    }
    const resolved = this.resolveCallWithInfo(proposedForResolve, modelInfo)
    const resolvedConfig = deepFreeze(structuredClone(resolved.config))
    const context = resolved.context === undefined
      ? undefined
      : deepFreeze(structuredClone(resolved.context))
    const effortIsAdapterDefault = chainId !== undefined && proposedForResolve !== proposed
      ? resolvedConfig.reasoningEffort !== undefined && !chainEffortFromOperator
      : proposed.reasoningEffort === undefined && resolvedConfig.reasoningEffort !== undefined
    const adapterDefaults = deepFreeze<LlmCallConfigAdapterDefaults>({
      ...effortIsAdapterDefault ? { reasoningEffort: true } : {},
      ...proposed.maxTokens === undefined && resolvedConfig.maxTokens !== undefined
        ? { maxTokens: true }
        : {},
    })
    let dispatched = false
    return Object.freeze({
      config: resolvedConfig,
      retryPolicy: registration.retryPolicy,
      adapterDefaults,
      ...context === undefined ? {} : { context },
      ...modelInfo.inputModalities === undefined
        ? {}
        : { inputModalities: Object.freeze([...modelInfo.inputModalities]) },
      ...modelInfo.advertisedInputModalities === undefined
        ? {}
        : { advertisedInputModalities: Object.freeze([...modelInfo.advertisedInputModalities]) },
      ...modelInfo.maxOutputTokens === undefined ? {} : { maxOutputTokens: modelInfo.maxOutputTokens },
      ...modelInfo.tools === undefined ? {} : { tools: modelInfo.tools },
      ...modelInfo.unsupportedReasoningEfforts === undefined
        ? {}
        : { unsupportedReasoningEfforts: Object.freeze([...modelInfo.unsupportedReasoningEfforts]) },
      ...modelInfo.systemPromptUpdate === undefined ? {} : { systemPromptUpdate: modelInfo.systemPromptUpdate },
      ...modelInfo.toolUpdate === undefined ? {} : { toolUpdate: modelInfo.toolUpdate },
      ...modelInfo.nativeFileInputs === undefined
        ? {}
        : { nativeFileInputs: deepFreeze(structuredClone(modelInfo.nativeFileInputs)) },
      stream: (options: GenerateOptions): AsyncIterable<StreamChunk> => {
        if (dispatched) {
          throw new LlmError('a prepared LLM call can only be dispatched once', 'INVALID_PREPARED_CALL')
        }
        if (!callConfigEquals(options, resolvedConfig)) {
          throw new LlmError(
            'prepared LLM call config changed before adapter dispatch',
            'INVALID_PREPARED_CALL',
          )
        }
        dispatched = true
        return this.streamWithRegistration(options, {
          registration,
          config: resolvedConfig,
          modelInfo,
          dispatch: options => adapterCall.stream(options),
          ...chainId === undefined ? {} : { chainId, chain: resolvedChain },
        })
      },
    })
  }

  private registration(provider: string): AdapterRegistration {
    const registration = this.adapters.get(provider)
    if (!registration) throw new LlmError(`no adapter registered for provider "${provider}"`, 'NO_ADAPTER')
    return registration
  }

  /** Remove replay state whose historical route is owned by another adapter. */
  private forAdapter(options: GenerateOptions, adapter: LlmAdapter): GenerateOptions {
    const messages: RequestMessage[] = options.messages.map((message) => {
      if (message.role !== 'assistant') return message
      const source = message.source
      if (source.replayState === undefined) return message
      if (this.adapters.get(source.provider)?.adapter === adapter) return message
      return freezeMessage({
        ...message,
        source: { kind: 'model', provider: source.provider, model: source.model },
      })
    })
    if (messages.every((message, index) => message === options.messages[index])) return options
    const filtered = { ...options, messages }
    return Object.isFrozen(options) ? deepFreeze(filtered) : filtered
  }

  /**
   * Resolve the current execution-world read path of one durable file
   * reference through the mounted attachment and filesystem providers.
   */
  private fileReadPath(ref: FileAttachmentRef): string | undefined {
    let hostPath: string | undefined
    try {
      hostPath = this.ctx.get('attachments')?.fileHostPath(ref)
    } catch {
      // A malformed durable reference degrades this occurrence to the no-path
      // handle instead of failing every later request over the same log.
      return undefined
    }
    if (hostPath === undefined) return undefined
    // Structural face: dsh-llm cannot depend on the filesystem package, and
    // only this one mapping method is consumed.
    const fs = this.ctx.get('fs') as { processPathFromHostPath(hostPath: string): string | undefined } | undefined
    return fs?.processPathFromHostPath(hostPath)
  }

  /**
   * Retry a context refusal with a completion size that fits. Nothing but usage
   * can precede such a refusal, so usage is held until the first other chunk.
   * A refusal that a smaller completion cannot solve passes through unchanged
   * for compaction to handle.
   * @param options - projected request.
   * @param open - starts one provider attempt.
   */
  private async * fitCompletion(
    options: GenerateOptions,
    open: (options: GenerateOptions) => AsyncIterable<StreamChunk>,
  ): AsyncGenerator<StreamChunk> {
    const route = linkRouteKey(options)
    let estimate: number | undefined
    const estimatedInput = (): number => estimate ??= estimateRequestTokens(options)
    const resized = (request: GenerateOptions, maxTokens: number): GenerateOptions => {
      const next = { ...request, maxTokens }
      return Object.isFrozen(request) ? deepFreeze(next) : next
    }
    let request = options
    const known = this.statedContextLimits.get(route)
    if (known !== undefined) {
      const fitted = fittingCompletionTokens({ limitTokens: known }, estimatedInput(), request.maxTokens)
      // Another upstream may still have the full window, so never start with a cramped answer.
      if (fitted !== undefined && fitted >= MIN_PREFITTED_COMPLETION) request = resized(request, fitted)
    }
    for (let attempt = 0; ; attempt += 1) {
      // The one place every dispatch passes, so the capture shows what the adapter receives.
      captureWireRequest(request)
      let fitted: number | undefined
      const refit = (failure: LlmFailure): boolean => {
        if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE && failure.code !== 'INVALID_REQUEST') return false
        const facts = contextLimitFacts(failure.message)
        if (facts === undefined) return false
        this.statedContextLimits.set(route, facts.limitTokens)
        if (attempt >= MAX_COMPLETION_REFITS || options.signal?.aborted === true) return false
        fitted = fittingCompletionTokens(facts, estimatedInput(), request.maxTokens)
        return fitted !== undefined
      }
      const held: StreamChunk[] = []
      let committed = false
      try {
        for await (const chunk of open(request)) {
          if (!committed) {
            if (chunk.type === 'usage') {
              held.push(chunk)
              continue
            }
            if (chunk.type === 'finish' && chunk.reason.kind === 'error' && refit(chunk.reason.failure)) break
            committed = true
            yield* held
          }
          yield chunk
        }
        if (!committed && fitted === undefined) yield* held
      } catch (error: unknown) {
        if (committed) throw error
        if (!refit(normalizeLlmFailure(error))) {
          yield* held
          throw error
        }
      }
      if (fitted === undefined) return
      this.ctx.logger.info(
        `llm: ${route} accepts ${String(this.statedContextLimits.get(route))} tokens in total; `
        + `retrying with ${String(fitted)} completion tokens instead of ${String(request.maxTokens ?? 'the default')}`,
      )
      request = resized(request, fitted)
    }
  }

  /**
   * Final adapter boundary. Adapter selection, dispatch, iterator construction,
   * and iteration failures become one terminal failure chunk. Middleware and
   * downstream consumer failures remain thrown plugin or consumer errors.
   */
  private async * adapterStream(
    options: GenerateOptions,
    prepared?: PreparedDispatch,
  ): AsyncGenerator<StreamChunk> {
    let iterator: AsyncIterator<StreamChunk>
    try {
      const registration = prepared?.registration ?? this.registration(options.provider)
      const adapter = registration.adapter
      let modelInfo: LlmResolvedModelInfo
      let resolvedConfig: LlmCallConfig
      let dispatch: (options: GenerateOptions) => AsyncIterable<StreamChunk>
      if (prepared === undefined) {
        const adapterCall = await adapter.prepareCall(options.provider, options.model, options.signal)
        modelInfo = this.normalizeModelInfo(registration, options.model, adapterCall.model)
        resolvedConfig = this.resolveCallWithInfo(options, modelInfo).config
        dispatch = options => adapterCall.stream(options)
      } else {
        modelInfo = prepared.modelInfo
        resolvedConfig = prepared.config
        dispatch = prepared.dispatch
      }
      if (prepared !== undefined && !callConfigEquals(options, resolvedConfig)) {
        throw new LlmError(
          'prepared LLM call config changed before adapter dispatch',
          'INVALID_PREPARED_CALL',
        )
      }
      const resolvedOptions = callConfigEquals(options, resolvedConfig)
        ? options
        : Object.isFrozen(options)
          ? deepFreeze({ ...options, ...resolvedConfig })
          : { ...options, ...resolvedConfig }
      // A route with an explicit native-file policy keeps accepted user-role
      // file blocks for its adapter; every other file stays deterministic handle
      // text. The adapter still admits real bytes and sizes before dispatch.
      let projectedMessages: readonly RequestMessage[] = resolvedOptions.messages
      if (projectedMessages.some(message => contentHasFile(message.content))) {
        projectedMessages = projectFilesToText(
          projectedMessages,
          ref => this.fileReadPath(ref),
          modelInfo.nativeFileInputs,
        )
      }
      if (modelInfo.inputModalities !== undefined
        && !modelInfo.inputModalities.includes('image')
        && projectedMessages.some(message => contentHasImage(message.content))) {
        projectedMessages = projectImagesForTextModel(projectedMessages)
      }
      // Embedded base64 in message text has no attachment identity to resolve
      // and no route accepts it as media; oversized payloads are omitted so a
      // paste cannot ride megabytes of text into every request.
      projectedMessages = projectEmbeddedBase64Text(projectedMessages)
      // Tool changes are logged on every route; the route's declared mode selects what it receives.
      // A route that declared no tool support receives neither schemas nor tool
      // history, and its prior tool calls/results are projected as plain text.
      const toolsDeclaredUnsupported = modelInfo.tools === false
      const projectedTools = projectToolUpdates(
        projectedMessages,
        toolsDeclaredUnsupported ? undefined : resolvedOptions.tools,
        toolsDeclaredUnsupported ? undefined : modelInfo.toolUpdate,
        toolsDeclaredUnsupported ? undefined : resolvedOptions.toolHistory,
      )
      projectedMessages = toolsDeclaredUnsupported
        ? projectToolHistoryForUnsupportedRoute(projectedTools.messages)
        : projectedTools.messages
      let projectedOptions = resolvedOptions
      if (toolsDeclaredUnsupported) {
        const { tools: _tools, toolHistory: _toolHistory, ...withoutTools } = resolvedOptions
        projectedOptions = {
          ...withoutTools,
          messages: projectedMessages as RequestMessage[],
        }
        if (Object.isFrozen(resolvedOptions)) deepFreeze(projectedOptions)
      } else if (projectedMessages !== resolvedOptions.messages || projectedTools.tools !== resolvedOptions.tools) {
        projectedOptions = {
          ...resolvedOptions,
          messages: projectedMessages as RequestMessage[],
          ...projectedTools.tools === undefined ? {} : { tools: projectedTools.tools as ToolSchema[] },
        }
        if (Object.isFrozen(resolvedOptions)) deepFreeze(projectedOptions)
      }
      const stream = this.fitCompletion(projectedOptions, request => dispatch(this.forAdapter(request, adapter)))
      iterator = stream[Symbol.asyncIterator]()
    } catch (error: unknown) {
      yield adapterFailureChunk(error, linkRoute(options), options.signal)
      return
    }

    let completed = false
    let answered = false
    try {
      while (true) {
        let item: { done: true } | { done: false; value: StreamChunk }
        try {
          const next = await iterator.next()
          item = next.done
            ? { done: true }
            : { done: false, value: next.value }
        } catch (error: unknown) {
          completed = true
          yield adapterFailureChunk(error, linkRoute(options), options.signal)
          return
        }
        if (item.done) {
          completed = true
          return
        }
        const value = item.value
        if (value.type === 'finish'
          && value.reason.kind !== 'error'
          && value.reason.kind !== 'aborted'
          && value.reason.kind !== 'max-tokens'
          && !answered) {
          // A provider can answer `stop` with only an empty text block or
          // reasoning. That is not a successful turn: surface EMPTY_RESPONSE so
          // a chain can move on and a single-model request reports the honest
          // failure instead of silently ending with nothing. A `max-tokens`
          // truncation keeps its own result, which the loop already handles.
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                message: `model "${options.model}" returned a completed response with no content`,
                code: EMPTY_RESPONSE_CODE,
                provider: options.provider,
                model: options.model,
              },
            },
          }
          return
        }
        if (isAnswerContent(value)) answered = true
        // End the adapter-owned try before yielding: consumer/middleware
        // failures resumed into this generator must remain thrown.
        // Every adapter's usage passes this one chokepoint, so an inclusive-input
        // provider sample is normalized before loops, logs, and aggregations see it.
        yield value.type === 'usage'
          ? { ...value, usage: normalizeTokenUsage(value.usage) }
          : value
      }
    } finally {
      // Only an actual answer proves the route usable: a completed-but-empty
      // response returns above as EMPTY_RESPONSE and must keep its cooldown.
      if (answered && options.signal?.aborted !== true) this.noteRouteSuccess(linkRoute(options))
      if (!completed) {
        const close = iterator.return?.bind(iterator)
        if (close) await close()
      }
    }
  }

  /**
   * Shared ledger write for a classified route failure. Interactive chain
   * attempts, single-model requests, and background helpers all funnel here,
   * so one cooldown view is read and written by every caller. The classified
   * event (`llm/route-failure`) carries the category and absolute reset epoch
   * for quota/reset parking (W103 seam).
   * @param report - route, optional category/code, and reset facts.
   * @returns the resulting cooling entry, or undefined when unclassified.
   */
  reportRouteFailure(report: RouteFailureReport): RouteHealthEntry | undefined {
    const code = report.code ?? report.category?.toUpperCase()
    const category = report.category ?? (code === undefined ? undefined : routeHealthClassOf(code, report.poolCategory))
    if (category === undefined || code === undefined) return undefined
    // A terminal rate-limit refusal is request-scoped and must not cool the
    // route for other chats.
    if (code === RATE_LIMIT_REFUSED_CODE) return undefined
    // A billing-period plan allowance resets at an unstated boundary, so its
    // cooldown is a long local default rather than a fabricated provider reset.
    const planPeriodQuota = category === 'quota'
      && report.message !== undefined
      && isPlanPeriodQuotaExceededError(report.message)
    const retired = report.message !== undefined && isRetiredModelFailure({ code, message: report.message })
    this.health.recordCategory(report.provider, report.model, category, {
      code,
      ...(report.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: report.providerRetryAfterMs }),
      ...(report.resetAt === undefined || retired ? {} : { resetAt: report.resetAt }),
      ...(planPeriodQuota ? { cooldownMs: PLAN_QUOTA_COOLDOWN_MS } : {}),
      ...(retired ? { cooldownMs: RETIRED_MODEL_COOLDOWN_MS } : {}),
    })
    const entry = this.health.snapshot().find(row => row.provider === report.provider && row.model === report.model)
    this.publishRouteHealth()
    // A 429 without a provider reset hint only has the local route-health
    // cooldown; that is not a provider reset window and must not become a
    // quota-park target.
    const localRateLimitCooldown = report.status === 429
      && report.providerRetryAfterMs === undefined && report.resetAt === undefined
    const event = Object.freeze({
      provider: report.provider,
      model: report.model,
      category,
      code,
      ...(report.message === undefined ? {} : { message: report.message }),
      ...(report.resetAt !== undefined
        ? { resetAt: report.resetAt }
        : planPeriodQuota || retired || localRateLimitCooldown || entry === undefined
          ? {}
          : { resetAt: entry.coolingUntil }),
      ...(report.providerRetryAfterMs === undefined ? {} : { retryAfterMs: report.providerRetryAfterMs }),
      ...(report.chain === undefined ? {} : { chain: report.chain }),
    })
    try {
      this.ctx.emit('llm/route-failure', event)
    } catch (error: unknown) {
      this.ctx.logger.warn('llm: an llm/route-failure listener failed')
      this.ctx.logger.warn(error)
    }
    return entry
  }

  /**
   * Shared ledger write for a recovered route: clears its cooldown and run.
   * Background helpers call this after an answer so their success also lifts
   * an interactive cooldown.
   * @param provider - provider route id.
   * @param model - model id.
   */
  reportRouteSuccess(provider: string, model: string): void {
    if (this.health.recordSuccess(provider, model)) this.publishRouteHealth()
  }

  /**
   * Validation-capable chain call: walk an ordered (possibly synthetic) link
   * list through the shared runtime `chainLink` attempt executor with the
   * chain deadlines and the shared route-health ledger, collect each member's
   * full text, and hand it to the caller's validator. A reply rejected after
   * commit is recorded as an `invalid` route failure and the runtime moves on
   * to the next member; the local repair callback may re-ask the same member
   * (default one repair) before it is marked invalid.
   * @param options - base request; `chainDeadlines` carries the per-member budget.
   * @param validate - caller-owned validation over the collected text/finish kind.
   * @param config - synthetic link list, chain id, and local repair callback.
   * @returns the accepted reply or a failure listing every tried member.
   */
  async callValidated(
    options: GenerateOptions,
    validate: (text: string, finishKind: string) => LlmCallValidationResult | Promise<LlmCallValidationResult>,
    config: LlmValidatedCallOptions = {},
  ): Promise<LlmValidatedCallResult> {
    let links: ModelChainLink[]
    if (config.chainLinks !== undefined) {
      links = config.chainLinks
        .filter(link => link.provider.length > 0 && link.model.length > 0)
        .map(link => ({ ...link }))
    } else if (options.chain !== undefined) {
      const resolved = await this.resolveChain(options.chain, options.signal)
      links = resolved === undefined ? [] : resolved.links.map(link => ({ ...link }))
    } else {
      links = []
    }
    const deduped: ModelChainLink[] = []
    const seen = new Set<string>()
    for (const link of links) {
      const key = `${link.provider}/${link.model}`
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(link)
    }
    const groupId = config.chain ?? options.chain
    const chainId = groupId ?? 'validated'
    if (deduped.length === 0) {
      return {
        ok: false,
        reason: groupId === undefined
          ? 'no route is resolvable for the validated call'
          : `model chain "${groupId}" resolved no usable members for the validated call`,
        category: 'provider',
      }
    }
    const firstByteMs = options.chainDeadlines?.firstByteTimeoutMs ?? this.firstByteTimeoutMs
    const idleMs = options.chainDeadlines?.idleTimeoutMs ?? this.idleTimeoutMs
    const rounds = Math.max(1, Math.floor(options.chainDeadlines?.rounds ?? this.chainRounds))
    const maxRepairs = Math.max(0, Math.floor(config.maxRepairs ?? 1))
    // A named member is a start point: later members first, then wrap to the
    // earlier ones. A blank/unnamed selection walks the group in its own order.
    const named = deduped.findIndex(link =>
      link.provider === options.provider && link.model === options.model)
    const baseOrder = named > 0
      ? [...deduped.slice(named), ...deduped.slice(0, named)]
      : deduped
    const recovery = ensureChainRecovery(options, this.chainAttemptBudgetMs, this.chainRetryBudgetMs)
    const retryBudgetEnd = recovery.retryDeadlineAt as number
    const attemptBudgetEnd = recovery.deadlineAt as number
    const callerAborted = (): boolean => options.signal?.aborted === true
    const recordFailure = (link: ModelChainLink, failure: LlmFailure): RouteFailureCategory | undefined => {
      const override = config.classifyFailure?.(failure)
      const category = override?.category ?? routeHealthClassOf(failure.code, failure.pool?.category)
      if (category === undefined) return override?.category
      const chainArg = config.chain ?? options.chain
      this.reportRouteFailure({
        provider: link.provider,
        model: link.model,
        category,
        code: override?.code ?? failure.code,
        ...(failure.status === undefined ? {} : { status: failure.status }),
        message: failure.message,
        ...(failure.pool?.category === undefined ? {} : { poolCategory: failure.pool.category }),
        ...(failure.pool?.resetAt === undefined ? {} : { resetAt: failure.pool.resetAt }),
        ...(failure.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: failure.providerRetryAfterMs }),
        ...(chainArg === undefined ? {} : { chain: chainArg }),
      })
      return category
    }
    const reasons: string[] = []
    const permanent = new Set<string>()
    let cumulativeUsage: TokenUsage | undefined
    let firstFailure: { provider: string; model: string; reason: string; category: RouteFailureCategory | 'provider'; errors?: readonly unknown[] } | undefined
    for (let round = 0; round < rounds; round += 1) {
      const roundLabel = rounds > 1 ? ` round ${String(round + 1)}` : ''
      // Re-read the ledger each round: a cooldown recorded by this round's
      // failures demotes that member, and a recovered member moves back up.
      const ordered = this.health.order(baseOrder, link => link)
      let attemptedThisRound = 0
      let retryableThisRound = 0
      const roundFailures: { link: ModelChainLink; failure: LlmFailure; retryable: boolean }[] = []
      for (const link of ordered) {
        if (options.signal?.aborted === true) {
          return {
            ok: false,
            reason: 'aborted',
            ...(cumulativeUsage === undefined ? {} : { usage: cumulativeUsage }),
          }
        }
        const key = `${link.provider}/${link.model}`
        if (round > 0 && permanent.has(key)) continue
        if (searchBudgetElapsed(attemptBudgetEnd)) break
        attemptedThisRound += 1
        let request: GenerateOptions = {
          ...options,
          provider: link.provider,
          model: link.model,
          chainRecovery: recovery,
        }
        let linkFailure: {
          reason: string
          category: RouteFailureCategory | 'provider'
          errors?: readonly unknown[]
          failure?: LlmFailure
        } | undefined
        for (let repair = 0; repair <= maxRepairs; repair += 1) {
          if (callerAborted()) {
            return {
              ok: false,
              reason: 'aborted',
              ...(cumulativeUsage === undefined ? {} : { usage: cumulativeUsage }),
            }
          }
          if (repair > 0 && searchBudgetElapsed(attemptBudgetEnd)) break
          const controller = new AbortController()
          const stream = this.chainLink(request, undefined, link, firstByteMs, idleMs, controller, attemptBudgetEnd)
          const blockParts: string[] = []
          const deltaParts: string[] = []
          const collect = (chunk: StreamChunk): void => {
            if (chunk.type === 'block-end' && chunk.block.type === 'text') blockParts.push(chunk.block.text)
            else if (chunk.type === 'text-delta') deltaParts.push(chunk.text)
          }
          let outcome: ChainLinkOutcome | undefined
          try {
            let step = await stream.next()
            while (step.done !== true) {
              collect(step.value)
              step = await stream.next()
            }
            outcome = step.value
          } finally {
            if (outcome === undefined) {
              controller.abort(new LlmError('validated call closed by the caller', 'ABORTED'))
              await stream.return(CHAIN_LINK_CLOSED)
            }
          }
          cumulativeUsage = addReportedUsage(cumulativeUsage, outcome.usage)
          if (outcome.kind === 'answered') {
            const reason = outcome.finish.reason
            if (reason.kind !== 'error' && reason.kind !== 'aborted') {
              const text = blockParts.length > 0 ? blockParts.join('\n') : deltaParts.join('')
              // A link that answered before the search deadline expired keeps
              // its validation window; a still-pending search deadline races
              // validation so a hung validator cannot hold the step past it.
              const validationRemaining = attemptBudgetEnd - performance.now()
              const validationDeadline = validationRemaining > 0 && Number.isFinite(validationRemaining)
                ? attemptBudgetEnd
                : undefined
              const validationOutcome = await raceValidation(
                () => validate(text, reason.kind),
                options.signal,
                validationDeadline,
              )
              if (validationOutcome.kind === 'aborted') {
                return {
                  ok: false,
                  reason: 'aborted',
                  ...(cumulativeUsage === undefined ? {} : { usage: cumulativeUsage }),
                }
              }
              if (validationOutcome.kind === 'timeout') {
                linkFailure = {
                  reason: 'validated call deadline exceeded while validating the reply',
                  category: 'provider',
                  failure: { message: 'validated call deadline exceeded while validating the reply', code: 'TIMEOUT' },
                }
                break
              }
              if (validationOutcome.kind === 'error') throw validationOutcome.error
              const validation = validationOutcome.validation
              if (validation.ok) {
                this.reportRouteSuccess(link.provider, link.model)
                return {
                  ok: true,
                  text,
                  finishKind: reason.kind,
                  provider: link.provider,
                  model: link.model,
                  ...(cumulativeUsage === undefined ? {} : { usage: cumulativeUsage }),
                }
              }
              const message = validation.reason ?? 'reply failed validation'
              const failure = withRoute({
                message,
                code: validation.code ?? 'INVALID_RESPONSE',
              }, linkRoute(link))
              this.noteRouteFailure(link, failure, chainId)
              linkFailure = {
                reason: message,
                category: 'invalid',
                failure,
                ...(validation.errors === undefined ? {} : { errors: validation.errors }),
              }
              if (repair < maxRepairs && config.repair !== undefined && !callerAborted()
                && !searchBudgetElapsed(attemptBudgetEnd)) {
                const repaired = config.repair(request, validation)
                if (repaired !== undefined) {
                  request = repaired
                  continue
                }
              }
              break
            }
            const failure = this.markRateLimitRefusal(
              recovery,
              linkRoute(link),
              withRoute(reason.failure, linkRoute(link)),
              true,
            )
            const category = callerAborted() ? undefined : recordFailure(link, failure)
            linkFailure = { reason: failure.message, category: category ?? 'provider', failure }
            break
          }
          const failure = this.markRateLimitRefusal(
            recovery,
            linkRoute(link),
            withRoute(outcome.failure, linkRoute(link)),
            true,
          )
          const category = callerAborted() ? undefined : recordFailure(link, failure)
          linkFailure = { reason: failure.message, category: category ?? 'provider', failure }
          break
        }
        const failed = linkFailure ?? { reason: 'no output', category: 'provider' as const }
        const detail = failed.reason.replace(/\s+/gu, ' ').trim()
        const shortened = detail.length > 400 ? `${detail.slice(0, 397)}...` : detail
        reasons.push(`${key}${roundLabel}: ${failed.category}${shortened === '' ? '' : ` (${shortened})`}`)
        firstFailure ??= {
          provider: link.provider,
          model: link.model,
          reason: failed.reason,
          category: failed.category,
          ...(failed.errors === undefined ? {} : { errors: failed.errors }),
        }
        const planPeriodQuota = failed.failure !== undefined && isPlanPeriodQuotaFailure(failed.failure)
        if (failed.category === 'invalid' || failed.category === 'auth' || failed.category === 'subscription' || planPeriodQuota
          || (failed.failure !== undefined && isRetiredModelFailure(failed.failure))) {
          permanent.add(key)
        }
        if (failed.failure !== undefined) {
          const retryable = this.chainFailureRetryable(failed.failure, failed.category)
          if (retryable) retryableThisRound += 1
          roundFailures.push({ link, failure: failed.failure, retryable })
        }
      }
      if (attemptedThisRound === 0 || retryableThisRound === 0 || round + 1 >= rounds) break
      if (searchBudgetElapsed(attemptBudgetEnd)) break
      // Wait before the next pass only for a member that can still recover:
      // background callers fail here when a member is about to come back from
      // a short rate limit or reset. A permanent member of the same group
      // never pushes the wait past the retry budget.
      const retryableFailures = roundFailures.filter(entry => entry.retryable)
      if (retryableFailures.length === 0) break
      const wait = this.chainRetryWaitMs(retryableFailures, round)
      if (wait === undefined) break
      const retryRemaining = retryBudgetEnd - performance.now()
      const soonestResetMs = this.chainRetrySoonestResetMs(retryableFailures)
      let waitMs = wait
      if (waitMs >= retryRemaining) {
        // A known provider reset beyond the budget cannot be waited out; give
        // up. Without a known reset the member is usable now, so run the next
        // round immediately instead of letting the local floor consume it.
        if (soonestResetMs !== undefined && soonestResetMs >= retryRemaining) break
        waitMs = soonestResetMs === undefined
          ? 0
          : Math.min(soonestResetMs, Math.max(0, retryRemaining - 1))
      }
      if (waitMs > 0) {
        const last = retryableFailures.at(-1)
        if (last === undefined) break
        this.appendChainWaiting(options, {
          chain: chainId,
          round: round + 1,
          code: last.failure.code,
          provider: last.link.provider,
          model: last.link.model,
          attempts: attemptedThisRound,
          waitMs,
          waitUntil: Date.now() + waitMs,
          message: chainWaitMessage(last.failure.code, waitMs),
        })
        if (!await this.waitForChainRetry(waitMs, options.signal)) {
          return {
            ok: false,
            reason: 'aborted',
            ...(cumulativeUsage === undefined ? {} : { usage: cumulativeUsage }),
          }
        }
      }
    }
    return {
      ok: false,
      reason: reasons.join('; ') || 'all members failed',
      ...(cumulativeUsage === undefined ? {} : { usage: cumulativeUsage }),
      ...(firstFailure === undefined ? {} : {
        provider: firstFailure.provider,
        model: firstFailure.model,
        category: firstFailure.category,
        ...(firstFailure.errors === undefined ? {} : { errors: firstFailure.errors }),
      }),
    }
  }

  /**
   * Feed one failed attempt into the process-local route-health ledger — the
   * same point that appends the durable attempt record when a session log
   * exists, so a sessionless request still demotes a dead route.
   */
  private noteRouteFailure(link: ModelChainLink, failure: LlmFailure, chain?: string): void {
    // A refusal describes the request, not the route, so it carries no
    // cooldown. Only the canonical code opts out; status and prose do not.
    if (CHAIN_TERMINAL_CODES.has(failure.code)) return
    // A terminal rate-limit refusal is request-scoped and must not cool the
    // route for other chats.
    if (failure.code === RATE_LIMIT_REFUSED_CODE) return
    this.reportRouteFailure({
      provider: link.provider,
      model: link.model,
      code: failure.code,
      ...(failure.status === undefined ? {} : { status: failure.status }),
      message: failure.message,
      ...(failure.pool?.category === undefined ? {} : { poolCategory: failure.pool.category }),
      ...(failure.pool?.resetAt === undefined ? {} : { resetAt: failure.pool.resetAt }),
      ...(failure.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: failure.providerRetryAfterMs }),
      ...(chain === undefined ? {} : { chain }),
    })
  }

  /**
   * Track a rate-limit answer without reset information for one route in this
   * request. The first such answer may be retried once when the caller owns a
   * retry layer; a second rate-limit answer on the same route (including a
   * proxy cooldown that carries a short reset) stops the route with the
   * terminal refusal failure. Direct callers without a retry layer stop
   * immediately.
   * @param recovery - step-scoped recovery record shared by every retry layer.
   * @param route - route the attempt ran on.
   * @param failure - the attempt's failure facts.
   * @param allowOneRetry - whether the caller owns a retry layer for this request.
   * @returns the original failure or the terminal refusal failure.
   */
  private markRateLimitRefusal(
    recovery: ChainRecoveryState | undefined,
    route: ModelRoute,
    failure: LlmFailure,
    allowOneRetry: boolean,
  ): LlmFailure {
    if (recovery === undefined) return failure
    const key = linkRouteKey(route)
    const seen = recovery.noResetRateLimit.has(key)
    if (isRateLimitWithoutReset(failure)) {
      if (seen || !allowOneRetry) {
        recovery.noResetRateLimit.add(key)
        return rateLimitRefusedFailure(failure, route.provider, route.model)
      }
      recovery.noResetRateLimit.add(key)
      return failure
    }
    if (seen && isRateLimitFailure(failure)
      && (failure.providerRetryAfterMs ?? 0) <= REFUSAL_COOLDOWN_MAX_MS) {
      return rateLimitRefusedFailure(failure, route.provider, route.model)
    }
    return failure
  }

  /** Feed one answered attempt: a success clears the route's run and cooldown. */
  private noteRouteSuccess(route: ModelRoute): void {
    this.reportRouteSuccess(route.provider, route.model)
  }

  /**
   * Stream one model call as raw chunks (token-level deltas). Replay state is
   * retained only when the same adapter instance owns its historical provider
   * and the target provider. Final adapter selection remains fixed through
   * asynchronous exact-model resolution and dispatch. Adapter selection,
   * dispatch, and iteration failures become terminal `error` or `aborted`
   * finish chunks; middleware, nested-call, cleanup, and consumer failures
   * remain thrown.
   * @param options - the full request; `options.provider` selects the adapter.
   * @returns the chunk stream, possibly wrapped by `llm/stream` listeners.
   */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamWithRegistration(options)
  }

  private streamWithRegistration(
    options: GenerateOptions,
    prepared?: PreparedDispatch,
  ): AsyncIterable<StreamChunk> {
    return this.ctx.waterfall(
      this,
      'llm/stream',
      options,
      () => uniqueCallIds(this.dispatchStream(options, prepared)),
    )
  }

  /**
   * Chain-aware dispatch behind the `llm/stream` waterfall: one link when the
   * request carries no usable group, otherwise the link loop. Each link runs
   * through {@link adapterStream}, so provider resolution, capability
   * projections, and wire capture are recomputed for the link that actually
   * runs.
   */
  private async * dispatchStream(
    options: GenerateOptions,
    prepared?: PreparedDispatch,
  ): AsyncGenerator<StreamChunk> {
    const blankSelection = (options.provider ?? '').length === 0 && (options.model ?? '').length === 0
    const chain = options.chain === undefined
      ? undefined
      : prepared?.chainId === options.chain
        ? prepared.chain
        : await this.resolveChain(options.chain, options.signal)
    if (chain === undefined) {
      if (blankSelection) {
        // A group-only selection has no route of its own to fall back to, and
        // an empty provider must never reach an adapter.
        const id = options.chain ?? ''
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              message: `model chain "${id}" resolved no usable members`,
              code: MODEL_CHAIN_EXHAUSTED_CODE,
            },
          },
        }
        return
      }
      // Single-model dispatch also feeds the shared ledger: a direct caller
      // (title, tool optimization, Jarvis job) cools the route for interactive
      // requests too, and vice versa.
      const recovery = ensureChainRecovery(options, this.chainAttemptBudgetMs, this.chainRetryBudgetMs)
      const allowOneRetry = true
      const route = { provider: options.provider, model: options.model }
      let terminal: Extract<StreamChunk, { type: 'finish' }> | undefined
      for await (const chunk of this.adapterStream(this.withoutChainState(options), prepared)) {
        let out = chunk
        if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
          const marked = this.markRateLimitRefusal(recovery, route, chunk.reason.failure, allowOneRetry)
          if (marked !== chunk.reason.failure) {
            out = { ...chunk, reason: { ...chunk.reason, failure: marked } }
          }
        }
        if (out.type === 'finish') terminal = out
        yield out
      }
      const reason = terminal?.reason
      if (reason !== undefined && (reason.kind === 'error' || reason.kind === 'aborted')) {
        const callerCancelled = options.signal?.aborted === true
        if (!callerCancelled) {
          this.noteRouteFailure(route, reason.failure, options.chain)
        }
      }
      return
    }
    yield* this.chainStream(options, prepared, chain)
  }

  /**
   * Resolve one carried group id through the optional `modelChains` service.
   * A declared selector group whose catalogue is still loading is awaited up
   * to `chainReadinessTimeoutMs` so the first request on a fresh home still
   * runs with the group's links. Missing service, unknown id, and an id whose
   * links are all unusable are fail-open: one stderr warning and today's
   * single-model dispatch. The group is re-resolved on every request; an empty
   * resolution is never cached.
   */
  private async resolveChain(id: string, signal?: AbortSignal): Promise<ResolvedModelChain | undefined> {
    const service = this.ctx.get('modelChains') as ModelChainResolver | undefined
    if (service === undefined || typeof service.resolve !== 'function') {
      warnChainFailOpen(id, 'no model-chains service is mounted')
      return undefined
    }
    let resolved: ResolvedModelChain | undefined
    try {
      resolved = typeof service.resolveWhenReady === 'function' && this.chainReadinessTimeoutMs > 0
        ? await service.resolveWhenReady(id, { timeoutMs: this.chainReadinessTimeoutMs, ...(signal === undefined ? {} : { signal }) })
        : service.resolve(id)
    } catch (error: unknown) {
      warnChainFailOpen(id, `resolving the group failed (${error instanceof Error ? error.message : String(error)})`)
      return undefined
    }
    if (resolved === undefined) {
      warnChainFailOpen(id, 'the group id is not declared')
      return undefined
    }
    // Snapshot the links now: a settings swap mid-turn must not change the
    // group between this request's attempts, and a malformed entry is dropped
    // rather than dispatched.
    const declared: unknown = resolved.links
    const links: ModelChainLink[] = []
    if (Array.isArray(declared)) {
      for (const candidate of declared as readonly unknown[]) {
        const link = normalizeChainLink(candidate)
        if (link !== undefined) links.push(link)
      }
    }
    if (links.length === 0) {
      warnChainFailOpen(id, 'the group declares no usable links')
      return undefined
    }
    const numeric = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
    const firstByteTimeoutMs = numeric((resolved as { firstByteTimeoutMs?: unknown }).firstByteTimeoutMs)
    const idleTimeoutMs = numeric((resolved as { idleTimeoutMs?: unknown }).idleTimeoutMs)
    const rounds = numeric((resolved as { rounds?: unknown }).rounds)
    return {
      id,
      links: Object.freeze(links),
      ...(firstByteTimeoutMs === undefined ? {} : { firstByteTimeoutMs }),
      ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
      ...(rounds === undefined || rounds < 1 ? {} : { rounds }),
    }
  }

  /**
   * Try the request's own route first, then the group's links in order. A
   * blank selection lets the group decide its own order (cooling members
   * last). An unnamed request route is an implicit first member; a named
   * member starts the pass, continues with the later links, then wraps to the
   * earlier ones once per pass. Members whose known context window is smaller
   * than the estimated request are skipped unless every candidate is too
   * small. Budgets are pre-commit only: once a link commits, its generation
   * runs to its own end and only a terminal chunk is yielded.
   */
  private async * chainStream(
    options: GenerateOptions,
    prepared: PreparedDispatch | undefined,
    chain: ResolvedModelChain,
  ): AsyncGenerator<StreamChunk> {
    // Monotonic clocks only: a wall-clock adjustment must not stretch a
    // failover or retry budget while links are being tried. The recovery
    // record may be shared with outer agent-step retries, so its absolute
    // deadlines are initialized once per step, never per reissued request.
    const recovery = ensureChainRecovery(options, this.chainAttemptBudgetMs, this.chainRetryBudgetMs)
    const retryBudgetEnd = recovery.retryDeadlineAt as number
    const attemptBudgetEnd = recovery.deadlineAt as number
    const previouslyAttempted = new Set(recovery.attempted)
    const namedProvider = options.provider ?? ''
    const namedModel = options.model ?? ''
    const namedKey = namedProvider !== '' && namedModel !== '' ? `${namedProvider}/${namedModel}` : undefined
    const filteredLinks = chain.links.filter(link =>
      !previouslyAttempted.has(linkRouteKey(link)) || linkRouteKey(link) === namedKey)
    const callChain: ResolvedModelChain = filteredLinks.length === 0 ? chain : { ...chain, links: filteredLinks }
    const firstByteMs = chain.firstByteTimeoutMs ?? options.chainDeadlines?.firstByteTimeoutMs ?? this.firstByteTimeoutMs
    const idleMs = chain.idleTimeoutMs ?? options.chainDeadlines?.idleTimeoutMs ?? this.idleTimeoutMs
    const maxRounds = Math.max(1, Math.floor(
      chain.rounds ?? options.chainDeadlines?.rounds ?? this.chainRounds,
    ))
    let retryRound = 0
    /** One cumulative report across links and passes; per-link costs stay provider facts. */
    let reportedUsage: TokenUsage | undefined
    /** Whether an earlier failed link reported usage into the cumulative total. */
    let failedUsageReported = false
    const attempted: { link: ModelChainLink; failure: LlmFailure }[] = []
    /** Links whose failure can never clear by retrying them in this request. */
    const permanentLinks = new Set<string>()
    /** Providers condemned for the whole request (AUTH / free-tier gate). */
    const permanentProviders = new Set<string>()
    while (true) {
      const order = [...await this.chainAttemptOrder(options, callChain)]
      const passStart = attempted.length
      // Every member in this pass gets at least its own first-byte window: a
      // fixed pass budget would let two silent members starve the rest of the
      // group before a healthy member is ever tried.
      const passBudgetMs = firstByteMs > 0 && Number.isFinite(firstByteMs)
        ? Math.max(CHAIN_BUDGET_MS, firstByteMs * order.length)
        : CHAIN_BUDGET_MS
      const budgetEnd = performance.now() + passBudgetMs
      let budgetElapsed = false
      let attemptBudgetElapsed = false
      // A provider condemned by AUTH or the free-tier gate stays condemned for
      // the whole request. Repeated transient failures only move its remaining
      // members behind the other providers: they may carry their own limits.
      const skippedProviders = new Set<string>(permanentProviders)
      const providerGateCounts = new Map<string, Map<string, number>>()
      let passTerminal = false
      let terminalFailure = false
      for (let step = 0; step < order.length; step += 1) {
        const candidate = order[step]
        if (candidate === undefined) continue
        const link = candidate.link
        if (permanentLinks.has(`${link.provider}/${link.model}`) || permanentProviders.has(link.provider)) continue
        if (searchBudgetElapsed(attemptBudgetEnd)) {
          budgetElapsed = true
          attemptBudgetElapsed = true
          passTerminal = true
          break
        }
        const remaining = Math.min(budgetEnd, attemptBudgetEnd) - performance.now()
        if (remaining <= 0) {
          budgetElapsed = true
          if (attemptBudgetEnd <= performance.now()) attemptBudgetElapsed = true
          passTerminal = true
          break
        }
        // Manual iteration instead of an assignment from `yield*`: the packed
        // webworker deployment transform only accepts `yield*` in statement
        // position, and an expression here broke that build.
        // The chain budget gates whether this link starts; a started link owns
        // its full silence budget.
        const controller = new AbortController()
        recovery.attempted.add(linkRouteKey(link))
        const linkStream = this.chainLink(options, prepared, link, firstByteMs, idleMs, controller, attemptBudgetEnd)
        let outcome: ChainLinkOutcome | undefined
        try {
          let linkStep = await linkStream.next()
          while (linkStep.done !== true) {
            yield linkStep.value
            linkStep = await linkStream.next()
          }
          outcome = linkStep.value
        } finally {
          // A consumer that stops before the terminal chunk returns through this
          // generator: abort first, then close. An adapter's finally can await
          // the attempt signal, and awaiting its close before aborting deadlocks.
          if (outcome === undefined) {
            controller.abort(new LlmError('chain link closed by the consumer', 'ABORTED'))
            await linkStream.return(CHAIN_LINK_CLOSED)
          }
        }
        reportedUsage = addReportedUsage(reportedUsage, outcome.usage)
        if (outcome.kind === 'answered') {
          // A committed attempt that still ended in a failure (an empty answer,
          // a cut, a provider error) is terminal here, but its route is no less
          // unhealthy for later requests.
          const terminal = outcome.finish.reason
          if (terminal.kind === 'error' || terminal.kind === 'aborted') {
            const marked = this.markRateLimitRefusal(
              recovery,
              linkRoute(link),
              withRoute(terminal.failure, linkRoute(link)),
              true,
            )
            if (marked !== terminal.failure) {
              outcome = { ...outcome, finish: { ...outcome.finish, reason: { ...terminal, failure: marked } } }
            }
            this.noteRouteFailure(link, marked, chain.id)
          }
          // One cumulative report precedes the single terminal finish; the held
          // per-link usage chunks never reach the consumer on their own. When a
          // failed attempt polluted that total, the finish also carries the
          // answering attempt's own sample for context metering.
          if (reportedUsage !== undefined) yield { type: 'usage', usage: reportedUsage }
          yield failedUsageReported
            ? { ...outcome.finish, answeringUsage: outcome.usage ?? null }
            : outcome.finish
          return
        }
        if (outcome.usage !== undefined) failedUsageReported = true
        const failure = this.markRateLimitRefusal(
          recovery,
          linkRoute(link),
          withRoute(outcome.failure, linkRoute(link)),
          true,
        )
        attempted.push({ link, failure })
        this.noteRouteFailure(link, failure, chain.id)
        const rejections = attempted.filter(entry => entry.failure.code === 'INVALID_REQUEST')
        if (rejections[0] !== undefined && rejections.length >= CHAIN_REJECTION_LIMIT) {
          if (reportedUsage !== undefined) yield { type: 'usage', usage: reportedUsage }
          yield { type: 'finish', reason: { kind: 'error', failure: rejections[0].failure } }
          return
        }
        if (!this.chainFailureRetryable(failure)) {
          permanentLinks.add(`${link.provider}/${link.model}`)
          recovery.permanent.add(linkRouteKey(link))
        }
        if (CHAIN_PROVIDER_SKIP_CODES.has(failure.code) || isPlanPeriodQuotaFailure(failure)) {
          skippedProviders.add(link.provider)
          permanentProviders.add(link.provider)
        }
        if (this.providerGateReached(link.provider, failure.code, providerGateCounts)) {
          const rest = order.splice(step + 1)
          order.push(
            ...rest.filter(entry => entry.link.provider !== link.provider),
            ...rest.filter(entry => entry.link.provider === link.provider),
          )
        }
        const nextStep = this.nextChainStep(order, step, skippedProviders, permanentLinks)
        const nextCandidate = nextStep === undefined ? undefined : order[nextStep]
        const next = nextCandidate?.link
        const nextRemaining = Math.min(budgetEnd, attemptBudgetEnd) - performance.now()
        if (!outcome.retryable || nextStep === undefined || next === undefined
          || nextCandidate === undefined || nextRemaining <= 0) {
          if (outcome.retryable && nextCandidate !== undefined && nextRemaining <= 0) {
            budgetElapsed = true
            if (attemptBudgetEnd <= performance.now()) attemptBudgetElapsed = true
          }
          if (!outcome.retryable) terminalFailure = true
          passTerminal = true
          break
        }
        // Durable before the escalation: a debugger or peer can see the attempt
        // that failed even though only the answering link's chunks reach the
        // consumer. The record IS the escalation audit; the stderr line stays
        // for operators tailing a log.
        this.appendAttemptFailure(options, chain.id, candidate.position, link, failure, next)
        writeChainEscalation(chain.id, candidate.position, link, nextCandidate.position, next, failure)
        step = nextStep - 1
      }
      // Skipping permanent members can exhaust the order without a break;
      // that pass is finished, not terminal, so the retry decision runs.
      passTerminal = true

      // Every link in this pass failed with a transient code: wait for the
      // provider's own reset and run the chain again instead of killing the
      // turn while a shared upstream pool refuels. A terminal outcome or an
      // exhausted wait budget keeps today's immediate failure.
      const passFailures = attempted.slice(passStart)
      // A permanent failure on one member must not cancel the wait for a
      // sibling whose failure is transient; only the permanently failed
      // member is skipped on later passes.
      const retryableFailures = passFailures.filter(entry => this.chainFailureRetryable(entry.failure))
      const retryablePass = !terminalFailure && retryableFailures.length > 0
      // Rounds cap: after `maxRounds` full passes across the members the
      // chain surfaces one error listing every attempt instead of looping.
      if (terminalFailure || !passTerminal || !retryablePass || retryRound + 1 >= maxRounds
        || attemptBudgetElapsed) {
        if (reportedUsage !== undefined) yield { type: 'usage', usage: reportedUsage }
        yield chainFailureChunk(chain.id, attempted, budgetElapsed)
        return
      }
      // Every member that can recover failed with a known deterministic reset
      // window: do not loop inside the runtime. Surface the exhausted chain so
      // the agent layer can park the same request until the earliest reset.
      const deterministicPass = retryableFailures.every(entry =>
        entry.failure.providerRetryAfterMs !== undefined
        && Number.isFinite(entry.failure.providerRetryAfterMs)
        && entry.failure.providerRetryAfterMs > 0)
      if (deterministicPass) {
        if (reportedUsage !== undefined) yield { type: 'usage', usage: reportedUsage }
        yield chainFailureChunk(chain.id, attempted, budgetElapsed)
        return
      }
      const wait = this.chainRetryWaitMs(retryableFailures, retryRound)
      const retryRemaining = retryBudgetEnd - performance.now()
      if (wait === undefined) {
        if (reportedUsage !== undefined) yield { type: 'usage', usage: reportedUsage }
        yield chainFailureChunk(chain.id, attempted, budgetElapsed)
        return
      }
      const soonestResetMs = this.chainRetrySoonestResetMs(retryableFailures)
      let waitMs = wait
      if (waitMs >= retryRemaining) {
        if (soonestResetMs !== undefined && soonestResetMs >= retryRemaining) {
          if (reportedUsage !== undefined) yield { type: 'usage', usage: reportedUsage }
          yield chainFailureChunk(chain.id, attempted, true)
          return
        }
        waitMs = soonestResetMs === undefined
          ? 0
          : Math.min(soonestResetMs, Math.max(0, retryRemaining - 1))
      }
      const last = passFailures.at(-1)
      if (last === undefined) {
        if (reportedUsage !== undefined) yield { type: 'usage', usage: reportedUsage }
        yield chainFailureChunk(chain.id, attempted, budgetElapsed)
        return
      }
      if (waitMs > 0) {
        this.appendChainWaiting(options, {
          chain: chain.id,
          round: retryRound + 1,
          code: last.failure.code,
          provider: last.link.provider,
          model: last.link.model,
          attempts: passFailures.length,
          waitMs,
          waitUntil: Date.now() + waitMs,
          message: chainWaitMessage(last.failure.code, waitMs),
        })
        const completed = await this.waitForChainRetry(waitMs, options.signal)
        if (!completed) {
          if (reportedUsage !== undefined) yield { type: 'usage', usage: reportedUsage }
          yield {
            type: 'finish',
            reason: {
              kind: 'aborted',
              failure: {
                message: 'model chain wait cancelled',
                code: 'ABORTED',
              },
            },
          }
          return
        }
      }
      retryRound += 1
    }
  }

  /**
   * Count one transient failure and report the moment enough of a provider's
   * members failed with the same code. The caller then tries other providers
   * first; it never drops the remaining members, because a gateway can limit
   * each upstream model separately.
   * @param provider - provider route id of the failed link.
   * @param code - stable provider-neutral failure code.
   * @param counts - per-provider, per-code failure counts for this pass.
   * @returns true once per provider and code, when the threshold is reached.
   */
  private providerGateReached(
    provider: string,
    code: string,
    counts: Map<string, Map<string, number>>,
  ): boolean {
    if (!CHAIN_PROVIDER_WIDE_CODES.has(code)) return false
    let byCode = counts.get(provider)
    if (byCode === undefined) {
      byCode = new Map()
      counts.set(provider, byCode)
    }
    const next = (byCode.get(code) ?? 0) + 1
    byCode.set(code, next)
    return next === CHAIN_PROVIDER_WIDE_THRESHOLD
  }

  /**
   * One definition of “worth another round” shared by the retry decision and
   * the wait: the explicit transient set, idle stalls, HTTP 5xx codes, and the
   * route-health classes that describe transient provider state. An explicit
   * caller-classified `provider` failure is retryable in the validated-call
   * path, preserving its historical second round. Refusals never qualify.
   * @param failure - the attempt failure.
   * @param category - optional already-classified category (validated calls).
   * @returns whether retrying the member later could plausibly succeed.
   */
  private chainFailureRetryable(
    failure: LlmFailure,
    category?: RouteFailureCategory | 'provider',
  ): boolean {
    if (CHAIN_TERMINAL_CODES.has(failure.code) || failure.code === RATE_LIMIT_REFUSED_CODE
      || isRetiredModelFailure(failure)) return false
    if (category === 'invalid' || category === 'auth' || category === 'subscription') return false
    // A billing-period allowance cannot recover on a local retry pass.
    if (isPlanPeriodQuotaFailure(failure)) return false
    if (CHAIN_TRANSIENT_CODES.has(failure.code)) return true
    if (failure.code === IDLE_TIMEOUT_CODE) return true
    if (/^HTTP_5\d\d$/u.test(failure.code)) return true
    const failureClass = category ?? routeHealthClassOf(failure.code, failure.pool?.category)
    return failureClass === 'timeout' || failureClass === 'idle'
      || failureClass === 'rate_limit' || failureClass === 'provider_5xx'
      || failureClass === 'quota' || failureClass === 'provider'
  }

  /**
   * Soonest known provider reset among retryable failures, or undefined when
   * at least one failed member has no known reset (that member is usable now
   * for an optimistic retry).
   * @param failures - retryable links that failed in the pass.
   * @returns milliseconds until the earliest reset, when every member states one.
   */
  private chainRetrySoonestResetMs(
    failures: readonly { link: ModelChainLink; failure: LlmFailure }[],
  ): number | undefined {
    if (failures.length === 0) return undefined
    let soonest: number | undefined
    for (const entry of failures) {
      const hint = entry.failure.providerRetryAfterMs
      if (hint === undefined || !Number.isFinite(hint) || hint <= 0) return undefined
      if (soonest === undefined || hint < soonest) soonest = hint
    }
    return soonest
  }

  /**
   * Compute the wait before another full chain pass: the local exponential
   * floor, or the soonest known provider reset among the failed members —
   * whichever is longer. A member with no provider reset is usable now (its
   * in-memory cooldown only demotes it in the attempt order and never blocks
   * an optimistic retry), so a permanent 3-minute local cooldown cannot push
   * the wait past the retry budget. An absent/invalid wait returns `undefined`,
   * which keeps the immediate exhaustion path.
   * @param failures - retryable links that failed in the pass just finished.
   * @param round - zero-based retry pass number (local floor doubles each pass).
   * @returns the wait in milliseconds, or `undefined` when no wait applies.
   */
  private chainRetryWaitMs(
    failures: readonly { link: ModelChainLink; failure: LlmFailure }[],
    round: number,
  ): number | undefined {
    if (this.chainRetryBudgetMs <= 0) return undefined
    const exponent = Math.min(round, 16)
    const local = Math.min(this.chainRetryInitialDelayMs * 2 ** exponent, this.chainRetryMaxDelayMs)
    let soonest: number | undefined
    for (const entry of failures) {
      const hint = entry.failure.providerRetryAfterMs
      const ready = hint !== undefined && Number.isFinite(hint) && hint > 0 ? hint : 0
      if (soonest === undefined || ready < soonest) soonest = ready
    }
    const wait = Math.max(local, soonest ?? 0)
    return Number.isFinite(wait) && wait > 0 ? Math.ceil(wait) : undefined
  }

  /**
   * Append one durable, ignorable wait record so a TUI/Web status view can show
   * `waiting for rate limit (n s)` while the chain sleeps.
   * @param options - the request whose session receives the record.
   * @param data - the wait facts.
   */
  private appendChainWaiting(options: GenerateOptions, data: LlmChainWaitingEventData): void {
    const sessionId = options.sessionId
    if (sessionId === undefined) return
    try {
      ;(this.ctx.get('sessions') as AttemptRecordSink | undefined)
        ?.get(sessionId)?.append(LLM_CHAIN_WAITING_EVENT, Object.freeze(data), { ignorable: true })
    } catch (_unwritableWaitRecord) {
      // A diagnostics record never changes the request's outcome.
    }
  }

  /**
   * Sleep between chain passes, cancelling immediately on the caller's Stop.
   * @param waitMs - bounded wait in milliseconds.
   * @param signal - caller cancellation.
   * @returns true when the wait completed, false when it was cancelled.
   */
  private waitForChainRetry(waitMs: number, signal: AbortSignal | undefined): Promise<boolean> {
    if (signal?.aborted === true) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      const finish = (completed: boolean): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(completed)
      }
      const onAbort = (): void => { finish(false) }
      const timer = setTimeout(() => { finish(true) }, waitMs)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * Build this request's 1-based attempt order. The request's own route is an
   * implicit first member when the group does not name it, deduped when it
   * does; the resolved group snapshot itself is never mutated. Members with a
   * known context window below the estimated request size are removed, but an
   * order where every member is too small is kept whole so the prefilter can
   * never be the sole reason a request gives up. The route-health ledger then
   * moves cooling members last without adding or dropping any: a group whose
   * every member is cooling keeps its declared order and is attempted anyway.
   *
   * A selection with blank provider and model means "the group decides":
   * every declared member is used in the group's own order with cooling
   * members last. A request that names a member starts there, continues with
   * the later members, then wraps to the earlier ones; each member is still
   * visited at most once per pass. An unnamed route is an implicit first
   * member before the group's links.
   */
  private async chainAttemptOrder(
    options: GenerateOptions,
    chain: ResolvedModelChain,
  ): Promise<readonly ChainAttempt[]> {
    const provider = options.provider ?? ''
    const model = options.model ?? ''
    const blankSelection = provider.length === 0 && model.length === 0
    const named = chain.links.findIndex(link =>
      link.provider === provider && link.model === model)
    let candidates: ChainAttempt[]
    if (blankSelection) {
      candidates = chain.links.map((link, offset) => ({ link, position: offset + 1 }))
    } else if (named < 0) {
      const resolver = this.ctx.get('modelChains') as ModelChainResolver | undefined
      const retired = chain.links.length > 0 && resolver?.usable?.(provider, model) === false
      const implicit = provider.length > 0 && model.length > 0 && !retired
        ? [{ link: { provider, model }, position: 1 }]
        : []
      const offset = implicit.length
      candidates = [
        ...implicit,
        ...chain.links.map((link, index) => ({ link, position: index + offset + 1 })),
      ]
    } else {
      candidates = chain.links.map((link, index) => ({
        link,
        position: index + 1,
      }))
      candidates = [
        ...candidates.slice(named),
        ...candidates.slice(0, named),
      ]
    }
    const estimated = estimateRequestTokens(options)
    const eligible: ChainAttempt[] = []
    for (const candidate of candidates) {
      if (await this.chainLinkFits(candidate.link, estimated, options.signal)) eligible.push(candidate)
    }
    return this.health.order(eligible.length === 0 ? candidates : eligible, attempt => attempt.link)
  }

  /**
   * Whether one member can carry the estimated prompt. A disclosed input-only
   * cap binds before the combined window; a `default`-source capacity is an
   * execution fallback rather than a disclosed limit and never filters a
   * member. An unknown capacity, or a metadata lookup that fails, keeps the
   * member: the prefilter is advisory and never replaces the provider's own
   * answer.
   */
  private async chainLinkFits(
    link: ModelChainLink,
    estimatedTokens: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      const context = (await this.resolveModelInfo(link.provider, link.model, signal)).context
      const window = context === undefined || context.source === 'default'
        ? undefined
        : context.contextWindow
      const input = context?.maxInputTokens !== undefined && context.maxInputTokensSource !== 'default'
        ? context.maxInputTokens
        : undefined
      const promptLimit = window === undefined
        ? input
        : input === undefined
          ? window
          : Math.min(window, input)
      return promptLimit === undefined || promptLimit >= estimatedTokens
    } catch (_unavailableModelContext) {
      return true
    }
  }

  /**
   * Next attempt position after one failure, skipping every member of a
   * provider condemned earlier in this request.
   */
  private nextChainStep(
    order: readonly ChainAttempt[],
    step: number,
    skippedProviders: ReadonlySet<string>,
    permanentLinks: ReadonlySet<string> = new Set(),
  ): number | undefined {
    let index = step + 1
    while (index < order.length) {
      const candidate = order[index]
      if (candidate === undefined) break
      const link = candidate.link
      if (!skippedProviders.has(link.provider) && !permanentLinks.has(`${link.provider}/${link.model}`)) break
      index += 1
    }
    return index < order.length ? index : undefined
  }

  /**
   * Run one link through the normal dispatch path under its own pre-commit
   * silence budget. Adapter-reported raw activity restarts the clock. The first
   * semantic non-usage chunk — including a block-start or a tool-call identity —
   * commits the link, streams to the consumer immediately, stops the clock for
   * good, and ends internal failover: reissuing after that output would
   * duplicate a live generation or merge two models' blocks. Only a link that
   * produced no semantic chunk may escalate.
   *
   * Usage chunks are held and returned so the chain emits one cumulative
   * report immediately before its single terminal finish. A terminal finish is
   * returned rather than yielded for the same ordering reason.
   */
  private async * chainLink(
    options: GenerateOptions,
    prepared: PreparedDispatch | undefined,
    link: ModelChainLink,
    firstByteMs: number,
    idleMs: number,
    controller: AbortController,
    deadlineAt?: number,
  ): AsyncGenerator<StreamChunk, ChainLinkOutcome, void> {
    options.chainRecovery?.attempted.add(linkRouteKey(link))
    if (searchBudgetElapsed(deadlineAt)) {
      return {
        kind: 'failed',
        failure: {
          message: `link ${link.provider}/${link.model} exceeded the active-call budget before producing output`,
          code: 'TIMEOUT',
        },
        retryable: true,
      }
    }
    const precommitMs = clampPrecommitBudget(firstByteMs, deadlineAt)
    const caller = options.signal
    const abortFromCaller = (): void => { controller.abort(caller?.reason) }
    let committed = false
    let usage: TokenUsage | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    /** Set when this attempt's own deadline fired, so the failure is classified. */
    let stalled: { readonly code: string; readonly message: string } | undefined
    /** Rejects the in-flight iterator demand when this attempt's own deadline fires. */
    let rejectStall: ((reason: unknown) => void) | undefined
    const stallPromise = new Promise<never>((_, reject) => { rejectStall = reject })
    void stallPromise.catch(() => undefined)
    /** Rejects any in-flight demand immediately on caller abort, even when the adapter ignores its signal. */
    let rejectAbort: ((reason: unknown) => void) | undefined
    const abortPromise = new Promise<never>((_, reject) => { rejectAbort = reject })
    void abortPromise.catch(() => undefined)
    const onAttemptAbort = (): void => {
      rejectAbort?.(controller.signal.reason ?? new LlmError('attempt aborted', 'ABORTED'))
    }
    controller.signal.addEventListener('abort', onAttemptAbort, { once: true })
    if (controller.signal.aborted) onAttemptAbort()
    /**
     * Arm the phase-appropriate deadline: the first-byte ceiling before any
     * semantic chunk, the idle (inter-chunk) ceiling after commit. Every
     * emitted chunk restarts the current phase, and after commit raw provider
     * activity also does; before commit the first-byte deadline is a hard
     * ceiling that keepalive bytes cannot extend (a stalled gateway that only
     * writes SSE comments must still fail over). A non-positive budget
     * disables the separate deadline.
     */
    const arm = (): void => {
      clearTimeout(timer)
      // The total search budget bounds only the pre-commit phase; a committed
      // stream keeps its own idle clock and is never cut by the total budget.
      const budgetMs = committed ? idleMs : precommitMs
      if (!(budgetMs > 0)) return
      const code = committed ? IDLE_TIMEOUT_CODE : 'TIMEOUT'
      const message = committed
        ? `link ${link.provider}/${link.model} stalled after output (${String(budgetMs)}ms idle)`
        : `link ${link.provider}/${link.model} produced no output (${String(budgetMs)}ms first-byte deadline)`
      timer = setTimeout(() => {
        stalled = Object.freeze({ code, message })
        const error = new LlmError(message, code)
        controller.abort(error)
        rejectStall?.(error)
      }, budgetMs)
    }
    // A pulse arrives from the adapter on this attempt's exact signal, so a
    // torn-down attempt's late bytes never restart a later attempt's clock.
    // Only a committed stream treats raw activity as liveness; before the
    // first semantic chunk a keepalive-only stall must still hit the
    // first-byte ceiling and fail over instead of hanging the whole attempt.
    const unsubscribe = onAttemptActivity(controller.signal, () => { if (committed) arm() })
    /** Release the clock, the caller bridge, and the activity subscription once. */
    const disarm = (): void => {
      clearTimeout(timer)
      controller.signal.removeEventListener('abort', onAttemptAbort)
      caller?.removeEventListener('abort', abortFromCaller)
      unsubscribe()
    }
    arm()
    if (caller?.aborted === true) controller.abort(caller.reason)
    else caller?.addEventListener('abort', abortFromCaller, { once: true })
    let effort: ReasoningEffortId | undefined
    try {
      effort = await Promise.race([
        this.selectLinkEffort(options, link, controller.signal),
        stallPromise,
        abortPromise,
      ])
    } catch (error: unknown) {
      disarm()
      if (stalled !== undefined) {
        return {
          kind: 'failed',
          failure: { message: stalled.message, code: stalled.code },
          retryable: caller?.aborted !== true,
        }
      }
      const normalized = normalizeLlmFailure(caller?.aborted === true ? caller.reason : error)
      const failure = caller?.aborted === true && normalized.code === 'UNKNOWN'
        ? { ...normalized, code: 'ABORTED' }
        : normalized
      if (caller?.aborted === true) {
        return {
          kind: 'answered',
          finish: {
            type: 'finish',
            reason: { kind: 'aborted', failure: withRoute(failure, linkRoute(link)) },
          },
        }
      }
      return { kind: 'failed', failure, retryable: false }
    }
    // The start member's prepared config carries the model default that the
    // group rule also selected when no operator/link effort applies; reuse it
    // so the registration-bound prepared dispatch stays valid and what is sent
    // matches the logged header.
    if (effort === undefined && prepared !== undefined
      && prepared.config.provider === link.provider && prepared.config.model === link.model) {
      effort = prepared.config.reasoningEffort
    }
    const linkRequest = this.linkRequest(options, link, effort, controller.signal, { firstByteMs: precommitMs, idleMs })
    // A prepared dispatch serves only the exact config it prepared. A link can
    // change effort or sampling, so any mismatch dispatches fresh.
    const usePrepared = prepared !== undefined && callConfigEquals(linkRequest, prepared.config)
    const iterator = this.adapterStream(linkRequest, usePrepared ? prepared : undefined)[Symbol.asyncIterator]()
    let exhausted = false
    try {
      for (;;) {
        let result: IteratorResult<StreamChunk>
        try {
          // Race the adapter demand with this attempt's own deadline and the
          // caller abort so a provider that ignores its abort signal still
          // fails over on time and cancellation always wins.
          result = await Promise.race([iterator.next(), stallPromise, abortPromise])
        } catch (error: unknown) {
          try { void iterator.return?.(undefined)?.catch?.(() => undefined) } catch { /* teardown is best effort */ }
          if (stalled === undefined && !controller.signal.aborted) throw error
          const reason = stalled !== undefined
            ? error
            : caller?.aborted === true ? (caller.reason ?? controller.signal.reason) : controller.signal.reason
          const normalized = normalizeLlmFailure(reason)
          const failure = caller?.aborted === true && normalized.code === 'UNKNOWN'
            ? { ...normalized, code: 'ABORTED' }
            : normalized
          result = {
            done: false,
            value: { type: 'finish', reason: { kind: 'aborted', failure } },
          }
        }
        if (result.done) {
          exhausted = true
          break
        }
        const chunk = result.value
        if (chunk.type === 'finish') {
          const finishChunk: Extract<StreamChunk, { type: 'finish' }> = chunk
          if (finishChunk.reason.kind !== 'error' && finishChunk.reason.kind !== 'aborted') {
            return {
              kind: 'answered',
              finish: this.answeringFinish(finishChunk, options, link),
              ...usage === undefined ? {} : { usage },
            }
          }
          // The link that ran names the failure, whether the chain leaves it
          // behind or the consumer sees it. A deadline this attempt enforced
          // owns the classification even when the adapter reported ABORTED or
          // UNKNOWN for its own cancellation.
          const failure = withRoute(
            stalled !== undefined
              ? { message: stalled.message, code: stalled.code }
              : finishChunk.reason.failure,
            linkRoute(link),
          )
          const retryable = caller?.aborted !== true
            && !committed
            && !CHAIN_TERMINAL_CODES.has(failure.code)
            && (finishChunk.reason.kind === 'aborted' || this.escalates(failure))
          // No semantic chunk reached the consumer: the next link starts from
          // its own index 0 with the assembler untouched.
          if (retryable) {
            return { kind: 'failed', failure, retryable: true, ...usage === undefined ? {} : { usage } }
          }
          return {
            kind: 'answered',
            finish: failure === finishChunk.reason.failure
              ? finishChunk
              : { ...finishChunk, reason: { ...finishChunk.reason, failure } },
            ...usage === undefined ? {} : { usage },
          }
        }
        if (chunk.type === 'usage') {
          // Last report wins: an adapter's authoritative usage precedes its
          // terminal event.
          usage = chunk.usage
          continue
        }
        // The first semantic non-usage chunk is a binding commitment: it
        // streams immediately and ends internal failover. The clock then
        // switches from the first-byte ceiling to the idle (inter-chunk)
        // ceiling; every chunk (reasoning included) restarts it.
        if (!committed) committed = true
        arm()
        yield chunk
      }
      // The adapter ended without a terminal event.
      if (caller?.aborted === true) {
        // Cancellation is a terminal reason of its own, not a truncated
        // provider stream: preserve the caller's reason text.
        const normalized = normalizeLlmFailure(caller.reason)
        const failure = withRoute(
          normalized.code === 'UNKNOWN' ? { ...normalized, code: 'ABORTED' } : normalized,
          linkRoute(link),
        )
        return {
          kind: 'answered',
          finish: { type: 'finish', reason: { kind: 'aborted', failure } },
          ...usage === undefined ? {} : { usage },
        }
      }
      if (!committed) {
        return {
          kind: 'failed',
          failure: withRoute({
            message: `link ${link.provider}/${link.model} ended without a terminal finish`,
            code: STREAM_CUT_CODE,
          }, linkRoute(link)),
          retryable: true,
          ...usage === undefined ? {} : { usage },
        }
      }
      // A committed stream still needs one terminal chunk; STREAM_CUT keeps
      // incomplete tool calls out of the message.
      return {
        kind: 'answered',
        finish: {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: withRoute({
              message: `link ${link.provider}/${link.model} ended without a terminal finish`,
              code: STREAM_CUT_CODE,
            }, linkRoute(link)),
          },
        },
        ...usage === undefined ? {} : { usage },
      }
    } finally {
      disarm()
      if (!exhausted) {
        try { void iterator.return?.(undefined)?.catch?.(() => undefined) } catch { /* teardown is best effort */ }
      }
    }
  }

  /**
   * Report the link that produced one successful terminal finish when it
   * differs from the request's own route, so the consumer attributes the
   * answer to the model that ran rather than the route it proposed. The
   * request's own link, and every request without a group, pass through
   * untouched (byte-identical).
   */
  private answeringFinish(
    chunk: Extract<StreamChunk, { type: 'finish' }>,
    options: GenerateOptions,
    link: ModelChainLink,
  ): Extract<StreamChunk, { type: 'finish' }> {
    if (link.provider === options.provider && link.model === options.model) return chunk
    return { ...chunk, answeringLink: Object.freeze(linkRoute(link)) }
  }

  /**
   * Append one durable record for a failed pre-commit attempt the chain is
   * leaving behind, before the next link starts. Best-effort: a deployment
   * without a session store, a request without a session identity, or a
   * refused append never changes the request's outcome.
   */
  private appendAttemptFailure(
    options: GenerateOptions,
    chainId: string,
    linkIndex: number,
    link: ModelChainLink,
    failure: LlmFailure,
    next: ModelChainLink,
  ): void {
    const sessionId = options.sessionId
    if (sessionId === undefined) return
    const route = linkRoute(link)
    const record: LlmAttemptFailedEventData = Object.freeze({
      provider: route.provider,
      model: route.model,
      code: failure.code,
      message: failure.message,
      chain: chainId,
      link: linkIndex,
      next: Object.freeze(linkRoute(next)),
      ...failure.status === undefined ? {} : { status: failure.status },
      ...failure.requestId === undefined ? {} : { requestId: failure.requestId },
      ...retryAfterFields(failure),
    })
    appendAttemptFailedRecord(this.ctx.get('sessions') as AttemptRecordSink | undefined, sessionId, record)
  }

  /**
   * Pick the effort one group member is sent under the group rule: the
   * operator's chosen effort when the member offers it, otherwise the link's
   * own effort when offered, otherwise the member's default. A metadata
   * failure never fails the request; the member falls back to its default.
   */
  private async selectLinkEffort(
    options: GenerateOptions,
    link: ModelChainLink,
    signal: AbortSignal,
  ): Promise<ReasoningEffortId | undefined> {
    const operator = options.operatorReasoningEffort !== undefined
      ? options.operatorReasoningEffort ?? undefined
      : options.reasoningEffort
    const linkEffort = link.effort === undefined ? undefined : ReasoningEffortId(link.effort)
    const memberSelector = options.selectMemberEffort
    if (operator === undefined && linkEffort === undefined && memberSelector === undefined) return undefined
    try {
      const info = await this.resolveModelInfo(link.provider, link.model, signal)
      const memberChoice = memberSelector?.(info)
      return chooseMemberEffort(operator ?? memberChoice, linkEffort, info.reasoning)
    } catch {
      return undefined
    }
  }

  /**
   * Build one link's request: the link's route/effort swap over the original
   * request, the link-scoped abort signal, and the loop-request identity kept
   * when the caller's request carried it.
   */
  private linkRequest(
    options: GenerateOptions,
    link: ModelChainLink,
    effort: ReasoningEffortId | undefined,
    signal: AbortSignal,
    deadlines?: { readonly firstByteMs?: number; readonly idleMs?: number },
  ): GenerateOptions {
    const base = { ...options }
    delete base.reasoningEffort
    delete base.operatorReasoningEffort
    // The step-scoped recovery record stays on the request envelope; an
    // adapter must never receive (or deep-freeze) the mutable shared state.
    delete base.chainRecovery
    // Share the chain runtime's per-member budgets with a pooled adapter so
    // the pool and the chain run on the same clock instead of fighting with
    // separate timers.
    const attemptFirstByteMs = deadlines?.firstByteMs
    const attemptIdleMs = deadlines?.idleMs
    const attemptDeadlines = attemptFirstByteMs !== undefined && attemptFirstByteMs > 0
      || attemptIdleMs !== undefined && attemptIdleMs > 0
      ? {
        ...(attemptFirstByteMs !== undefined && attemptFirstByteMs > 0 ? { firstByteMs: attemptFirstByteMs } : {}),
        ...(attemptIdleMs !== undefined && attemptIdleMs > 0 ? { idleMs: attemptIdleMs } : {}),
      }
      : undefined
    const refused = options.chainRecovery?.noResetRateLimit.has(linkRouteKey(link)) === true
    const next: GenerateOptions = {
      ...base,
      provider: link.provider,
      model: link.model,
      signal,
      ...(refused ? { rateLimitRefused: true } : {}),
      ...(attemptDeadlines === undefined ? {} : { attemptDeadlines }),
      ...effort === undefined ? {} : { reasoningEffort: effort },
    }
    const frozen = Object.isFrozen(options) ? deepFreeze(next) : next
    return isAgentLoopRequest(options) ? markAgentLoopRequest(frozen) : frozen
  }

  /**
   * Drop the mutable step-scoped recovery record before a direct adapter
   * dispatch: an adapter must never receive (or deep-freeze) shared state that
   * the next attempt of the same step still updates.
   */
  private withoutChainState(options: GenerateOptions): GenerateOptions {
    if (options.chainRecovery === undefined) return options
    const { chainRecovery: _chainRecovery, ...rest } = options
    const refused = options.chainRecovery.noResetRateLimit.has(`${options.provider}/${options.model}`)
    const next: GenerateOptions = Object.isFrozen(options)
      ? Object.freeze({ ...rest, ...(refused ? { rateLimitRefused: true } : {}) })
      : { ...rest, ...(refused ? { rateLimitRefused: true } : {}) }
    return isAgentLoopRequest(options) ? markAgentLoopRequest(next) : next
  }

  /** Whether one link's pre-commit failure should move the chain to its next link. */
  private escalates(failure: LlmFailure): boolean {
    // A refusal is terminal for this request in every policy mode, including
    // `always`: another link would receive the same unchanged request.
    return !CHAIN_TERMINAL_CODES.has(failure.code) && !CHAIN_CALLER_REPAIR_CODES.has(failure.code)
  }
}

/**
 * Convert one adapter throw into the stream protocol's terminal outcome on the
 * route the attempt ran on. Every failure a caller can observe names its
 * provider and model, so a plain single-model request fails the same legible
 * way a chain attempt does.
 * @param error - value thrown by the adapter boundary.
 * @param route - the resolved route this attempt dispatched on.
 * @param signal - the request signal, classified into the aborted outcome.
 * @returns the terminal finish chunk carrying the route-stamped failure.
 */
function adapterFailureChunk(error: unknown, route: ModelRoute, signal?: AbortSignal): StreamChunk {
  const failure = withRoute(normalizeLlmFailure(error), route)
  return {
    type: 'finish',
    reason: signal?.aborted || failure.code === 'ABORTED'
      ? { kind: 'aborted', failure }
      : { kind: 'error', failure },
  }
}

/** Copy a directory entry, including its arrays, so neither side can mutate the other's copy. */
function detachDirectoryEntry(entry: LlmConfigurableProvider): LlmConfigurableProvider {
  const { nativeAuth } = entry
  return {
    ...entry,
    settingsPath: [...entry.settingsPath],
    ...entry.baseURLEnv === undefined ? {} : { baseURLEnv: [...entry.baseURLEnv] },
    ...(nativeAuth === undefined ? {} : { nativeAuth: { ...nativeAuth, env: [...nativeAuth.env] } }),
  }
}

interface AdapterRegistration {
  readonly adapter: LlmAdapter
  readonly provider: LlmProviderInfo
  readonly retryPolicy: ResolvedRetryPolicy
}

interface PreparedDispatch {
  readonly registration: AdapterRegistration
  readonly config: LlmCallConfig
  readonly modelInfo: LlmResolvedModelInfo
  readonly dispatch: (options: GenerateOptions) => AsyncIterable<StreamChunk>
  /** Group id resolved during prepare, when the prepared config carried one. */
  readonly chainId?: string
  /** Resolution of {@link chainId}; undefined means it resolved no usable links. */
  readonly chain?: ResolvedModelChain | undefined
}

export default LlmRuntime
