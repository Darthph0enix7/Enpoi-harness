/**
 * Generic pi-ai-backed implementation of the Harness LLM seam.
 *
 * Each resolution produces one **immutable** snapshot — the profiles plus a
 * `Models` collection holding the `Provider` each route built — and an
 * operation captures a whole snapshot before its first `await`. A
 * configuration change builds a *new* collection rather than mutating the one
 * in use, because `Models.streamSimple()` is lazy: it resolves the provider
 * when the stream is first consumed, which is after the credential await, so a
 * mutated collection would let a request that started under one configuration
 * finish under another — or fail with a provider that no longer exists. This is
 * what makes the seam's per-step call freeze (`llm.prepareCall()`) hold all the
 * way down: switching models mid-reply takes effect on the next step, never
 * inside the one in flight.
 *
 * A route naming a credential reference still resolves it through the harness
 * seam and passes it as the request's `apiKey` option, which pi-ai treats as
 * the highest-priority auth override — that is what keeps the fail-loud
 * reference semantics. Everything that override does not cover reaches pi-ai
 * through the collection's own auth: the credential store holds the records a
 * login wrote and a refresh rotates, and the auth context answers the ambient
 * questions a provider asks while resolving. Both are stable across snapshots,
 * so a configuration change rebuilds the collection without forgetting who is
 * signed in.
 *
 * @module dsh-llm-pi-ai/adapter
 */

import type {
  Api,
  AuthContext,
  CredentialStore,
  FetchFunction,
  Model,
  Models,
  ModelThinkingLevel,
  MutableModels,
  ProviderResponse,
  SimpleStreamOptions,
  ThinkingLevel,
} from '@earendil-works/pi-ai'
import {
  appendAttemptFailedRecord,
  attributionHeaders,
  contentHasImage,
  ENTITLEMENT_GATED_EXPLANATION,
  FREE_TIER_GATED_CODE,
  FREE_TIER_GATED_EXPLANATION,
  LlmAdapter,
  LlmError,
  llmNativeFileEncoderFor,
  normalizeTokenUsage,
  POLICY_REFUSAL_CODE,
  rateLimitRefusedFailure,
  REFUSAL_COOLDOWN_MAX_MS,
  reportAttemptActivity,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import type {
  AttemptRecordSink,
  GenerateOptions,
  ImageAttachmentAccess,
  LlmModelInfo,
  LlmNativeFileEncoder,
  LlmNativeFileInputs,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  LlmErrorOptions,
  LlmFailure,
  LlmPoolFailureSummary,
  ModelModality,
  PreparedAdapterCall,
  ReasoningEffortId as ReasoningEffortIdType,
  RequestMessage,
  ResolvedRetryPolicy,
  StreamChunk,
  TokenUsage,
} from '@deepseek-ai/dsh-llm'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {
  NativeMediaMimeType,
  NativeMediaOccurrence,
  NativeMediaPlan,
  NativeMediaProtocol,
} from './native-media.ts'
import {
  buildNativeMediaPlan,
  createNativeMediaPayloadPatcher,
  insertNativeMediaSentinels,
} from './native-media.ts'
import {
  CAPACITY_BACKOFF_TIERS_MS,
  classifyPoolFailure,
  parseQuotaHeaders,
  PoolEngine,
  ROTATING_CLASSES,
  summarizePoolFailure,
} from './pool.ts'
import type {
  PoolAttemptRecord,
  PoolClassifierRule,
  PoolFailureClass,
  PoolFailureClassification,
  PoolFailureFacts,
} from './pool.ts'
import { idleWatchdog, TimeoutReason, timeoutOf } from '@deepseek-ai/dsh-timeout'
import type { PiAiModelCatalogFacts } from './catalog.ts'
import type { ResolvedPiAiProviderProfile } from './config.ts'
import { requestImageTarget, toPiContext } from './context.ts'
import { resolveImageRequestBudget } from './image-policy.ts'
import type { PiReplayTarget } from './replay.ts'
import type { PiAiRequestHeaderContext } from './types.ts'
import { conversationUpdates, createModels, getSupportedThinkingLevels } from './models.ts'
import { captureResponse } from './response-capture.ts'
import { withPlanReset } from './plan-usage.ts'
import { toStreamChunks } from './stream.ts'
import { bindThinkingToPrefix } from './prefix-binding.ts'
import type { PrefixDigests } from './prefix-binding.ts'

/** One resolution's frozen view: the profiles and the collection built from them. */
interface PiAiSnapshot {
  /** The resolved profiles this collection was built from, used as its identity. */
  profiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>
  /** Providers for exactly those profiles; never mutated once published. */
  models: Models
}

/**
 * The non-empty placeholder key pi-ai's APIs require before they construct a
 * client. A keyless attempt passes it and clears the SDK's default auth header
 * (`null` is each SDK's documented form for omitting a default header) —
 * `authorization` for the OpenAI protocols, `x-api-key` for Anthropic
 * Messages — so the request reaches the wire with no auth header at all.
 */
const KEYLESS_REQUEST_KEY = 'unused'

/**
 * Provider facts a terminal adapter rethrow must keep from the attempt that
 * produced them. A fresh `LlmError` that names only the pool outcome would
 * discard the provider reset window, status, and request id the retry layer
 * needs — exactly the facts a single-route failure still carries.
 */
function attemptFailureFacts(failure: LlmFailure | undefined): LlmErrorOptions {
  if (failure === undefined) return {}
  return {
    ...failure.status === undefined ? {} : { status: failure.status },
    ...failure.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: failure.providerRetryAfterMs },
    ...failure.providerRetryAfterSource === undefined ? {} : { providerRetryAfterSource: failure.providerRetryAfterSource },
    ...failure.requestId === undefined ? {} : { requestId: failure.requestId },
    ...failure.provider === undefined ? {} : { provider: failure.provider },
    ...failure.model === undefined ? {} : { model: failure.model },
    ...failure.offloadImages === undefined ? {} : { offloadImages: failure.offloadImages },
    ...failure.pool === undefined ? {} : { pool: failure.pool },
  }
}

/** Throw a terminal failure while preserving the collected attempt it replaces. */
function throwAttemptFailure(
  message: string,
  code: string,
  failure: LlmFailure | undefined,
  pool?: LlmPoolFailureSummary,
): never {
  throw new LlmError(message, code, {
    ...attemptFailureFacts(failure),
    ...pool === undefined ? {} : { pool },
    ...failure === undefined ? {} : {
      cause: new LlmError(failure.message, failure.code, attemptFailureFacts(failure)),
    },
  })
}

/** Cancel an attempt's first-byte/idle timers safely. */
function clearTimer(timer: ReturnType<typeof setTimeout> | undefined): undefined {
  if (timer !== undefined) clearTimeout(timer)
  return undefined
}

/** A caller-provided per-attempt deadline may only tighten the route's configured one. */
function resolveAttemptDeadline(configured: number, requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) return configured
  return Math.min(configured, requested)
}

/** Derive a stable failure code for a thrown attempt error when it carries none. */
function failureCodeOf(
  thrown: unknown,
  classification: PoolFailureClassification,
): string {
  if (thrown instanceof LlmError) return thrown.failure.code
  if (typeof thrown === 'object' && thrown !== null) {
    const code = (thrown as { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0) return code
  }
  switch (classification.category) {
    case 'stream_closed': return 'STREAM_CLOSED'
    case 'malformed': return 'MALFORMED_RESPONSE'
    case 'timeout':
    case 'idle': return 'TIMEOUT'
    case 'auth':
    case 'subscription': return 'AUTH'
    case 'entitlement': return 'ENTITLEMENT_GATED'
    case 'quota':
    case 'rate_limit': return 'RATE_LIMIT'
    case 'model_unavailable': return 'PROVIDER_MODEL_OUTAGE'
    case 'provider_5xx': return 'SERVER'
    default: return 'UNKNOWN'
  }
}

/** Build a LlmFailure snapshot for a thrown attempt error when one is carried. */
function thrownFailure(thrown: unknown): LlmFailure | undefined {
  return thrown instanceof LlmError ? thrown.failure : undefined
}

/** Whether deployment headers already carry a non-empty value for one header. */
function hasHeader(headers: Readonly<Record<string, string>>, name: string): boolean {
  const expected = name.toLowerCase()
  return Object.entries(headers).some(([key, value]) => key.toLowerCase() === expected && value.length > 0)
}

/** Constructor options for {@link PiAiAdapter}: the two resolution hooks the plugin owns. */
export interface PiAiAdapterOptions {
  /** Current validated profiles by provider route; called once per operation. */
  profiles: () => ReadonlyMap<string, ResolvedPiAiProviderProfile>
  /**
   * Resolve the credential for one already-resolved profile; called once per
   * stream call and frozen for that call. `undefined` defers to the route's own
   * pi-ai auth, which for an installed catalog route is its provider-native
   * ambient discovery; the plugin allows that only for a profile naming no
   * credential at all, because a named reference that misses throws `LlmError`
   * `MISSING_CREDENTIAL` rather than falling back. A keyless profile also
   * answers `undefined` for a missing reference, and the attempt then sends no
   * Authorization header instead of failing.
   */
  resolveApiKey: (provider: string, profile: ResolvedPiAiProviderProfile) => Promise<string | undefined>
  /**
   * Waterfall hook preparing request-owned headers for one inference call,
   * excluding model discovery. Non-TypeError messages become public
   * diagnostics and must exclude secrets; TypeError details and non-Error
   * values are replaced with safe guidance.
   * @param request - immutable routing metadata from the prepared call.
   * @param headers - request-owned headers initialized from the profile.
   * @returns headers to pass to pi-ai after applying Harness attribution.
   */
  prepareHeaders?: (request: PiAiRequestHeaderContext, headers: Headers) => Headers
  /**
   * Multi-credential pool engine for routes declaring `pool`. When absent,
   * pooled profiles fail with a configuration diagnostic instead of routing.
   */
  pool?: PoolEngine
  /**
   * Non-throwing credential resolution for pool identities: `undefined` means
   * "this identity is not usable right now" and the pool skips it. Only when
   * every enabled identity lacks its credential does the request fail.
   */
  resolveCredential?: (credentialRef: string) => Promise<string | undefined>
  /** Diagnostic sink for pool decisions (skips, rotations). */
  log?: (message: string) => void
  /**
   * Session store the adapter appends one durable `llm/attempt-failed` record
   * to per pre-commit pool-identity rotation. Resolved per rotation; absent (or
   * a request without a session identity) leaves rotations unrecorded, as
   * before. Identity ids are recorded; credential values never are.
   */
  attemptRecords?: () => AttemptRecordSink | undefined
  /**
   * Pool attempt wall-clock budget in milliseconds; defaults to 30_000.
   * Tests inject a smaller budget to exercise deadline paths.
   */
  poolDeadlineMs?: number
  /** Pattern-table override for pool failure classification. */
  classifierRules?: readonly PoolClassifierRule[]
  /** Optional global cap on pool identities attempted per request when the profile sets none. */
  poolMaxAttempts?: number
  /** Default per-attempt first-byte deadline fallback when a profile omits one. */
  attemptFirstByteTimeoutMs?: number
  /** Default per-attempt idle deadline fallback when a profile omits one. */
  attemptIdleTimeoutMs?: number
  /** Injectable clock for pool deadline and snapshot calculations; defaults to Date.now. */
  now?: () => number
  /**
   * How every collection this adapter builds resolves auth the request-level
   * `apiKey` override does not cover. Required rather than optional: a
   * collection built without them gets pi-ai's in-memory default store, which
   * is empty at every boot and discarded on every configuration change, so a
   * route whose only method is a login would report itself unconfigured on
   * every request no matter how often the human signed in.
   */
  auth: PiAiAuthInjection
  /** Resolve the optional durable attachment service at request time. */
  resolveAttachments?: () => AttachmentStore | undefined
  /** Bridge one attachment reference into the current model-tool execution world. */
  resolveImageAccess?: (attachments: AttachmentStore, ref: ImageAttachmentRef) => ImageAttachmentAccess | undefined
  /**
   * Observe one assistant history message degrading to provider-neutral
   * conversion because its stored replay state is unusable by this build.
   */
  onReplayDegrade?: (detail: { provider: string; model: string; reason: string }) => void
}

/** The two auth injectables a pi-ai collection is built with. */
export interface PiAiAuthInjection {
  /** Durable storage for credentials pi-ai itself writes: logins, and the refreshes it runs under its own lock. */
  credentials: CredentialStore
  /** Ambient lookups a provider performs while resolving its own auth. */
  authContext: AuthContext
}

/** Copy profile stream knobs into pi-ai's common option vocabulary. */
function profileOptions(
  profile: ResolvedPiAiProviderProfile,
  reasoning: ModelThinkingLevel | undefined,
  apiKey: string | undefined,
): SimpleStreamOptions {
  const enabledReasoning: ThinkingLevel | undefined = reasoning === 'off' ? undefined : reasoning
  return {
    ...apiKey === undefined ? {} : { apiKey },
    ...enabledReasoning === undefined ? {} : { reasoning: enabledReasoning },
    ...profile.thinkingBudgets === undefined ? {} : { thinkingBudgets: profile.thinkingBudgets },
    ...profile.cacheRetention === undefined ? {} : { cacheRetention: profile.cacheRetention },
    ...profile.transport === undefined ? {} : { transport: profile.transport },
    ...profile.timeoutMs === undefined ? {} : { timeoutMs: profile.timeoutMs },
    ...profile.websocketConnectTimeoutMs === undefined ? {} : { websocketConnectTimeoutMs: profile.websocketConnectTimeoutMs },
    // The agent recovery layer owns visible attempts; one adapter call is one SDK attempt.
    maxRetries: 0,
  }
}

/**
 * The profile default this exact model can actually take, for DESCRIBING it.
 * A configured level the model does not support yields none rather than
 * throwing: `resolveModel` builds the model catalog, and a catalog that fails
 * takes its whole provider out of every picker — so one mis-set profile field
 * would hide every model on the route, including the ones that support the
 * level. The request path still refuses, which is where a bad configuration
 * belongs: describing what a model can do must not fail because a deployment
 * asked it for something it cannot.
 * @param model - the resolved model descriptor.
 * @param effort - the profile's configured level, if any.
 * @returns the level when this model supports it, otherwise undefined.
 */
function describableReasoningLevel(
  model: Model<Api>,
  effort: ReasoningEffortIdType | ModelThinkingLevel | undefined,
): ModelThinkingLevel | undefined {
  if (effort === undefined) return undefined
  return getSupportedThinkingLevels(model).some(level => level === effort)
    ? effort as ModelThinkingLevel
    : undefined
}

/** Validate an explicit Harness/profile effort without invoking pi-ai's clamp. */
function resolveReasoningLevel(
  model: Model<Api>,
  effort: ReasoningEffortIdType | ModelThinkingLevel | undefined,
): ModelThinkingLevel | undefined {
  if (effort === undefined) return undefined
  const supported = getSupportedThinkingLevels(model)
  if (supported.some(level => level === effort)) return effort as ModelThinkingLevel
  throw new LlmError(
    `pi-ai provider "${model.provider}" model "${model.id}" does not support reasoning effort "${effort}"`,
    'UNSUPPORTED_REASONING_EFFORT',
  )
}

/**
 * Selectable reasoning efforts for one model, or nothing at all.
 *
 * A model that carries no reasoning metadata — every hand-declared one, and
 * every catalog model pi-ai marks as non-reasoning — is reported by pi-ai as
 * supporting the single level `off`. Passing that through would offer a control
 * that cannot do what it says: `off` is translated to *omitting* the reasoning
 * option, which for such a model is byte-for-byte the same request as naming no
 * effort — so a provider whose own default is to think would keep thinking with
 * `off` selected. Omitting `reasoning` entirely is the seam's way of saying the
 * capability is unavailable, which leaves the surface offering only the
 * provider's default.
 * @param model - the resolved model descriptor.
 * @param defaultLevel - the profile's configured effort, already validated.
 * @returns the `reasoning` field, or an empty object when none can be offered.
 */
function reasoningInfo(
  model: Model<Api>,
  defaultLevel: ModelThinkingLevel | undefined,
): Pick<LlmResolvedModelInfo, 'reasoning'> | Record<string, never> {
  if (!model.reasoning) return {}
  const levels = getSupportedThinkingLevels(model)
  // Reasoning support with no disclosed level offers no selectable control; the
  // provider default applies and an explicit effort is refused at request time.
  if (levels.length === 0) return {}
  return {
    reasoning: {
      efforts: levels.map(level => ({
        id: ReasoningEffortId(level),
        name: `${level.charAt(0).toUpperCase()}${level.slice(1)}`,
      })),
      ...defaultLevel === undefined ? {} : { defaultEffort: ReasoningEffortId(defaultLevel) },
    },
  }
}

/**
 * Catalog facts for a profile that retained none. Resolution always stores
 * facts for every serviceable model, so this answers only a caller-built
 * profile; it reports the same route-assumption provenance resolution would.
 */
function defaultFacts(input: readonly ModelModality[]): PiAiModelCatalogFacts {
  return { contextWindow: 'default', maxTokens: 'default', input: 'default', inputModalities: input }
}

/**
 * The advertised input list when it carries something the effective list does
 * not. A source that names exactly the wire subset adds nothing, so it is left
 * out instead of duplicating {@link LlmModelInfo.inputModalities}.
 */
function advertisedInput(
  advertised: readonly ModelModality[],
  effective: readonly ModelModality[],
): ModelModality[] | undefined {
  if (advertised.length === effective.length
    && advertised.every((modality, index) => modality === effective[index])) return undefined
  return [...advertised]
}

/** Safe diagnostic for a header contributor failure. */
function requestHeaderDiagnostic(error: unknown): string {
  if (error instanceof TypeError) {
    return 'TypeError during header preparation; check the contributing plugin\'s header names, values, and configuration'
  }
  return error instanceof Error
    ? error.message
    : 'the contributing plugin threw a non-Error value; throw an Error with a safe diagnostic'
}

/**
 * Prepare request-owned headers without allowing contributors to replace
 * attribution. Contributors run as one waterfall before attribution is
 * applied, so a listener can edit routing/dynamic headers but never spoof the
 * Harness identity.
 */
function requestHeaders(
  configured: Readonly<Record<string, string>> | undefined,
  options: GenerateOptions<string>,
  baseURL: string,
  prepare: PiAiAdapterOptions['prepareHeaders'],
): Record<string, string> {
  try {
    const initial = new Headers()
    for (const [name, value] of Object.entries(configured ?? {})) initial.set(name, value)
    const request: PiAiRequestHeaderContext = Object.freeze({
      provider: options.provider,
      model: options.model,
      baseURL,
      ...options.sessionId === undefined ? {} : { sessionId: options.sessionId },
      ...options.purpose === undefined ? {} : { purpose: options.purpose },
    })
    const headers = prepare === undefined ? initial : prepare(request, initial)
    for (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value)
    return Object.fromEntries(headers)
  } catch (error) {
    throw new LlmError(
      `pi-ai request header preparation failed for provider "${options.provider}": ${requestHeaderDiagnostic(error)}`,
      'REQUEST_HEADERS', { cause: error },
    )
  }
}

/**
 * pi-ai protocol each native encoder writes. Configuration rejects an encoder
 * whose protocol its model does not speak, so this table and the catalog
 * validator stay the only two places the pairing exists.
 */
const NATIVE_ENCODER_PROTOCOL: Readonly<Record<LlmNativeFileEncoder, NativeMediaProtocol>> = {
  'anthropic-document': 'anthropic-messages',
  'openai-chat-file': 'openai-completions',
  'openai-chat-input-audio': 'openai-completions',
  'openai-chat-video-url': 'openai-completions',
}

/**
 * Every user-role file occurrence this descriptor admits, in request order.
 * Non-user roles and suffixes outside the descriptor stay handle text and are
 * never planned.
 * @param messages - request history already projected by the runtime.
 * @param inputs - the exact route's native-file descriptor.
 * @returns occurrences ready for {@link buildNativeMediaPlan}.
 */
function nativeOccurrencesOf(
  messages: readonly RequestMessage[],
  inputs: LlmNativeFileInputs,
): NativeMediaOccurrence[] {
  const occurrences: NativeMediaOccurrence[] = []
  for (const [messageIndex, message] of messages.entries()) {
    if (message.role !== 'user') continue
    for (const [blockIndex, block] of message.content.entries()) {
      if (block.type !== 'file') continue
      if (llmNativeFileEncoderFor(inputs, block.attachment) === undefined) continue
      occurrences.push({ attachment: block.attachment, messageIndex, blockIndex })
    }
  }
  return occurrences
}

/**
 * The one protocol every declared encoder writes, rejecting a descriptor that
 * mixes protocols. Config resolution prevents such a descriptor; this check
 * keeps a hand-built adapter profile from dispatching an unverified part.
 * @param inputs - the exact route's native-file descriptor.
 * @returns the pi-ai protocol its parts are encoded for.
 */
function nativeMediaProtocol(inputs: LlmNativeFileInputs): NativeMediaProtocol {
  const protocols = new Set<NativeMediaProtocol>()
  for (const encoder of Object.values(inputs.encoders)) {
    protocols.add(NATIVE_ENCODER_PROTOCOL[encoder])
  }
  if (protocols.size !== 1) {
    throw new LlmError('native file inputs mix wire protocols', 'INVALID_CONFIG')
  }
  return [...protocols][0] as NativeMediaProtocol
}

/**
 * pi-ai-backed multi-provider adapter. Each operation reads the current
 * profiles, so a configuration change reaches the next request without a
 * restart; model descriptors come from the collection those profiles built.
 */
export class PiAiAdapter extends LlmAdapter {
  /** Routes already warned about a required session header with no session id. */
  private readonly warnedMissingSessionHeader = new Set<string>()

  private snapshot: PiAiSnapshot | undefined

  constructor(private readonly config: PiAiAdapterOptions) {
    super()
  }

  override imageRequestTarget(provider: string, model: string, image: ImageAttachmentRef) {
    const snapshot = this.current()
    const selected = this.modelOf(snapshot, provider, model)
    const profile = this.profileOf(snapshot, provider)
    return requestImageTarget(image, resolveImageRequestBudget(selected, profile))
  }

  /**
   * The snapshot for the current profiles. Resolution memoizes its result, so
   * an unchanged configuration is recognized by identity; a changed one gets a
   * brand-new collection, leaving any snapshot an operation already captured
   * untouched for as long as that operation holds it.
   */
  private current(): PiAiSnapshot {
    const profiles = this.config.profiles()
    if (this.snapshot?.profiles === profiles) return this.snapshot
    const models: MutableModels = createModels(this.config.auth)
    for (const profile of profiles.values()) {
      if (profile.piProvider !== undefined) models.setProvider(profile.piProvider)
    }
    this.snapshot = { profiles, models }
    return this.snapshot
  }

  /** The profile for one route within one snapshot, or the not-owned failure. */
  private profileOf(snapshot: PiAiSnapshot, provider: string): ResolvedPiAiProviderProfile {
    const profile = snapshot.profiles.get(provider)
    if (profile === undefined) {
      throw new LlmError(`pi-ai adapter does not own provider "${provider}"`, 'NO_ADAPTER')
    }
    return profile
  }

  /** The configured descriptor for one exact route/model pair within one snapshot. */
  private modelOf(snapshot: PiAiSnapshot, provider: string, model: string): Model<Api> {
    const profile = this.profileOf(snapshot, provider)
    const failure = profile.modelErrors.get(model)
      ?? (profile.piProvider === undefined ? profile.catalogError : undefined)
    if (failure !== undefined) throw new LlmError(failure, 'INVALID_CONFIG')
    const resolved = snapshot.models.getModel(provider, model)
    if (resolved === undefined) {
      throw new LlmError(`pi-ai provider "${provider}" has no configured model "${model}"`, 'UNKNOWN_MODEL')
    }
    return resolved
  }

  override providerInfo(provider: string): LlmProviderInfo {
    // The configured name, not the route key: `displayName` exists so a
    // deployment can label a route, and a label only the configuration surface
    // reads would leave every selector showing the raw key.
    return { id: provider, name: this.current().profiles.get(provider)?.displayName ?? provider }
  }

  override providerRetryPolicy(provider: string): ResolvedRetryPolicy | undefined {
    return this.current().profiles.get(provider)?.retryPolicy
  }

  override nativeFileInputs(provider: string, model: string): LlmNativeFileInputs | undefined {
    return this.current().profiles.get(provider)?.catalogFacts.get(model)?.nativeFileInputs
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve().then(async () => {
      const snapshot = this.current()
      const profile = this.profileOf(snapshot, provider)
      try {
        await this.config.resolveApiKey(provider, profile)
      } catch (error) {
        // A route whose named key does not resolve cannot serve a request, so
        // it offers no models until the key is stored. Any other credential
        // failure is the caller's to see, not a silently empty picker.
        if (error instanceof LlmError && error.code === 'MISSING_CREDENTIAL') return []
        throw error
      }
      return snapshot.models.getModels(provider).map((model) => {
        const facts = profile.catalogFacts.get(model.id) ?? defaultFacts([...model.input])
        const advertised = advertisedInput(facts.inputModalities, model.input)
        return {
          provider,
          id: model.id,
          name: model.name,
          inputModalities: [...model.input],
          ...advertised === undefined ? {} : { advertisedInputModalities: advertised },
          ...facts.tools === undefined ? {} : { tools: facts.tools },
          ...facts.unsupportedReasoningEfforts === undefined
            ? {}
            : { unsupportedReasoningEfforts: [...facts.unsupportedReasoningEfforts] },
        }
      })
    })
  }

  override resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return Promise.resolve().then(() => {
      const snapshot = this.current()
      return this.modelInfo(snapshot, provider, model)
    })
  }

  private modelInfo(
    snapshot: PiAiSnapshot,
    provider: string,
    model: string,
    resolvedModel: Model<Api> = this.modelOf(snapshot, provider, model),
  ): LlmResolvedModelInfo {
    const profile = this.profileOf(snapshot, provider)
    const defaultLevel = describableReasoningLevel(resolvedModel, profile.reasoning)
    const facts = profile.catalogFacts.get(model) ?? defaultFacts([...resolvedModel.input])
    // Only a cap the deployment configured is a request default; the
    // catalog's `maxTokens` sizes the model and stops there. pi-ai requires
    // that output cap on every Model, so `maxOutputTokens` is always present
    // here and its source says whether a source stated it or the route default
    // stood in.
    const configuredMaxTokens = profile.configuredMaxTokens.get(model)
    const advertised = advertisedInput(facts.inputModalities, resolvedModel.input)
    return {
      provider,
      id: model,
      name: resolvedModel.name,
      inputModalities: [...resolvedModel.input],
      ...advertised === undefined ? {} : { advertisedInputModalities: advertised },
      ...facts.tools === undefined ? {} : { tools: facts.tools },
      ...facts.unsupportedReasoningEfforts === undefined
        ? {}
        : { unsupportedReasoningEfforts: [...facts.unsupportedReasoningEfforts] },
      context: {
        contextWindow: resolvedModel.contextWindow,
        ...facts.maxInputTokens === undefined ? {} : { maxInputTokens: facts.maxInputTokens },
        ...facts.maxInputTokensSource === undefined ? {} : { maxInputTokensSource: facts.maxInputTokensSource },
        source: facts.contextWindow,
      },
      maxOutputTokens: resolvedModel.maxTokens,
      maxOutputTokensSource: facts.maxTokens,
      ...configuredMaxTokens === undefined ? {} : { defaultMaxTokens: configuredMaxTokens },
      ...facts.nativeFileInputs === undefined ? {} : { nativeFileInputs: facts.nativeFileInputs },
      ...conversationUpdates(resolvedModel),
      ...reasoningInfo(resolvedModel, defaultLevel),
    }
  }

  override prepareCall(provider: string, model: string, _signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const snapshot = this.current()
    // Capture the exact resolved model with the prepared generation. The
    // stream closure reuses it instead of resolving through a later snapshot,
    // so replay identity and the SDK model cannot diverge.
    const resolvedModel = this.modelOf(snapshot, provider, model)
    return Promise.resolve({
      model: this.modelInfo(snapshot, provider, model, resolvedModel),
      stream: options => this.streamWithSnapshot(options, snapshot, resolvedModel),
    })
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamWithSnapshot(options, this.current())
  }

  private async * streamWithSnapshot(
    options: GenerateOptions,
    snapshot: PiAiSnapshot,
    preparedModel?: Model<Api>,
  ): AsyncIterable<StreamChunk> {
    if (options.stop !== undefined) {
      throw new LlmError('llm-pi-ai does not support GenerateOptions.stop', 'UNSUPPORTED_OPTION')
    }
    if (preparedModel !== undefined
      && (preparedModel.provider !== options.provider || preparedModel.id !== options.model)) {
      throw new LlmError('prepared pi-ai call was dispatched for a different provider or model', 'INVALID_PREPARED_CALL')
    }
    // One capture per stream call, taken before any await: the profile, the
    // model descriptor, and the collection all come from the same immutable
    // snapshot, and the credential freezes with them. A configuration change
    // mid-request builds a separate snapshot, so this request finishes under
    // the one it started with and the next call picks up the new one.
    const profile = this.profileOf(snapshot, options.provider)
    const model = preparedModel ?? this.modelOf(snapshot, options.provider, options.model)
    // The SDK compares replay identity against this exact resolved Model, not
    // the route key or request id. Capture it before any await so both the
    // single-route and pooled paths use the same snapshot the prepared call
    // captured.
    const replayTarget: PiReplayTarget = {
      provider: model.provider,
      api: model.api,
      model: model.id,
    }
    const updates = conversationUpdates(model)
    const reasoning = resolveReasoningLevel(
      model,
      options.reasoningEffort ?? profile.reasoning,
    )
    const apiKey = await this.config.resolveApiKey(options.provider, profile)

    const consumer = new AbortController()
    const upstream = options.signal === undefined
      ? consumer.signal
      : AbortSignal.any([options.signal, consumer.signal])
    const streamIdleTimeoutMs = profile.streamIdleTimeoutMs
    using watchdog = idleWatchdog(upstream, streamIdleTimeoutMs, 'LLM_STREAM_IDLE_TIMEOUT')

    try {
      const containsImage = options.messages.some(message => contentHasImage(message.content))
      if (containsImage && !model.input.includes('image')) {
        throw new LlmError(`pi-ai model "${model.id}" does not support image input`, 'UNSUPPORTED_CONTENT')
      }
      const nativeInputs = profile.catalogFacts.get(options.model)?.nativeFileInputs
      const occurrences = nativeInputs === undefined
        ? []
        : nativeOccurrencesOf(options.messages, nativeInputs)
      const needsAttachments = containsImage || occurrences.length > 0
      const attachments = needsAttachments ? this.config.resolveAttachments?.() : undefined
      if (needsAttachments && attachments === undefined) {
        throw new LlmError('pi-ai native media requires the durable attachment service', 'UNSUPPORTED_CONTENT')
      }
      // Real bytes are admitted here, before any provider stream exists: every
      // size, MIME, signature, and sentinel check fails closed inside the
      // adapter, so an unsupported file never reaches the network.
      let plan: NativeMediaPlan | undefined
      let onPayload: ((payload: unknown) => unknown) | undefined
      if (nativeInputs !== undefined && occurrences.length > 0) {
        const protocol = nativeMediaProtocol(nativeInputs)
        plan = await buildNativeMediaPlan({
          capability: {
            protocol,
            mimeTypes: Object.keys(nativeInputs.encoders) as NativeMediaMimeType[],
          },
          occurrences,
          readFile: (ref, signal) => {
            if (attachments === undefined) {
              throw new LlmError('pi-ai native media requires the durable attachment service', 'UNSUPPORTED_CONTENT')
            }
            return attachments.readFileStream(ref, signal)
          },
          limits: {
            maxFileBytes: nativeInputs.perFileBytes,
            maxTotalBytes: nativeInputs.totalBytes,
            maxEncodedFileBytes: nativeInputs.maxPayloadBytes,
            maxEncodedTotalBytes: nativeInputs.maxPayloadBytes,
          },
          signal: watchdog.signal,
        })
        onPayload = createNativeMediaPayloadPatcher(plan, { maxPayloadBytes: nativeInputs.maxPayloadBytes })
      }
      const history = plan === undefined
        ? options.messages
        : insertNativeMediaSentinels(options.messages, plan) as RequestMessage[]
      const routedOptions = history === options.messages ? options : { ...options, messages: history }
      const onReplayDegrade = (reason: string): void => {
        this.config.onReplayDegrade?.({ provider: options.provider, model: options.model, reason })
      }
      const prefixDigests: PrefixDigests = new Map()
      const context = attachments === undefined
        ? toPiContext(routedOptions, replayTarget, undefined, onReplayDegrade, updates.systemPromptUpdate === 'in-history', prefixDigests)
        : await toPiContext({ ...routedOptions, signal: watchdog.signal }, replayTarget, {
          attachments,
          resolveImageAccess: ref => this.config.resolveImageAccess?.(attachments, ref),
          maxRequestImageBytes: profile.maxRequestImageBytes,
          maxRequestImages: profile.maxRequestImages,
          imageOffloadCountQuantum: profile.imageOffloadCountQuantum,
          requestImagePolicy: resolveImageRequestBudget(model, profile),
          onUnavailable: ({ ref, reason }) => this.config.log?.(
            `llm-pi-ai: attachment ${ref.attachmentId} is unavailable (${reason}); sending a placeholder in this request until the object is restored`,
          ),
        }, onReplayDegrade, updates.systemPromptUpdate === 'in-history', prefixDigests)
      // Anthropic binds a signed thinking block to the request prefix it was
      // generated under; drop stale signed thinking before sending, and record
      // the digest this request was prefixed with on its response.
      const manualThinking = model.reasoning && reasoning !== undefined && reasoning !== 'off'
        && (model as Model<'anthropic-messages'>).compat?.forceAdaptiveThinking !== true
      const bound = bindThinkingToPrefix(context, model.api, prefixDigests, manualThinking, () => {})
      const sentContext = bound.context
      const responseDigest = bound.digest
      // Routing-affinity routes (opencode Zen Go) require the conversation's
      // session identity on a dedicated header; static deployment headers stay
      // deployment-owned and the Harness attribution still wins collisions.
      if (profile.sessionHeader !== undefined && options.sessionId === undefined) {
        // A required header silently skipped is a guaranteed provider 400
        // (MissingSessionID): surface the session-less call path once per
        // route so it can be threaded instead of failing mysteriously.
        const key = `${options.provider}/${options.model}`
        if (!this.warnedMissingSessionHeader.has(key)) {
          this.warnedMissingSessionHeader.add(key)
          this.config.log?.(
            `llm-pi-ai: route "${key}" requires the session header "${profile.sessionHeader}"`
            + ' but this request carries no session id; the header is omitted and the provider may reject it',
          )
        }
      }
      const sessionHeader = profile.sessionHeader === undefined || options.sessionId === undefined
        ? {}
        : { [profile.sessionHeader]: String(options.sessionId) }
      const commonHeaders = requestHeaders(
        { ...sessionHeader, ...profile.headers }, options, model.baseUrl, this.config.prepareHeaders,
      )
      const commonOptions = {
        ...options.temperature === undefined ? {} : { temperature: options.temperature },
        ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens },
        ...options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) },
        headers: commonHeaders,
      }
      /**
       * One attempt's stream options. A keyless attempt passes the placeholder
       * key pi-ai requires and clears the SDK's default auth header, unless
       * deployment headers already carry their own value: `authorization` for
       * the OpenAI protocols, `x-api-key` for Anthropic Messages. A keyless
       * route never receives a resolved key — stored, ambient, and env values
       * are all suppressed before this point — so its only possible auth
       * header is deployment-owned. Any supplied key on an authenticated route
       * keeps the normal header.
       */
      const attemptOptions = (
        apiKeyOverride: string | undefined,
        identityId?: string,
        fetch?: FetchFunction,
      ): SimpleStreamOptions => {
        const keyless = profile.keyless && apiKeyOverride === undefined
        const headers: Record<string, string | null> = { ...commonHeaders }
        if (keyless) {
          if (!hasHeader(commonHeaders, 'authorization')) headers.authorization = null
          if (!hasHeader(commonHeaders, 'x-api-key')) headers['x-api-key'] = null
        }
        return {
          ...profileOptions(profile, reasoning, keyless ? KEYLESS_REQUEST_KEY : apiKeyOverride),
          ...commonOptions,
          ...fetch === undefined ? {} : { fetch },
          ...onPayload === undefined ? {} : { onPayload },
          // Pooled attempts attribute the response's rate-limit headers to the
          // identity that served them, so the Keys card can show live quota for
          // upstreams that expose it. Responses without those headers record
          // nothing and leave the previous reading intact.
          ...identityId === undefined ? {} : {
            onResponse: (response: ProviderResponse): void => {
              const engine = this.config.pool
              if (engine === undefined) return
              const quota = parseQuotaHeaders(response.headers)
              if (quota !== undefined) engine.recordQuota(options.provider, identityId, options.model, quota)
            },
          },
          ...keyless ? { headers } : {},
        }
      }
      const makeAttempt = (
        apiKeyOverride: string | undefined,
        signal: AbortSignal,
        identityId?: string,
        onActivity?: () => void,
      ): AsyncGenerator<StreamChunk> => {
        // One response record per attempt: a rotated-away identity's HTTP facts
        // must never describe the next attempt's failure. Body bytes keep the
        // idle watchdog armed while the attempt yields no semantic chunk; the
        // attempt signal stops reporting once this attempt is torn down so its
        // late bytes cannot mask the next attempt's silence.
        const capture = captureResponse(model.api, {
          onStreamActivity: () => {
            watchdog.pulse()
            reportAttemptActivity(options.signal)
            onActivity?.()
          },
          activitySignal: signal,
        })
        return withPlanReset(toStreamChunks(snapshot.models.streamSimple(model, sentContext, {
          ...attemptOptions(apiKeyOverride, identityId, capture.fetch),
          signal,
        }), model.contextWindow, signal, model.id, capture.facts, responseDigest), profile, apiKeyOverride)
      }

      // Pool rotation is internal to one stream settlement. Only the identity
      // that commits or determines the terminal provider failure reports usage.
      // The SDK's usage sample alone does not commit a response.
      if (profile.pool !== undefined && this.config.pool !== undefined && profile.pool.identities.length > 0) {
        const engine = this.config.pool
        const resolveCredential = this.config.resolveCredential
        if (resolveCredential === undefined) {
          throw new LlmError(
            `llm-pi-ai: provider "${options.provider}" declares a credential pool but this adapter has no credential resolver`,
            'MISSING_CREDENTIAL',
          )
        }
        await engine.hydrate(options.provider)
        const order = engine.orderFor(options.provider, profile.pool.identities, options.model, profile.pool.strategy)
        if (order.length === 0) {
          throw new LlmError(
            `llm-pi-ai: provider "${options.provider}" has no enabled key-pool identity; enable one on the Models`
            + ' page (Keys card) and retry',
            'MISSING_CREDENTIAL',
          )
        }
        const identityById = new Map(profile.pool.identities.map(identity => [identity.id, identity]))
        // Fix maxAttempts counting: pre-resolve credentials to count only resolvable identities.
        const now = this.config.now ?? Date.now
        const resolvedKeys = new Map<string, string>()
        for (const candidate of order) {
          const identity = identityById.get(candidate.id)
          if (identity === undefined) continue
          const key = await resolveCredential(identity.credentialRef)
          if (key !== undefined && key.length > 0) {
            resolvedKeys.set(candidate.id, key)
          } else {
            this.config.log?.(
              `llm-pi-ai: provider "${options.provider}" pool identity "${identity.id}"`
              + ` names ${identity.credentialRef}, which resolves to nothing; skipping it`,
            )
          }
        }
        // A keyless route serves every identity with no credential at all
        // (its key material is resolved only for the logs and is never sent);
        // only an authenticated route requires every attempted identity to
        // resolve.
        const resolvableOrder = order.filter(candidate => resolvedKeys.has(candidate.id) || profile.keyless)
        if (resolvableOrder.length === 0) {
          // Plain credential language, not pool vocabulary: the outcome is a
          // route that needs a key before it can answer, and the user can store
          // one from the Models page. The missing references stay named so the
          // exact entry to fill is not a guess.
          const refs = profile.pool.identities.map(identity => identity.credentialRef).join(', ')
          throw new LlmError(
            `llm-pi-ai: provider "${options.provider}" needs a credential, but none of its key-pool references`
            + ` (${refs}) resolve; store one of them on the Models page (Keys card) or export it, then retry`,
            'MISSING_CREDENTIAL',
          )
        }
        // Default attempt cap covers every resolvable identity; only an
        // explicit profile/plugin cap may shorten it.
        const configuredMaxAttempts = profile.pool.maxAttempts ?? this.config.poolMaxAttempts
        const maxAttempts = configuredMaxAttempts !== undefined
          && Number.isFinite(configuredMaxAttempts) && configuredMaxAttempts >= 1
          ? Math.min(resolvableOrder.length, Math.floor(configuredMaxAttempts))
          : resolvableOrder.length
        const deadlineMs = this.config.poolDeadlineMs ?? 30_000
        const deadline = now() + deadlineMs
        // Per-attempt deadlines live inside the route's request-wide idle
        // window, and callers (model chain links) may tighten them further.
        const routeFirstByteMs = profile.attemptFirstByteTimeoutMs
          ?? this.config.attemptFirstByteTimeoutMs
          ?? 45_000
        const routeIdleMs = profile.attemptIdleTimeoutMs
          ?? this.config.attemptIdleTimeoutMs
          ?? 90_000
        const firstByteTimeoutMs = Math.min(
          resolveAttemptDeadline(routeFirstByteMs, options.attemptDeadlines?.firstByteMs),
          profile.streamIdleTimeoutMs,
        )
        const idleTimeoutMs = Math.min(
          resolveAttemptDeadline(routeIdleMs, options.attemptDeadlines?.idleMs),
          profile.streamIdleTimeoutMs,
        )
        const classifierRules = this.config.classifierRules
        const classify = (message: string, facts?: PoolFailureFacts): PoolFailureClassification =>
          classifyPoolFailure(message, facts, classifierRules === undefined ? undefined : { rules: classifierRules })
        let attempts = 0
        let lastFailure = 'no identity was attempted'
        let lastFailureFacts: LlmFailure | undefined
        let lastFailedUsage: Extract<StreamChunk, { type: 'usage' }> | undefined
        /** Merge one failed attempt's reported usage into the pool's cumulative failed-attempt report. */
        const mergeUsage = (left: TokenUsage | undefined, right: TokenUsage | undefined): TokenUsage | undefined => {
          if (right === undefined) return left
          const next = normalizeTokenUsage(right)
          if (left === undefined) return next
          const addOptional = (a: number | undefined, b: number | undefined): number | undefined =>
            a === undefined || b === undefined ? undefined : a + b
          const totalTokens = addOptional(left.totalTokens, next.totalTokens)
          const cacheReadTokens = addOptional(left.cacheReadTokens, next.cacheReadTokens)
          const cacheWriteTokens = addOptional(left.cacheWriteTokens, next.cacheWriteTokens)
          const reasoningTokens = addOptional(left.reasoningTokens, next.reasoningTokens)
          return {
            inputTokens: left.inputTokens + next.inputTokens,
            outputTokens: left.outputTokens + next.outputTokens,
            ...totalTokens === undefined ? {} : { totalTokens },
            ...cacheReadTokens === undefined ? {} : { cacheReadTokens },
            ...cacheWriteTokens === undefined ? {} : { cacheWriteTokens },
            ...reasoningTokens === undefined ? {} : { reasoningTokens },
          }
        }
        /** Every attempted identity's structured failure record, in attempt order. */
        const attemptRecords: PoolAttemptRecord[] = []
        const recordFailureAttempt = (
          identityId: string,
          failureClass: PoolFailureClass,
          classification: PoolFailureClassification,
          detail: string,
          status?: number,
          skipEngine = false,
        ): PoolAttemptRecord => {
          let cooldownUntil: number | undefined
          if (!skipEngine) {
            cooldownUntil = engine.recordFailure(
              options.provider,
              identityId,
              options.model,
              failureClass,
              detail,
              status,
              {
                category: classification.category,
                ...classification.resetHintMs === undefined ? {} : { resetHintMs: classification.resetHintMs },
              },
            ).cooldownUntil
          }
          const record: PoolAttemptRecord = {
            identity: identityId,
            category: classification.category,
            scope: classification.scope,
            failureClass,
            detail: detail.slice(0, 500),
            ...status === undefined ? {} : { status },
            ...cooldownUntil !== undefined && cooldownUntil > now() ? { resetAt: cooldownUntil } : {},
          }
          attemptRecords.push(record)
          return record
        }
        const buildSummary = (): LlmPoolFailureSummary => {
          const summary = summarizePoolFailure(attemptRecords, now())
          if (summary.resetAt !== undefined) return summary
          let soonest: number | undefined
          const attemptedIds = new Set(attemptRecords.map(record => record.identity))
          for (const id of attemptedIds) {
            const remaining = engine.cooldownRemaining(options.provider, id, options.model)
            if (remaining > 0 && (soonest === undefined || remaining < soonest)) soonest = remaining
          }
          if (soonest === undefined) return summary
          return Object.freeze({ ...summary, resetAt: now() + soonest })
        }
        let noResetRateLimitSeen = false
        for (const candidate of resolvableOrder) {
          if (attempts >= maxAttempts) break
          if (upstream.aborted) {
            throw new LlmError('pi-ai request aborted by caller', 'ABORTED')
          }
          const identity = identityById.get(candidate.id)
          if (identity === undefined) continue
          const key = resolvedKeys.get(candidate.id)
          attempts += 1
          // A keyless route never sends a stored, ambient, or env-provided
          // key: even an identity whose credential reference resolves is
          // attempted anonymously, because any Authorization header turns the
          // gateway's anonymous path into 401 INVALID_TOKEN.
          const keylessAttempt = profile.keyless
          // Per-attempt teardown: a rotated-away request must not keep its
          // upstream connection open alongside the next attempt's.
          const attemptController = new AbortController()
          const attemptIdle = idleWatchdog(upstream, idleTimeoutMs, 'LLM_ATTEMPT_IDLE_TIMEOUT')
          const attemptSignal = AbortSignal.any([attemptIdle.signal, attemptController.signal])
          let firstByteTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
            attemptController.abort(new TimeoutReason('LLM_ATTEMPT_FIRST_BYTE_TIMEOUT', firstByteTimeoutMs))
          }, firstByteTimeoutMs)
          const markActivity = (): void => {
            if (firstByteTimer !== undefined) {
              firstByteTimer = clearTimer(firstByteTimer)
            }
            attemptIdle.pulse()
          }
          let iterator: AsyncGenerator<StreamChunk> | undefined
          let bufferedUsage: typeof lastFailedUsage
          let committed = false
          let abortedFinish: StreamChunk | undefined
          let failure: LlmFailure | undefined
          let thrown: unknown
          let abandoned = false
          let timedOut: TimeoutReason | undefined
          try {
            try {
              iterator = makeAttempt(keylessAttempt ? undefined : key, attemptSignal, identity.id, markActivity)
            } catch (error) {
              thrown = error
            }
            while (thrown === undefined && iterator !== undefined) {
              let result: IteratorResult<StreamChunk>
              try {
                result = await attemptIdle.next(iterator, { signal: attemptController.signal })
              } catch (error) {
                thrown = error
                const first = timeoutOf(attemptController.signal, 'LLM_ATTEMPT_FIRST_BYTE_TIMEOUT')
                const idle = timeoutOf(attemptIdle.signal, 'LLM_ATTEMPT_IDLE_TIMEOUT')
                if (first !== undefined) { timedOut = first; abandoned = true }
                else if (idle !== undefined) { timedOut = idle; abandoned = true }
                break
              }
              if (result.done) break
              const chunk = result.value
              markActivity()
              if (!committed) {
                if (chunk.type === 'usage') {
                  bufferedUsage = chunk
                  continue
                }
                if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
                  failure = chunk.reason.failure
                  break
                }
                if (chunk.type === 'finish' && chunk.reason.kind === 'aborted') {
                  // A cancelled or timed-out attempt produced no answer: it
                  // never commits, never records success, and never emits the
                  // buffered usage as if the attempt had answered.
                  abortedFinish = chunk
                  break
                }
                committed = true
                engine.recordSuccess(options.provider, identity.id, options.model)
              }
              if (chunk.type === 'usage') {
                // A usage sample may follow committed content; hold it so the
                // terminal finish emits one cumulative report with any failed
                // pooled attempt's billed usage.
                bufferedUsage = chunk
                continue
              }
              if (chunk.type === 'finish') {
                if (chunk.reason.kind === 'error') {
                  const midFailure = chunk.reason.failure
                  const midClassification = classify(midFailure.message, midFailure)
                  // A provider policy refusal is the request's own answer, not
                  // a credential event: leave the identity's counters alone.
                  // A keyless attempt's 401/403 is the route's own answer
                  // (e.g. a free tier that now demands a key), not a
                  // credential failure: there is no key to cool down.
                  const skipEngine = midClassification.failureClass === 'REFUSAL'
                    || (keylessAttempt && midClassification.failureClass === 'AUTH')
                  recordFailureAttempt(
                    identity.id,
                    midClassification.failureClass,
                    midClassification,
                    midFailure.message,
                    midFailure.status,
                    skipEngine,
                  )
                  // Committed output cannot rotate; surface the structured
                  // pool failure on the terminal chunk so the caller can retry
                  // the step.
                  const pool = buildSummary()
                  const midUsage = mergeUsage(lastFailedUsage?.usage, bufferedUsage?.usage)
                  if (midUsage !== undefined) yield { type: 'usage', usage: midUsage }
                  yield {
                    ...chunk,
                    reason: {
                      ...chunk.reason,
                      failure: Object.freeze({ ...midFailure, pool }),
                    },
                  }
                  return
                }
                const finishUsage = mergeUsage(lastFailedUsage?.usage, bufferedUsage?.usage)
                if (finishUsage !== undefined) yield { type: 'usage', usage: finishUsage }
              }
              yield chunk
            }
          } finally {
            firstByteTimer = clearTimer(firstByteTimer)
            attemptIdle[Symbol.dispose]()
            if (iterator !== undefined) {
              if (abandoned) {
                // Never await a demand the deadline already abandoned: an SDK
                // that ignores abort could pin teardown for its own timeout.
                void iterator.return(undefined).catch(() => {})
              } else if (!committed) {
                try {
                  await iterator.return(undefined)
                } catch (_abortedSdkTeardown) {
                  // Rotation owns teardown via attemptController; return-time abort cannot add an outcome.
                }
              }
            }
            attemptController.abort('llm-pi-ai attempt finished')
          }
          const firstByteTimeout = timedOut !== undefined && timedOut.code === 'LLM_ATTEMPT_FIRST_BYTE_TIMEOUT'
            ? timedOut
            : timeoutOf(attemptController.signal, 'LLM_ATTEMPT_FIRST_BYTE_TIMEOUT')
          const idleTimeoutReason = timedOut !== undefined && timedOut.code === 'LLM_ATTEMPT_IDLE_TIMEOUT'
            ? timedOut
            : timeoutOf(attemptIdle.signal, 'LLM_ATTEMPT_IDLE_TIMEOUT')
          const attemptTimeout = firstByteTimeout ?? idleTimeoutReason
          let failureClass: PoolFailureClass | undefined
          let classification: PoolFailureClassification | undefined
          let failureDetail = ''
          let failureFacts: LlmFailure | undefined
          let failureCode: string | undefined
          let failureStatus: number | undefined
          if (attemptTimeout !== undefined) {
            const isFirstByte = attemptTimeout.code === 'LLM_ATTEMPT_FIRST_BYTE_TIMEOUT'
            failureClass = 'UPSTREAM'
            classification = {
              failureClass,
              category: isFirstByte ? 'timeout' : 'idle',
              scope: 'key',
            }
            failureDetail = isFirstByte
              ? `attempt first-byte timeout after ${firstByteTimeoutMs}ms`
              : `attempt idle timeout after ${idleTimeoutMs}ms`
            failureCode = 'TIMEOUT'
          } else if (abortedFinish !== undefined && thrown === undefined && failure === undefined) {
            // Preserve the caller's cancellation as the terminal outcome.
            yield abortedFinish
            return
          } else if (thrown !== undefined) {
            if (options.signal?.aborted === true || upstream.aborted) {
              throw new LlmError('pi-ai request aborted by caller', 'ABORTED', { cause: thrown })
            }
            const thrownLlm = thrownFailure(thrown)
            const detail = thrownLlm?.message
              ?? (thrown instanceof Error ? thrown.message : String(thrown))
            const thrownFacts: PoolFailureFacts = {
              ...thrownLlm?.code === undefined ? {} : { code: thrownLlm.code },
              ...thrownLlm?.status === undefined ? {} : { status: thrownLlm.status },
              ...thrownLlm?.providerRetryAfterMs === undefined
                ? {}
                : { providerRetryAfterMs: thrownLlm.providerRetryAfterMs },
            }
            let classified = classify(detail, thrownFacts)
            if (thrownLlm?.code === 'STREAM_CLOSED' || thrownLlm?.code === 'TRANSPORT') {
              classified = { ...classified, failureClass: 'UPSTREAM', category: 'stream_closed', scope: 'key' }
            } else if (thrownLlm?.code === 'MALFORMED_RESPONSE') {
              classified = { ...classified, failureClass: 'UPSTREAM', category: 'malformed', scope: 'key' }
            } else if (thrownLlm?.code === 'TIMEOUT') {
              classified = { ...classified, failureClass: 'UPSTREAM', category: 'timeout', scope: 'key' }
            }
            classification = classified
            failureClass = classified.failureClass
            failureDetail = detail
            failureFacts = thrownLlm
            failureCode = failureCodeOf(thrown, classified)
          } else if (failure !== undefined) {
            classification = classify(failure.message, failure)
            failureClass = classification.failureClass
            failureDetail = failure.message
            failureFacts = failure
            failureCode = failure.code
            failureStatus = failure.status
          } else if (!committed) {
            classification = { failureClass: 'UPSTREAM', category: 'stream_closed', scope: 'key' }
            failureClass = 'UPSTREAM'
            failureDetail = 'the attempt ended without a terminal event'
            failureCode = 'STREAM_CLOSED'
          } else {
            return
          }
          if (failureClass === undefined || classification === undefined) return
          if (committed) {
            // Output already reached the consumer: never rotate after commit;
            // record the key failure and surface the structured failure.
            const skipEngine = failureClass === 'REFUSAL'
              || failureClass === 'MODEL_UNAVAILABLE'
              || failureClass === 'GATEWAY_OUTAGE'
              || (keylessAttempt && failureClass === 'AUTH')
            recordFailureAttempt(
              identity.id,
              failureClass,
              classification,
              failureDetail,
              failureStatus,
              skipEngine,
            )
            const pool = buildSummary()
            if (thrown instanceof LlmError) {
              throw new LlmError(thrown.failure.message, thrown.failure.code, {
                ...attemptFailureFacts(thrown.failure),
                pool,
                cause: thrown,
              })
            }
            throw new LlmError(failureDetail, failureCode ?? 'UNKNOWN', {
              ...attemptFailureFacts(failureFacts),
              pool,
              ...thrown === undefined ? {} : { cause: thrown },
            })
          }
          // A structured policy refusal is terminal and request-scoped: no
          // rotation, no cooldown, and no identity counters change. Keep the
          // provider's original message, code, status, and request id.
          if (failureClass === 'REFUSAL') {
            recordFailureAttempt(
              identity.id,
              failureClass,
              classification,
              failureDetail,
              failureStatus,
              true,
            )
            const terminalUsage = mergeUsage(lastFailedUsage?.usage, bufferedUsage?.usage)
            if (terminalUsage !== undefined) yield { type: 'usage', usage: terminalUsage }
            throwAttemptFailure(
              failure?.message ?? failureDetail,
              failure?.code ?? POLICY_REFUSAL_CODE,
              failure,
              buildSummary(),
            )
          }
          // A keyless attempt has no credential to rotate or cool: a 401/403
          // is the route's own answer (e.g. a free tier that now demands a
          // key), so it ends the request terminally instead of burning pool
          // identities.
          if (keylessAttempt && failureClass === 'AUTH') {
            recordFailureAttempt(
              identity.id,
              failureClass,
              classification,
              failureDetail,
              failureStatus,
              true,
            )
            const terminalUsage = mergeUsage(lastFailedUsage?.usage, bufferedUsage?.usage)
            if (terminalUsage !== undefined) yield { type: 'usage', usage: terminalUsage }
            throwAttemptFailure(
              `llm-pi-ai: keyless provider "${options.provider}" answered an auth failure (AUTH):`
              + ` ${failureDetail}`,
              'AUTH',
              failure,
              buildSummary(),
            )
          }
          // A 429 without reset information may be one key's limit or a refusal
          // of the request, so every key gets its attempt first. After the last
          // key, a short cooldown that followed such an answer, or any further
          // one on the runtime's retry (`rateLimitRefused`), ends the route. A
          // longer reset is a real window and keeps its normal handling.
          const rateLimitAnswer = failureClass === 'QUOTA'
            || classification.category === 'rate_limit' || classification.category === 'quota'
          const noResetRateLimit = rateLimitAnswer
            && classification.resetHintMs === undefined
            && (failureStatus === 429 || failure?.status === 429 || failureFacts?.status === 429
              || /\b429\b/.test(failureDetail))
          const resetHint = classification.resetHintMs
          const refusedRateLimit = rateLimitAnswer && attempts >= maxAttempts
            && (resetHint ?? 0) <= REFUSAL_COOLDOWN_MAX_MS
            && (options.rateLimitRefused === true || (noResetRateLimitSeen && resetHint !== undefined))
          if (refusedRateLimit) {
            recordFailureAttempt(
              identity.id,
              failureClass,
              classification,
              failureDetail,
              failureStatus,
              true,
            )
            const terminalUsage = mergeUsage(lastFailedUsage?.usage, bufferedUsage?.usage)
            if (terminalUsage !== undefined) yield { type: 'usage', usage: terminalUsage }
            const base = failure ?? failureFacts ?? { message: failureDetail, code: 'RATE_LIMIT' }
            const refused = rateLimitRefusedFailure(base, options.provider, options.model)
            throw new LlmError(refused.message, refused.code, {
              ...attemptFailureFacts(refused),
              pool: buildSummary(),
              cause: failure ?? failureFacts,
            })
          }
          if (noResetRateLimit) noResetRateLimitSeen = true
          if (failureFacts !== undefined) lastFailureFacts = failureFacts
          if (!ROTATING_CLASSES.has(failureClass)) {
            // GATEWAY_OUTAGE / MODEL_UNAVAILABLE / INVALID_REQUEST / POLICY:
            // rotating cannot help — every identity hits the same gateway,
            // payload, retired/region-blocked model, or route-wide server
            // policy. Model-scope failures never cool keys. POLICY is
            // OpenCode's free-tier client gate, which is a property of the
            // route itself and keeps its terminal code and explanation.
            const skipEngine = failureClass === 'MODEL_UNAVAILABLE'
              || failureClass === 'GATEWAY_OUTAGE'
            recordFailureAttempt(
              identity.id,
              failureClass,
              classification,
              failureDetail,
              failureStatus,
              skipEngine,
            )
            lastFailure = failureDetail
            const terminalUsage = mergeUsage(lastFailedUsage?.usage, bufferedUsage?.usage)
            if (terminalUsage !== undefined) yield { type: 'usage', usage: terminalUsage }
            throwAttemptFailure(
              `llm-pi-ai: provider "${options.provider}" request failed without failover (${failureClass}): ${lastFailure}`
              + (failureClass === 'POLICY' ? ` — ${FREE_TIER_GATED_EXPLANATION}` : ''),
              failureClass === 'MODEL_UNAVAILABLE' || failureClass === 'GATEWAY_OUTAGE'
                ? 'PROVIDER_MODEL_OUTAGE'
                : failureClass === 'POLICY' ? FREE_TIER_GATED_CODE
                  : failureClass === 'INVALID_REQUEST' ? 'INVALID_REQUEST'
                    : failure?.code ?? failureClass,
              failure ?? failureFacts,
              buildSummary(),
            )
          }
          recordFailureAttempt(
            identity.id,
            failureClass,
            classification,
            failureDetail,
            failureStatus,
          )
          lastFailure = failureDetail
          lastFailureFacts = failureFacts
          const mergedFailureUsage = mergeUsage(lastFailedUsage?.usage, bufferedUsage?.usage)
          if (mergedFailureUsage !== undefined) lastFailedUsage = { type: 'usage', usage: mergedFailureUsage }
          // A rotation the pool will actually make: another resolvable identity
          // remains and the attempt budget has not elapsed. The record is
          // durable before the next identity starts, so a caller sees the
          // rotation even when a later attempt answers.
          const nextIdentity = attempts < maxAttempts ? resolvableOrder[attempts] : undefined
          const rotating = nextIdentity !== undefined
          if (rotating && options.sessionId !== undefined) {
            const carried = failure ?? failureFacts
            appendAttemptFailedRecord(this.config.attemptRecords?.(), options.sessionId, Object.freeze({
              provider: options.provider,
              model: options.model,
              identity: identity.id,
              code: carried?.code ?? failureCode ?? 'UNKNOWN',
              message: carried?.message ?? (failureDetail.length > 0 ? failureDetail : 'the attempt ended without a terminal failure event'),
              next: Object.freeze({ identity: nextIdentity.id }),
              ...carried?.status === undefined ? {} : { status: carried.status },
              ...carried?.providerRetryAfterMs === undefined
                ? {}
                : { providerRetryAfterMs: carried.providerRetryAfterMs },
              ...carried?.providerRetryAfterSource === undefined
                ? {}
                : { providerRetryAfterSource: carried.providerRetryAfterSource },
            }))
          }
          attemptController.abort('llm-pi-ai pool rotated to the next identity')
          this.config.log?.(
            `llm-pi-ai: provider "${options.provider}" identity "${identity.id}" failed (${failureClass});`
            + (rotating ? ' rotating' : ' no attempts left'),
          )
          if (failureClass === 'CAPACITY' && rotating) {
            const peekOrder = engine.orderFor(options.provider, profile.pool.identities, options.model, profile.pool.strategy, true)
            const othersHealthy = peekOrder.some(candidate2 => candidate2.id !== identity.id
              && engine.cooldownRemaining(options.provider, candidate2.id, options.model) === 0)
            if (!othersHealthy) {
              const snap = engine.snapshot(options.provider)
              const state = snap[identity.id]?.[options.model]
              const consecutive = state?.consecutiveFailures ?? 1
              const tierIdx = Math.min(Math.max(0, consecutive - 1), CAPACITY_BACKOFF_TIERS_MS.length - 1)
              const tierMs = CAPACITY_BACKOFF_TIERS_MS[tierIdx] ?? CAPACITY_BACKOFF_TIERS_MS[0] ?? 5000
              // Never let the courtesy delay consume the request budget: a tier
              // that does not fit inside the remaining deadline is skipped, so
              // the remaining identities are still attempted before the
              // deadline instead of being skipped after a 60 s sleep.
              const remainingMs = deadline - now()
              if (tierMs < remainingMs) {
                await engine.backoff(tierMs, upstream)
              }
            }
          }
        }
        // Enriched exhausted error with per-identity reset times, last error,
        // and soonest reset — so the operator can see WHY each key failed
        // (e.g. prio-1 got a 500, not a quota error).
        {
          const snap = engine.snapshot(options.provider)
          const perIdentity = profile.pool.identities.map((ident) => {
            const remaining = engine.cooldownRemaining(options.provider, ident.id, options.model)
            const until = snap[ident.id]?.[options.model]?.cooldownUntil
            const lastError = snap[ident.id]?.[options.model]?.lastError
            const errSuffix = lastError !== undefined ? `, last: ${lastError.slice(0, 120)}` : ''
            if (remaining > 0 && until) {
              return `${ident.id} cooldown until ${new Date(until).toISOString()} (${Math.ceil(remaining / 1000)}s${errSuffix})`
            } else if (remaining > 0) {
              return `${ident.id} cooling ${Math.ceil(remaining / 1000)}s${errSuffix}`
            } else {
              return `${ident.id} ready${errSuffix}`
            }
          }).join(', ')
          let soonestMs: number | undefined
          for (const ident of profile.pool.identities) {
            const rem = engine.cooldownRemaining(options.provider, ident.id, options.model)
            if (rem > 0 && (soonestMs === undefined || rem < soonestMs)) soonestMs = rem
          }
          const sortedByPriority = [...profile.pool.identities]
            .filter(i => i.enabled !== false)
            .sort((a, b) => (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER))
          const prio1 = sortedByPriority[0]
          const prio1Until = prio1 ? snap[prio1.id]?.[options.model]?.cooldownUntil : undefined
          const prio1Remaining = prio1 ? engine.cooldownRemaining(options.provider, prio1.id, options.model) : 0
          // Wording matters: this diagnostic is not a provider reset hint, so
          // it must never say "reset in <duration>" — the llm seam's message
          // parser would read our own summary as a provider-supplied window.
          let enriched = `llm-pi-ai: provider "${options.provider}" exhausted its credential pool after ${attempts} attempt(s): ${lastFailure}`
          if (soonestMs !== undefined) {
            enriched += ` (soonest cooldown ${Math.ceil(soonestMs / 1000)}s`
            if (prio1) {
              if (prio1Until) {
                enriched += `, prio-1 ${prio1.id} cooldown until ${new Date(prio1Until).toISOString()}`
              } else if (prio1Remaining > 0) {
                enriched += `, prio-1 ${prio1.id} cooling ${Math.ceil(prio1Remaining / 1000)}s`
              } else {
                enriched += `, prio-1 ${prio1.id} ready`
              }
            }
            enriched += `; ${perIdentity})`
          } else {
            enriched += ` (${perIdentity})`
          }
          // Name the entitlement cause honestly: an all-gated pool is not a
          // generic outage, and a mixed pool should still say how many
          // identities the plan gate blocked.
          const entitlementAttempts = attemptRecords
            .filter(record => record.failureClass === 'ENTITLEMENT').length
          if (entitlementAttempts > 0) {
            enriched += entitlementAttempts === attemptRecords.length
              ? ` — ${ENTITLEMENT_GATED_EXPLANATION}`
              : ` — ${entitlementAttempts} of ${attemptRecords.length} attempts were entitlement-gated`
          }
          if (lastFailedUsage !== undefined) yield lastFailedUsage
          throwAttemptFailure(enriched, 'PROVIDER_POOL_EXHAUSTED', lastFailureFacts, buildSummary())
        }
      }

      // Response body bytes count as provider activity even when pi-ai renders
      // them as no event: gateways keep healthy streams open with SSE comments
      // and providers send empty reasoning updates. The stable signal ends the
      // reporting as soon as the caller aborts or the idle watchdog fires.
      const capture = captureResponse(model.api, {
        onStreamActivity: () => { watchdog.pulse(); reportAttemptActivity(options.signal) },
        activitySignal: watchdog.signal,
      })
      const events = snapshot.models.streamSimple(model, sentContext, {
        ...attemptOptions(apiKey, undefined, capture.fetch),
        signal: watchdog.signal,
      })
      const iterator = withPlanReset(toStreamChunks(
        events,
        model.contextWindow,
        options.signal,
        model.id,
        capture.facts,
        responseDigest,
      ), profile, apiKey)
      let exhausted = false
      try {
        while (true) {
          const result = await watchdog.next(iterator)
          const timeout = timeoutOf(watchdog.signal, 'LLM_STREAM_IDLE_TIMEOUT')
          if (timeout !== undefined) throw timeout
          if (result.done) {
            exhausted = true
            return
          }
          yield result.value
        }
      } finally {
        if (!exhausted) {
          consumer.abort('pi-ai stream consumer stopped')
          try {
            await iterator.return(undefined)
          } catch (_abortedSdkTeardown) {
            // The stable signal already owns SDK termination; return-time abort cannot add an outcome.
          }
        }
      }    } catch (error: unknown) {
      if (timeoutOf(watchdog.signal, 'LLM_STREAM_IDLE_TIMEOUT') !== undefined) {
        throw new LlmError(`pi-ai stream idle timeout after ${streamIdleTimeoutMs}ms`, 'TIMEOUT', { cause: error })
      }
      if (options.signal?.aborted) {
        throw new LlmError('pi-ai request aborted by caller', 'ABORTED', { cause: error })
      }
      throw error
    } finally {
      consumer.abort('pi-ai stream consumer stopped')
    }
  }
}
