/**
 * Answering "which models can this provider serve?" for the configuration
 * surface's "fetch available models" action.
 *
 * The endpoint is asked first whenever the draft names one. For a route the
 * installed pi-ai catalog ships, the live answer is enriched from that catalog
 * — capacities and input types a listing endpoint would not disclose — and the
 * catalog stands in alone when the endpoint cannot be reached or read. A
 * catalog route whose draft names no endpoint is answered from the catalog
 * with no network call, because pi-ai's registry is then the only endpoint it
 * has.
 *
 * Neither path is a catalog refresh. Nothing here is stored: the request
 * carries a draft the user is still editing, and the reply is candidate
 * metadata the surface offers for adoption. `cordis.patch.yml` remains the only
 * thing that decides what a route serves.
 *
 * OpenAI-compatible, Anthropic Messages, and Gemini protocols are interrogated
 * through their native model-listing endpoints. The shared listing parser accepts a
 * top-level array, the standard `data` array, and either `models` spelling. A
 * provider-neutral `capabilities` block, when present, contributes the
 * advertised reasoning efforts and input types; explicit modality and registry
 * fields contribute the same mapping, and their absence leaves the row as the
 * listing read it. Every other protocol reports that it cannot be
 * interrogated so the surface falls back to hand-entry rather than guessing
 * its response fields.
 *
 * @module dsh-llm-pi-ai/discovery
 */

import { INVALID_CREDENTIAL_CODE, LlmError, normalizeApiKey } from '@deepseek-ai/dsh-llm'
import type { LlmDiscoveredModel, LlmModelDiscoveryOperation } from '@deepseek-ai/dsh-llm'
import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import type { Api, Model } from '@earendil-works/pi-ai'
import { catalogModels, THINKING_LEVELS } from './catalog.ts'
import { readModelListing } from './listing.ts'

/**
 * Protocols whose model listing this module can read. OpenAI protocols use
 * bearer auth at `GET {baseURL}/models`; Anthropic Messages uses `x-api-key`
 * and `anthropic-version` at its native `GET /v1/models`. Azure is absent
 * despite its OpenAI lineage — it authenticates with an `api-key` header and
 * requires an `api-version` query — and Codex authenticates through OAuth;
 * guessing at either would report an authentication failure as a provider
 * with no models. pi-ai's remaining protocols are absent for the same reason.
 */
const LISTABLE_PROTOCOLS: ReadonlySet<string> = new Set([
  'anthropic-messages',
  'google-generative-ai',
  'openai-completions',
  'openai-responses',
])

/** Largest model-list page accepted by the Gemini API; discovery reads one page and does not follow `nextPageToken`. */
const GEMINI_MODEL_LIMIT = 1000

/** Stable API version required by Anthropic's model-listing endpoint. */
const ANTHROPIC_VERSION = '2023-06-01'

/** Largest model-list page accepted by Anthropic's public endpoint; discovery reads one page and does not follow `has_more`. */
const ANTHROPIC_MODEL_LIMIT = 1000

/**
 * Endpoint replies larger than this are refused. The endpoint is whatever URL
 * the user typed, so the ceiling holds on the bytes actually read rather than
 * on the length the server claims — the same two-stage shape `dsh-web-fetch`
 * uses for its own caller-supplied URLs, except that a truncated model listing
 * is not parseable, so overflow rejects instead of truncating. Deployments
 * override it through the plugin's `modelDiscoveryMaxResponseBytes`.
 */
export const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024

/**
 * Wall-clock budget for one listing interrogation. A configuration-time probe
 * must not outlive the form that started it: a black-holed endpoint would
 * otherwise leave the add-provider surface waiting forever. The timeout is
 * reported through the same failure path as an unreachable endpoint, so the
 * surface falls back to hand-entry exactly as it does for a refused listing.
 * Deployments override it through the plugin's `modelDiscoveryTimeoutMs`.
 */
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000

/** Overridable bounds of one listing interrogation; omission keeps the shipped default. */
export interface ModelDiscoveryLimits {
  /** Wall-clock budget for one listing interrogation (default {@link DEFAULT_DISCOVERY_TIMEOUT_MS}). */
  readonly timeoutMs?: number
  /** Largest model-listing reply accepted (default {@link DEFAULT_MAX_RESPONSE_BYTES}). */
  readonly maxResponseBytes?: number
}

/**
 * Join the endpoint base with the protocol's listing path. The base is
 * treated as a prefix rather than a URL to resolve against, so a deployment
 * path such as `https://gateway.example/openai/v1` keeps its segments instead
 * of losing them to `URL` resolution. OpenAI protocols list at
 * `{baseURL}/models`. Anthropic lists at `{root}/v1/models`, where the root is
 * the base without trailing slashes and without one trailing `/v1` segment:
 * gateway documentation publishes both spellings of the same root. Only this
 * listing URL normalizes that segment; model requests receive the configured
 * `baseURL` unchanged.
 */
function listingUrl(baseURL: string, api: string): string {
  const base = baseURL.replace(/\/+$/, '')
  if (api === 'google-generative-ai') return `${base}/models?pageSize=${String(GEMINI_MODEL_LIMIT)}`
  if (api !== 'anthropic-messages') return `${base}/models`
  const root = base.endsWith('/v1') ? base.slice(0, -3) : base
  return `${root}/v1/models?limit=${String(ANTHROPIC_MODEL_LIMIT)}`
}

/**
 * Read a reply body, refusing one that outgrows the ceiling. A declared length
 * is checked first so an honest server is turned away without transferring
 * anything; the accumulated total is what actually enforces the bound, because
 * a server that under-declares (or streams) tells us nothing up front.
 */
async function readBounded(response: Response, url: string, maxResponseBytes: number): Promise<string> {
  const oversized = (): LlmError =>
    new LlmError(`${url} answered with more than ${maxResponseBytes} bytes`, 'DISCOVERY_FAILED')
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > maxResponseBytes) {
    await response.body?.cancel()
    throw oversized()
  }
  /* v8 ignore next -- fetch always exposes a body stream on a 2xx Response; the null guard is defensive. */
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxResponseBytes) throw oversized()
      chunks.push(value)
    }
  } finally {
    /* v8 ignore next 4 -- cancel() after a completed or abandoned read settles without rejecting; unobserved best-effort cleanup. */
    await reader.cancel().catch(() => {
      // Cancel after a drained read, or after this function walked away from
      // an oversized one, is cleanup; the reply is already decided either way.
    })
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(body)
}

/** One parsed listing row: {@link readListing} always resolves a display name. */
type LiveRow = LlmDiscoveredModel & { name: string }

/** One entry of a Gemini `GET /models` reply. */
interface GeminiListingEntry {
  name?: unknown
  displayName?: unknown
  inputTokenLimit?: unknown
  outputTokenLimit?: unknown
  supportedGenerationMethods?: unknown
}

/** Normalize one disclosed numeric capacity. */
function geminiCapacity(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** Normalize one disclosed display label. */
function geminiLabel(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 200 ? value.trim() : undefined
}

/**
 * Read a Gemini model-listing reply. Each entry's `name` is a resource name
 * such as `models/gemini-2.5-pro`; the request id is that name without the
 * `models/` prefix, because pi-ai's Gemini protocol sends the bare id. Entries
 * that declare generation methods without `generateContent`, such as embedding
 * models, cannot serve a conversation and are skipped.
 * @param body - parsed `GET {baseURL}/models` reply.
 * @returns accepted rows in endpoint order.
 */
function readGeminiListing(body: unknown): LiveRow[] {
  const listed = (body as { models?: unknown } | null)?.models
  if (!Array.isArray(listed)) {
    throw new LlmError(
      'the endpoint\'s model listing has no "models" array; enter this provider\'s models by hand',
      'DISCOVERY_FAILED',
    )
  }
  const models: LiveRow[] = []
  for (const raw of listed as readonly unknown[]) {
    const entry = typeof raw === 'object' && raw !== null ? raw as GeminiListingEntry : undefined
    const methods = entry?.supportedGenerationMethods
    if (Array.isArray(methods) && !methods.includes('generateContent')) continue
    const id = geminiLabel(entry?.name)?.replace(/^models\//, '')
    if (id === undefined || id.length === 0) continue
    const contextWindow = geminiCapacity(entry?.inputTokenLimit)
    const maxTokens = geminiCapacity(entry?.outputTokenLimit)
    models.push({
      id,
      name: geminiLabel(entry?.displayName) ?? id,
      ...contextWindow === undefined ? {} : { contextWindow },
      ...maxTokens === undefined ? {} : { maxTokens },
    })
  }
  return models
}

/**
 * Read one supported model-listing reply through the shared listing parser.
 * A body with no recognized listing container is refused; a recognized but
 * empty container is a valid empty answer. Entries without a usable id are
 * skipped rather than failing the whole interrogation, and a missing name
 * falls back to the adopted id so the Web form receives a complete row.
 *
 * The parser's full disclosure rides through: the input-only capacity,
 * explicit tool/reasoning claims, and advertised effort identifiers no
 * configured level accepts. An explicitly undeclared capability stays absent,
 * while a stated `false` and an explicitly empty effort map are preserved so a
 * surface can tell "unsupported" from "undisclosed".
 */
function readListing(body: unknown): LiveRow[] {
  const parsed = readModelListing(body)
  if (!parsed.ok) {
    throw new LlmError(
      'the endpoint\'s model listing has neither a top-level array nor a "data" array or "models" map; '
      + 'enter this provider\'s models by hand',
      'DISCOVERY_FAILED',
    )
  }
  return parsed.models.map((model) => {
    // The shared reader already keeps only configured-level identifiers, but
    // the config schema remains the authority: an identifier that drifts out
    // of THINKING_LEVELS must not reach a materialized profile.
    const efforts = model.reasoningEfforts === undefined
      ? undefined
      : Object.fromEntries(Object.entries(model.reasoningEfforts)
        .filter(([level]) => (THINKING_LEVELS as readonly string[]).includes(level)))
    return {
      id: model.id,
      name: model.name ?? model.id,
      ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
      ...model.maxInputTokens === undefined ? {} : { maxInputTokens: model.maxInputTokens },
      ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
      ...model.inputModalities === undefined ? {} : { inputModalities: model.inputModalities },
      ...model.tools === undefined ? {} : { tools: model.tools },
      ...model.reasoning === undefined ? {} : { reasoning: model.reasoning },
      ...efforts === undefined ? {} : { reasoningEfforts: efforts },
      ...model.unsupportedReasoningEfforts === undefined
        ? {}
        : { unsupportedReasoningEfforts: [...model.unsupportedReasoningEfforts] },
    }
  })
}

/**
 * Accept one probe key, or refuse it before the header is built. Without this
 * the `fetch` below would throw a ByteString `TypeError` that this function's
 * catch reports as `could not reach <url>` — blaming the network for a local,
 * deterministic fault.
 * @param raw - the key typed into the form or read from storage.
 * @returns the trimmed, usable key.
 */
function usableProbeKey(raw: string): string {
  const checked = normalizeApiKey(raw)
  if (checked.ok) return checked.value
  throw new LlmError(
    checked.reason === 'empty'
      ? 'this provider\'s API key is blank; enter it on the Models page, or clear it to probe unauthenticated'
      : 'this provider\'s API key contains characters no HTTP header can carry; paste the raw key only',
    INVALID_CREDENTIAL_CODE,
  )
}

/** Human-readable failure cause for a catalog fallback result. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Host-owned profile inputs that a configuration draft deliberately omits. */
export interface StoredModelDiscoveryProfile {
  /** Deployment headers configured on the named route. */
  readonly headers: Readonly<Record<string, string>> | undefined
  /** Resolve the named route's credential only when the draft carries none. */
  readonly resolveApiKey: () => Promise<string | undefined>
  /** Exact ids the route takes from its listing; absent or empty takes all. */
  readonly includeModels?: readonly string[]
}

/**
 * Keep the rows a route includes.
 * @param models - listing rows in endpoint order.
 * @param include - exact ids; absent or empty keeps every row.
 * @returns the included rows, in the same order.
 */
export function includedModels<T extends { readonly id: string }>(
  models: readonly T[],
  include: readonly string[] | undefined,
): readonly T[] {
  if (include === undefined || include.length === 0) return models
  const ids = new Set(include)
  return models.filter(model => ids.has(model.id))
}

/** The installed catalog's own answer for a route: every id with its metadata. */
function catalogAnswer(
  installed: ReadonlyMap<string, Model<Api>>,
  fallbackReason?: string,
): LlmDiscoveredModel[] {
  return [...installed.values()].map(model => ({
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    inputModalities: [...model.input],
    source: 'catalog',
    ...fallbackReason === undefined ? {} : { fallbackReason },
  }))
}

/**
 * Enrich one live row with what the installed catalog knows for its id. A
 * capacity or input type the listing disclosed wins — the endpoint is the
 * fresher authority for a route whose list moves — while a name that merely
 * echoes the id, plus the undisclosed capacities and input types, come from
 * the catalog. A row the catalog does not describe is returned untouched.
 */
function enrich(model: LiveRow, installed: ReadonlyMap<string, Model<Api>>): LlmDiscoveredModel {
  const base = installed.get(model.id)
  if (base === undefined) return model
  return {
    ...model,
    name: model.name === model.id ? base.name : model.name,
    contextWindow: model.contextWindow ?? base.contextWindow,
    maxTokens: model.maxTokens ?? base.maxTokens,
    inputModalities: model.inputModalities ?? [...base.input],
  }
}

/**
 * The one wire protocol a catalog route's installed models agree on, when they
 * do. A draft naming no protocol asks a catalog route as its models' protocol
 * instead of guessing OpenAI Chat Completions; a route whose installed models
 * disagree has no such answer and falls through to the guess.
 */
function catalogApi(installed: ReadonlyMap<string, Model<Api>>): string | undefined {
  const apis = new Set<string>()
  for (const model of installed.values()) apis.add(model.api)
  return apis.size === 1 ? [...apis][0] : undefined
}

/**
 * Interrogate one draft provider endpoint for the models it advertises.
 *
 * The draft's endpoint is authoritative whenever it names one. A route the
 * installed catalog ships is asked over the wire first, with the catalog
 * enriching the live rows and standing in alone when that endpoint cannot be
 * reached or read — so a fast-moving gateway's newest ids arrive without
 * losing the catalog metadata the endpoint does not disclose. A catalog route
 * the draft gives no endpoint is answered from the catalog with no network
 * call. Caller cancellation is always reported, never absorbed by the
 * fallback.
 * @param request - the endpoint, protocol, and one-shot credential to use.
 * @param storedProfile - Host-owned headers and lazy credential resolution for
 *   the named route. It is read only on the path that reaches the network; the
 *   credential is resolved only when the draft carries none.
 * @param limits - overridable interrogation bounds; omission keeps the shipped defaults.
 * @returns the advertised models in endpoint order, catalog-enriched.
 * @throws LlmError when the draft names no endpoint and no catalog describes
 *   the route, the protocol has no readable listing, the endpoint refuses or
 *   fails the request with no catalog to fall back on, or the reply is not a
 *   model listing.
 */
export async function discoverModels(
  request: LlmModelDiscoveryOperation,
  storedProfile?: () => StoredModelDiscoveryProfile | undefined,
  limits: ModelDiscoveryLimits = {},
): Promise<readonly LlmDiscoveredModel[]> {
  const timeoutMs = limits.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS
  const maxResponseBytes = limits.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  const installed = request.provider === undefined ? new Map<string, Model<Api>>() : catalogModels(request.provider)
  const endpoint = request.baseURL !== undefined && request.baseURL.length > 0 ? request.baseURL : undefined
  if (endpoint === undefined) {
    if (installed.size > 0) return catalogAnswer(installed)
    throw new LlmError(
      `pi-ai ships no catalog for provider "${request.provider ?? ''}", so its models can only come from its`
      + " endpoint; set a baseURL, or enter this provider's models by hand",
      'DISCOVERY_FAILED',
    )
  }
  try {
    const listed = await probeListing(endpoint, request, storedProfile, installed, { timeoutMs, maxResponseBytes })
    return includedModels(listed, storedProfile?.()?.includeModels)
  } catch (error: unknown) {
    // Cancellation is the caller's own decision and must surface as such; a
    // deadline expiry is this probe's own failure and keeps the catalog path.
    if (request.signal?.aborted === true) throw error
    if (installed.size > 0) {
      return includedModels(catalogAnswer(installed, errorMessage(error)), storedProfile?.()?.includeModels)
    }
    throw error
  }
}

/**
 * Ask one endpoint for its model listing and enrich the reply from the
 * installed catalog. The credential and headers are resolved here, after the
 * caller has committed to the network path, so a catalog-route fallback can
 * never need a credential the draft did not have to supply.
 * @param endpoint - the absolute endpoint base the draft named.
 * @param request - the protocol, one-shot credential, and cancellation.
 * @param storedProfile - lazy Host-owned headers and credential resolution.
 * @param installed - the route's installed catalog entries, empty when pi-ai
 *   ships none.
 * @param limits - the interrogation bounds this probe runs under.
 * @returns the advertised models in endpoint order, catalog-enriched.
 */
async function probeListing(
  endpoint: string,
  request: LlmModelDiscoveryOperation,
  storedProfile: (() => StoredModelDiscoveryProfile | undefined) | undefined,
  installed: ReadonlyMap<string, Model<Api>>,
  limits: Required<ModelDiscoveryLimits>,
): Promise<readonly LlmDiscoveredModel[]> {
  // A draft that has not chosen a protocol yet is asked as OpenAI Chat
  // Completions: it is the shape a gateway is overwhelmingly likely to speak,
  // and the alternative — refusing until the field is filled — would withhold
  // the action from the case it exists for. A catalog route with one installed
  // protocol asks in that protocol instead. The cost is a misdirected message
  // when the endpoint speaks something else (an Anthropic gateway answers 401,
  // which reads as a credential problem), and hand-entry remains the way out.
  const api = request.api ?? catalogApi(installed) ?? 'openai-completions'
  if (!LISTABLE_PROTOCOLS.has(api)) {
    throw new LlmError(
      `pi-ai protocol "${api}" has no model listing this build can read; enter this provider's models by hand`,
      'DISCOVERY_UNSUPPORTED',
    )
  }
  const url = listingUrl(endpoint, api)
  // A key typed into the form wins: it may replace the stored key that is
  // failing. The stored profile is asked past the catalog and protocol checks,
  // and its credential resolver remains lazy so a typed key cannot fail over a
  // stored credential it supersedes. A route may still authenticate through a
  // deployment-owned Authorization header when neither key exists.
  const stored = storedProfile?.()
  const supplied = request.apiKey ?? await stored?.resolveApiKey()
  const apiKey = supplied === undefined ? undefined : usableProbeKey(supplied)
  const headers = new Headers(stored?.headers === undefined ? undefined : Object.entries(stored.headers))
  headers.set('accept', 'application/json')
  if (api === 'anthropic-messages') {
    headers.set('anthropic-version', ANTHROPIC_VERSION)
    if (apiKey !== undefined) headers.set('x-api-key', apiKey)
  } else if (api === 'google-generative-ai') {
    if (apiKey !== undefined) headers.set('x-goog-api-key', apiKey)
  } else if (apiKey !== undefined) {
    headers.set('authorization', `Bearer ${apiKey}`)
  }
  for (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value)
  // The endpoint probe races the caller's cancellation against a deadline of
  // its own; both abort the same network phase, and each gets its own report.
  const deadline = new AbortController()
  const timer = setTimeout(() => { deadline.abort() }, limits.timeoutMs)
  timer.unref()
  const signal = request.signal === undefined
    ? deadline.signal
    : AbortSignal.any([request.signal, deadline.signal])
  let text: string
  try {
    const response = await fetch(url, { method: 'GET', headers, signal })
    if (!response.ok) {
      throw new LlmError(
        `${url} answered ${response.status}${response.status === 401 || response.status === 403 ? '; check the API key' : ''}`,
        'DISCOVERY_FAILED',
      )
    }
    text = await readBounded(response, url, limits.maxResponseBytes)
  } catch (error: unknown) {
    // Cancellation during the transfer rejects with the abort reason, which may
    // be any value; the caller and the deadline get the same coded failure they
    // would have for a cancellation before the request went out.
    if (request.signal?.aborted) {
      throw new LlmError('model discovery aborted by caller', 'ABORTED', { cause: error })
    }
    if (deadline.signal.aborted) {
      throw new LlmError(
        `${url} did not answer within ${String(limits.timeoutMs / 1000)} seconds;`
        + " check the endpoint URL, or enter this provider's models by hand",
        'DISCOVERY_FAILED',
        { cause: error },
      )
    }
    // A refusal the probe itself decided (a non-ok status, an oversized reply)
    // keeps its own message; anything else is a network reach failure.
    if (error instanceof LlmError) throw error
    throw new LlmError(`could not reach ${url}`, 'DISCOVERY_FAILED', { cause: error })
  } finally {
    clearTimeout(timer)
  }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch (error: unknown) {
    throw new LlmError(`${url} did not answer with JSON`, 'DISCOVERY_FAILED', { cause: error })
  }
  const listed = api === 'google-generative-ai' ? readGeminiListing(body) : readListing(body)
  return listed.map(model => ({ ...enrich(model, installed), source: 'endpoint' as const }))
}
