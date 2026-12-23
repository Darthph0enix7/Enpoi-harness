/**
 * Materialization of one provider route's model catalog. The installed pi-ai
 * catalog supplies defaults keyed by model id, and a profile's own model
 * entries override them field by field, so a route naming a catalog provider
 * stays configuration-free while a route pi-ai has never heard of is fully
 * describable from `cordis.patch.yml`.
 *
 * Strict resolution rejects unserviceable models before settings writes.
 * Deferred resolution retains their diagnostics so stored catalog drift does
 * not prevent inspection, repair, or requests to independently valid models.
 *
 * @module dsh-llm-pi-ai/catalog
 */

import { builtinProviders, getAllBuiltinModels, getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import type { BuiltinProvider } from '@earendil-works/pi-ai/providers/all'
import {
  isLlmNativeFileEncoder,
  isLlmNativeFileEncoderCompatible,
  isLlmNativeFileMimeType,
  LLM_NATIVE_FILE_ENCODERS,
  LLM_NATIVE_FILE_MIME_TYPES,
  validateLlmNativeFileInputs,
} from '@deepseek-ai/dsh-llm'
import type {
  LlmNativeFileEncoder,
  LlmNativeFileInputs,
  LlmNativeFileMimeType,
  LlmNativeFileTokenReserve,
  ModelModality,
} from '@deepseek-ai/dsh-llm'
import {
  allOfferedCompatFields,
  compatGate,
  compatProtocols,
  declaredCompatField,
  offeredCompatFields,
} from './compat.ts'
import type { OfferedCompatField } from './compat.ts'
import type { DiscoveredModelRecord } from './discovered.ts'
import type {
  AnthropicMessagesCompat,
  Api,
  BedrockCompat,
  ChatTemplateKwargValue,
  GoogleCompat,
  Model,
  ModelCost,
  ModelThinkingLevel,
  OpenAICompletionsCompat,
  OpenAIResponsesCompat,
  Provider,
  ThinkingLevelMap,
} from '@earendil-works/pi-ai'

/**
 * Pricing for a model the installed catalog does not describe. The harness
 * never reads pi-ai's cost metadata — `replay.ts` zeroes it and no consumer
 * reports spend — so this is the absence of a fact, not a configurable rate.
 */
const NO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

/**
 * Largest share of a model's window a configured output cap may reserve before
 * it stops reading as a request budget. An output capability can legitimately
 * fill the window (discovered free models advertise 90%+), and persisting that
 * capability into a model entry must not turn every request into a reservation
 * that leaves the prompt almost nothing. Above this share the value sizes the
 * model only; the request cap falls back to the route's own bounded default.
 */
const MAX_REQUEST_CAP_WINDOW_RATIO = 0.25

/**
 * Resolve the per-request output cap a configured model entry chooses.
 *
 * A small explicit cap is a deployment decision and survives untouched. A cap
 * that consumes most of the window is indistinguishable from the model's output
 * capability, so it is bounded by both the route's `defaultMaxTokens` and a
 * quarter of the window. This keeps adapter-default requests from reserving the
 * model's full completion capability and collapsing compaction pressure.
 *
 * The persisted model entry is the origin: provider sync writes the discovered
 * output capability into `models[].maxTokens`, which `resolveRouteModels` would
 * otherwise treat as an explicit request cap. Keeping the capability on the
 * pi-ai model (for sizing and display) while bounding this seam preserves both
 * roles instead of dropping the capability from the stored route.
 * @param capability - output capability the entry or override declared.
 * @param contextWindow - resolved combined window for the same model.
 * @param routeDefault - the route's configured request default.
 * @returns the bounded per-request cap.
 */
function requestCapTokens(capability: number, contextWindow: number, routeDefault: number): number {
  const ceiling = Math.max(1, Math.min(routeDefault, Math.floor(contextWindow * MAX_REQUEST_CAP_WINDOW_RATIO)))
  return Math.min(capability, ceiling)
}

/**
 * pi-ai's own request modalities. The `Record` key type is the upstream drift
 * gate: a pi-ai upgrade that adds or removes a wire modality fails compilation
 * here naming the drifted key, instead of silently changing what can reach a
 * request.
 */
const PI_AI_WIRE_MODALITY_GATE: Record<Model<Api>['input'][number], true> = {
  text: true,
  image: true,
}

/** Every modality pi-ai's request type can carry. */
const PI_AI_WIRE_MODALITIES = Object.keys(PI_AI_WIRE_MODALITY_GATE) as readonly Model<Api>['input'][number][]

/**
 * Every request modality a profile may declare: pi-ai's wire modalities plus
 * the disclosure-side tokens provider catalogs publish (`audio`, `video`,
 * `pdf` — models.dev's vocabulary, carried by {@link ModelModality}). The
 * `Record` key type is a drift gate: a pi-ai upgrade that adds or removes a
 * wire modality fails compilation here naming the drifted key, instead of
 * silently narrowing what a profile may declare.
 */
export type PiAiModality = Model<Api>['input'][number] | ModelModality

/** Every request modality a profile may declare. */
const MODALITY_GATE: Record<PiAiModality, true> = {
  ...PI_AI_WIRE_MODALITY_GATE,
  audio: true,
  video: true,
  pdf: true,
}

/** Every request modality a profile may declare. */
export const MODALITIES = Object.keys(MODALITY_GATE) as readonly PiAiModality[]

/**
 * Narrow declared modalities to the wire tokens pi-ai's request type carries.
 * A declaration naming only disclosure-side tokens (`audio`, `video`, `pdf`)
 * still takes text — the floor every supported protocol carries — while the
 * declared list itself stays stored in configuration and the discovered cache.
 * @param modalities - the declared modalities.
 * @returns the request input list pi-ai's model type accepts.
 */
function wireInput(modalities: readonly PiAiModality[]): Model<Api>['input'] {
  const wire = modalities.filter((modality): modality is Model<Api>['input'][number] =>
    PI_AI_WIRE_MODALITIES.some(wireModality => wireModality === modality))
  return wire.length > 0 ? wire : ['text']
}

/**
 * One entry's modality list, or `undefined` when it states no answer. Absent
 * and empty mean the same thing — `[]` describes a model that accepts nothing
 * and could serve no request — which is what makes an entry naming a catalog
 * model without declaring modalities keep the catalog's, since the config
 * schema materializes `[]` for an absent array.
 * @param configured - the list a `models` or `modelOverrides` entry supplied.
 * @returns the declared modalities, or `undefined` to ask the next level.
 */
function declaredInput(configured: readonly PiAiModality[] | undefined): PiAiModality[] | undefined {
  return configured === undefined || configured.length === 0 ? undefined : [...configured]
}

/**
 * Every pi-ai thinking level, in pi-ai's canonical escalation order. The
 * `Record` key type is a drift gate: a pi-ai upgrade that adds or removes a
 * level fails compilation here naming the drifted key, instead of silently
 * narrowing what a profile may declare.
 */
const THINKING_LEVEL_GATE: Record<ModelThinkingLevel, true> = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
}

/** Every pi-ai thinking level a profile may declare, in escalation order. */
export const THINKING_LEVELS = Object.keys(THINKING_LEVEL_GATE) as readonly ModelThinkingLevel[]

/** One reasoning-dispatch wire format a profile may name. */
export type PiAiThinkingFormat = NonNullable<OpenAICompletionsCompat['thinkingFormat']>

/**
 * The nameable reasoning-dispatch formats, most-reached first. The `Record`
 * key type is a drift gate: an upstream format addition fails compilation
 * here until it is named, so the offer never silently lags the upstream set.
 * The two `chat-template` variants are nameable because
 * {@link PiAiCompatProfile.chatTemplateKwargs} carries their kwargs;
 * `baseten` is nameable because {@link PiAiCompatProfile.chatTemplateArgs}
 * carries its arguments.
 */
const THINKING_FORMAT_GATE: Record<PiAiThinkingFormat, true> = {
  'openai': true,
  'deepseek': true,
  'openrouter': true,
  'together': true,
  'baseten': true,
  'zai': true,
  'qwen': true,
  'chat-template': true,
  'qwen-chat-template': true,
  'string-thinking': true,
  'ant-ling': true,
}

/** Reasoning-dispatch wire formats a profile may name, most-reached first. */
export const SUPPORTED_THINKING_FORMATS = Object.keys(THINKING_FORMAT_GATE) as readonly PiAiThinkingFormat[]

/** The output-cap field spellings pi-ai accepts. */
export type PiAiMaxTokensField = NonNullable<OpenAICompletionsCompat['maxTokensField']>

/** Drift gate over {@link PiAiMaxTokensField}; an upstream spelling added here fails compilation until named. */
const MAX_TOKENS_FIELD_GATE: Record<PiAiMaxTokensField, true> = {
  max_completion_tokens: true,
  max_tokens: true,
}

/** The output-cap field spellings a profile may name. */
export const MAX_TOKENS_FIELDS = Object.keys(MAX_TOKENS_FIELD_GATE) as readonly PiAiMaxTokensField[]

/** The reasoning-budget field spellings pi-ai accepts. */
export type PiAiThinkingTokenBudgetField = NonNullable<OpenAICompletionsCompat['thinkingTokenBudgetField']>

/** An upstream reasoning-budget spelling must be classified before it can be configured. */
const THINKING_TOKEN_BUDGET_FIELD_GATE: Record<PiAiThinkingTokenBudgetField, true> = {
  thinking_token_budget: true,
  thinking_budget: true,
  thinking_budget_tokens: true,
}

/** The reasoning-budget field spellings a profile may name. */
export const THINKING_TOKEN_BUDGET_FIELDS = Object.keys(THINKING_TOKEN_BUDGET_FIELD_GATE) as readonly PiAiThinkingTokenBudgetField[]

/** The prompt-cache marker conventions pi-ai accepts. */
export type PiAiCacheControlFormat = NonNullable<OpenAICompletionsCompat['cacheControlFormat']>

/** Drift gate over {@link PiAiCacheControlFormat}; a new upstream convention fails compilation until named. */
const CACHE_CONTROL_FORMAT_GATE: Record<PiAiCacheControlFormat, true> = {
  anthropic: true,
}

/** The prompt-cache marker conventions a profile may name. */
export const CACHE_CONTROL_FORMATS = Object.keys(CACHE_CONTROL_FORMAT_GATE) as readonly PiAiCacheControlFormat[]

/** The request-state placeholders a `chat_template_kwargs` value may name. */
export type PiAiChatTemplateVar = Extract<ChatTemplateKwargValue, { $var: string }>['$var']

/** Drift gate over {@link PiAiChatTemplateVar}; a new upstream placeholder fails compilation until named. */
const CHAT_TEMPLATE_VAR_GATE: Record<PiAiChatTemplateVar, true> = {
  'thinking.enabled': true,
  'thinking.effort': true,
  'thinking.budget': true,
}

/** The request-state placeholders a profile may name. */
export const CHAT_TEMPLATE_VARS = Object.keys(CHAT_TEMPLATE_VAR_GATE) as readonly PiAiChatTemplateVar[]

let providerIndex: Map<string, Provider> | undefined

/**
 * Whether this adapter serves one installed catalog provider. It dispatches
 * chat requests only, so a provider whose catalog lists models but no chat
 * model (image-generation or classifier models alone) is not a catalog route;
 * a provider whose catalog lists no models at all stays one.
 * @param provider - the installed provider.
 * @returns whether the provider ships a chat model or lists no models.
 */
function servesChat(provider: Provider): boolean {
  const id = provider.id as BuiltinProvider
  return getBuiltinModels(id).length > 0 || getAllBuiltinModels(id).length === 0
}

/**
 * Installed catalog providers this adapter serves, by id, constructed once.
 * Each entry owns the API implementations for its own models, which is why a
 * catalog route reuses this provider instead of being rebuilt from parts.
 * @returns the catalog provider index, in catalog order.
 */
function catalogProviders(): Map<string, Provider> {
  providerIndex ??= new Map(builtinProviders().filter(servesChat).map(provider => [provider.id, provider]))
  return providerIndex
}

/**
 * The installed catalog provider for one route, when pi-ai ships one.
 * @param provider - provider route key.
 * @returns the catalog provider, or `undefined` for a route pi-ai does not ship.
 */
export function catalogProvider(provider: string): Provider | undefined {
  return catalogProviders().get(provider)
}

/**
 * Every provider route the installed pi-ai catalog ships and this adapter
 * serves: a provider whose catalog lists models but no chat model is left out.
 * @returns the catalog provider ids, in catalog order.
 */
export function catalogProviderIds(): readonly string[] {
  return [...catalogProviders().keys()]
}

/**
 * The installed catalog models for one route, indexed by model id.
 * @param provider - provider route key.
 * @returns catalog models by id; empty for a route pi-ai does not ship.
 */
export function catalogModels(provider: string): Map<string, Model<Api>> {
  if (!catalogProviders().has(provider)) return new Map()
  const models = getBuiltinModels(provider as BuiltinProvider) as Model<Api>[]
  return new Map(models.map(model => [model.id, model]))
}

/**
 * Selectable reasoning efforts for one model: each key is a level the model
 * offers (and selectors show), and its value is the wire spelling dispatch
 * sends for it. `off` alone may leave its value empty — "supported, send
 * nothing" — because for most providers not thinking is the parameter's
 * absence; every other declared level must name a wire value. A level absent
 * from the dict is not offered.
 */
export type PiAiReasoningEfforts = Partial<Record<ModelThinkingLevel, string | null>>

/**
 * pi-ai wire-compatibility switches, set on the route (its models' default) or
 * per model (winning over the route, field by field).
 *
 * pi-ai decides each of these from the provider id and baseURL when no layer
 * sets it, and a private gateway's URL says nothing: for an endpoint it does
 * not recognize the detection answers as though it were OpenAI itself, which
 * is wrong for most OpenAI-compatible gateways. So every field here is one a
 * deployment must be able to state because nothing can infer it, while the
 * fields pi-ai's catalog sets for a named vendor stay withheld.
 *
 * A field belongs to the protocols whose upstream compat type declares it: a
 * model-level switch its protocol does not take fails resolution, and a
 * route-level one skips past models it cannot fit. "The three Responses
 * protocols" below means `openai-responses`, `azure-openai-responses`, and
 * `openai-codex-responses`, which pi-ai gives one shared compat type, so a
 * switch settable on one is settable on all three.
 */
export interface PiAiCompatProfile {
  /** Whether the endpoint accepts `store`; `openai-completions`. */
  supportsStore?: boolean
  /**
   * Whether the endpoint accepts the `developer` role for the system prompt,
   * which pi-ai sends only to a reasoning model; `false` keeps `system`.
   * `openai-completions` and the three Responses protocols.
   */
  supportsDeveloperRole?: boolean
  /** Whether the endpoint accepts `reasoning_effort`; `openai-completions`. */
  supportsReasoningEffort?: boolean
  /** Whether the endpoint accepts `stream_options: {include_usage: true}`; `openai-completions`. */
  supportsUsageInStreaming?: boolean
  /**
   * Whether streams include `finish_reason`; `false` lets pi-ai infer the
   * terminal reason when the stream ends; `openai-completions`.
   */
  supportsFinishReason?: boolean
  /** Which output-cap field the endpoint reads; `openai-completions`. */
  maxTokensField?: NonNullable<OpenAICompletionsCompat['maxTokensField']>
  /** Whether tool results must carry `name`; `openai-completions`. */
  requiresToolResultName?: boolean
  /** Whether a user message after tool results needs an assistant message between; `openai-completions`. */
  requiresAssistantAfterToolResult?: boolean
  /** Whether replayed assistant messages without text send `""` instead of `null`; `openai-completions`. */
  requiresNonNullAssistantContent?: boolean
  /** Whether requests without tools send `tools: []` when tool history exists; `openai-completions`. */
  requiresToolsWithToolHistory?: boolean
  /** Whether thinking blocks must travel as text in `<thinking>` delimiters; `openai-completions`. */
  requiresThinkingAsText?: boolean
  /** Whether replayed assistant messages need an empty `reasoning_content` while reasoning is on; `openai-completions`. */
  requiresReasoningContentOnAssistantMessages?: boolean
  /** Reasoning parameter format the endpoint expects; `openai-completions`. */
  thinkingFormat?: PiAiThinkingFormat
  /**
   * Kwargs sent as `chat_template_kwargs`, which pi-ai reads only under the
   * two `chat-template` thinking formats; `openai-completions`. Nothing checks
   * that pairing: the format in force may come from the installed catalog
   * entry or from pi-ai's own baseURL detection, neither of which resolution
   * can read, so kwargs set beside another format are sent nowhere.
   */
  chatTemplateKwargs?: NonNullable<OpenAICompletionsCompat['chatTemplateKwargs']>
  /** Arguments sent as `chat_template_args` under the `baseten` thinking format; `openai-completions`. */
  chatTemplateArgs?: NonNullable<OpenAICompletionsCompat['chatTemplateArgs']>
  /** Alias for `thinkingTokenBudgetField: "thinking_token_budget"`; an explicit field wins. `openai-completions`. */
  supportsThinkingTokenBudget?: boolean
  /** Request field carrying the reasoning budget from `thinkingBudgets`; omitted unless configured. `openai-completions`. */
  thinkingTokenBudgetField?: PiAiThinkingTokenBudgetField
  /** vLLM scheduler `priority`; lower runs earlier, and the server must enable priority scheduling. Omitted unless configured. */
  vllmPriority?: number
  /** Whether `openai-responses` accepts `max_output_tokens`; `false` omits it. Azure and Codex ignore this shared compat field. */
  supportsMaxOutputTokens?: boolean
  /**
   * Whether the endpoint accepts `strict` in tool definitions;
   * `openai-completions`, the three Responses protocols, `bedrock-converse-stream`.
   */
  supportsStrictMode?: boolean
  /** Prompt-cache marker convention; `openai-completions`. */
  cacheControlFormat?: NonNullable<OpenAICompletionsCompat['cacheControlFormat']>
  /** Whether `prompt_cache_key` is auto, always, or never sent; `openai-completions` and the three Responses protocols. */
  promptCacheKeyMode?: NonNullable<OpenAICompletionsCompat['promptCacheKeyMode']>
  /**
   * Upstream providers a Vercel AI Gateway route may use: `only` restricts,
   * `order` prefers. Sent as `providerOptions.gateway`; `openai-completions`.
   */
  vercelGatewayRouting?: NonNullable<OpenAICompletionsCompat['vercelGatewayRouting']>
  /**
   * Whether the endpoint accepts long prompt-cache retention;
   * `openai-completions`, the three Responses protocols, `anthropic-messages`.
   */
  supportsLongCacheRetention?: boolean
  /** Whether the endpoint accepts per-tool `eager_input_streaming`; `anthropic-messages`. */
  supportsEagerToolInputStreaming?: boolean
  /** Whether the endpoint accepts `cache_control` on tool definitions; `anthropic-messages`. */
  supportsCacheControlOnTools?: boolean
  /** Whether the endpoint accepts the `temperature` request field; `anthropic-messages`. */
  supportsTemperature?: boolean
  /** Whether to force adaptive thinking regardless of model id; `anthropic-messages`. */
  forceAdaptiveThinking?: boolean
  /** Whether to replay an empty thinking signature instead of converting thinking to text; `anthropic-messages`. */
  allowEmptySignature?: boolean
  /** Whether the endpoint accepts Anthropic strict tool schemas; `anthropic-messages`. */
  supportsStrictTools?: boolean
  /** Whether the endpoint supports Anthropic message threads, which continue a session's conversation; `anthropic-messages`. */
  supportsMessageThreads?: boolean
  /** How Gemini accepts its thinking setting: `level` or `budget`; `google-generative-ai` and `google-vertex`. */
  thinkingConfig?: NonNullable<GoogleCompat['thinkingConfig']>
  /** Whether Gemini function calls and responses must carry the tool call ID; `google-generative-ai` and `google-vertex`. */
  requiresToolCallId?: boolean
}

/** Compile-time constraint that `T` is `never`. */
type AssertNever<T extends never> = T

/**
 * Proof that every documented field is one a gate offers. A field the profile
 * declares past the gates fails compilation with its own name in the error.
 */
export type EveryProfileFieldIsOffered = AssertNever<Exclude<keyof PiAiCompatProfile, OfferedCompatField>>

/**
 * Proof that every offered field is documented. A gate entry flipped to
 * `offer` without a profile field fails compilation with its own name in the
 * error, which is the half a schema alone cannot catch.
 */
export type EveryOfferedFieldIsDocumented = AssertNever<Exclude<OfferedCompatField, keyof PiAiCompatProfile>>

/** Compile-time constraint that `T` is `true`. */
type AssertTrue<T extends true> = T

/** Every compat type a gate classifies, merged so one `Pick` reaches all offered fields. */
type UpstreamCompat = OpenAICompletionsCompat & OpenAIResponsesCompat & AnthropicMessagesCompat & BedrockCompat & GoogleCompat

/**
 * Proof that each documented field carries its upstream type, not a hand-copied
 * restatement of it. The name gates above pin *which* fields exist; this pins
 * their types, in both directions because each catches a different drift. A
 * profile field wider than upstream accepts a value the provider rejects, and
 * `resolveModelCompat`'s cast to `ModelCompat` would hide it; a narrower one
 * refuses a value the provider accepts, which is how an upgrade that widens a
 * union would otherwise leave configuration silently behind.
 */
type OfferedUpstreamCompat = { [K in OfferedCompatField]: Exclude<UpstreamCompat[K], undefined> }

export type EveryProfileFieldMatchesUpstream = AssertTrue<
  PiAiCompatProfile extends Partial<OfferedUpstreamCompat>
    ? Partial<OfferedUpstreamCompat> extends PiAiCompatProfile ? true : false
    : false
>

/**
 * The compat entries a profile actually set.
 *
 * schemastery materializes an absent dict as `{}` — the behavior
 * `reasoningEfforts` works around with a union — so every parsed profile
 * carries both template-argument keys whether or not anyone wrote them. An
 * empty one states nothing here: it would send no arguments, which is exactly
 * what leaving the field out does, so absent and empty are the same request
 * and neither may make a route look like it configured a switch. A valueless
 * scalar is the other thing schemastery lets through, and it is refused by
 * {@link assertOfferedCompatFields} before this runs rather than filtered.
 * @param compat - the configured switches, when any.
 * @returns the entries carrying a value, in declaration order.
 */
function configuredCompatEntries(compat: PiAiCompatProfile | undefined): readonly (readonly [string, unknown])[] {
  return Object.entries(compat ?? {}).flatMap(([field, value]) => {
    const empty = typeof value === 'object' && value !== null && !Array.isArray(value)
      && Object.keys(value as object).length === 0
    return empty ? [] : [[field, value] as const]
  })
}

/**
 * Reject a compat key no protocol offers. Runs before any protocol is
 * resolved, so a withheld field or a misspelling fails even on a route whose
 * models never reach the protocol that would have taken it — the alternative
 * being the silent drop that let an unreadable switch look applied.
 * @param provider - provider route key, for diagnostics.
 * @param site - the configuration site, for diagnostics.
 * @param compat - the configured switches, when any.
 * @throws Error naming the offending key.
 */
function assertOfferedCompatFields(
  provider: string,
  site: string,
  compat: PiAiCompatProfile | undefined,
): void {
  // Every key, not only the ones carrying a value: a withheld or undeclared
  // name is never in the schema, so schemastery cannot have materialized it —
  // whatever its value, a person wrote it and expects it to do something.
  for (const [field, value] of Object.entries(compat ?? {})) {
    // The name is judged before the value, so a withheld or misspelled key
    // written bare is refused for being that name rather than for being empty:
    // the other order sends someone to supply a value the key would be refused
    // with anyway.
    if (compatProtocols(field).length === 0) {
      const declared = declaredCompatField(field)
      if (declared) {
        invalid(provider, `${site} sets compat "${field}", which is not configurable here: pi-ai's installed`
          + ' catalog sets it for the vendors that need it, so name that provider as the route instead')
      }
      invalid(provider, `${site} sets compat "${field}", which no wire protocol declares; the configurable`
        + ` switches are ${allOfferedCompatFields().join(', ')}`)
    }
    // A valueless key (`supportsDeveloperRole:`) survives schemastery, which
    // passes nullable data through before any member schema runs — the same
    // behavior `reasoningEfforts` documents — and a `cordis.yml` entry may
    // reach the same state through `!!js undefined`. Either way the key is
    // kept, so carrying it forward writes nothing over whatever the next layer
    // resolved, leaving pi-ai's `??` at its baseURL detection: the "written but
    // not applied" outcome this surface exists to refuse.
    if (value == null) {
      invalid(provider, `${site} sets compat "${field}" with no value; give it one, or remove the key to`
        + ' leave the field to the next layer — the installed catalog entry, then pi-ai\'s own detection')
    }
  }
}

/** Native-file encoders and the wire protocols each is valid on. */
const NATIVE_FILE_ENCODER_APIS: Readonly<Record<LlmNativeFileEncoder, readonly string[]>> = {
  'anthropic-document': ['anthropic-messages'],
  'openai-chat-file': ['openai-completions'],
  'openai-chat-input-audio': ['openai-completions'],
  'openai-chat-video-url': ['openai-completions'],
}

/** Every field a {@link PiAiNativeFileInputs} declaration may carry. */
const NATIVE_FILE_INPUT_FIELDS: ReadonlySet<string> = new Set([
  'version',
  'encoder',
  'mime',
  'perFileBytes',
  'totalBytes',
  'maxPayloadBytes',
  'tokenReserve',
])

/**
 * Explicit native-file admission for one exact pi-ai model. The declaration is
 * per model, never inferred from the model name, endpoint, protocol, or an
 * advertised modality. Omission keeps every file as deterministic handle text.
 */
export interface PiAiNativeFileInputs {
  /** Declaration version this build accepts. */
  version: 1
  /** Wire encoder the route's gateway translates; must match the model's api. */
  encoder: LlmNativeFileEncoder
  /** MIME types admitted natively; each must be one the encoder can carry. */
  mime: LlmNativeFileMimeType[]
  /** Largest raw source file the route admits. */
  perFileBytes: number
  /** Largest raw source bytes across all native files in one request. */
  totalBytes: number
  /** Largest serialized provider payload the route admits. */
  maxPayloadBytes: number
  /** Tokens reserved per native occurrence instead of the handle text. */
  tokenReserve: LlmNativeFileTokenReserve
}

/**
 * Resolve one model's native-file declaration into the adapter descriptor.
 *
 * Validation is the only place an unsupported encoder/transport pair can be
 * stopped before bytes exist: `anthropic-document` is Anthropic Messages and
 * PDF only; the `openai-chat-*` encoders are Chat Completions only and carry
 * exactly their own media kind. `openai-responses` is refused here rather than
 * during a request.
 * @param provider - provider route key, for diagnostics.
 * @param entry - the configured model entry.
 * @param api - the model's resolved wire protocol.
 * @returns the adapter descriptor, or undefined when the model declares none.
 * @throws {PiAiCatalogError} when any field or encoder/transport pair is unsupported.
 */
function resolveNativeFileInputs(
  provider: string,
  entry: PiAiModelProfile,
  api: string,
): LlmNativeFileInputs | undefined {
  // A config-boundary value: schemastery can omit keys a full declaration
  // would require, so every field is re-checked before the descriptor exists.
  const declared: Partial<PiAiNativeFileInputs> | undefined = entry.nativeFileInputs
  if (declared === undefined) return undefined
  const encoder: unknown = declared.encoder
  const mime: unknown = declared.mime
  const tokenReserve: unknown = declared.tokenReserve
  const reserveStated = typeof tokenReserve === 'object' && tokenReserve !== null
    && Object.values(tokenReserve).some(value => value !== undefined)
  const stated = encoder !== undefined
    || (Array.isArray(mime) && mime.length > 0)
    || declared.perFileBytes !== undefined
    || declared.totalBytes !== undefined
    || declared.maxPayloadBytes !== undefined
    || reserveStated
  // Schemastery materializes an omitted nested object as `{ mime: [], tokenReserve: {} }`;
  // that is the absence of a declaration, not an empty one.
  if (!stated) return undefined
  for (const field of Object.keys(declared)) {
    if (!NATIVE_FILE_INPUT_FIELDS.has(field)) {
      invalid(provider, `model "${entry.id}" nativeFileInputs has unknown field "${field}"; the declared fields`
        + ` are ${[...NATIVE_FILE_INPUT_FIELDS].join(', ')}`)
    }
  }
  if (!isLlmNativeFileEncoder(encoder)) {
    invalid(provider, `model "${entry.id}" nativeFileInputs.encoder must be one of`
      + ` ${LLM_NATIVE_FILE_ENCODERS.join(', ')}; no encoder is inferred from the model, endpoint, or protocol`)
  }
  const protocols = NATIVE_FILE_ENCODER_APIS[encoder]
  if (!protocols.includes(api)) {
    invalid(provider, `model "${entry.id}" declares nativeFileInputs encoder "${encoder}", which is valid only`
      + ` on api ${protocols.join(' or ')}; its resolved api is "${api}"`)
  }
  if (!Array.isArray(mime) || mime.length === 0) {
    invalid(provider, `model "${entry.id}" nativeFileInputs.mime must list at least one MIME type`)
  }
  const mimeTypes: LlmNativeFileMimeType[] = []
  const encoders: Partial<Record<LlmNativeFileMimeType, LlmNativeFileEncoder>> = {}
  for (const candidate of mime) {
    if (!isLlmNativeFileMimeType(candidate)) {
      invalid(provider, `model "${entry.id}" nativeFileInputs.mime names "${String(candidate)}", which is not`
        + ` one of ${LLM_NATIVE_FILE_MIME_TYPES.join(', ')}`)
    }
    if (!isLlmNativeFileEncoderCompatible(encoder, candidate)) {
      invalid(provider, `model "${entry.id}" nativeFileInputs maps "${candidate}" to encoder "${encoder}", which`
        + ' cannot carry it')
    }
    if (mimeTypes.includes(candidate)) {
      invalid(provider, `model "${entry.id}" nativeFileInputs.mime lists "${candidate}" more than once`)
    }
    mimeTypes.push(candidate)
    encoders[candidate] = encoder
  }
  try {
    return validateLlmNativeFileInputs({
      version: declared.version,
      encoders,
      perFileBytes: declared.perFileBytes,
      totalBytes: declared.totalBytes,
      maxPayloadBytes: declared.maxPayloadBytes,
      tokenReserve: declared.tokenReserve,
    })
  } catch (error) {
    invalid(provider, `model "${entry.id}" nativeFileInputs is invalid: ${(error as Error).message}`)
  }
}

/**
 * Origin labels a stored model record may carry. The sync writes `configured`
 * for a retained record and `pinned-in-use` for one kept only because a
 * route-local reference still names it; the Models page writes `manual` for a
 * hand-added record. A record without the label predates source stamping
 * and is read as configuration, never rejected. `discovered` names the
 * sibling discovered-cache origin, accepted here so a record copied from that
 * cache is not refused.
 */
export type PiAiModelSource = 'configured' | 'manual' | 'discovered' | 'pinned-in-use'

/**
 * Every per-model field the Models page lets an operator mark manual. A
 * `source: 'manual'` record with an explicit `manualFields` list keeps exactly
 * the listed fields through a sync refresh; an absent list keeps the seven
 * fields that were always preserved (see the field's own documentation).
 */
export const PI_AI_MANUAL_MODEL_FIELDS = [
  'name',
  'contextWindow',
  'maxInputTokens',
  'maxTokens',
  'input',
  'output',
  'tools',
  'reasoning',
  'reasoningEfforts',
  'cost',
  'costTiers',
  'releaseDate',
] as const

/** One field a manual model record can freeze across a sync refresh. */
export type PiAiManualModelField = (typeof PI_AI_MANUAL_MODEL_FIELDS)[number]

/**
 * Published price dimensions for one model, in USD per million tokens — the
 * same vocabulary and units models.dev publishes. This is catalogue metadata:
 * the harness does not bill from it (`replay.ts` reports zero cost), and
 * declaring a price never changes a request budget. When known, the input and
 * output pair lets the catalogue's zero-price predicate see a free row; a zero
 * price is a disclosed price, not an absence.
 */
export interface PiAiModelCost {
  /** Input-token price per million tokens, when known. */
  input?: number
  /** Output-token price per million tokens, when known. */
  output?: number
  /** Cached-input-token price per million tokens, when known. */
  cache_read?: number
  /** Cache-write-token price per million tokens, when known. */
  cache_write?: number
}

/** One request-wide price tier above an input-token threshold, USD per million tokens. */
export interface PiAiModelCostTier {
  /** Input tokens above which this tier prices the whole request. */
  inputTokensAbove: number
  /** Tier input price per million tokens, when known. */
  input?: number
  /** Tier output price per million tokens, when known. */
  output?: number
}

/** One configured model entry: an id plus the catalog fields it overrides. */
export interface PiAiModelProfile {
  /** Model id sent to the provider and accepted by {@link GenerateOptions.model}. */
  id: string
  /**
   * Source label for a stored record. Absent on records written before
   * source stamping and on rows that are plain configuration; both read
   * the same. `manual` is the operator's own record and keeps whatever its
   * {@link manualFields} list names.
   */
  source?: PiAiModelSource
  /**
   * The editable fields this record's operator froze. Present means exactly
   * these fields survive a sync refresh — an empty list freezes none; absent
   * keeps the legacy seven (`name`, `contextWindow`, `maxInputTokens`,
   * `maxTokens`, `input`, `reasoning`, `reasoningEfforts`). A name outside
   * {@link PI_AI_MANUAL_MODEL_FIELDS} is refused at the configuration write.
   */
  manualFields?: PiAiManualModelField[] | undefined
  /** Display name for selectors; defaults to the catalog name, then the id. */
  name?: string
  /** Maximum combined request and response context in tokens. */
  contextWindow?: number
  /**
   * Maximum input tokens (the prompt-side budget), when a source states it
   * separately from {@link contextWindow}. Stored as a capability and returned
   * through {@link RouteCatalog.facts}; pi-ai's model type has no input-only
   * field, so this never becomes a request cap or changes the combined window.
   */
  maxInputTokens?: number
  /**
   * Maximum output tokens. Configuring one also makes it this model's
   * per-request default; a value inherited from the installed catalog, or the
   * route's fallback, is the model's capability and never becomes a request
   * default on its own.
   */
  maxTokens?: number
  /**
   * Request modalities this model accepts. Absent — or empty, which describes
   * a model that accepts nothing and so states no answer either — keeps the
   * installed catalog entry's modalities, then the route's `defaultInput`.
   * Declaring images is what makes a hand-declared vision model usable, and
   * declaring text alone corrects a catalog model whose gateway does not serve
   * what the catalog records. The vocabulary also carries the disclosure-side
   * tokens `audio`, `video`, and `pdf`, which provider catalogs report and
   * pi-ai's request type cannot express: those stay stored here and in the
   * discovered cache, while the materialized pi-ai model carries only the wire
   * modalities. This is a claim about the endpoint, not a check of it: nothing
   * interrogates a gateway for what it accepts, so a model claiming images its
   * endpoint refuses is refused by the provider instead, mid-turn.
   */
  input?: PiAiModality[]
  /**
   * Output modalities a source disclosed, when it states them separately.
   * Catalogue metadata like the input list: pi-ai's request type has no
   * output-side field, so this is stored and preserved but never materialized
   * into a request capability. Absent keeps the next source's answer.
   */
  output?: PiAiModality[] | undefined
  /** Whether reasoning is supported; a true flag alone discloses no selectable effort levels. */
  reasoning?: boolean
  /**
   * Whether the model accepts tool declarations. `false` strips tool schemas,
   * tool history, and tool-call transcripts at the shared dispatch chokepoint;
   * absent means no source stated tool support.
   */
  tools?: boolean
  /**
   * Selectable reasoning efforts. Absent inherits the installed catalog
   * entry's capability (a hand-declared model has none and does not reason);
   * `false` declares a non-reasoning model, which is how a profile strips
   * reasoning from a catalog model its gateway cannot serve; a non-empty dict
   * declares the offered levels and their wire spellings.
   */
  reasoningEfforts?: false | PiAiReasoningEfforts
  /**
   * Published price dimensions, USD per million tokens. Catalogue metadata
   * only: the harness reads no billing from it, and it never changes a request
   * budget or a materialized pi-ai cost (that stays {@link NO_COST}).
   */
  cost?: PiAiModelCost | undefined
  /** Request-wide price tiers above an input-token threshold, when a source published any. */
  costTiers?: PiAiModelCostTier[] | undefined
  /** ISO `YYYY-MM-DD` release date a source published, shown as catalogue metadata. */
  releaseDate?: string
  /** pi-ai wire-compatibility switches for this model, winning over the route's per field; one its protocol does not declare is refused. */
  compat?: PiAiCompatProfile
  /**
   * Explicit native-file admission for this exact model. Absent keeps every
   * file as handle text; no model name, endpoint, protocol, or advertised
   * modality implies it. The encoder must match the model's resolved api, and
   * the MIME list must be one that encoder can carry.
   */
  nativeFileInputs?: PiAiNativeFileInputs
}

/**
 * Customization of one installed catalog model, keyed by its id in the
 * route's `modelOverrides` dict — the same fields a `models` entry may set,
 * with the id living in the key. Unlike a `models` list, overrides leave the
 * rest of the catalog serving untouched, which is what makes "correct one
 * model, keep the other thirty-seven" a three-line edit.
 */
export type PiAiModelOverride = Omit<PiAiModelProfile, 'id'>

/** The route-level facts model materialization reads. */
export interface RouteCatalogRequest {
  /** Provider route key, stamped onto every materialized model. */
  provider: string
  /** Wire protocol override; absent defers to each catalog model's own API. */
  api?: string
  /** Endpoint override; absent defers to the catalog model, then the catalog provider. */
  baseURL?: string
  /** Configured catalog; absent means the whole installed catalog for this route. */
  models?: readonly PiAiModelProfile[]
  /**
   * Which source may fill the served catalog when configuration lists no
   * models. `catalog` (the default when omitted) keeps the installed catalog
   * first and reads the discovered cache only when the installed catalog does
   * not describe the route. `endpoint` treats configuration and the discovered
   * listing as the whole authority: the installed catalog never refills it, a
   * discovered row never inherits an installed entry of the same id, and a
   * discovered route record with an empty `models` array serves an empty
   * catalog instead of failing. An absent discovered record is an absence of
   * evidence, never a known-empty listing.
   */
  catalogAuthority?: 'catalog' | 'endpoint'
  /** Installed-catalog customizations by model id; only meaningful while `models` is absent. */
  modelOverrides?: Readonly<Record<string, PiAiModelOverride>>
  /**
   * Models an endpoint listing disclosed for a route the installed catalog
   * does not describe, when configuration lists none. The profile-side sync
   * writes these to the discovered-model cache; they materialize through the
   * same path as configured entries, with the route's defaults standing in
   * for capacities and modalities nothing disclosed. A disclosed `maxTokens`
   * sizes the model capability and never becomes the per-request cap a
   * deployment chose to send. An empty array is a retained successful empty
   * listing, not an absence; `undefined` means the cache says nothing about
   * the route.
   */
  discoveredModels?: readonly DiscoveredModelRecord[]
  /** Route-level wire-compatibility switches, landing on each model whose protocol declares them; entries override per field. */
  compat?: PiAiCompatProfile
  /** Context capacity for a model neither the entry nor the catalog sizes. */
  defaultContextWindow: number
  /** Output capability for a model neither the entry nor the catalog sizes. */
  defaultMaxTokens: number
  /** Modalities for a model neither the entry nor the catalog declares. */
  defaultInput: readonly PiAiModality[]
}

/** An expected configuration failure that stored-catalog reads may retain for repair. */
export class PiAiCatalogError extends Error {}

/**
 * Stable phrase identifying the empty-route diagnostic. A settings write may
 * store a route carrying exactly this diagnostic so the Models page can add
 * its models later; every other catalog failure still refuses the write.
 */
export const NO_MODELS_MARKER = 'resolves no models'

/** Report a route the deployment cannot serve, naming the settings key at fault. */
function invalid(provider: string, detail: string): never {
  throw new PiAiCatalogError(`llm-pi-ai: provider "${provider}" ${detail}`)
}

/**
 * The one wire protocol a catalog route's shipped models agree on. This is what
 * lets a deployment add a model the installed catalog has not caught up with —
 * a provider's newest release — without restating the protocol its siblings
 * already use. A route whose shipped models disagree (an OpenAI-style catalog
 * spanning Responses and Chat Completions) has no such answer, so a model it
 * does not describe must name its protocol at the route.
 */
function sharedCatalogApi(defaults: ReadonlyMap<string, Model<Api>>): string | undefined {
  const apis = new Set<string>()
  for (const model of defaults.values()) apis.add(model.api)
  return apis.size === 1 ? [...apis][0] : undefined
}

/** The reasoning fields one materialized model carries. */
interface ModelReasoning {
  /** Whether the model reasons at all; `false` makes pi-ai ignore the map. */
  reasoning: boolean
  /** The map dispatch reads; absent only when the installed entry's (or none) applies. */
  thinkingLevelMap?: ThinkingLevelMap
}

/**
 * Resolve one model's reasoning capability from its declared efforts.
 *
 * A declared dict translates to pi-ai's `thinkingLevelMap` with every level
 * decided explicitly: declared levels carry their wire spelling, undeclared
 * levels are pinned to `null` (unsupported). Pinning matters because pi-ai's
 * own defaulting is asymmetric — an absent key means "supported" for the five
 * base levels but "unsupported" for `xhigh`/`max` — and a profile author
 * should not need to know that. A declared `off` with no value is the one
 * exception: it stays absent from the map, which pi-ai reads as "supported,
 * send nothing" — the correct dispatch where not thinking is the parameter's
 * absence — while `off` with a value sends that value.
 * @param provider - provider route key, for diagnostics.
 * @param entry - the configured model entry.
 * @param base - the installed catalog entry of the same id, when one exists.
 * @returns the reasoning fields the materialized model carries.
 */
function resolveModelReasoning(
  provider: string,
  entry: PiAiModelProfile,
  base: Model<Api> | undefined,
): ModelReasoning {
  const efforts = entry.reasoningEfforts
  if (entry.reasoning === false) return { reasoning: false }
  if (efforts === undefined) {
    if (entry.reasoning === true) {
      return { reasoning: true, thinkingLevelMap: Object.fromEntries(THINKING_LEVELS.map(level => [level, null])) }
    }
    // Reasoning rides the installed entry or is absent: a bare capability flag
    // would make pi-ai advertise effort levels with no `thinkingLevelMap` to
    // spell them, and no listing endpoint reports a model's reasoning
    // protocol. The entry's map (when any) arrives through the `...base`
    // spread in the model literal.
    return { reasoning: base?.reasoning ?? false }
  }
  // The installed entry's map may ride along through `...base`; pi-ai never
  // reads it on a non-reasoning model, so stripping it is not worth a field
  // enumeration here.
  if (efforts === false) return { reasoning: false }
  // A YAML `reasoningEfforts:` left valueless arrives as null through the
  // schema union — outside the field's declared type, hence the widening —
  // while an explicit `{}` arrives as an empty dict. Both declare nothing,
  // and neither is a spelling of "inherit" or "disable".
  if ((efforts as unknown) === null || Object.keys(efforts).length === 0) {
    invalid(provider, `model "${entry.id}" has an empty reasoningEfforts; declare the offered levels, set`
      + ' false for a non-reasoning model, or omit the field to keep the installed catalog\'s capability')
  }
  const declared = THINKING_LEVELS.flatMap((level) => {
    const wire = efforts[level]
    return wire === undefined ? [] : [[level, wire] as const]
  })
  for (const [level, wire] of declared) {
    if (wire === null) {
      if (level !== 'off') {
        invalid(provider, `model "${entry.id}" reasoningEfforts.${level} needs the wire value dispatch`
          + ' should send; only "off" may leave it empty')
      }
    } else if (wire.length === 0) {
      invalid(provider, `model "${entry.id}" reasoningEfforts.${level} must not be an empty string`)
    }
  }
  if (!declared.some(([level]) => level !== 'off')) {
    invalid(provider, `model "${entry.id}" reasoningEfforts offers no level beyond "off"; declare a thinking`
      + ' level, or set reasoningEfforts to false for a non-reasoning model')
  }
  const map: ThinkingLevelMap = {}
  for (const level of THINKING_LEVELS) {
    const wire = efforts[level]
    if (wire === undefined) {
      map[level] = null
    } else if (wire !== null) {
      map[level] = wire
    }
  }
  return { reasoning: true, thinkingLevelMap: map }
}

/** The compat block a materialized model carries, whichever protocol it speaks. */
type ModelCompat = OpenAICompletionsCompat | OpenAIResponsesCompat | AnthropicMessagesCompat | BedrockCompat

/**
 * Resolve one model's compat block from the profile's switches.
 *
 * A model switch wins over the route switch field by field; whatever neither
 * sets keeps the installed entry's value, and a field no layer decides falls
 * through to pi-ai's own detection. A model-level switch its protocol does not
 * take fails resolution — about one named model it can only be a mistake —
 * while a route-level one skips past such models, since a route default must
 * stay settable on a route whose models do not all speak one protocol. Every
 * field reaching here is offered by some protocol; {@link
 * assertOfferedCompatFields} has already refused the rest.
 * @param provider - provider route key, for diagnostics.
 * @param entry - the configured model entry.
 * @param route - the route-level switches, when any.
 * @param base - the installed catalog entry of the same id, when one exists.
 * @param api - the model's resolved wire protocol.
 * @returns a `compat` field to spread into the model, or nothing.
 */
function resolveModelCompat(
  provider: string,
  entry: PiAiModelProfile,
  route: PiAiCompatProfile | undefined,
  base: Model<Api> | undefined,
  api: string,
): { compat: ModelCompat } | Record<string, never> {
  const gate = compatGate(api)
  const configured: Record<string, unknown> = {}
  for (const [field, value] of configuredCompatEntries(route)) {
    if (gate?.[field] !== 'offer') continue
    configured[field] = value
  }
  for (const [field, value] of configuredCompatEntries(entry.compat)) {
    if (gate?.[field] !== 'offer') {
      const offered = offeredCompatFields(api)
      invalid(provider, `model "${entry.id}" sets compat "${field}", but its api is "${api}", which does not`
        + ` take it; that switch exists on ${compatProtocols(field).join(', ')}, and "${api}" offers`
        + ` ${offered.length === 0 ? 'no configurable compat' : offered.join(', ')}`)
    }
    configured[field] = value
  }
  if (Object.keys(configured).length === 0) return {}
  // The installed entry's compat matches the entry's OWN api — a route-level
  // `api` repoint (an anthropic catalog served through an OpenAI-compatible
  // gateway) leaves `base.compat` in the other protocol's shape, so it is
  // inherited only while the resolved api still is the entry's. A repointed
  // model starts from pi-ai's baseURL-derived detection instead, which is
  // what a protocol change means for every other compat field too.
  const inherited = base?.api === api ? base.compat : undefined
  return { compat: { ...inherited, ...configured } as ModelCompat }
}

/**
 * The reasoning ladder a discovered record may declare. The cache stores level
 * → wire tokens verbatim; this re-establishes the canonical
 * {@link THINKING_LEVELS} gate for callers that construct records without the
 * cache parser. Unsupported names are dropped, never renamed to a canonical
 * level, and the exact wire strings of supported levels survive. An explicit
 * ladder with no usable level (including `{}`) becomes `false`: it disables
 * reasoning instead of becoming `undefined`, which would let the installed
 * entry's capability answer again. `reasoning: true` alone never synthesizes a
 * ladder.
 * @param record - one discovered record.
 * @returns the ladder to materialize, `false` for an explicit empty ladder, or `undefined` when absent.
 */
function discoveredReasoningEfforts(record: DiscoveredModelRecord): PiAiReasoningEfforts | false | undefined {
  const ladder = record.reasoningEfforts
  if (ladder === undefined) return undefined
  const canonical: Record<string, string> = {}
  for (const level of THINKING_LEVELS) {
    const wire = ladder[level]
    if (typeof wire === 'string' && wire.length > 0) canonical[level] = wire
  }
  // A ladder offering only `off` is not a thinking declaration a configured
  // profile accepts; it disables inference just like an empty ladder.
  return THINKING_LEVELS.some(level => level !== 'off' && canonical[level] !== undefined)
    ? canonical
    : false
}

/** Where one materialized catalog value came from. */
export type PiAiModelFactSource = 'configured' | 'discovered' | 'installed' | 'default'

/**
 * Catalog facts pi-ai's materialized {@link Model} cannot carry. Sources let a
 * consumer tell a verified declaration or disclosure from a route-default
 * assumption without changing any execution budget; the return is pure.
 */
export interface PiAiModelCatalogFacts {
  /** Source of the materialized combined context window. */
  contextWindow: PiAiModelFactSource
  /** Source of the materialized output-token capability. */
  maxTokens: PiAiModelFactSource
  /** Source of the materialized request modalities before wire narrowing. */
  input: PiAiModelFactSource
  /** Request modalities before wire narrowing; the materialized model keeps only the wire subset. */
  inputModalities: readonly ModelModality[]
  /** Input-only token cap when configuration or discovery stated one; never derived from `contextWindow`. */
  maxInputTokens?: number
  /** Source of {@link maxInputTokens}, when present. */
  maxInputTokensSource?: 'configured' | 'discovered'
  /** Whether a configured or discovered source stated tool-call support; absent means undisclosed. */
  tools?: boolean
  /**
   * Effort identifiers discovery advertised that no configured level accepts,
   * preserved for diagnostics. They never reach a materialized ladder.
   */
  unsupportedReasoningEfforts?: readonly string[]
  /**
   * Native-file descriptor this exact model declared and this build validated.
   * Absent means the route projects every file to handle text.
   */
  nativeFileInputs?: LlmNativeFileInputs
}

/** One route's materialized catalog, plus the request caps its profile chose. */
export interface RouteCatalog {
  /**
   * The materialized models in configuration order; empty only when
   * {@link knownEmpty} is true or stored diagnostics withheld every model.
   */
  models: readonly Model<Api>[]
  /** Models that cannot be resolved, retained as diagnostics during stored-config reads. */
  modelErrors: ReadonlyMap<string, string>
  /**
   * True when endpoint authority retained a successful empty listing (or every
   * record was deprecated), so `models` is intentionally empty rather than
   * unavailable. A missing discovered record is never reported as known-empty.
   */
  knownEmpty: boolean
  /** Per-model sources and the input-only cap, keyed by model id; pure return, no execution default reads it yet. */
  facts: ReadonlyMap<string, PiAiModelCatalogFacts>
  /**
   * Per-request output caps this profile explicitly configured, by model id.
   *
   * Separate from `Model.maxTokens` because the two answer different
   * questions: pi-ai requires `maxTokens` as the model's output *capability*,
   * while the harness seam's `defaultMaxTokens` is a cap the deployment chose
   * to send on requests that name none. Materializing a catalog capability as
   * a request default would start capping every request at a number nobody
   * picked, so only an explicit configuration lands here.
   */
  configuredMaxTokens: ReadonlyMap<string, number>
}

/** One catalog entry plus the fields it states itself and where it came from. */
interface RouteEntry {
  /** The profile to materialize. */
  readonly profile: PiAiModelProfile
  /** Source of the fields this entry states; installed entries state only their overrides. */
  readonly source: 'configured' | 'installed' | 'discovered'
  /** Fields stated here; anything else falls through to the installed base, then the route defaults. */
  readonly stated: ReadonlySet<'contextWindow' | 'maxTokens' | 'maxInputTokens' | 'input'>
  /** Tool-call support a source stated; a configured entry, an installed override, or a discovered record. */
  readonly tools?: boolean
  /** Effort identifiers discovery advertised that no configured level accepts. */
  readonly unsupportedReasoningEfforts?: readonly string[]
}

/** The fields a profile states itself, ignoring empty lists that mean "no answer". */
function statedModelFields(profile: PiAiModelProfile): RouteEntry['stated'] {
  const stated = new Set<'contextWindow' | 'maxTokens' | 'maxInputTokens' | 'input'>()
  if (profile.contextWindow !== undefined) stated.add('contextWindow')
  if (profile.maxInputTokens !== undefined) stated.add('maxInputTokens')
  if (profile.maxTokens !== undefined) stated.add('maxTokens')
  if (profile.input !== undefined && profile.input.length > 0) stated.add('input')
  return stated
}

/** The fact source for a field an entry states itself. */
function statedSource(entry: RouteEntry): PiAiModelFactSource {
  return entry.source === 'installed' ? 'configured' : entry.source
}

/**
 * Materialize one route's catalog by merging the installed catalog defaults
 * under the configured entries. A route with no configured `models` serves the
 * installed catalog unchanged, which is what keeps an existing
 * `providers: { deepseek: { apiKeyEnv: … } }` profile working untouched.
 * @param request - the route-level catalog facts.
 * @param validation - strict writes reject every error; deferred reads retain model diagnostics.
 * @returns the materialized models and the explicitly configured request caps.
 */
export function resolveRouteModels(
  request: RouteCatalogRequest,
  validation: 'strict' | 'deferred' = 'strict',
): RouteCatalog {
  const { provider } = request
  const defaults = catalogModels(provider)
  const providerBaseUrl = catalogProvider(provider)?.baseUrl
  // An absent `models` key and an empty one are the same request: the config
  // schema materializes `[]` for the absent case, so the sentinel is what
  // distinguishes "serve the installed catalog" from an authoritative empty.
  const configured = request.models ?? []
  const overrides = request.modelOverrides ?? {}
  const endpointAuthority = request.catalogAuthority === 'endpoint'
  const modelErrors = new Map<string, string>()
  if (endpointAuthority && Object.keys(overrides).length > 0) {
    invalid(provider, 'sets modelOverrides under catalogAuthority "endpoint", which never consults the installed'
      + ' catalog; declare the fields on its models list')
  }
  // Writes reject missing referents. Stored overrides retain a diagnostic
  // after catalog removal rather than silently disappearing.
  for (const [id, override] of Object.entries(overrides)) {
    if (id.length === 0) invalid(provider, 'has a modelOverrides entry with an empty model id')
    if (defaults.size === 0) {
      invalid(provider, `sets modelOverrides for "${id}", but the installed catalog does not describe this route;`
        + ' a declared route spells every model out in its models list')
    }
    if (configured.length > 0) {
      invalid(provider, `sets modelOverrides for "${id}" beside a models list; models already replaces the served`
        + ' catalog, so declare the fields on its entries')
    }
    if (!defaults.has(id)) {
      const message = `modelOverrides names "${id}", which the installed catalog does not describe`
      if (validation === 'strict') invalid(provider, message)
      modelErrors.set(id, `llm-pi-ai: provider "${provider}" ${message}`)
    }
    // The id lives in the dict key; a value carrying its own would quietly
    // rename the model it meant to customize. The static shape already omits
    // it — this guards the schema boundary, which passes unknown keys through.
    if ('id' in override) {
      invalid(provider, `modelOverrides entry "${id}" sets "id", which is the dict key`)
    }
  }
  // Vocabulary before protocols: a withheld or undeclared switch is refused
  // wherever it is written, so it cannot look applied on a route whose models
  // never reach the protocol that would have taken it. This stays ahead of the
  // known-empty return so an empty route still rejects an unnameable switch.
  assertOfferedCompatFields(provider, 'route', request.compat)
  // An override becomes the catalog entry's configuration, so everything a
  // models entry may declare — capacities, efforts, compat — resolves through
  // the same path with the same diagnostics and request-default semantics.
  // Two sources answer "which models does this route serve?": configuration,
  // then the installed catalog, then the discovered cache. Endpoint authority
  // removes the installed middle step, so a retained empty listing is served
  // as an empty catalog rather than refilled or refused.
  const entries: readonly RouteEntry[] = configured.length > 0
    ? configured.map((profile): RouteEntry => ({
      profile,
      source: 'configured',
      stated: statedModelFields(profile),
      ...profile.tools === undefined ? {} : { tools: profile.tools },
    }))
    : !endpointAuthority && defaults.size > 0
      ? [...defaults.values()].map((model): RouteEntry => {
        const override = overrides[model.id]
        const profile = { id: model.id, ...override }
        return {
          profile,
          source: 'installed',
          stated: statedModelFields(profile),
          ...profile.tools === undefined ? {} : { tools: profile.tools },
        }
      })
      : (request.discoveredModels ?? [])
        .filter(record => !endpointAuthority || record.deprecated !== true)
        .map((record): RouteEntry => {
          // The cache carries the ladder a configured entry would carry; a
          // record without one (an older cache, or an endpoint that disclosed
          // nothing) keeps the route's conservative no-reasoning answer.
          const efforts = discoveredReasoningEfforts(record)
          const profile: PiAiModelProfile = {
            id: record.id,
            ...record.name === undefined ? {} : { name: record.name },
            ...record.contextWindow === undefined ? {} : { contextWindow: record.contextWindow },
            ...record.maxInputTokens === undefined ? {} : { maxInputTokens: record.maxInputTokens },
            ...record.maxTokens === undefined ? {} : { maxTokens: record.maxTokens },
            ...record.input === undefined ? {} : { input: [...record.input] },
            ...record.reasoning === undefined ? {} : { reasoning: record.reasoning },
            ...efforts === undefined ? {} : { reasoningEfforts: efforts },
          }
          return {
            profile,
            source: 'discovered',
            stated: statedModelFields(profile),
            ...record.tools === undefined ? {} : { tools: record.tools },
            ...record.unsupportedReasoningEfforts === undefined
              ? {}
              : { unsupportedReasoningEfforts: record.unsupportedReasoningEfforts },
          }
        })
  if (entries.length === 0) {
    // Only endpoint authority with a discovered route record proves the
    // endpoint answered and advertised nothing. `undefined` is no evidence, so
    // a failed or never-attempted fetch keeps the loud no-models diagnostic.
    if (endpointAuthority && request.discoveredModels !== undefined) {
      return {
        models: [],
        modelErrors,
        knownEmpty: true,
        facts: new Map(),
        configuredMaxTokens: new Map(),
      }
    }
    invalid(provider, `${NO_MODELS_MARKER}; the installed catalog does not describe this route, so its models`
      + ' must be listed in configuration, fetched from its endpoint\'s /models listing, or added manually on the'
      + ' Models page')
  }
  const routeApi = sharedCatalogApi(defaults)
  const seen = new Set<string>()
  const configuredMaxTokens = new Map<string, number>()
  const resolveEntry = (entry: RouteEntry): { model: Model<Api>; facts: PiAiModelCatalogFacts } => {
    const profile = entry.profile
    assertOfferedCompatFields(provider, `model "${profile.id}"`, profile.compat)
    if (profile.id.length === 0) invalid(provider, 'has a model with an empty id')
    if (seen.has(profile.id)) invalid(provider, `lists model "${profile.id}" more than once`)
    seen.add(profile.id)
    // Endpoint authority serves exactly what configuration and the listing
    // state. A discovered row that happens to share an id with an installed
    // model takes the route's labeled defaults, never that catalog entry's
    // endpoint facts, capacities, modalities, or reasoning. A configured entry
    // stays authoritative and may still inherit the catalog entry of the id it
    // names deliberately.
    const base = endpointAuthority && entry.source === 'discovered' ? undefined : defaults.get(profile.id)
    const api = request.api ?? base?.api ?? routeApi
    if (api === undefined) {
      invalid(provider, `model "${profile.id}" needs an api; the installed catalog does not describe it, so set the`
        + ' route\'s api to the wire protocol its endpoint speaks')
    }
    const baseUrl = request.baseURL ?? base?.baseUrl ?? providerBaseUrl
    if (baseUrl === undefined) {
      invalid(provider, `model "${profile.id}" needs a baseURL; the installed catalog does not describe this route`)
    }
    // Capacities fall back to the route's own defaults, so a model listing that
    // discloses nothing but ids still yields a serviceable route. The fallback
    // is a guess by construction, which is why it is a configurable route field
    // rather than a constant buried here.
    const contextWindow = profile.contextWindow ?? base?.contextWindow ?? request.defaultContextWindow
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
      invalid(provider, `model "${profile.id}" contextWindow must be a positive integer`)
    }
    const maxTokens = profile.maxTokens ?? base?.maxTokens ?? request.defaultMaxTokens
    if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
      invalid(provider, `model "${profile.id}" maxTokens must be a positive integer`)
    }
    if (profile.maxInputTokens !== undefined
      && (!Number.isInteger(profile.maxInputTokens) || profile.maxInputTokens <= 0)) {
      invalid(provider, `model "${profile.id}" maxInputTokens must be a positive integer`)
    }
    // Only an explicit entry or override chooses a request cap. A discovered
    // listing's output capability sizes the model and stops there, exactly as
    // an installed catalog value does. An explicit cap is still bounded so a
    // persisted capability cannot reserve most of the window on every request.
    if (profile.maxTokens !== undefined && entry.source !== 'discovered') {
      configuredMaxTokens.set(
        profile.id,
        requestCapTokens(profile.maxTokens, contextWindow, request.defaultMaxTokens),
      )
    }
    const resolvedInput = declaredInput(profile.input) ?? base?.input ?? request.defaultInput
    const nativeFileInputs = resolveNativeFileInputs(provider, profile, api)
    const facts: PiAiModelCatalogFacts = {
      contextWindow: entry.stated.has('contextWindow')
        ? statedSource(entry)
        : base?.contextWindow === undefined ? 'default' : 'installed',
      maxTokens: entry.stated.has('maxTokens')
        ? statedSource(entry)
        : base?.maxTokens === undefined ? 'default' : 'installed',
      input: entry.stated.has('input')
        ? statedSource(entry)
        : base?.input === undefined ? 'default' : 'installed',
      inputModalities: [...resolvedInput],
      ...profile.maxInputTokens === undefined ? {} : {
        maxInputTokens: profile.maxInputTokens,
        maxInputTokensSource: entry.source === 'discovered' ? 'discovered' as const : 'configured' as const,
      },
      ...entry.tools === undefined ? {} : { tools: entry.tools },
      ...entry.unsupportedReasoningEfforts === undefined
        ? {}
        : { unsupportedReasoningEfforts: [...entry.unsupportedReasoningEfforts] },
      ...nativeFileInputs === undefined ? {} : { nativeFileInputs },
    }
    return {
      model: {
        // The installed entry lays the floor, and the fields below override it.
        // Enumerating instead would silently drop every `Model` field this
        // package does not model — reasoning-level spellings, compatibility
        // quirks, model headers, and whatever a pi-ai upgrade adds next. Spread,
        // never enumerate.
        ...base,
        id: profile.id,
        name: profile.name ?? base?.name ?? profile.id,
        api,
        provider,
        baseUrl,
        input: wireInput(resolvedInput),
        cost: base?.cost ?? NO_COST,
        contextWindow,
        maxTokens,
        ...resolveModelReasoning(provider, profile, base),
        ...resolveModelCompat(provider, profile, request.compat, base, api),
      },
      facts,
    }
  }
  const models: Model<Api>[] = []
  const facts = new Map<string, PiAiModelCatalogFacts>()
  for (const entry of entries) {
    let resolved: { model: Model<Api>; facts: PiAiModelCatalogFacts }
    try {
      resolved = resolveEntry(entry)
    } catch (error) {
      if (validation === 'strict' || !(error instanceof PiAiCatalogError)) throw error
      modelErrors.set(entry.profile.id, error.message)
      continue
    }
    models.push(resolved.model)
    facts.set(entry.profile.id, resolved.facts)
  }
  // A later duplicate invalidates the id, including an earlier resolved entry.
  const serviceableModels = models.filter(model => !modelErrors.has(model.id))
  for (const id of modelErrors.keys()) facts.delete(id)
  // Per field, not per block: a route may default a switch its completions
  // models take beside one only its anthropic models do, and neither should
  // fail for the other's sake. What is refused is a route default no model on
  // the route could ever read, which is a route that will not behave as written.
  for (const [field] of configuredCompatEntries(request.compat)) {
    const takers = compatProtocols(field)
    if (serviceableModels.some(model => takers.includes(model.api))) continue
    invalid(provider, `sets compat "${field}", but no model on the route speaks a protocol that takes it;`
      + ` it exists on ${takers.join(', ')}`)
  }
  return { models: serviceableModels, configuredMaxTokens, modelErrors, knownEmpty: false, facts }
}
