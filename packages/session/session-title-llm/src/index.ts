/**
 * Shared execution policy for model-backed session-title providers: route
 * preparation, input/token/time bounds, cancellation, exact auxiliary request
 * logging, and stream assembly. Title wording, length targets, reasoning
 * selection, and output interpretation belong to each provider.
 * @module @deepseek-ai/dsh-session-title-llm
 */

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'session-title': true
  }
}

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { createUserMessage, BlockAssembler } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-session-title-llm': { kind: 'dsh-session-title-llm' } & ContextFormed
  }
}

import type {
  ContentBlock,
  FinishReason,
  GenerateOptions,
  StreamChunk,
  LlmResolvedModelInfo,
  Message,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import { deadline, MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { assertNever, deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionTitleProviderId } from '@deepseek-ai/dsh-session-title/types'
import type {
  SessionTitleModelIdentity,
  SessionTitleProviderRequest,
} from '@deepseek-ai/dsh-session-title'

/** Exact model-visible request recorded before one auxiliary title dispatch. */
export interface SessionTitleLlmRequestEventData {
  /** Registered title-provider identity responsible for the request. */
  readonly titleProvider: SessionTitleProviderId
  /** Exact human `user/message` seqs represented in `messages`. */
  readonly messageSeqs: SessionSeq[]
  /** Exact auxiliary LLM route. */
  readonly route: SessionTitleModelIdentity
  /** Exact auxiliary system prompt. */
  readonly system: string
  /** Exact auxiliary message list. */
  readonly messages: Message[]
  /** Exact auxiliary output-token cap. */
  readonly maxTokens: number
  /** Resolved reasoning effort when recorded; older requests can omit it. */
  readonly reasoningEffort?: ReasoningEffortId
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Log-only pre-dispatch record of one session-title model request. */
    'session/title-llm-request': SessionTitleLlmRequestEventData
  }
}

/** Capability-owned timeout reason code for auxiliary title requests. */
export const SESSION_TITLE_TIMEOUT_CODE = 'SESSION_TITLE_TIMEOUT'

/** Required execution controls for one model-backed title request. */
export interface SessionTitleLlmConfig {
  /** Maximum UTF-8 bytes in the provider-prepared user input. */
  readonly maxInputBytes: number
  /** Output-token cap for the title request, independent of conversation requests. */
  readonly maxOutputTokens: number
  /** End-to-end auxiliary request deadline in milliseconds. */
  readonly timeoutMs: number
  /** Optional explicit provider route; must be paired with `model`. */
  readonly provider?: string
  /** Optional explicit model id; must be paired with `provider`. */
  readonly model?: string
  /**
   * Optional model-group id for the auxiliary title request. Absent inherits
   * the session's latest request group, then the shipped `free` group, so a
   * rate-limited free link can fail over instead of failing the title.
   */
  readonly chain?: string
}

/** Validated immutable execution controls. */
export interface ResolvedSessionTitleLlmConfig extends SessionTitleLlmConfig {}

/** Shared Loader field schemas with no library defaults. */
export const SessionTitleLlmConfigFields = {
  maxInputBytes: z.number().step(1).min(1).required(),
  maxOutputTokens: z.number().step(1).min(1).required(),
  timeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).required(),
  provider: z.string(),
  model: z.string(),
  chain: z.string(),
}

/** Shared Loader schema with no library defaults. */
export const SessionTitleLlmConfigSchema: z<SessionTitleLlmConfig> = z.object(SessionTitleLlmConfigFields)

/** Complete execution-control key set for direct construction validation. */
const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'maxInputBytes',
  'maxOutputTokens',
  'timeoutMs',
  'provider',
  'model',
  'chain',
])

/** Validate one positive integer limit. */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`session-title-llm: ${name} must be a positive integer`)
  }
}

/**
 * Validate and detach required execution controls.
 * @param config - untrusted execution configuration.
 * @returns immutable controls with optional route absence preserved.
 */
export function resolveSessionTitleLlmConfig(
  config: SessionTitleLlmConfig,
): ResolvedSessionTitleLlmConfig {
  const candidate: unknown = config
  if (candidate === null || typeof candidate !== 'object') {
    throw new Error('session-title-llm: configuration is required')
  }
  const value = candidate as SessionTitleLlmConfig
  for (const key of Object.keys(value)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`session-title-llm: unknown config key "${key}"`)
  }
  assertPositiveInteger('maxInputBytes', value.maxInputBytes)
  assertPositiveInteger('maxOutputTokens', value.maxOutputTokens)
  assertPositiveInteger('timeoutMs', value.timeoutMs)
  if (value.timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`session-title-llm: timeoutMs must not exceed ${MAX_TIMER_DELAY_MS}`)
  }
  const hasProvider = value.provider !== undefined
  const hasModel = value.model !== undefined
  if (hasProvider !== hasModel) {
    throw new Error('session-title-llm: provider and model must be supplied together')
  }
  if (hasProvider
    && (typeof value.provider !== 'string' || value.provider.length === 0
      || typeof value.model !== 'string' || value.model.length === 0)) {
    throw new Error('session-title-llm: provider and model overrides must be non-empty strings')
  }
  if (value.chain !== undefined && (typeof value.chain !== 'string' || value.chain.length === 0)) {
    throw new Error('session-title-llm: chain must be a non-empty string when supplied')
  }
  return deepFreeze({ ...value })
}

/**
 * Provider-prepared model input, source-message attribution, and the
 * provider-owned reasoning selector forwarded to `ctx.llm.prepareCall`.
 */
export interface SessionTitleLlmPreparedRequest {
  /** Exact system prompt supplied by the provider. */
  readonly system: string
  /** Exact user message text supplied by the provider, including any framing. */
  readonly input: string
  /** Exact human `user/message` seqs represented by `input`, in log order. */
  readonly messageSeqs: readonly SessionSeq[]
  /**
   * Provider-owned reasoning selection for the captured route. The execution
   * module combines only the returned effort with its fixed output-token cap.
   * @param model - detached, deeply frozen metadata from the captured adapter generation.
   * @returns a supported effort id, or `undefined` to use the route's normal default.
   */
  readonly selectReasoningEffort: (model: Readonly<LlmResolvedModelInfo>) => ReasoningEffortId | undefined
}

/** Terminal finish kinds forwarded to a provider for its own interpretation. */
export type SessionTitleLlmFinish = Extract<FinishReason, { kind: 'stop' | 'tool-calls' | 'max-tokens' }>

/** Assembled auxiliary model response for one provider to interpret. */
export interface SessionTitleLlmResponse {
  /** Assembled content blocks in stream order; the provider rejects unwanted block types. */
  readonly blocks: readonly ContentBlock[]
  /** Terminal finish reason forwarded without title-output interpretation. */
  readonly finish: SessionTitleLlmFinish
  /** Exact auxiliary model route that produced the response. */
  readonly model: SessionTitleModelIdentity
  /** Provider-reported usage of the auxiliary call, when reported. */
  readonly usage?: import('@deepseek-ai/dsh-llm').TokenUsage
}

/**
 * First ready member of a model group, skipping cooling routes. Read live from
 * the optional `modelChains` registry; a missing service, unknown group, or
 * empty group answers undefined.
 */
function groupHead(
  ctx: Context,
  chain: string,
): { provider: string; model: string; effort?: string } | undefined {
  try {
    const registry = ctx.get('modelChains') as {
      resolve?: (id: string) => { links?: ReadonlyArray<{ provider?: unknown; model?: unknown; effort?: unknown }> } | undefined
    } | undefined
    const links = registry?.resolve?.(chain)?.links ?? []
    const cooling = new Set<string>()
    const llm = ctx.get('llm') as { routeHealth?: () => readonly unknown[] } | undefined
    const now = Date.now()
    for (const raw of llm?.routeHealth?.() ?? []) {
      if (raw === null || typeof raw !== 'object') continue
      const entry = raw as { provider?: unknown; model?: unknown; coolingUntil?: unknown }
      if (typeof entry.provider !== 'string' || typeof entry.model !== 'string') continue
      if (typeof entry.coolingUntil !== 'number' || entry.coolingUntil <= now) continue
      cooling.add(`${entry.provider}/${entry.model}`)
    }
    const usable = links.filter(link => typeof link.provider === 'string' && link.provider !== ''
      && typeof link.model === 'string' && link.model !== '')
    const pick = usable.find(link => !cooling.has(`${String(link.provider)}/${String(link.model)}`)) ?? usable[0]
    if (pick === undefined) return undefined
    const effort = typeof pick.effort === 'string' && pick.effort.trim() !== '' ? pick.effort.trim() : undefined
    return {
      provider: String(pick.provider),
      model: String(pick.model),
      ...effort === undefined ? {} : { effort },
    }
  } catch {
    return undefined
  }
}

/**
 * Resolve the explicit pair, the configured group's first ready member, or the
 * exact route captured from `request/header` as the last resort.
 */
function resolveRoute(
  ctx: Context,
  config: ResolvedSessionTitleLlmConfig,
  chain: string,
  request: SessionTitleProviderRequest,
): SessionTitleModelIdentity {
  if (config.provider !== undefined && config.model !== undefined) {
    return { provider: config.provider, model: config.model }
  }
  const head = groupHead(ctx, chain)
  if (head !== undefined) return { provider: head.provider, model: head.model }
  if (request.route === undefined) {
    throw new Error('session-title-llm: no logged request route is available; configure provider and model together')
  }
  return request.route
}

/**
 * Classify one terminal finish reason. Operational failures throw; every other
 * terminal kind is returned for the provider to accept or reject.
 * @param finish - terminal finish reason from the assembled stream.
 * @returns the provider-facing finish reason.
 * @throws {Error} on a provider or caller abort, or an impossible finish variant.
 */
function terminalFinish(finish: FinishReason): SessionTitleLlmFinish {
  switch (finish.kind) {
    case 'stop':
    case 'tool-calls':
    case 'max-tokens':
      return finish
    case 'error':
    case 'aborted': {
      const error = new Error(finish.failure.message) as Error & {
        code?: string
        providerRetryAfterMs?: number
        providerRetryAfterSource?: string
      }
      error.code = finish.failure.code
      if (finish.failure.providerRetryAfterMs !== undefined) {
        error.providerRetryAfterMs = finish.failure.providerRetryAfterMs
        if (finish.failure.providerRetryAfterSource !== undefined) {
          error.providerRetryAfterSource = finish.failure.providerRetryAfterSource
        }
      }
      throw error
    }
    /* v8 ignore next -- closed FinishReason union exhaustiveness guard */
    default: return assertNever(finish, 'FinishReason')
  }
}

/**
 * Execute one prepared auxiliary title request.
 *
 * The provider owns the system prompt, user input, reasoning selection, and
 * output interpretation. This function owns route preparation, the final input
 * byte limit, the output-token cap, the end-to-end deadline, cancellation, the
 * exact `session/title-llm-request` record, and stream assembly.
 * @param ctx - context exposing the registered LLM service.
 * @param config - validated execution controls.
 * @param request - service-owned session, route, message snapshot, current title, and cancellation.
 * @param titleProvider - registered title-provider identity recorded with the request.
 * @param prepared - provider system prompt, input, source-message seqs, and reasoning selector.
 * @returns assembled response blocks, terminal finish, and the exact route used.
 * @throws {Error} when input bounds, route preparation, the deadline, cancellation, or an operational finish failure occurs.
 */
export async function executeSessionTitleLlm(
  ctx: Context,
  config: ResolvedSessionTitleLlmConfig,
  request: SessionTitleProviderRequest,
  titleProvider: SessionTitleProviderId,
  prepared: SessionTitleLlmPreparedRequest,
): Promise<SessionTitleLlmResponse> {
  request.signal.throwIfAborted()
  if (prepared.messageSeqs.length === 0) {
    throw new Error('session-title-llm: at least one source message is required')
  }
  const inputBytes = Buffer.byteLength(prepared.input, 'utf8')
  if (inputBytes > config.maxInputBytes) {
    throw new Error(`session-title-llm: input is ${inputBytes} bytes, exceeding maxInputBytes ${config.maxInputBytes}`)
  }
  // Titles default to the shipped `free` model group so the group decides
  // which member serves the call; a configured `chain` stays configurable.
  const chain = config.chain ?? 'free'
  const route = resolveRoute(ctx, config, chain, request)
  const messages: Message[] = [createUserMessage({
    content: [{ type: 'text', text: prepared.input }],
    source: { kind: 'dsh-session-title-llm' },
  })]
  using callDeadline = deadline(request.signal, config.timeoutMs, SESSION_TITLE_TIMEOUT_CODE)
  const maxTokens = config.maxOutputTokens
  const call = await ctx.llm.prepareCall({
    ...route,
    maxTokens,
  }, callDeadline.signal, (controls, model) => {
    const effort = prepared.selectReasoningEffort(model)
    return { ...controls, ...effort === undefined ? {} : { reasoningEffort: effort } }
  })
  // Per-attempt chain deadlines come from the shared LLM runtime: split the
  // total title budget across the default two rounds so a stalled first member
  // fails over to the next ready member before the end-to-end deadline fires.
  // A chain row's own firstByteTimeoutMs/idleTimeoutMs override still wins.
  const perAttemptMs = Math.max(1, Math.floor(config.timeoutMs / 2))
  const options: GenerateOptions = deepFreeze({
    ...call.config,
    chain,
    chainDeadlines: {
      firstByteTimeoutMs: perAttemptMs,
      idleTimeoutMs: perAttemptMs,
      rounds: 2,
    },
    messages,
    system: prepared.system,
    sessionId: request.session.id,
    purpose: 'session-title',
    signal: callDeadline.signal,
  })
  request.session.append('session/title-llm-request', {
    titleProvider,
    messageSeqs: [...prepared.messageSeqs],
    route,
    system: prepared.system,
    messages,
    maxTokens,
    ...call.config.reasoningEffort === undefined ? {} : { reasoningEffort: call.config.reasoningEffort },
  })
  callDeadline.signal.throwIfAborted()
  const assembler = new BlockAssembler()
  // Race each iterator demand with the request deadline: an adapter that
  // stalls mid-stream and ignores its abort signal must not hold the title
  // task past `timeoutMs`. The abandoned demand is swallowed rather than awaited.
  const swallow = (promise: Promise<unknown> | undefined): void => {
    try { void promise?.catch(() => undefined) } catch { /* teardown is best effort */ }
  }
  let rejectAbort: ((reason: unknown) => void) | undefined
  const abortPromise = new Promise<never>((_, reject) => { rejectAbort = reject })
  swallow(abortPromise)
  const onAbort = (): void => {
    rejectAbort?.(callDeadline.signal.reason ?? new Error('session-title request aborted'))
  }
  if (callDeadline.signal.aborted) onAbort()
  else callDeadline.signal.addEventListener('abort', onAbort, { once: true })
  const iterator = call.stream(options)[Symbol.asyncIterator]()
  let usageRecorded = false
  const recordUsage = (): void => {
    if (usageRecorded || assembler.usage === undefined) return
    usageRecorded = true
    try {
      request.session.append('llm/background-usage', {
        source: 'session-title',
        provider: route.provider,
        model: route.model,
        usage: assembler.usage,
        ref: String(titleProvider),
      }, { ignorable: true })
    } catch { /* best-effort usage receipt */ }
  }
  try {
    for (;;) {
      let result: IteratorResult<StreamChunk>
      const next = iterator.next()
      try {
        result = await Promise.race([next, abortPromise])
      } catch (error: unknown) {
        swallow(next)
        try {
          swallow(iterator.return?.(undefined))
        } catch {
          // Teardown is best effort; the deadline already settled this call.
        }
        throw error
      }
      if (result.done) break
      callDeadline.signal.throwIfAborted()
      assembler.push(result.value)
    }
  } catch (error: unknown) {
    recordUsage()
    throw error
  } finally {
    callDeadline.signal.removeEventListener('abort', onAbort)
  }
  recordUsage()
  callDeadline.signal.throwIfAborted()
  const finish = terminalFinish(assembler.finish)
  return {
    blocks: assembler.blocks(),
    finish,
    model: route,
    ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
  }
}
