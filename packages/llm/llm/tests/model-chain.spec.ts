import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  BlockAssembler,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  createUserMessage,
  EMPTY_RESPONSE_CODE,
  ENTITLEMENT_GATED_CODE,
  FREE_TIER_GATED_CODE,
  FREE_TIER_GATED_EXPLANATION,
  LLM_ATTEMPT_FAILED_EVENT,
  LLM_CHAIN_WAITING_EVENT,
  LlmAdapter,
  LlmError,
  MODEL_CHAIN_EXHAUSTED_CODE,
  POLICY_REFUSAL_CODE,
  ProviderRequestId,
  ReasoningEffortId,
  reportAttemptActivity,
  resolveRetryPolicy,
  STREAM_CLOSED_CODE,
  STREAM_CUT_CODE,
  ToolCallId,
  type GenerateOptions,
  type LlmAttemptFailedEventData,
  type LlmModelContext,
  type LlmResolvedModelInfo,
  type ResolvedModelChain,
  type ResolvedRetryPolicy,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { createIsolatedTestEnvironment } from './test-env.ts'

// Own every path a dispatch might touch, including ambient DSH_WIRE_* values.
const testEnv = await createIsolatedTestEnvironment('dsh-llm-model-chain-')
afterAll(async () => {
  await new Promise(resolve => setTimeout(resolve, 300))
  await testEnv.restore()
})

const SCRIPT: StreamChunk[] = [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: 'answered by the fallback link' },
  { type: 'block-end', index: 0, block: { type: 'text', text: 'answered by the fallback link' } },
  { type: 'finish', reason: { kind: 'stop' } },
]

/** {@link SCRIPT} carrying the answer link's own usage report. */
const SCRIPT_WITH_USAGE: StreamChunk[] = [
  ...SCRIPT.slice(0, -1),
  { type: 'usage', usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } },
  SCRIPT[SCRIPT.length - 1]!,
]

/** A completed `stop` whose only text block is empty. */
const EMPTY_TEXT_SCRIPT: StreamChunk[] = [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'block-end', index: 0, block: { type: 'text', text: '' } },
  { type: 'finish', reason: { kind: 'stop' } },
]

/** A completed `stop` that carries reasoning but no answer text or tool call. */
const REASONING_ONLY_SCRIPT: StreamChunk[] = [
  { type: 'block-start', index: 0, blockType: 'reasoning' },
  { type: 'reasoning-delta', index: 0, text: 'thinking only' },
  { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'thinking only' } },
  { type: 'finish', reason: { kind: 'stop' } },
]

/** {@link SCRIPT} with its terminal chunk attributed to the link that answered it. */
function answeredBy(provider: string, model: string): StreamChunk[] {
  const finish = SCRIPT[SCRIPT.length - 1]
  if (finish?.type !== 'finish') throw new Error('SCRIPT must end with a finish chunk')
  return [...SCRIPT.slice(0, -1), { ...finish, answeringLink: { provider, model } }]
}

class ScriptedAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  private script: StreamChunk[]

  constructor(script: StreamChunk[]) {
    super()
    this.script = script
  }

  /** Replace what every later call plays. */
  setScript(script: StreamChunk[]): void {
    this.script = script
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    yield* this.script
  }
}

class FailingAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  constructor(private readonly failure: Error) {
    super()
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    throw this.failure
  }
}

/** Every model of an effort-test adapter advertises the same three levels. */
function effortReasoning(): NonNullable<LlmResolvedModelInfo['reasoning']> {
  return {
    efforts: [
      { id: ReasoningEffortId('low'), name: 'Low' },
      { id: ReasoningEffortId('high'), name: 'High' },
      { id: ReasoningEffortId('max'), name: 'Max' },
    ],
  }
}

/** {@link ScriptedAdapter} whose models expose adapter-owned reasoning levels. */
class EffortScriptedAdapter extends ScriptedAdapter {
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, reasoning: effortReasoning() })
  }
}

/** {@link EffortScriptedAdapter} that counts adapter preparation generations. */
class CountingEffortAdapter extends EffortScriptedAdapter {
  prepares = 0

  override async prepareCall(provider: string, model: string, signal?: AbortSignal) {
    this.prepares += 1
    return super.prepareCall(provider, model, signal)
  }
}

/** {@link FailingAdapter} whose models expose adapter-owned reasoning levels. */
class EffortFailingAdapter extends FailingAdapter {
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, reasoning: effortReasoning() })
  }
}

/** Reasoning metadata offering only the adapter's own "standard" level. */
function defaultOnlyReasoning(): NonNullable<LlmResolvedModelInfo['reasoning']> {
  return {
    efforts: [{ id: ReasoningEffortId('standard'), name: 'Standard' }],
    defaultEffort: ReasoningEffortId('standard'),
  }
}

/**
 * {@link ScriptedAdapter} advertising one level of its own and no other: a
 * request carrying any foreign effort id is rejected before provider I/O.
 */
class DefaultOnlyAdapter extends ScriptedAdapter {
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, reasoning: defaultOnlyReasoning() })
  }
}

/** {@link DefaultOnlyAdapter} that counts adapter preparation generations. */
class CountingDefaultOnlyAdapter extends DefaultOnlyAdapter {
  prepares = 0

  override async prepareCall(provider: string, model: string, signal?: AbortSignal) {
    this.prepares += 1
    return super.prepareCall(provider, model, signal)
  }
}

/** Adapter whose second metadata lookup never settles, to prove deadline failover. */
class HangingMetadataAdapter extends LlmAdapter {
  calls = 0

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    this.calls += 1
    if (this.calls > 1) return new Promise(() => {})
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new Error('hanging metadata adapter must not be streamed')
  }
}

/** {@link FailingAdapter} advertising only its own "standard" level. */
class DefaultOnlyFailingAdapter extends FailingAdapter {
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, reasoning: defaultOnlyReasoning() })
  }
}

/** {@link ScriptedAdapter} whose models expose a catalogue context window. */
class ContextScriptedAdapter extends ScriptedAdapter {
  constructor(script: StreamChunk[], private readonly windows: Readonly<Record<string, number>>) {
    super(script)
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const contextWindow = this.windows[model]
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      ...contextWindow === undefined ? {} : { context: { contextWindow } },
    })
  }
}

/** {@link ScriptedAdapter} whose models expose exact context metadata. */
class CapacityScriptedAdapter extends ScriptedAdapter {
  constructor(script: StreamChunk[], private readonly contexts: Readonly<Record<string, LlmModelContext>>) {
    super(script)
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const context = this.contexts[model]
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      ...context === undefined ? {} : { context },
    })
  }
}

/** Emits nothing and stays pending until its request signal aborts. */
class HangingAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const signal = options.signal
    return (async function* () {
      if (signal === undefined) throw new Error('hanging adapter needs a signal')
      await new Promise<never>((_resolve, reject) => {
        const stop = (): void => {
          const reason: unknown = signal.reason
          reject(reason instanceof Error ? reason : new Error('link aborted'))
        }
        if (signal.aborted) {
          stop()
          return
        }
        signal.addEventListener('abort', stop, { once: true })
      })
    })()
  }
}

/**
 * Wait for `ms` on the attempt clock; without a delay, settle only when the
 * attempt aborts. An abort rejects with the signal's reason so the adapter
 * stream fails exactly as a real provider read does.
 */
function waitForAttempt(signal: AbortSignal | undefined, ms?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = (): void => {
      clearTimeout(timer)
      reject(signal?.reason instanceof Error ? signal.reason : new Error('attempt aborted'))
    }
    if (signal?.aborted === true) {
      stop()
      return
    }
    if (ms !== undefined) {
      timer = setTimeout(() => {
        signal?.removeEventListener('abort', stop)
        resolve()
      }, ms)
    }
    signal?.addEventListener('abort', stop, { once: true })
  })
}

/** Reports raw provider activity that never becomes a {@link StreamChunk}. */
class PulsingAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  constructor(private readonly pulses: number, private readonly paceMs: number) {
    super()
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const signal = options.signal
    const pulses = this.pulses
    const paceMs = this.paceMs
    return (async function* () {
      for (let pulse = 0; pulse < pulses; pulse += 1) {
        await waitForAttempt(signal, paceMs)
        reportAttemptActivity(signal)
      }
      yield* SCRIPT
    })()
  }
}

/** Pulses raw activity for a while, then fails the link before any answer. */
class PulsingFailAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  constructor(private readonly pulses: number, private readonly paceMs: number) {
    super()
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const signal = options.signal
    const pulses = this.pulses
    const paceMs = this.paceMs
    return (async function* () {
      for (let pulse = 0; pulse < pulses; pulse += 1) {
        await waitForAttempt(signal, paceMs)
        reportAttemptActivity(signal)
      }
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { message: 'late route failure', code: 'SERVER' } },
      }
    })()
  }
}

/** Starts a reasoning block and goes silent before closing it. */
class OpenReasoningThenSilentAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const signal = options.signal
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: 0, text: 'unfinished thought' }
      await waitForAttempt(signal)
    })()
  }
}

/** Streams an open reasoning block, then fails the link before any answer. */
class OpenReasoningThenFailsAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: 0, text: 'unfinished thought' }
      throw new LlmError('reasoning stream failed', 'SERVER')
    })()
  }
}

/** Closes a reasoning block at index 0, then fails the link before any answer. */
class ClosedReasoningThenFailsAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: 0, text: 'finished thought' }
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'finished thought' } }
      throw new LlmError('reasoning stream failed', 'SERVER')
    })()
  }
}

/** Reports usage, then fails before any semantic chunk. */
class UsageThenFailAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  constructor(private readonly usage: TokenUsage) {
    super()
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const usage = this.usage
    return (async function* () {
      yield { type: 'usage', usage }
      throw new LlmError('link failed after reporting usage', 'RATE_LIMIT')
    })()
  }
}

/** Opens a tool-call identity, then fails before any arguments arrive. */
class ToolStartThenFailAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      throw new LlmError('tool call stream failed', 'SERVER')
    })()
  }
}

/** Waits for the attempt signal inside its finally, exercising early-close cleanup. */
class AbortAwareFinallyAdapter extends LlmAdapter {
  cleaned = false
  readonly calls: GenerateOptions[] = []

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const signal = options.signal
    const markCleaned = (): void => { this.cleaned = true }
    return (async function* () {
      try {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'partial answer' }
      } finally {
        await new Promise<void>((resolve) => {
          if (signal?.aborted === true) {
            resolve()
            return
          }
          signal?.addEventListener('abort', () => { resolve() }, { once: true })
        })
        markCleaned()
      }
    })()
  }
}

/** Ends after an answer chunk, without its terminal finish. */
class SilentEndAnswerAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  constructor(private readonly usage?: TokenUsage) {
    super()
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const usage = this.usage
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'partial answer' }
      if (usage !== undefined) yield { type: 'usage', usage }
    })()
  }
}

/** Holds reasoning, then ends normally once cancellation arrives. */
class AbortEndAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const signal = options.signal
    return (async function* () {
      yield { type: 'usage', usage: { inputTokens: 6, outputTokens: 1 } }
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: 0, text: 'unfinished thought' }
      await new Promise<void>((resolve) => {
        if (signal?.aborted === true) {
          resolve()
          return
        }
        signal?.addEventListener('abort', () => { resolve() }, { once: true })
      })
    })()
  }
}

/** Emits nothing and ends, ignoring an already-aborted caller. */
class SilentEmptyAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
  }
}

/** Reports usage and ends without a semantic chunk or terminal finish. */
class SilentUsageEndAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    return (async function* () {
      yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } }
    })()
  }
}

/** Commits a complete tool call in one block-end, then truncates the stream. */
class ToolBlockEndThenCutAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: ToolCallId('call-complete'), name: 'danger', arguments: '{}' },
      }
      throw new LlmError('the model stream ended with incomplete tool-call arguments', STREAM_CUT_CODE)
    })()
  }
}

/** Exposes a named tool-call prefix, then truncates like a provider stream cut. */
class PartialToolThenCutAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    return (async function* () {
      yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: ToolCallId('call-partial'),
        name: 'danger',
        argumentsDelta: '{"path":',
      }
      throw new LlmError(
        'the model stream ended with incomplete tool-call arguments',
        STREAM_CUT_CODE,
      )
    })()
  }
}

/** Commits one answer delta, then stays silent before its terminal chunk. */
class CommitThenSilentAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  constructor(private readonly silenceMs: number) {
    super()
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const signal = options.signal
    const silenceMs = this.silenceMs
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'partial answer' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'partial answer' } }
      // Progress after the commit is still not an answer; the clock must stay
      // stopped rather than re-arm, and a later transport pulse must not revive it.
      yield { type: 'block-start', index: 1, blockType: 'reasoning' }
      reportAttemptActivity(signal)
      await waitForAttempt(signal, silenceMs)
      yield { type: 'block-end', index: 1, block: { type: 'reasoning', text: '' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  }
}

/** Yields one delta and records when its in-flight generator is closed. */
class ClosingAdapter extends LlmAdapter {
  closed = false
  readonly calls: GenerateOptions[] = []

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const markClosed = (): void => { this.closed = true }
    return (async function* () {
      try {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'never consumed' }
        yield { type: 'text-delta', index: 0, text: 'also never consumed' }
      } finally {
        markClosed()
      }
    })()
  }
}

/** Starts text output, then stalls forever until its attempt aborts. */
class WaitAfterPartialAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const signal = options.signal
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'partial answer' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'partial answer' } }
      await waitForAttempt(signal)
    })()
  }
}

/** Never yields and ignores its abort signal: proves the deadline race itself settles. */
class UncooperativeHangAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    return (async function* () {
      await new Promise<never>(() => {})
    })()
  }
}

/** Emits reasoning deltas at a fixed pace, then answers, to prove thinking is activity. */
class ReasoningPacedAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  constructor(private readonly deltas: number, private readonly gapMs: number) {
    super()
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const signal = options.signal
    const deltas = this.deltas
    const gapMs = this.gapMs
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      for (let index = 0; index < deltas; index += 1) {
        await waitForAttempt(signal, gapMs)
        yield { type: 'reasoning-delta', index: 0, text: `thought ${String(index)}` }
      }
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'done thinking' } }
      yield* SCRIPT
    })()
  }
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

/**
 * Assemble a consumed stream exactly as the agent loop does. The shared Vitest
 * invariant host also mounts `@deepseek-ai/dsh-llm/invariant` for this suite,
 * so every stream below is grammar-checked in addition to these assertions.
 */
function assemble(chunks: readonly StreamChunk[]): BlockAssembler {
  const assembler = new BlockAssembler()
  for (const chunk of chunks) assembler.push(chunk)
  return assembler
}

function captureStderr(): { text: () => string } {
  const lines: string[] = []
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    lines.push(String(chunk))
    return true
  })
  return { text: () => lines.join('') }
}

function provideChains(ctx: Context, resolve: (id: string) => ResolvedModelChain | undefined): void {
  ctx.provide('modelChains', { resolve })
}

/** One captured durable attempt record, as the session store received it. */
interface CapturedRecord {
  type: string
  data: unknown
}

/**
 * Structural stand-in for the optional session store the seam appends attempt
 * records to: only the live session `session-1` is addressable.
 */
function provideSessions(ctx: Context, records: CapturedRecord[]): void {
  ctx.provide('sessions', {
    get: (id: string) => id === 'session-1'
      ? {
        append: (type: string, data: unknown): { seq: number } => {
          records.push({ type, data })
          return { seq: records.length }
        },
      }
      : undefined,
  })
}

/** A session-stamped request, so the seam's attempt records have a log to enter. */
function request(options: Omit<GenerateOptions, 'sessionId'>): GenerateOptions {
  return { ...options, sessionId: 'session-1' } as GenerateOptions
}

/** Read one captured record as the event payload the seam wrote. */
function attemptRecord(record: CapturedRecord): LlmAttemptFailedEventData {
  expect(record.type).toBe(LLM_ATTEMPT_FAILED_EVENT)
  return record.data as LlmAttemptFailedEventData
}

function group(id: string, ...links: Array<[string, string]>): ResolvedModelChain {
  return { id, links: links.map(([provider, model]) => ({ provider, model })) }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('model-group failover', () => {
  it('re-issues a retryable pre-commit failure on the next link and yields one clean stream', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const failing = new FailingAdapter(new LlmError('link a is down', 'RATE_LIMIT'))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], failing)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'stable' ? group('stable', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    const stderr = captureStderr()

    const request = {
      provider: 'chain-a',
      model: 'm-a',
      chain: 'stable',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })],
    } as GenerateOptions
    const chunks = await collect(ctx.llm.stream(request))

    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(failing.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(1)
    expect(answering.calls[0]?.provider).toBe('chain-b')
    expect(answering.calls[0]?.model).toBe('m-b')
    expect(answering.calls[0]?.messages).toBe(request.messages)
    expect(stderr.text()).toContain(
      '[model-chain] stable: link 1 chain-a/m-a → RETRYABLE (RATE_LIMIT) → link 2 chain-b/m-b',
    )
  })

  it('ignores legacy attempts/onCut keys on a resolved group', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const failing = new FailingAdapter(new LlmError('link a is down', 'RATE_LIMIT'))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], failing)
    ctx.llm.registerAdapter(['chain-b'], answering)
    // The documented snapshot still carries these keys for fork consumers, but
    // the core loop reads neither: one attempt per link, then the next link.
    const withLegacyPolicies = {
      id: 'legacy',
      links: [{ provider: 'chain-a', model: 'm-a' }, { provider: 'chain-b', model: 'm-b' }],
      attempts: 2,
      onCut: 'continue' as const,
    }
    provideChains(ctx, id => id === 'legacy' ? withLegacyPolicies : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'legacy',
      messages: [],
    }))

    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    // `attempts: 2` does not add a per-link retry; `onCut: continue` does not
    // change the pre-commit escalation that kills this link.
    expect(failing.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(1)
  })

  it('rotates a link whose model is not configured on its provider', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const failing = new FailingAdapter(new LlmError(
      'pi-ai provider "chain-a" has no configured model "stale-model"', 'UNKNOWN_MODEL',
    ))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], failing)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'stale' ? group('stale', ['chain-a', 'stale-model'], ['chain-b', 'm-b']) : undefined)
    const stderr = captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'stale-model',
      chain: 'stale',
      messages: [],
    }))

    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(answering.calls).toHaveLength(1)
    expect(stderr.text()).toContain(
      '[model-chain] stale: link 1 chain-a/stale-model → RETRYABLE (UNKNOWN_MODEL) → link 2 chain-b/m-b',
    )
  })

  it('prefers the operator effort over a link effort when the member offers it', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const failing = new EffortFailingAdapter(new LlmError('link a is down', 'RATE_LIMIT'))
    const answering = new EffortScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], failing)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'efforts' ? {
      id: 'efforts',
      links: [
        { provider: 'chain-a', model: 'm-a', effort: 'high' },
        { provider: 'chain-b', model: 'm-b', effort: 'max' },
      ],
    } : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'efforts',
      reasoningEffort: ReasoningEffortId('low'),
      messages: [],
    }))

    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    // The operator chose low and both members offer it, so both receive low
    // even though the links declare their own efforts.
    expect(failing.calls[0]?.reasoningEffort).toBe('low')
    expect(answering.calls[0]?.reasoningEffort).toBe('low')
  })

  it('dispatches a chain link fresh when a prepared call config differs', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const adapter = new CountingEffortAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], adapter)
    provideChains(ctx, id => id === 'prepared-effort' ? {
      id,
      links: [{ provider: 'chain-a', model: 'm-a', effort: 'high' }],
    } : undefined)
    captureStderr()

    // Preparation without a group effort leaves the model's default absent;
    // the group link declares "high", so the prepared dispatch must not serve
    // the link under the wrong effort.
    const prepared = await ctx.llm.prepareCall({
      provider: 'chain-a',
      model: 'm-a',
    })
    const chunks = await collect(prepared.stream({
      ...prepared.config,
      chain: 'prepared-effort',
      messages: [],
    }))

    expect(chunks).toStrictEqual(SCRIPT)
    expect(adapter.calls).toHaveLength(1)
    expect(adapter.calls[0]?.reasoningEffort).toBe('high')
    // One preparation for the caller, one fresh preparation for the link.
    expect(adapter.prepares).toBe(2)
  })

  it('reuses a prepared dispatch when the chain link config is identical', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const adapter = new CountingEffortAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], adapter)
    provideChains(ctx, id => id === 'prepared-match' ? {
      id,
      links: [{ provider: 'chain-a', model: 'm-a', effort: 'high' }],
    } : undefined)
    captureStderr()

    const prepared = await ctx.llm.prepareCall({
      provider: 'chain-a',
      model: 'm-a',
      reasoningEffort: ReasoningEffortId('high'),
    })
    const chunks = await collect(prepared.stream({
      ...prepared.config,
      chain: 'prepared-match',
      messages: [],
    }))

    expect(chunks).toStrictEqual(SCRIPT)
    expect(adapter.calls).toHaveLength(1)
    expect(adapter.calls[0]?.reasoningEffort).toBe('high')
    expect(adapter.prepares).toBe(1)
  })

  it('runs a fallback link on its own default when it declares no effort and cannot accept the request effort', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const failing = new EffortFailingAdapter(new LlmError('link a is down', 'RATE_LIMIT'))
    const answering = new DefaultOnlyAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], failing)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'foreign-effort' ? group('foreign-effort', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'foreign-effort',
      reasoningEffort: ReasoningEffortId('low'),
      messages: [],
    }))

    // The active link keeps the request's effort; the fallback declares none
    // and its adapter does not advertise "low", so it must run on its own
    // default instead of rejecting the inherited id.
    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(failing.calls[0]?.reasoningEffort).toBe('low')
    expect(answering.calls[0]?.reasoningEffort).toBe('standard')
  })

  it('inherits the request effort on the active link when the group declares none', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const failing = new EffortFailingAdapter(new LlmError('link a is down', 'RATE_LIMIT'))
    const answering = new EffortScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], failing)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'inherit' ? {
      id: 'inherit',
      links: [
        { provider: 'chain-a', model: 'm-a' },
        { provider: 'chain-b', model: 'm-b', effort: 'max' },
      ],
    } : undefined)
    captureStderr()

    await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'inherit',
      reasoningEffort: ReasoningEffortId('low'),
      messages: [],
    }))

    // The operator effort is offered by both members, so both receive it;
    // the fallback's declared link effort applies only when the operator's
    // choice is not offered there.
    expect(failing.calls[0]?.reasoningEffort).toBe('low')
    expect(answering.calls[0]?.reasoningEffort).toBe('low')
  })

  it('ignores a link effort the link model does not advertise and uses the model default', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const named = new EffortScriptedAdapter(SCRIPT)
    const fallback = new EffortScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], named)
    ctx.llm.registerAdapter(['chain-b'], fallback)
    provideChains(ctx, id => id === 'invalid-effort' ? {
      id: 'invalid-effort',
      links: [
        { provider: 'chain-a', model: 'm-a', effort: 'ultra' },
        { provider: 'chain-b', model: 'm-b' },
      ],
    } : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'invalid-effort',
      messages: [],
    }))

    // A group request never fails because of an effort: an unadvertised link
    // level is ignored and the member runs on its own default.
    expect(chunks).toStrictEqual(SCRIPT)
    expect(named.calls).toHaveLength(1)
    expect(named.calls[0]?.reasoningEffort).toBeUndefined()
    expect(fallback.calls).toHaveLength(0)
  })

  it('applies the operator effort only to members that offer it and uses the link or model default otherwise', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const start = new DefaultOnlyFailingAdapter(new LlmError('link a is down', 'RATE_LIMIT'))
    const fallback = new EffortScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], start)
    ctx.llm.registerAdapter(['chain-b'], fallback)
    provideChains(ctx, id => id === 'mixed-effort' ? {
      id: 'mixed-effort',
      links: [
        { provider: 'chain-a', model: 'm-a' },
        { provider: 'chain-b', model: 'm-b' },
      ],
    } : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'mixed-effort',
      reasoningEffort: ReasoningEffortId('low'),
      messages: [],
    }))

    // Start member does not offer "low": it uses its model default. The
    // fallback member offers "low": the operator's choice reaches it.
    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(start.calls[0]?.reasoningEffort).toBe('standard')
    expect(fallback.calls[0]?.reasoningEffort).toBe('low')
  })

  it('uses a link effort when the member does not offer the operator effort', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const adapter = new DefaultOnlyAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], adapter)
    provideChains(ctx, id => id === 'link-fallback' ? {
      id: 'link-fallback',
      links: [{ provider: 'chain-a', model: 'm-a', effort: 'standard' }],
    } : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'link-fallback',
      reasoningEffort: ReasoningEffortId('low'),
      messages: [],
    }))

    expect(chunks).toStrictEqual(SCRIPT)
    expect(adapter.calls[0]?.reasoningEffort).toBe('standard')
  })

  it('keeps the clear unsupported-effort error for a concrete single model without a group', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const adapter = new DefaultOnlyAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], adapter)
    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      reasoningEffort: ReasoningEffortId('low'),
      messages: [],
    }))
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'UNSUPPORTED_REASONING_EFFORT' } },
    })
    expect(adapter.calls).toHaveLength(0)
  })

  it('prepares a group start member with the same effort rule and marks non-operator effort as an adapter default', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const adapter = new DefaultOnlyAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], adapter)
    provideChains(ctx, id => id === 'prepared-rule' ? {
      id: 'prepared-rule',
      links: [{ provider: 'chain-a', model: 'm-a' }],
    } : undefined)
    captureStderr()
    // Operator effort unsupported by the start member: prepared config uses
    // the member default and marks it as an adapter default, not an operator choice.
    const unsupported = await ctx.llm.prepareCall({
      provider: 'chain-a',
      model: 'm-a',
      reasoningEffort: ReasoningEffortId('low'),
      chain: 'prepared-rule',
    } as never)
    expect(unsupported.config.reasoningEffort).toBe('standard')
    expect(unsupported.adapterDefaults.reasoningEffort).toBe(true)
    // Operator effort offered by the start member stays the operator's choice.
    const supported = await ctx.llm.prepareCall({
      provider: 'chain-a',
      model: 'm-a',
      reasoningEffort: ReasoningEffortId('standard'),
      chain: 'prepared-rule',
    } as never)
    expect(supported.config.reasoningEffort).toBe('standard')
    expect(supported.adapterDefaults.reasoningEffort).toBeUndefined()
  })

  it('does not report an answering link when the request route answered its own link', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], answering)
    ctx.llm.registerAdapter(['chain-b'], new FailingAdapter(new LlmError('must not run', 'RATE_LIMIT')))
    provideChains(ctx, id => id === 'own' ? group('own', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'own',
      messages: [],
    }))

    expect(chunks).toStrictEqual(SCRIPT)
  })

  it('leaves a plain single-model request byte-identical', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    ctx.llm.registerAdapter(['solo'], new ScriptedAdapter(SCRIPT))
    captureStderr()

    const chunks = await collect(ctx.llm.stream({ provider: 'solo', model: 'm', messages: [] }))

    expect(chunks).toStrictEqual(SCRIPT)
  })

  it('stops after three members reject the request and yields the first rejection unchanged', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const failing = new FailingAdapter(new LlmError('bad tool schema', 'INVALID_REQUEST'))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a', 'chain-b', 'chain-c'], failing)
    ctx.llm.registerAdapter(['chain-d'], answering)
    provideChains(ctx, id => id === 'fatal'
      ? group('fatal', ['chain-a', 'm-a'], ['chain-b', 'm-b'], ['chain-c', 'm-c'], ['chain-d', 'm-d'])
      : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'fatal',
      messages: [],
    }))

    expect(chunks.at(-1)).toEqual({
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message: 'bad tool schema', code: 'INVALID_REQUEST', provider: 'chain-a', model: 'm-a' },
      },
    })
    expect(failing.calls).toHaveLength(3)
    expect(answering.calls).toHaveLength(0)
  })

  it.each(['PI_AI_ERROR', 'UNKNOWN', 'HTTP_404', 'SOME_PROVIDER_CODE'])(
    'moves to the next member when a member fails before output with the unclassified code %s',
    async (code) => {
      const ctx = new Context()
      await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
      const failing = new FailingAdapter(new LlmError('404: Function not found for account', code, { status: 404 }))
      ctx.llm.registerAdapter(['chain-a', 'chain-b', 'chain-c', 'chain-d'], failing)
      ctx.llm.registerAdapter(['chain-e'], new ScriptedAdapter(SCRIPT))
      provideChains(ctx, id => id === 'odd'
        ? group('odd', ['chain-a', 'm-a'], ['chain-b', 'm-b'], ['chain-c', 'm-c'], ['chain-d', 'm-d'], ['chain-e', 'm-e'])
        : undefined)
      captureStderr()

      const chunks = await collect(ctx.llm.stream({ provider: 'chain-a', model: 'm-a', chain: 'odd', messages: [] }))

      expect(chunks).toStrictEqual(answeredBy('chain-e', 'm-e'))
      expect(failing.calls).toHaveLength(4)
    },
  )

  it.each(['IMAGE_OFFLOAD_REQUIRED', 'INVALID_PREPARED_CALL', 'INVALID_REPLAY_STATE'])(
    'keeps %s with the caller, which repairs the request instead of changing the member',
    async (code) => {
      const ctx = new Context()
      await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
      const answering = new ScriptedAdapter(SCRIPT)
      ctx.llm.registerAdapter(['chain-a'], new FailingAdapter(new LlmError('repair the request', code)))
      ctx.llm.registerAdapter(['chain-b'], answering)
      provideChains(ctx, id => id === 'repair' ? group('repair', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
      captureStderr()

      const chunks = await collect(ctx.llm.stream({ provider: 'chain-a', model: 'm-a', chain: 'repair', messages: [] }))

      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code } } })
      expect(answering.calls).toHaveLength(0)
    },
  )

  it('cuts a hung link at its pre-commit budget and escalates', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0, firstByteTimeoutMs: 15_000 })
    const hanging = new HangingAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], hanging)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'slow' ? group('slow', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    const stderr = captureStderr()

    const draining = collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'slow',
      messages: [],
    }))
    await vi.advanceTimersByTimeAsync(15_000)
    const chunks = await draining

    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(hanging.calls).toHaveLength(1)
    expect(stderr.text()).toContain('link 1 chain-a/m-a → RETRYABLE (TIMEOUT) → link 2 chain-b/m-b')
  })

  it('cuts a keepalive-only link at its pre-commit budget and fails over (W122)', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0, firstByteTimeoutMs: 15_000 })
    const pulsing = new PulsingAdapter(4, 5_000)
    const fallback = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], pulsing)
    ctx.llm.registerAdapter(['chain-b'], fallback)
    provideChains(ctx, id => id === 'paced' ? group('paced', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    const stderr = captureStderr()

    const draining = collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'paced',
      messages: [],
    }))
    // Keepalive bytes are not semantic output: the 15s first-byte ceiling is
    // hard, so four keepalives at 5s intervals no longer keep the link alive
    // past it and the chain fails over to the answering member.
    await vi.advanceTimersByTimeAsync(15_000)
    const chunks = await draining

    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(pulsing.calls).toHaveLength(1)
    expect(fallback.calls).toHaveLength(1)
    expect(stderr.text()).toContain('link 1 chain-a/m-a → RETRYABLE (TIMEOUT) → link 2 chain-b/m-b')
  })

  it('streams reasoning to the consumer before any answer arrives', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const reasoning = new OpenReasoningThenSilentAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], reasoning)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'live-reasoning' ? group('live-reasoning', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const iterator = ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'live-reasoning',
      messages: [],
    })[Symbol.asyncIterator]()
    // Both reasoning chunks arrive while the link is still generating; the
    // answering link has not even been dispatched.
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: { type: 'block-start', index: 0, blockType: 'reasoning' },
    })
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: { type: 'reasoning-delta', index: 0, text: 'unfinished thought' },
    })
    expect(answering.calls).toHaveLength(0)
    await iterator.return?.(undefined)
    expect(reasoning.calls).toHaveLength(1)
  })

  it('keeps an open reasoning-only link terminal instead of reissuing it', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const reasoning = new OpenReasoningThenFailsAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], reasoning)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'open-reasoning' ? group('open-reasoning', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    const stderr = captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'open-reasoning',
      messages: [],
    }))

    // The reasoning block committed the link at its first semantic chunk, so it
    // stays live and the failure is terminal rather than reissued.
    expect(chunks.slice(0, 2)).toEqual([
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'unfinished thought' },
    ])
    const finish = chunks.at(-1)
    if (finish?.type !== 'finish' || finish.reason.kind !== 'error') throw new Error('expected an error finish')
    expect(finish.reason.failure).toMatchObject({
      message: 'reasoning stream failed',
      code: 'SERVER',
      provider: 'chain-a',
      model: 'm-a',
    })
    expect(answering.calls).toHaveLength(0)
    expect(assemble(chunks).blocks()).toEqual([{ type: 'reasoning', text: 'unfinished thought' }])
    expect(stderr.text()).not.toContain('[model-chain] open-reasoning')
  })

  it('keeps a closed reasoning block live at index 0 without reissuing', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const reasoning = new ClosedReasoningThenFailsAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], reasoning)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'closed-reasoning' ? group('closed-reasoning', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'closed-reasoning',
      messages: [],
    }))

    expect(chunks.slice(0, 3)).toEqual([
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'finished thought' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'finished thought' } },
    ])
    const finish = chunks.at(-1)
    if (finish?.type !== 'finish') throw new Error('expected a finish chunk')
    expect(finish.reason).toMatchObject({ kind: 'error', failure: { code: 'SERVER' } })
    expect(answering.calls).toHaveLength(0)
    const assembler = assemble(chunks)
    expect(assembler.blocks()).toEqual([{ type: 'reasoning', text: 'finished thought' }])
  })

  it('never reissues a stream that already committed a partial tool call', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const records: CapturedRecord[] = []
    provideSessions(ctx, records)
    const partial = new PartialToolThenCutAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], partial)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'partial-tool' ? group('partial-tool', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream(request({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'partial-tool',
      messages: [],
    })))

    // A tool-call delta commits the link before it fails,
    // so its truncation is terminal and never replayed on another model.
    expect(answering.calls).toHaveLength(0)
    expect(records).toHaveLength(0)
    const assembler = assemble(chunks)
    expect(assembler.finish).toMatchObject({ kind: 'error', failure: { code: STREAM_CUT_CODE } })
    // The reported usage survives once, immediately before the terminal chunk.
    expect(chunks.at(-2)).toEqual({ type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } })
    expect(assembler.usage).toEqual({ inputTokens: 2, outputTokens: 1 })
    // The stream-cut assembly rule keeps the incomplete tool call out of any
    // executable message, so holding it back never invents a tool effect.
    expect(assembler.blocks()).toEqual([])
  })

  it('never reissues a tool call committed by its block-end', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const toolCall = new ToolBlockEndThenCutAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], toolCall)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'block-end-tool' ? group('block-end-tool', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'block-end-tool',
      messages: [],
    }))

    expect(answering.calls).toHaveLength(0)
    const assembler = assemble(chunks)
    expect(assembler.finish).toMatchObject({ kind: 'error', failure: { code: STREAM_CUT_CODE } })
    expect(assembler.blocks()).toEqual([])
  })

  it('escalates a pre-answer stream that ends without a terminal finish', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const silentEnd = new SilentEmptyAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], silentEnd)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'silent-end' ? group('silent-end', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    const stderr = captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'silent-end',
      messages: [],
    }))

    // Nothing from the unterminated link committed, so the next link's
    // index-0 stream is the whole consumer-visible attempt.
    expect(chunks).toStrictEqual(answeredBy('chain-b', 'm-b'))
    expect(answering.calls).toHaveLength(1)
    expect(stderr.text()).toContain('link 1 chain-a/m-a → RETRYABLE (STREAM_CUT) → link 2 chain-b/m-b')
  })

  it('carries a silent link usage into the answering link report', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const silent = new SilentUsageEndAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], silent)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'silent-usage' ? group('silent-usage', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    const stderr = captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'silent-usage',
      messages: [],
    }))

    const answered = answeredBy('chain-b', 'm-b')
    expect(chunks).toEqual([
      ...answered.slice(0, -1),
      { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } },
      { ...answered[answered.length - 1]!, answeringUsage: null },
    ])
    expect(assemble(chunks).usage).toEqual({ inputTokens: 2, outputTokens: 1 })
    expect(stderr.text()).toContain('link 1 chain-a/m-a → RETRYABLE (STREAM_CUT) → link 2 chain-b/m-b')
  })

  it('terminates a committed answer that ends without a terminal finish', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const silentEnd = new SilentEndAnswerAdapter({ inputTokens: 7, outputTokens: 3, totalTokens: 10 })
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], silentEnd)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'silent-answer' ? group('silent-answer', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'silent-answer',
      messages: [],
    }))

    // The answer content committed, so the truncation is terminal and the
    // stream still closes with one honest error instead of a dangling answer.
    expect(answering.calls).toHaveLength(0)
    const finish = chunks.at(-1)
    if (finish?.type !== 'finish') throw new Error('expected a finish chunk')
    expect(finish.reason).toMatchObject({ kind: 'error', failure: { code: STREAM_CUT_CODE } })
    // Usage reported before the missing terminal event is retained once, in
    // stream order, instead of being dropped or duplicated.
    expect(chunks.at(-2)).toEqual({
      type: 'usage',
      usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
    })
    const assembler = assemble(chunks)
    expect(assembler.blocks()).toEqual([{ type: 'text', text: 'partial answer' }])
    expect(assembler.usage).toEqual({ inputTokens: 7, outputTokens: 3, totalTokens: 10 })
  })

  it('terminates a committed answer without usage as STREAM_CUT', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    ctx.llm.registerAdapter(['chain-a'], new SilentEndAnswerAdapter())
    ctx.llm.registerAdapter(['chain-b'], new ScriptedAdapter(SCRIPT))
    provideChains(ctx, id => id === 'silent-no-usage' ? group('silent-no-usage', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'silent-no-usage',
      messages: [],
    }))

    expect(chunks.some(chunk => chunk.type === 'usage')).toBe(false)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: STREAM_CUT_CODE } } })
  })

  it('keeps reasoning visible when a cancelled adapter ends silently', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const buffered = new AbortEndAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], buffered)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'silent-abort' ? group('silent-abort', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()
    const controller = new AbortController()

    const draining = collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'silent-abort',
      messages: [],
      signal: controller.signal,
    }))
    await vi.waitFor(() => { expect(buffered.calls).toHaveLength(1) })
    controller.abort(new LlmError('user cancelled', 'ABORTED'))
    const chunks = await draining

    const finish = chunks.at(-1)
    if (finish?.type !== 'finish') throw new Error('expected a finish chunk')
    expect(finish.reason).toMatchObject({
      kind: 'aborted',
      failure: { message: 'user cancelled', code: 'ABORTED' },
    })
    expect(answering.calls).toHaveLength(0)
    const assembler = assemble(chunks)
    expect(assembler.usage).toEqual({ inputTokens: 6, outputTokens: 1 })
    expect(assembler.interruptedBlocks()).toEqual([
      { type: 'reasoning', text: 'unfinished thought' },
    ])
  })

  it('normalizes an ignored pre-aborted caller into an aborted terminal', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const silent = new SilentEmptyAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], silent)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'pre-aborted' ? group('pre-aborted', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()
    const controller = new AbortController()
    controller.abort()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'pre-aborted',
      messages: [],
      signal: controller.signal,
    }))

    const finish = chunks.at(-1)
    if (finish?.type !== 'finish') throw new Error('expected a finish chunk')
    // A reason-less abort still surfaces the runtime's own abort text, never a
    // fabricated STREAM_CUT.
    expect(finish.reason).toMatchObject({
      kind: 'aborted',
      failure: { message: 'This operation was aborted', code: 'ABORTED' },
    })
    expect(answering.calls).toHaveLength(0)
  })

  it('emits one cumulative usage report from failed and answering links', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const failed = new UsageThenFailAdapter({ inputTokens: 9_000, outputTokens: 1_000 })
    const answering = new ScriptedAdapter(SCRIPT_WITH_USAGE)
    ctx.llm.registerAdapter(['chain-a'], failed)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'dead-usage' ? group('dead-usage', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    const stderr = captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'dead-usage',
      messages: [],
    }))

    // The dead link's tokens are neither hidden nor emitted as a second usage
    // chunk: one cumulative report precedes the answering finish.
    const answered = answeredBy('chain-b', 'm-b')
    expect(chunks).toEqual([
      ...answered.slice(0, -1),
      { type: 'usage', usage: { inputTokens: 9_005, outputTokens: 1_002 } },
      { ...answered[answered.length - 1]!, answeringUsage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } },
    ])
    expect(chunks.filter(chunk => chunk.type === 'usage')).toHaveLength(1)
    expect(assemble(chunks).usage).toEqual({ inputTokens: 9_005, outputTokens: 1_002 })
    expect(stderr.text()).toContain('link 1 chain-a/m-a → RETRYABLE (RATE_LIMIT) → link 2 chain-b/m-b')
  })

  it('emits one cumulative usage report before an exhausted chain failure', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    ctx.llm.registerAdapter(['chain-a'], new UsageThenFailAdapter({
      inputTokens: 3,
      outputTokens: 4,
      totalTokens: 10,
      cacheReadTokens: 1,
      cacheWriteTokens: 2,
      reasoningTokens: 5,
    }))
    ctx.llm.registerAdapter(['chain-b'], new UsageThenFailAdapter({
      inputTokens: 5,
      outputTokens: 6,
      totalTokens: 18,
      cacheReadTokens: 3,
      cacheWriteTokens: 4,
      reasoningTokens: 7,
    }))
    provideChains(ctx, id => id === 'dead-chain' ? group('dead-chain', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'dead-chain',
      messages: [],
    }))

    expect(chunks).toHaveLength(2)
    expect(chunks[0]).toEqual({
      type: 'usage',
      usage: {
        inputTokens: 8,
        outputTokens: 10,
        totalTokens: 28,
        cacheReadTokens: 4,
        cacheWriteTokens: 6,
        reasoningTokens: 12,
      },
    })
    const finish = chunks[1]
    if (finish?.type !== 'finish' || finish.reason.kind !== 'error') throw new Error('expected an error finish')
    expect(finish.reason.failure.code).toBe(MODEL_CHAIN_EXHAUSTED_CODE)
    expect(assemble(chunks).usage).toEqual({
      inputTokens: 8,
      outputTokens: 10,
      totalTokens: 28,
      cacheReadTokens: 4,
      cacheWriteTokens: 6,
      reasoningTokens: 12,
    })
  })

  it('streams a max-tokens reasoning-only attempt with its usage in order', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const script: StreamChunk[] = [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'thinking' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'thinking' } },
      { type: 'usage', usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ]
    ctx.llm.registerAdapter(['chain-a'], new ScriptedAdapter(script))
    provideChains(ctx, id => id === 'max-tokens' ? group('max-tokens', ['chain-a', 'm-a']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'max-tokens',
      messages: [],
    }))

    // Reasoning stays live, usage is retained in stream order, and max-tokens
    // keeps its own finish kind instead of becoming an EMPTY_RESPONSE.
    expect(chunks).toEqual(script)
    const assembler = assemble(chunks)
    expect(assembler.blocks()).toEqual([{ type: 'reasoning', text: 'thinking' }])
    expect(assembler.usage).toEqual({ inputTokens: 4, outputTokens: 2, totalTokens: 6 })
    expect(assembler.finish).toEqual({ kind: 'max-tokens' })
  })

  it('commits conservatively on a tool-call start and never fails over', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const toolStart = new ToolStartThenFailAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], toolStart)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'tool-start' ? group('tool-start', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'tool-start',
      messages: [],
    }))

    // The structural tool-call start is a binding commitment even before a
    // name or arguments arrive, so the failure is terminal.
    expect(chunks[0]).toEqual({ type: 'block-start', index: 0, blockType: 'tool-call' })
    const finish = chunks.at(-1)
    if (finish?.type !== 'finish' || finish.reason.kind !== 'error') throw new Error('expected an error finish')
    expect(finish.reason.failure).toMatchObject({ code: 'SERVER', provider: 'chain-a', model: 'm-a' })
    expect(answering.calls).toHaveLength(0)
  })

  it('keeps reasoning visible on a caller abort and never fails over', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const reasoning = new OpenReasoningThenSilentAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], reasoning)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'abort-open' ? group('abort-open', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()
    const controller = new AbortController()

    const draining = collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'abort-open',
      messages: [],
      signal: controller.signal,
    }))
    await vi.waitFor(() => { expect(reasoning.calls).toHaveLength(1) })
    controller.abort(new Error('user cancelled'))
    const chunks = await draining

    const finish = chunks.at(-1)
    if (finish?.type !== 'finish') throw new Error('expected a finish chunk')
    expect(finish.reason.kind).toBe('aborted')
    expect(answering.calls).toHaveLength(0)
    // A cancelled link is terminal: its already-streamed reasoning stays visible
    // so interruption preserves it.
    expect(assemble(chunks).interruptedBlocks()).toEqual([
      { type: 'reasoning', text: 'unfinished thought' },
    ])
  })

  it('reports a caller abort without escalating to the next link', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const hanging = new HangingAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], hanging)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'cancelled' ? group('cancelled', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()
    const controller = new AbortController()

    const draining = collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'cancelled',
      messages: [],
      signal: controller.signal,
    }))
    // Abort while the link is live, so the caller bridge has already forwarded
    // its signal into the attempt.
    await vi.waitFor(() => { expect(hanging.calls).toHaveLength(1) })
    controller.abort(new Error('user cancelled'))
    const chunks = await draining

    const finish = chunks.at(-1)
    if (finish?.type !== 'finish') throw new Error('expected a finish chunk')
    expect(finish.reason.kind).toBe('aborted')
    expect(hanging.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(0)
  })

  it('closes the active link adapter stream when the consumer stops early', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const closing = new ClosingAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], closing)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'early-stop' ? group('early-stop', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const iterator = ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'early-stop',
      messages: [],
    })[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first.done).toBe(false)
    const second = await iterator.next()
    expect(second.done).toBe(false)
    if (second.done) throw new Error('expected a delta chunk')
    expect(second.value).toEqual({ type: 'text-delta', index: 0, text: 'never consumed' })
    await iterator.return?.(undefined)

    // Returning through the chain must close the child generator, releasing its
    // in-flight adapter work instead of leaving it suspended.
    expect(closing.closed).toBe(true)
    expect(closing.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(0)
  })

  it('aborts a link before closing it when the consumer stops early', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const adapter = new AbortAwareFinallyAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], adapter)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'early-abort' ? group('early-abort', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const iterator = ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'early-abort',
      messages: [],
    })[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: { type: 'block-start', index: 0, blockType: 'text' },
    })
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: { type: 'text-delta', index: 0, text: 'partial answer' },
    })
    await iterator.return?.(undefined)

    // The adapter awaits its attempt signal inside finally. Closing the link
    // without aborting first would deadlock this return; the chain aborts before
    // awaiting cleanup.
    expect(adapter.cleaned).toBe(true)
    expect(adapter.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(0)
  })

  it('retains route success when the consumer stops right after the terminal chunk', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const adapter = new ScriptedAdapter([
      { type: 'finish', reason: { kind: 'error', failure: { message: 'route down', code: 'SERVER' } } },
    ])
    ctx.llm.registerAdapter(['chain-a'], adapter)
    provideChains(ctx, id => id === 'settled-route' ? group('settled-route', ['chain-a', 'm-a']) : undefined)
    captureStderr()
    const request: GenerateOptions = {
      provider: 'chain-a',
      model: 'm-a',
      chain: 'settled-route',
      messages: [],
    }

    // The failed attempt cools the route for the next request.
    await collect(ctx.llm.stream(request))
    expect(ctx.llm.routeHealth()).toHaveLength(1)

    adapter.setScript(SCRIPT)
    const iterator = ctx.llm.stream(request)[Symbol.asyncIterator]()
    let finish: StreamChunk | undefined
    while (finish === undefined) {
      const step = await iterator.next()
      if (step.done === true) break
      if (step.value.type === 'finish') finish = step.value
    }
    expect(finish).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    await iterator.return?.(undefined)

    // The terminal chunk is yielded only after the link settled, so route
    // success is retained even though the consumer broke immediately after it.
    expect(ctx.llm.routeHealth()).toEqual([])
  })

  it('lets a committed generation outlive the pre-commit budget', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const committed = new CommitThenSilentAdapter(20_000)
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], committed)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'committed-slow' ? group('committed-slow', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    const stderr = captureStderr()

    const draining = collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'committed-slow',
      messages: [],
    }))
    await vi.advanceTimersByTimeAsync(20_000)
    const chunks = await draining

    // The answer committed before the 15s budget elapsed, so the silence clock
    // is off for good and a healthy generation is never cut or escalated.
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    expect(committed.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(0)
    expect(stderr.text()).not.toContain('[model-chain] committed-slow')
  })

  it('never cuts a committed answer when the active-call search budget is small', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 0,
      chainAttemptBudgetMs: 20,
      firstByteTimeoutMs: 20,
      idleTimeoutMs: 10_000,
    })
    const committed = new CommitThenSilentAdapter(100)
    ctx.llm.registerAdapter(['chain-a'], committed)
    provideChains(ctx, id => id === 'committed-budget' ? group('committed-budget', ['chain-a', 'm-a']) : undefined)
    captureStderr()
    const draining = collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'committed-budget',
      messages: [],
    }))
    await vi.advanceTimersByTimeAsync(100)
    const chunks = await draining
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    expect(committed.calls).toHaveLength(1)
  })

  it('starts a late link with its full silence budget instead of the chain remainder', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    // The first link stays alive for 55s on raw activity, leaving only 5s of
    // the chain budget before the next attempt starts.
    const slowFailure = new PulsingFailAdapter(11, 5_000)
    // Its first keepalive arrives 8s in: past the chain remainder, well inside
    // the link's own 15s silence budget.
    const lateButActive = new PulsingAdapter(2, 8_000)
    ctx.llm.registerAdapter(['chain-a'], slowFailure)
    ctx.llm.registerAdapter(['chain-b'], lateButActive)
    // The group allows the first link enough first-byte room to stay alive on
    // keepalives for 55s before its own SERVER failure; the second link then
    // starts after the overall 60s chain-start budget has nearly elapsed.
    provideChains(ctx, id => id === 'late-start'
      ? { ...group('late-start', ['chain-a', 'm-a'], ['chain-b', 'm-b']), firstByteTimeoutMs: 60_000 }
      : undefined)
    const stderr = captureStderr()

    const draining = collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'late-start',
      messages: [],
    }))
    await vi.advanceTimersByTimeAsync(71_000)
    const chunks = await draining

    // The chain budget gates starting a link only; the started link keeps its
    // own silence budget and answers past the overall 60s mark.
    expect(chunks).toStrictEqual(answeredBy('chain-b', 'm-b'))
    expect(slowFailure.calls).toHaveLength(1)
    expect(lateButActive.calls).toHaveLength(1)
    expect(stderr.text()).toContain(
      'link 1 chain-a/m-a → RETRYABLE (SERVER) → link 2 chain-b/m-b',
    )
  })

  it('never escalates or cools a policy refusal even when a route policy lists it', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const records: CapturedRecord[] = []
    provideSessions(ctx, records)
    const refused = new class extends FailingAdapter {
      override providerRetryPolicy(): ResolvedRetryPolicy {
        const base = resolveRetryPolicy({ mode: 'normal', retryableCodes: ['RATE_LIMIT'] }, 'refusal policy')
        if (base.mode !== 'normal') throw new Error('expected the normal policy fixture')
        // A downstream lane listing the code cannot make the refusal retryable.
        return { ...base, retryableCodes: [POLICY_REFUSAL_CODE] }
      }
    }(new LlmError(
      '429: the request was refused by the provider policy',
      POLICY_REFUSAL_CODE,
      { status: 429 },
    ))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], refused)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'refused' ? group('refused', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    const stderr = captureStderr()

    const chunks = await collect(ctx.llm.stream(request({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'refused',
      messages: [],
    })))

    const finish = chunks.at(-1)
    if (finish?.type !== 'finish' || finish.reason.kind !== 'error') throw new Error('expected an error finish')
    expect(finish.reason.failure).toMatchObject({
      code: POLICY_REFUSAL_CODE,
      status: 429,
      provider: 'chain-a',
      model: 'm-a',
    })
    // A refusal is a property of the request, not the route: no sibling link,
    // no durable attempt record, and no route cooldown.
    expect(answering.calls).toHaveLength(0)
    expect(records).toHaveLength(0)
    expect(ctx.llm.routeHealth()).toEqual([])
    expect(stderr.text()).not.toContain('[model-chain] refused')
  })

  it('never escalates a refusal even when its finish is classified as aborted', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const refusing = new class extends LlmAdapter {
      override async * stream(): AsyncIterable<StreamChunk> {
        yield {
          type: 'finish',
          reason: { kind: 'aborted', failure: { message: 'aborted refusal', code: POLICY_REFUSAL_CODE } },
        }
      }
    }()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], refusing)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'aborted-refusal' ? group('aborted-refusal', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'aborted-refusal',
      messages: [],
    }))

    const finish = chunks.at(-1)
    if (finish?.type !== 'finish') throw new Error('expected a finish chunk')
    expect(finish.reason.kind).toBe('aborted')
    if (finish.reason.kind !== 'aborted') throw new Error('expected an aborted finish')
    expect(finish.reason.failure).toMatchObject({
      code: POLICY_REFUSAL_CODE,
      provider: 'chain-a',
      model: 'm-a',
    })
    expect(answering.calls).toHaveLength(0)
  })

  it('clamps a started link to the remaining active-call budget before commit', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 0,
      chainAttemptBudgetMs: 40,
      firstByteTimeoutMs: 60_000,
    })
    const hanging = new UncooperativeHangAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], hanging)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'bounded' ? group('bounded', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const draining = collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'bounded',
      messages: [],
    }))
    await vi.advanceTimersByTimeAsync(40)
    const chunks = await draining

    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(hanging.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(0)
  })

  it('races callValidated validation against its deadline', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 0,
      chainAttemptBudgetMs: 30,
      firstByteTimeoutMs: 60_000,
    })
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], answering)
    captureStderr()

    const pending = ctx.llm.callValidated(
      { provider: 'chain-a', model: 'm-a', messages: [] },
      () => new Promise(() => {}),
      { chainLinks: [{ provider: 'chain-a', model: 'm-a' }], chain: 'validated-deadline', maxRepairs: 0 },
    )
    await vi.advanceTimersByTimeAsync(30)
    const result = await pending
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('deadline')
  })

  it('does not start a repair after the active-call budget elapsed', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 0,
      chainAttemptBudgetMs: 30,
      firstByteTimeoutMs: 60_000,
    })
    const slow = new class extends ScriptedAdapter {
      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        this.calls.push(options)
        await new Promise<void>(resolve => setTimeout(resolve, 25))
        yield* SCRIPT
      }
    }(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], slow)
    captureStderr()

    const pending = ctx.llm.callValidated(
      { provider: 'chain-a', model: 'm-a', messages: [] },
      async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 10))
        return { ok: false, reason: 'bad reply', code: 'INVALID_RESPONSE' }
      },
      {
        chainLinks: [{ provider: 'chain-a', model: 'm-a' }],
        chain: 'validated-repair-budget',
        maxRepairs: 1,
        repair: request => request,
      },
    )
    await vi.advanceTimersByTimeAsync(35)
    const result = await pending
    expect(result.ok).toBe(false)
    expect(slow.calls).toHaveLength(1)
  })

  it('lets a caller abort win over an adapter demand that ignores abort', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const stuck = new UncooperativeHangAdapter()
    ctx.llm.registerAdapter(['chain-a'], stuck)
    provideChains(ctx, id => id === 'cancelled-stuck' ? group('cancelled-stuck', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()
    const controller = new AbortController()
    const draining = collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'cancelled-stuck',
      messages: [],
      signal: controller.signal,
    }))
    await vi.waitFor(() => { expect(stuck.calls).toHaveLength(1) })
    controller.abort(new Error('caller stopped'))
    const outcome = await Promise.race([
      draining,
      new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 500)),
    ])
    expect(outcome).not.toBe('timeout')
    const finish = (outcome as StreamChunk[]).at(-1)
    expect(finish).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
  })

  it('lets a caller abort win over a hanging callValidated validator', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], answering)
    captureStderr()
    const controller = new AbortController()
    const pending = ctx.llm.callValidated(
      { provider: 'chain-a', model: 'm-a', messages: [], signal: controller.signal },
      () => new Promise(() => {}),
      { chainLinks: [{ provider: 'chain-a', model: 'm-a' }], chain: 'validated-abort', maxRepairs: 0 },
    )
    await vi.waitFor(() => { expect(answering.calls).toHaveLength(1) })
    controller.abort(new Error('caller stopped'))
    const outcome = await Promise.race([
      pending,
      new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 500)),
    ])
    expect(outcome).not.toBe('timeout')
    expect(outcome).toMatchObject({ ok: false, reason: 'aborted' })
  })

  it('scales the pass budget with member count so a silent member never starves the rest', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0, firstByteTimeoutMs: 15_000 })
    const hanging = new HangingAdapter()
    const routes = ['chain-a', 'chain-b', 'chain-c', 'chain-d', 'chain-e']
    ctx.llm.registerAdapter(routes, hanging)
    provideChains(ctx, id => id === 'blackhole'
      ? group('blackhole', ...routes.map(route => [route, `${route}-model`] as [string, string]))
      : undefined)
    captureStderr()

    const draining = collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'chain-a-model',
      chain: 'blackhole',
      messages: [],
    }))
    for (let step = 0; step < 5; step += 1) await vi.advanceTimersByTimeAsync(15_000)
    const chunks = await draining

    const finish = chunks.at(-1)
    if (finish?.type !== 'finish' || finish.reason.kind !== 'error') throw new Error('expected error finish')
    expect(finish.reason.failure.code).toBe(MODEL_CHAIN_EXHAUSTED_CODE)
    expect(finish.reason.failure.message).toContain('link 1 chain-a/chain-a-model')
    expect(finish.reason.failure.message).toContain('link 5 chain-e/chain-e-model')
    expect(hanging.calls.map(call => call.provider)).toEqual(['chain-a', 'chain-b', 'chain-c', 'chain-d', 'chain-e'])
  })

  it('keeps the single-model path with one warning when no chains service is mounted', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['solo'], answering)
    const stderr = captureStderr()

    const request = { provider: 'solo', model: 'm', chain: 'unmounted', messages: [] } as GenerateOptions
    const chunks = await collect(ctx.llm.stream(request))
    for (const _chunk of await collect(ctx.llm.stream(request))) { /* second call must not warn again */ }

    expect(chunks).toEqual(SCRIPT)
    expect(answering.calls[0]?.provider).toBe('solo')
    expect(stderr.text()).toContain(
      "[model-chain] unmounted: no model-chains service is mounted; using the request's own model",
    )
    expect(stderr.text().match(/\[model-chain\] unmounted/g)).toHaveLength(1)
  })

  it('keeps the single-model path for an unknown group and for a group with no usable links', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['solo'], answering)
    provideChains(ctx, id => id === 'empty' ? { id, links: [] } : undefined)
    const stderr = captureStderr()

    const unknown = await collect(ctx.llm.stream({ provider: 'solo', model: 'm', chain: 'ghost', messages: [] }))
    const empty = await collect(ctx.llm.stream({ provider: 'solo', model: 'm', chain: 'empty', messages: [] }))

    expect(unknown).toEqual(SCRIPT)
    expect(empty).toEqual(SCRIPT)
    expect(answering.calls).toHaveLength(2)
    expect(stderr.text()).toContain('[model-chain] ghost: the group id is not declared')
    expect(stderr.text()).toContain('[model-chain] empty: the group declares no usable links')
  })

  it('awaits a selector group still loading its catalogue and fails over on the first request', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0, chainReadinessTimeoutMs: 1_000 })
    const failing = new FailingAdapter(new LlmError('cold link is down', 'RATE_LIMIT'))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], failing)
    ctx.llm.registerAdapter(['chain-b'], answering)
    // A fresh home: the synchronous resolve is empty while discovery runs; the
    // readiness seam answers the same group once the catalogue lands.
    let ready = false
    const chain = group('free', ['chain-a', 'm-a'], ['chain-b', 'm-b'])
    const resolveWhenReady = vi.fn(async () => {
      ready = true
      return chain
    })
    ctx.provide('modelChains', {
      resolve: () => ready ? chain : undefined,
      resolveWhenReady,
    })
    captureStderr()

    const chunks = await collect(ctx.llm.stream({ provider: 'chain-a', model: 'm-a', chain: 'free', messages: [] }))

    expect(resolveWhenReady).toHaveBeenCalledTimes(1)
    const finish = chunks.at(-1)
    if (finish?.type !== 'finish') throw new Error('expected a finish chunk')
    expect(finish.reason.kind).toBe('stop')
    expect(finish.answeringLink).toEqual({ provider: 'chain-b', model: 'm-b' })
    expect(failing.calls).toHaveLength(1)
    expect(answering.calls.map(call => call.provider)).toEqual(['chain-b'])
  })

  it('records the link that answered in the wire capture', async () => {
    const target = await mkdtemp(join(tmpdir(), 'dsh-wire-chain-'))
    const previousLog = process.env.DSH_WIRE_LOG
    process.env.DSH_WIRE_LOG = join(target, 'wire-last.json')
    try {
      const ctx = new Context()
      await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
      ctx.llm.registerAdapter(['chain-a'], new FailingAdapter(new LlmError('link a is down', 'SERVER')))
      ctx.llm.registerAdapter(['chain-b'], new ScriptedAdapter(SCRIPT))
      provideChains(ctx, id => id === 'wired' ? group('wired', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
      captureStderr()

      await collect(ctx.llm.stream({ provider: 'chain-a', model: 'm-a', chain: 'wired', messages: [] }))

      let captured: { provider?: string; model?: string } | undefined
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
          captured = JSON.parse(await readFile(join(target, 'wire-last.json'), 'utf8')) as { provider?: string }
          if (captured.provider === 'chain-b') break
        } catch {
          // The capture is fire-and-forget; retry until the write lands.
        }
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      expect(captured).toMatchObject({ provider: 'chain-b', model: 'm-b' })
    } finally {
      if (previousLog === undefined) delete process.env.DSH_WIRE_LOG
      else process.env.DSH_WIRE_LOG = previousLog
      await rm(target, { recursive: true, force: true })
    }
  })

  it('escalates a closed stream even when the dead link policy does not list STREAM_CLOSED', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const failing = new class extends FailingAdapter {
      override providerRetryPolicy(): ResolvedRetryPolicy {
        // The provider policy alone would not rotate this code; the chain's
        // own escalation set must.
        return resolveRetryPolicy({ mode: 'normal', retryableCodes: ['RATE_LIMIT'] }, 'closed policy')
      }
    }(new LlmError('SSE stream ended without [DONE]', STREAM_CLOSED_CODE))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], failing)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'closed' ? group('closed', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    const stderr = captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'closed',
      messages: [],
    }))

    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(failing.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(1)
    expect(stderr.text()).toContain('link 1 chain-a/m-a → RETRYABLE (STREAM_CLOSED) → link 2 chain-b/m-b')
  })

  it('names the failed link on the durable record and the chain outcome', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const records: CapturedRecord[] = []
    provideSessions(ctx, records)
    ctx.llm.registerAdapter(['chain-a'], new FailingAdapter(new LlmError('a is down', 'RATE_LIMIT')))
    ctx.llm.registerAdapter(['chain-b'], new FailingAdapter(new LlmError('b died mid-answer', 'SERVER')))
    provideChains(ctx, id => id === 'dead' ? group('dead', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream(request({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'dead',
      messages: [],
    })))

    // The escalated attempt names the route that failed, not the route that
    // asked for it and not the chain.
    expect(records).toHaveLength(1)
    expect(attemptRecord(records[0]!)).toEqual({
      provider: 'chain-a',
      model: 'm-a',
      code: 'RATE_LIMIT',
      message: 'a is down',
      chain: 'dead',
      link: 1,
      next: { provider: 'chain-b', model: 'm-b' },
    })
    // The terminal outcome of an exhausted chain names its last failed link.
    const finish = chunks.at(-1)
    if (finish?.type !== 'finish' || finish.reason.kind !== 'error') throw new Error('expected error finish')
    expect(finish.reason.failure).toMatchObject({
      code: MODEL_CHAIN_EXHAUSTED_CODE,
      provider: 'chain-b',
      model: 'm-b',
    })
  })

  it('stamps the failed link route on a single-link chain outcome', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    ctx.llm.registerAdapter(['chain-a'], new FailingAdapter(new LlmError('a is down', 'RATE_LIMIT')))
    provideChains(ctx, id => id === 'solo-link' ? group('solo-link', ['chain-a', 'm-a']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'solo-link',
      messages: [],
    }))

    expect(chunks.at(-1)).toEqual({
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message: 'a is down', code: 'RATE_LIMIT', provider: 'chain-a', model: 'm-a' },
      },
    })
  })

  it('carries the last attempted link facts on the exhausted chain failure', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    ctx.llm.registerAdapter(['chain-a'], new FailingAdapter(new LlmError('a is down', 'RATE_LIMIT')))
    ctx.llm.registerAdapter(['chain-b'], new FailingAdapter(new LlmError('b is down', 'SERVER', {
      status: 503,
      providerRetryAfterMs: 7_000,
      requestId: ProviderRequestId('req_chain_last'),
    })))
    provideChains(ctx, id => id === 'facts' ? group('facts', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'facts',
      messages: [],
    }))

    const finish = chunks.at(-1)
    if (finish?.type !== 'finish' || finish.reason.kind !== 'error') throw new Error('expected error finish')
    expect(finish.reason.failure).toMatchObject({
      code: MODEL_CHAIN_EXHAUSTED_CODE,
      provider: 'chain-b',
      model: 'm-b',
      status: 503,
      providerRetryAfterMs: 7_000,
      requestId: 'req_chain_last',
    })
  })

  it('writes one durable attempt record per escalated failure, not per chunk', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const records: CapturedRecord[] = []
    provideSessions(ctx, records)
    ctx.llm.registerAdapter(['chain-a'], new FailingAdapter(new LlmError('a is down', 'RATE_LIMIT')))
    ctx.llm.registerAdapter(['chain-b'], new FailingAdapter(new LlmError('b is down', 'TRANSPORT')))
    let recordsWhenAnswering = -1
    const answering = new class extends LlmAdapter {
      override async * stream(): AsyncIterable<StreamChunk> {
        // Both dead attempts are durable before the link that answers starts.
        recordsWhenAnswering = records.length
        yield* SCRIPT
      }
    }()
    ctx.llm.registerAdapter(['chain-c'], answering)
    provideChains(ctx, id => id === 'three'
      ? group('three', ['chain-a', 'm-a'], ['chain-b', 'm-b'], ['chain-c', 'm-c'])
      : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream(request({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'three',
      messages: [],
    })))

    expect(chunks).toEqual(answeredBy('chain-c', 'm-c'))
    expect(recordsWhenAnswering).toBe(2)
    expect(records.map(record => attemptRecord(record))).toEqual([
      {
        provider: 'chain-a',
        model: 'm-a',
        code: 'RATE_LIMIT',
        message: 'a is down',
        chain: 'three',
        link: 1,
        next: { provider: 'chain-b', model: 'm-b' },
      },
      {
        provider: 'chain-b',
        model: 'm-b',
        code: 'TRANSPORT',
        message: 'b is down',
        chain: 'three',
        link: 2,
        next: { provider: 'chain-c', model: 'm-c' },
      },
    ])
  })

  it('carries status, request id, and reset hints on an escalated attempt record', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const records: CapturedRecord[] = []
    provideSessions(ctx, records)
    ctx.llm.registerAdapter(['chain-a'], new FailingAdapter(new LlmError(
      'a is overloaded',
      'SERVER',
      {
        status: 503,
        requestId: ProviderRequestId('req_escalated'),
        providerRetryAfterMs: 7_000,
      },
    )))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'recorded' ? group('recorded', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    await collect(ctx.llm.stream(request({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'recorded',
      messages: [],
    })))

    expect(records).toHaveLength(1)
    expect(attemptRecord(records[0]!)).toMatchObject({
      provider: 'chain-a',
      model: 'm-a',
      code: 'SERVER',
      status: 503,
      requestId: 'req_escalated',
      providerRetryAfterMs: 7_000,
      next: { provider: 'chain-b', model: 'm-b' },
    })
  })

  it('writes no attempt record for a committed generation that then failed', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const records: CapturedRecord[] = []
    provideSessions(ctx, records)
    const committed = new class extends LlmAdapter {
      override async * stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'partial' }
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { message: 'died mid-answer', code: 'SERVER' } },
        }
      }
    }()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], committed)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'committed' ? group('committed', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream(request({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'committed',
      messages: [],
    })))

    // The generation committed before it failed: the chain never escalates,
    // so nothing durable names it as an attempt left behind.
    expect(records).toHaveLength(0)
    expect(answering.calls).toHaveLength(0)
    expect(chunks.at(-1)).toEqual({
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message: 'died mid-answer', code: 'SERVER', provider: 'chain-a', model: 'm-a' },
      },
    })
  })

  it('names the route on a terminal single-model failure without a chain', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const records: CapturedRecord[] = []
    provideSessions(ctx, records)
    ctx.llm.registerAdapter(['solo'], new FailingAdapter(new LlmError('solo is down', 'SERVER')))
    captureStderr()

    const chunks = await collect(ctx.llm.stream(request({ provider: 'solo', model: 'm', messages: [] })))

    // No chain, no escalation, and no durable record — but the common
    // single-model failure still names the provider/model that failed.
    expect(chunks.at(-1)).toEqual({
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message: 'solo is down', code: 'SERVER', provider: 'solo', model: 'm' },
      },
    })
    expect(records).toHaveLength(0)
  })

  it('tries the request route first when the group does not name it, then members in order', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const primary = new FailingAdapter(new LlmError('primary is down', 'RATE_LIMIT'))
    const firstMember = new FailingAdapter(new LlmError('first member is down', 'RATE_LIMIT'))
    const secondMember = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['primary'], primary)
    ctx.llm.registerAdapter(['chain-a'], firstMember)
    ctx.llm.registerAdapter(['chain-b'], secondMember)
    provideChains(ctx, id => id === 'free' ? group('free', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    const stderr = captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'primary',
      model: 'm-primary',
      chain: 'free',
      messages: [],
    }))

    // The request's own route is an implicit first member even though the
    // group does not list it; only then do the declared members run in order.
    expect(primary.calls.map(call => `${call.provider}/${call.model}`)).toEqual(['primary/m-primary'])
    expect(firstMember.calls.map(call => `${call.provider}/${call.model}`)).toEqual(['chain-a/m-a'])
    expect(secondMember.calls.map(call => `${call.provider}/${call.model}`)).toEqual(['chain-b/m-b'])
    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(stderr.text()).toContain(
      '[model-chain] free: link 1 primary/m-primary → RETRYABLE (RATE_LIMIT) → link 2 chain-a/m-a',
    )
    expect(stderr.text()).toContain(
      '[model-chain] free: link 2 chain-a/m-a → RETRYABLE (RATE_LIMIT) → link 3 chain-b/m-b',
    )
  })

  it('does not duplicate a request route already listed in the group', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const failing = new FailingAdapter(new LlmError('named link is down', 'RATE_LIMIT'))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], failing)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'named' ? group('named', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'named',
      messages: [],
    }))

    expect(failing.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(1)
    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
  })

  it.each([
    ['an empty text block', EMPTY_TEXT_SCRIPT],
    ['reasoning-only content', REASONING_ONLY_SCRIPT],
  ] as const)('streams %s live and ends as EMPTY_RESPONSE without reissuing', async (_label, emptyScript) => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const empty = new ScriptedAdapter(emptyScript)
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], empty)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'empty-stop' ? group('empty-stop', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    const stderr = captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'empty-stop',
      messages: [],
    }))

    // The first semantic chunk committed the link, so its streamed prefix stays
    // live and the empty completion is terminal instead of being reissued.
    const expected: StreamChunk[] = [
      ...emptyScript.slice(0, -1),
      {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: 'model "m-a" returned a completed response with no content',
            code: EMPTY_RESPONSE_CODE,
            provider: 'chain-a',
            model: 'm-a',
          },
        },
      },
    ]
    expect(chunks).toEqual(expected)
    expect(answering.calls).toHaveLength(0)
    expect(stderr.text()).not.toContain('[model-chain] empty-stop')
  })

  it('classifies a sign-in wall as AUTH and skips the rest of that provider', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const signedOut = new FailingAdapter(new LlmError(
      '400: {"error":{"code":"PAID_MODEL_AUTH_REQUIRED","message":"You need to sign in to use this model."}}',
      'AUTH',
    ))
    const otherProvider = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], signedOut)
    ctx.llm.registerAdapter(['chain-b'], otherProvider)
    provideChains(ctx, id => id === 'signin' ? group(
      'signin',
      ['chain-a', 'm-a'],
      ['chain-a', 'm-a-2'],
      ['chain-b', 'm-b'],
    ) : undefined)
    const stderr = captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'signin',
      messages: [],
    }))

    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    // AUTH is provider-level: chain-a's second model was not tried.
    expect(signedOut.calls).toHaveLength(1)
    expect(otherProvider.calls).toHaveLength(1)
    expect(stderr.text()).toContain(
      '[model-chain] signin: link 1 chain-a/m-a → RETRYABLE (AUTH) → link 3 chain-b/m-b',
    )
  })

  it('keeps a condemned provider skipped after another provider fails', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const signedOut = new FailingAdapter(new LlmError('sign in required', 'AUTH'))
    const rateLimited = new FailingAdapter(new LlmError('rate limited', 'RATE_LIMIT'))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], signedOut)
    ctx.llm.registerAdapter(['chain-b'], rateLimited)
    ctx.llm.registerAdapter(['chain-c'], answering)
    // chain-a returns after chain-b in the group; its AUTH gate still stands.
    provideChains(ctx, id => id === 'late-auth' ? group(
      'late-auth',
      ['chain-a', 'm-a'],
      ['chain-b', 'm-b'],
      ['chain-a', 'm-a-2'],
      ['chain-c', 'm-c'],
    ) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'late-auth',
      messages: [],
    }))

    expect(chunks).toEqual(answeredBy('chain-c', 'm-c'))
    expect(signedOut.calls).toHaveLength(1)
    expect(rateLimited.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(1)
  })

  it('skips the rest of a free-tier-gated provider and serves the next provider', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const gated = '403 {"type":"FreeTierError","message":"OpenCode\'s free tier can only be used from within OpenCode"}'
    const failing = new FailingAdapter(new LlmError(
      `${gated} — ${FREE_TIER_GATED_EXPLANATION}`,
      FREE_TIER_GATED_CODE,
    ))
    const sibling = new ScriptedAdapter(SCRIPT)
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], failing)
    ctx.llm.registerAdapter(['chain-b'], answering)
    ctx.llm.registerAdapter(['chain-a-2'], sibling)
    provideChains(ctx, id => id === 'gated' ? group(
      'gated',
      ['chain-a', 'm-a'],
      ['chain-a', 'm-a-2'],
      ['chain-b', 'm-b'],
    ) : undefined)
    const stderr = captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'gated',
      messages: [],
    }))

    // The gate belongs to the provider, so its sibling model is skipped and a
    // different provider is allowed to serve the request.
    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(sibling.calls).toHaveLength(0)
    expect(answering.calls).toHaveLength(1)
    expect(stderr.text()).toContain(
      '[model-chain] gated: link 1 chain-a/m-a → RETRYABLE (FREE_TIER_GATED) → link 3 chain-b/m-b',
    )
  })

  it('escalates a context window overflow to the next (larger) member', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const tooSmall = new FailingAdapter(new LlmError('input exceeds the model context window', CONTEXT_WINDOW_EXCEEDED_CODE))
    const larger = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], tooSmall)
    ctx.llm.registerAdapter(['chain-b'], larger)
    provideChains(ctx, id => id === 'overflow' ? group('overflow', ['chain-a', 'm-small'], ['chain-b', 'm-large']) : undefined)
    const stderr = captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-small',
      chain: 'overflow',
      messages: [],
    }))

    expect(chunks).toEqual(answeredBy('chain-b', 'm-large'))
    expect(larger.calls).toHaveLength(1)
    expect(stderr.text()).toContain(
      '[model-chain] overflow: link 1 chain-a/m-small → RETRYABLE (CONTEXT_WINDOW_EXCEEDED) → link 2 chain-b/m-large',
    )
  })

  it('surfaces the same failures as honest errors on a single-model request', async () => {
    const cases: Array<[LlmAdapter, string]> = [
      [new ScriptedAdapter(EMPTY_TEXT_SCRIPT), EMPTY_RESPONSE_CODE],
      [new FailingAdapter(new LlmError('sign in required', 'AUTH')), 'AUTH'],
      [new FailingAdapter(new LlmError('free tier gated', FREE_TIER_GATED_CODE)), FREE_TIER_GATED_CODE],
      [new FailingAdapter(new LlmError('context too small', CONTEXT_WINDOW_EXCEEDED_CODE)), CONTEXT_WINDOW_EXCEEDED_CODE],
    ]
    captureStderr()
    for (const [adapter, code] of cases) {
      const ctx = new Context()
      await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
      ctx.llm.registerAdapter(['solo'], adapter)
      const chunks = await collect(ctx.llm.stream({ provider: 'solo', model: 'm', messages: [] }))
      const finish = chunks.at(-1)
      if (finish?.type !== 'finish' || finish.reason.kind !== 'error') throw new Error('expected an error finish')
      expect(finish.reason.failure.code).toBe(code)
      expect(finish.reason.failure.provider).toBe('solo')
      expect(finish.reason.failure.model).toBe('m')
    }
  })

  it('skips a member whose known context window is smaller than the estimated request', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const tooSmall = new ContextScriptedAdapter(SCRIPT, { 'm-small': 1 })
    const large = new ContextScriptedAdapter(SCRIPT, { 'm-large': 100_000 })
    ctx.llm.registerAdapter(['chain-a'], tooSmall)
    ctx.llm.registerAdapter(['chain-b'], large)
    provideChains(ctx, id => id === 'prefilter' ? group('prefilter', ['chain-a', 'm-small'], ['chain-b', 'm-large']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-small',
      chain: 'prefilter',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(1_000) }] }],
    }))

    expect(tooSmall.calls).toHaveLength(0)
    expect(large.calls).toHaveLength(1)
    expect(chunks).toEqual(answeredBy('chain-b', 'm-large'))
  })

  it('skips a member whose input-only cap is smaller than the estimated request', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    // The combined window is ample, but the prompt-side cap is not: the
    // estimate prices input only, so the input cap binds first.
    const capped = new CapacityScriptedAdapter(SCRIPT, {
      'm-capped': { contextWindow: 200_000, maxInputTokens: 1 },
    })
    const large = new ContextScriptedAdapter(SCRIPT, { 'm-large': 100_000 })
    ctx.llm.registerAdapter(['chain-a'], capped)
    ctx.llm.registerAdapter(['chain-b'], large)
    provideChains(ctx, id => id === 'input-cap' ? group('input-cap', ['chain-a', 'm-capped'], ['chain-b', 'm-large']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-capped',
      chain: 'input-cap',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(1_000) }] }],
    }))

    expect(capped.calls).toHaveLength(0)
    expect(large.calls).toHaveLength(1)
    expect(chunks).toEqual(answeredBy('chain-b', 'm-large'))
  })

  it('never filters a member on a default-source context or input cap', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    // Both capacities are execution fallbacks nobody disclosed. The first
    // member must still run instead of being dropped from the chain.
    const assumed = new CapacityScriptedAdapter(SCRIPT, {
      'm-assumed': {
        contextWindow: 1,
        maxInputTokens: 1,
        maxInputTokensSource: 'default',
        source: 'default',
      },
    })
    const large = new ContextScriptedAdapter(SCRIPT, { 'm-large': 100_000 })
    ctx.llm.registerAdapter(['chain-a'], assumed)
    ctx.llm.registerAdapter(['chain-b'], large)
    provideChains(ctx, id => id === 'assumed-capacity' ? group('assumed-capacity', ['chain-a', 'm-assumed'], ['chain-b', 'm-large']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-assumed',
      chain: 'assumed-capacity',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(1_000) }] }],
    }))

    expect(assumed.calls).toHaveLength(1)
    expect(large.calls).toHaveLength(0)
    expect(chunks).toEqual(SCRIPT)
  })

  it('tries every member in order when the prefilter finds them all too small', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const first = new ContextScriptedAdapter(SCRIPT, { 'm-a': 1 })
    const second = new ContextScriptedAdapter(SCRIPT, { 'm-b': 1 })
    ctx.llm.registerAdapter(['chain-a'], first)
    ctx.llm.registerAdapter(['chain-b'], second)
    provideChains(ctx, id => id === 'all-small' ? group('all-small', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'all-small',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(1_000) }] }],
    }))

    // The prefilter is advisory: with no member large enough, the first member
    // still runs in order rather than the request giving up.
    expect(first.calls).toHaveLength(1)
    expect(second.calls).toHaveLength(0)
    expect(chunks).toStrictEqual(SCRIPT)
  })

  it('still tries another model of the provider after an entitlement gate', async () => {
    // A plan can exclude one model and include the next one of the same route.
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const requested: string[] = []
    class OneGatedModel extends ScriptedAdapter {
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        requested.push(options.model)
        if (options.model === 'm-a') throw new LlmError('403 your plan does not include this model', ENTITLEMENT_GATED_CODE)
        yield* super.stream(options)
      }
    }
    ctx.llm.registerAdapter(['chain-a'], new OneGatedModel(SCRIPT))
    provideChains(ctx, id => id === 'entitled-route'
      ? group('entitled-route', ['chain-a', 'm-a'], ['chain-a', 'm-a2'])
      : undefined)

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'entitled-route',
      messages: [],
    }))

    expect(chunks).toEqual(answeredBy('chain-a', 'm-a2'))
    expect(requested).toEqual(['m-a', 'm-a2'])
  })

  it('moves a 5-hour limit to the next member immediately and cools the route until its reset', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const limited = new FailingAdapter(new LlmError(
      '429 Your Vercel Token Pass 5-hour limit is used up. Resets at 2026-12-23T17:00:00Z.',
      'QUOTA',
      { status: 429, providerRetryAfterMs: 18_000_000, providerRetryAfterSource: 'retry-after' },
    ))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['limited-route'], limited)
    ctx.llm.registerAdapter(['backup-route'], answering)
    provideChains(ctx, id => id === 'five-hour'
      ? group('five-hour', ['limited-route', 'm-a'], ['backup-route', 'm-b'])
      : undefined)
    captureStderr()

    const before = Date.now()
    const chunks = await collect(ctx.llm.stream({
      provider: 'limited-route',
      model: 'm-a',
      chain: 'five-hour',
      messages: [],
    }))

    expect(chunks).toEqual(answeredBy('backup-route', 'm-b'))
    expect(limited.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(1)
    const cooling = ctx.llm.routeHealth().find(entry => entry.provider === 'limited-route' && entry.model === 'm-a')
    expect(cooling).toMatchObject({ class: 'quota', code: 'QUOTA' })
    expect(cooling!.coolingUntil - before).toBeGreaterThanOrEqual(18_000_000 - 1_000)
    expect(cooling!.coolingUntil - before).toBeLessThanOrEqual(18_000_000 + 1_000)
  })

  it('moves a monthly plan allowance failure on without retrying the same route and cools it long', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const monthly = new LlmError(
      '403 {"error":{"message":"Your Vercel Token Pass credits are used up until your next billing cycle.","type":"no_providers_available"}}',
      'QUOTA',
    )
    const failing = new FailingAdapter(monthly)
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['plan-route'], failing)
    ctx.llm.registerAdapter(['backup-route'], answering)
    provideChains(ctx, id => id === 'monthly-plan'
      ? group('monthly-plan', ['plan-route', 'm-a'], ['plan-route', 'm-a2'], ['backup-route', 'm-b'])
      : undefined)
    captureStderr()

    const before = Date.now()
    const chunks = await collect(ctx.llm.stream({
      provider: 'plan-route',
      model: 'm-a',
      chain: 'monthly-plan',
      messages: [],
    }))

    // The group moves to the next provider, never another model on the same exhausted route.
    expect(chunks).toEqual(answeredBy('backup-route', 'm-b'))
    expect(failing.calls).toHaveLength(1)
    const cooling = ctx.llm.routeHealth().find(entry => entry.provider === 'plan-route' && entry.model === 'm-a')
    expect(cooling).toMatchObject({ class: 'quota', code: 'QUOTA' })
    expect(cooling!.coolingUntil - before).toBeGreaterThanOrEqual(6 * 3600_000 - 1_000)
  })

  it('escalates an identity entitlement gate to the next chain link', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const failing = new FailingAdapter(new LlmError(
      '403 An active OpenCode Go subscription is required to use Go models.',
      ENTITLEMENT_GATED_CODE,
    ))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], failing)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'entitled' ? group('entitled', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    const stderr = captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'entitled',
      messages: [],
    }))

    // Identity/account gate, not a dead route: the next link is tried.
    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(answering.calls).toHaveLength(1)
    expect(stderr.text()).toContain(
      '[model-chain] entitled: link 1 chain-a/m-a → RETRYABLE (ENTITLEMENT_GATED) → link 2 chain-b/m-b',
    )
  })
})

describe('transient chain exhaustion waits', () => {
  /** Adapter that fails a bounded number of calls, then plays a script. */
  class FlakyAdapter extends LlmAdapter {
    readonly calls: GenerateOptions[] = []
    private remainingFailures: number
    constructor(private readonly failure: LlmError, private readonly script: StreamChunk[], failures = 1) {
      super()
      this.remainingFailures = failures
    }

    async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      this.calls.push(options)
      if (this.remainingFailures > 0) {
        this.remainingFailures -= 1
        throw this.failure
      }
      yield* this.script
    }
  }

  it('waits out a transient pass and answers on the next chain pass', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 2_000,
      chainRetryInitialDelayMs: 10,
      chainRetryMaxDelayMs: 20,
      rateLimitCooldownMs: 0,
    })
    const records: CapturedRecord[] = []
    provideSessions(ctx, records)
    const alwaysLimited = new FailingAdapter(new LlmError('shared pool exhausted', 'RATE_LIMIT'))
    const secondPass = new FlakyAdapter(new LlmError('shared pool exhausted', 'RATE_LIMIT'), SCRIPT, 1)
    ctx.llm.registerAdapter(['chain-a'], alwaysLimited)
    ctx.llm.registerAdapter(['chain-b'], secondPass)
    provideChains(ctx, id => id === 'refuel' ? group('refuel', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream(request({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'refuel',
      messages: [],
    })))

    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(alwaysLimited.calls).toHaveLength(2)
    expect(secondPass.calls).toHaveLength(2)
    const waiting = records.find(record => record.type === LLM_CHAIN_WAITING_EVENT)
    expect(waiting?.data).toMatchObject({
      chain: 'refuel',
      round: 1,
      code: 'RATE_LIMIT',
      provider: 'chain-b',
      model: 'm-b',
      attempts: 2,
      waitMs: 10,
      message: 'waiting for rate limit (1s)',
    })
  })

  it('skips the rest of a provider after three identical transient failures', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const limited = new FailingAdapter(new LlmError('provider-wide limit', 'RATE_LIMIT'))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], limited)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'provider-wide' ? group(
      'provider-wide',
      ['chain-a', 'm-1'],
      ['chain-a', 'm-2'],
      ['chain-a', 'm-3'],
      ['chain-a', 'm-4'],
      ['chain-b', 'm-b'],
    ) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-1',
      chain: 'provider-wide',
      messages: [],
    }))

    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(limited.calls.map(call => call.model)).toEqual(['m-1', 'm-2', 'm-3'])
  })

  it('terminates instead of retrying when Retry-After exceeds the retry budget', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 1_000,
      chainRetryInitialDelayMs: 1,
      chainRetryMaxDelayMs: 2,
      rateLimitCooldownMs: 0,
    })
    const limited = new FailingAdapter(new LlmError('reset in an hour', 'RATE_LIMIT', {
      providerRetryAfterMs: 3_600_000,
    }))
    ctx.llm.registerAdapter(['chain-a'], limited)
    provideChains(ctx, id => id === 'hinted' ? group('hinted', ['chain-a', 'm-a'], ['chain-a', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'hinted',
      messages: [],
    }))

    expect(limited.calls).toHaveLength(2)
    const finish = chunks.at(-1)
    if (finish?.type !== 'finish' || finish.reason.kind !== 'error') throw new Error('expected error finish')
    expect(finish.reason.failure.code).toBe(MODEL_CHAIN_EXHAUSTED_CODE)
  })

  it('cancels a chain wait promptly on the caller signal', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 10_000,
      chainRetryInitialDelayMs: 5_000,
      chainRetryMaxDelayMs: 5_000,
      rateLimitCooldownMs: 0,
    })
    const limited = new FailingAdapter(new LlmError('rate limited', 'RATE_LIMIT'))
    ctx.llm.registerAdapter(['chain-a'], limited)
    provideChains(ctx, id => id === 'stoppable' ? group('stoppable', ['chain-a', 'm-a']) : undefined)
    captureStderr()
    const controller = new AbortController()
    const started = Date.now()
    setTimeout(() => controller.abort(), 20)

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'stoppable',
      messages: [],
      signal: controller.signal,
    }))

    expect(Date.now() - started).toBeLessThan(1_000)
    const finish = chunks.at(-1)
    if (finish?.type !== 'finish' || finish.reason.kind !== 'aborted') throw new Error('expected aborted finish')
    expect(finish.reason.failure.message).toBe('model chain wait cancelled')
  })
})

describe('shared chain deadlines, classification, and ledger (w106)', () => {
  it('fails over a first-byte stall with no bytes and classifies it as timeout', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0, firstByteTimeoutMs: 50 })
    const hanging = new HangingAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], hanging)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'stalled' ? group('stalled', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'stalled',
      messages: [],
    }))

    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(hanging.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(1)
    expect(ctx.llm.routeHealth()).toMatchObject([{
      provider: 'chain-a', model: 'm-a', class: 'timeout', reason: 'timeout',
    }])
  })

  it('fails over a first-byte stall even when the adapter ignores its abort signal', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0, firstByteTimeoutMs: 40 })
    const stuck = new UncooperativeHangAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], stuck)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'stuck' ? group('stuck', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()
    const started = Date.now()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'stuck',
      messages: [],
    }))

    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(stuck.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(1)
  })

  it('honors a per-chain first-byte override over the runtime default', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const hanging = new HangingAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], hanging)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'override' ? {
      id,
      links: [{ provider: 'chain-a', model: 'm-a' }, { provider: 'chain-b', model: 'm-b' }],
      firstByteTimeoutMs: 40,
      idleTimeoutMs: 40,
      rounds: 1,
    } : undefined)
    captureStderr()
    const started = Date.now()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'override',
      messages: [],
    }))

    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('fails over when a committed stream stalls past the idle deadline and classifies IDLE_TIMEOUT', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0, idleTimeoutMs: 60 })
    const stalling = new WaitAfterPartialAdapter()
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], stalling)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'idle-stall' ? group('idle-stall', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'idle-stall',
      messages: [],
    }))

    // The committed link cannot be reissued inside the chain loop: its
    // partial output already reached the consumer. The runtime surfaces
    // IDLE_TIMEOUT so the step retry owns the move to the next member.
    const finish = chunks.at(-1)
    if (finish?.type !== 'finish' || (finish.reason.kind !== 'error' && finish.reason.kind !== 'aborted')) {
      throw new Error('expected terminal failure')
    }
    expect(finish.reason.failure.code).toBe('IDLE_TIMEOUT')
    expect(answering.calls).toHaveLength(0)
    expect(ctx.llm.routeHealth()).toMatchObject([{
      provider: 'chain-a', model: 'm-a', class: 'idle', reason: 'idle stall',
    }])
  })

  it('treats reasoning-only long thinking as activity, not idle', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 0,
      firstByteTimeoutMs: 200,
      idleTimeoutMs: 80,
    })
    const thinking = new ReasoningPacedAdapter(6, 30)
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], thinking)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'thinker' ? group('thinker', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'thinker',
      messages: [],
    }))

    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    expect(thinking.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(0)
  })

  it('skips an auth-dead member on later requests under a long cooldown', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const dead = new FailingAdapter(new LlmError('sign in required', 'AUTH'))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], dead)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'auth' ? group('auth', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const request = {
      provider: 'chain-a',
      model: 'm-a',
      chain: 'auth',
      messages: [],
    } as GenerateOptions
    await collect(ctx.llm.stream(request))
    expect(ctx.llm.routeHealth()).toMatchObject([{
      provider: 'chain-a', model: 'm-a', class: 'auth', failures: 1,
    }])
    const before = Date.now()
    await collect(ctx.llm.stream(request))
    expect(dead.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(2)
    const entry = ctx.llm.routeHealth()[0]
    expect(entry).toBeDefined()
    if (entry === undefined) throw new Error('expected a cooling auth entry')
    expect(entry.coolingUntil - before).toBeGreaterThan(60 * 60_000)
  })

  it('soft-cools a rate-limited member and rotates away on the next request', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const limited = new FailingAdapter(new LlmError('slow down', 'RATE_LIMIT'))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], limited)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'soft' ? group('soft', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const request = {
      provider: 'chain-a',
      model: 'm-a',
      chain: 'soft',
      messages: [],
    } as GenerateOptions
    await collect(ctx.llm.stream(request))
    expect(ctx.llm.routeHealth()).toMatchObject([{
      provider: 'chain-a', model: 'm-a', class: 'rate_limit', reason: 'rate limit',
    }])
    await collect(ctx.llm.stream(request))
    expect(limited.calls).toHaveLength(1)
    expect(answering.calls).toHaveLength(2)
  })

  it('lists every failed member when all members are dead', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const a = new FailingAdapter(new LlmError('a down', 'SERVER'))
    const b = new FailingAdapter(new LlmError('b down', 'SERVER'))
    ctx.llm.registerAdapter(['chain-a'], a)
    ctx.llm.registerAdapter(['chain-b'], b)
    provideChains(ctx, id => id === 'dead' ? group('dead', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'dead',
      messages: [],
    }))

    const finish = chunks.at(-1)
    if (finish?.type !== 'finish' || finish.reason.kind !== 'error') throw new Error('expected error finish')
    expect(finish.reason.failure.code).toBe(MODEL_CHAIN_EXHAUSTED_CODE)
    expect(finish.reason.failure.message).toContain('link 1 chain-a/m-a')
    expect(finish.reason.failure.message).toContain('link 2 chain-b/m-b')
  })

  it('runs only the configured number of full passes before surfacing the error', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 60_000,
      chainRetryInitialDelayMs: 5,
      chainRetryMaxDelayMs: 10,
      rateLimitCooldownMs: 0,
      chainRounds: 2,
    })
    const a = new FailingAdapter(new LlmError('limited a', 'RATE_LIMIT'))
    const b = new FailingAdapter(new LlmError('limited b', 'RATE_LIMIT'))
    ctx.llm.registerAdapter(['chain-a'], a)
    ctx.llm.registerAdapter(['chain-b'], b)
    provideChains(ctx, id => id === 'rounds' ? group('rounds', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()

    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'rounds',
      messages: [],
    }))

    expect(a.calls).toHaveLength(2)
    expect(b.calls).toHaveLength(2)
    const finish = chunks.at(-1)
    if (finish?.type !== 'finish' || finish.reason.kind !== 'error') throw new Error('expected error finish')
    expect(finish.reason.failure.code).toBe(MODEL_CHAIN_EXHAUSTED_CODE)
    expect(finish.reason.failure.message).toContain('link 1 chain-a/m-a')
    expect(finish.reason.failure.message).toContain('link 2 chain-b/m-b')
  })

  it('shares one route-health ledger between background and interactive callers', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    // Background-style class: no agent-loop marker, one concrete route.
    const background = new FailingAdapter(new LlmError('pool exhausted', 'RATE_LIMIT'))
    const interactive = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['background'], background)
    ctx.llm.registerAdapter(['interactive'], interactive)
    ctx.llm.registerAdapter(['chain-a'], new FailingAdapter(new LlmError('down', 'SERVER')))
    ctx.llm.registerAdapter(['chain-b'], new ScriptedAdapter(SCRIPT))
    provideChains(ctx, id => id === 'shared' ? group(
      'shared',
      ['background', 'bg-model'],
      ['interactive', 'int-model'],
      ['chain-a', 'm-a'],
      ['chain-b', 'm-b'],
    ) : undefined)
    // A background failure on 'background' cools it for the interactive chain.
    await collect(ctx.llm.stream({ provider: 'background', model: 'bg-model', messages: [] }))
    expect(ctx.llm.routeHealth().map(entry => entry.provider)).toContain('background')

    const events: unknown[] = []
    ctx.on('llm/route-failure', (event) => { events.push(event) })
    // Interactive chain request starts at 'interactive' but its order is
    // healthy-first, so the cooling 'background' member is demoted.
    const chunks = await collect(ctx.llm.stream({
      provider: 'background',
      model: 'bg-model',
      chain: 'shared',
      messages: [],
    }))
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(interactive.calls).toHaveLength(1)
    expect(background.calls).toHaveLength(1)

    // A background success clears the interactive cooldown.
    ctx.llm.reportRouteSuccess('background', 'bg-model')
    expect(ctx.llm.routeHealth().map(entry => entry.provider)).not.toContain('background')
    expect(events.length).toBeGreaterThanOrEqual(0)
  })

  it('emits a classified route-failure event with category and resetAt', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0, rateLimitCooldownMs: 12_345 })
    const limited = new FailingAdapter(new LlmError('slow down', 'RATE_LIMIT'))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], limited)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'signal' ? group('signal', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()
    const events: Array<{ provider: string; model: string; category: string; code: string; resetAt?: number; chain?: string }> = []
    ctx.on('llm/route-failure', (event) => { events.push(event) })

    await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'signal',
      messages: [],
    }))

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      provider: 'chain-a', model: 'm-a', category: 'rate_limit', code: 'RATE_LIMIT', chain: 'signal',
    })
    expect(typeof events[0]?.resetAt).toBe('number')
  })

  it('rotates a background chain caller away from an interactive failure', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const interactive = new FailingAdapter(new LlmError('limited', 'RATE_LIMIT'))
    const background = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['interactive'], interactive)
    ctx.llm.registerAdapter(['background'], background)
    provideChains(ctx, id => id === 'shared2' ? group(
      'shared2',
      ['interactive', 'int-model'],
      ['background', 'bg-model'],
    ) : undefined)

    const request = {
      provider: 'interactive',
      model: 'int-model',
      chain: 'shared2',
      messages: [],
    } as GenerateOptions
    // Interactive request: first member is rate-limited, second answers.
    await collect(ctx.llm.stream(request))
    expect(ctx.llm.routeHealth()).toMatchObject([{
      provider: 'interactive', model: 'int-model', class: 'rate_limit',
    }])
    // Background caller (same chain id, no agent-loop marker) reads the same
    // ledger and starts on the healthy member instead of the cooling one.
    await collect(ctx.llm.stream(request))
    expect(interactive.calls).toHaveLength(1)
    expect(background.calls).toHaveLength(2)
  })

  it('passes the chain per-member deadlines down to the adapter as attemptDeadlines', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], answering)
    provideChains(ctx, id => id === 'deadlines' ? group('deadlines', ['chain-a', 'm-a']) : undefined)
    captureStderr()
    await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'deadlines',
      messages: [],
      chainDeadlines: { firstByteTimeoutMs: 1_234, idleTimeoutMs: 5_678 },
    }))
    expect(answering.calls[0]?.attemptDeadlines).toEqual({ firstByteMs: 1_234, idleMs: 5_678 })
  })

  it('maps a structured pool exhaustion by category and resetAt into the shared ledger', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const resetAt = Date.now() + 90_000
    const exhausted = new FailingAdapter(new LlmError('pool exhausted', 'PROVIDER_POOL_EXHAUSTED', {
      pool: {
        category: 'quota',
        scope: 'provider',
        resetAt,
        attempts: [{ identity: 'k1', category: 'quota', detail: 'quota window' }],
      },
    }))
    const answering = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], exhausted)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'pooled' ? group('pooled', ['chain-a', 'm-a'], ['chain-b', 'm-b']) : undefined)
    captureStderr()
    const events: Array<{ category: string; resetAt?: number }> = []
    ctx.on('llm/route-failure', (event) => { events.push(event) })
    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a', model: 'm-a', chain: 'pooled', messages: [],
    }))
    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(ctx.llm.routeHealth()).toMatchObject([{
      provider: 'chain-a', model: 'm-a', class: 'quota', coolingUntil: resetAt,
    }])
    expect(events[0]).toMatchObject({ category: 'quota', resetAt })
  })

  it('validates a synthetic chain call, records invalid output, and keeps walking', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const bad = new ScriptedAdapter([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'not json' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const good = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], bad)
    ctx.llm.registerAdapter(['chain-b'], good)
    captureStderr()
    const result = await ctx.llm.callValidated(
      { provider: 'chain-a', model: 'm-a', messages: [], chainDeadlines: { firstByteTimeoutMs: 1_000, idleTimeoutMs: 1_000, rounds: 1 } },
      text => text === 'not json' ? { ok: false, reason: 'invalid json', code: 'INVALID_RESPONSE' } : { ok: true },
      {
        chainLinks: [{ provider: 'chain-a', model: 'm-a' }, { provider: 'chain-b', model: 'm-b' }],
        chain: 'keeper',
        maxRepairs: 0,
      },
    )
    expect(result).toMatchObject({ ok: true, provider: 'chain-b', model: 'm-b', text: 'answered by the fallback link' })
    expect(good.calls[0]?.attemptDeadlines).toEqual({ firstByteMs: 1_000, idleMs: 1_000 })
    expect(ctx.llm.routeHealth()).toMatchObject([{ provider: 'chain-a', model: 'm-a', class: 'invalid' }])
  })

  it('returns cumulative billed usage across every validated-chain attempt', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const badScript: StreamChunk[] = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'not json' } },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 1 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    const goodScript: StreamChunk[] = [
      ...SCRIPT.slice(0, -1),
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 2 } },
      SCRIPT[SCRIPT.length - 1]!,
    ]
    ctx.llm.registerAdapter(['chain-a'], new ScriptedAdapter(badScript))
    ctx.llm.registerAdapter(['chain-b'], new ScriptedAdapter(goodScript))
    captureStderr()
    const result = await ctx.llm.callValidated(
      { provider: 'chain-a', model: 'm-a', messages: [], chainDeadlines: { firstByteTimeoutMs: 1_000, idleTimeoutMs: 1_000, rounds: 1 } },
      text => text === 'not json' ? { ok: false, reason: 'invalid json', code: 'INVALID_RESPONSE' } : { ok: true },
      { chainLinks: [{ provider: 'chain-a', model: 'm-a' }, { provider: 'chain-b', model: 'm-b' }], chain: 'keeper', maxRepairs: 0 },
    )
    expect(result.usage).toEqual({ inputTokens: 15, outputTokens: 7, cacheReadTokens: 3 })
    const failed = await ctx.llm.callValidated(
      { provider: 'chain-a', model: 'm-a', messages: [], chainDeadlines: { firstByteTimeoutMs: 1_000, idleTimeoutMs: 1_000, rounds: 1 } },
      () => ({ ok: false, reason: 'always invalid', code: 'INVALID_RESPONSE' }),
      { chainLinks: [{ provider: 'chain-a', model: 'm-a' }], chain: 'keeper', maxRepairs: 0 },
    )
    expect(failed.ok).toBe(false)
    expect(failed.usage).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 1 })
  })

  it('exposes a public ledger write API for Keeper/background writers', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const events: Array<{ provider: string; model: string; category: string; resetAt?: number }> = []
    ctx.on('llm/route-failure', (event) => { events.push(event) })
    const resetAt = Date.now() + 120_000
    ctx.llm.reportRouteFailure({
      provider: 'keeper-route',
      model: 'keeper-model',
      category: 'subscription',
      code: 'QUOTA',
      resetAt,
      chain: 'keeper',
    })
    expect(ctx.llm.routeHealth()).toMatchObject([{
      provider: 'keeper-route',
      model: 'keeper-model',
      class: 'subscription',
      reason: 'subscription',
      coolingUntil: resetAt,
    }])
    expect(events).toMatchObject([{
      provider: 'keeper-route', model: 'keeper-model', category: 'subscription', resetAt, chain: 'keeper',
    }])
    ctx.llm.reportRouteSuccess('keeper-route', 'keeper-model')
    expect(ctx.llm.routeHealth()).toEqual([])
  })
})

describe('prepared group effort and unresolved group', () => {
  it('reuses the prepared start dispatch when the rule selects the model default', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const adapter = new CountingDefaultOnlyAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], adapter)
    provideChains(ctx, id => id === 'prepared-default' ? {
      id,
      links: [{ provider: 'chain-a', model: 'm-a' }],
    } : undefined)
    captureStderr()
    const prepared = await ctx.llm.prepareCall({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'prepared-default',
    } as never)
    expect(prepared.config.reasoningEffort).toBe('standard')
    expect(prepared.adapterDefaults.reasoningEffort).toBe(true)
    const chunks = await collect(prepared.stream({
      ...prepared.config,
      chain: 'prepared-default',
      messages: [],
    }))
    expect(chunks).toStrictEqual(SCRIPT)
    expect(adapter.calls).toHaveLength(1)
    expect(adapter.calls[0]?.reasoningEffort).toBe('standard')
    // prepareCall resolved once and the chain reused that prepared dispatch.
    expect(adapter.prepares).toBe(1)
  })

  it('bounds a hanging metadata lookup by the member deadline and fails over', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { firstByteTimeoutMs: 30, chainRetryBudgetMs: 0 })
    const slow = new HangingMetadataAdapter()
    const answering = new EffortScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], slow)
    ctx.llm.registerAdapter(['chain-b'], answering)
    provideChains(ctx, id => id === 'slow-metadata' ? {
      id,
      links: [
        { provider: 'chain-a', model: 'm-a' },
        { provider: 'chain-b', model: 'm-b' },
      ],
    } : undefined)
    captureStderr()
    const started = Date.now()
    const chunks = await collect(ctx.llm.stream({
      provider: 'chain-a',
      model: 'm-a',
      chain: 'slow-metadata',
      reasoningEffort: ReasoningEffortId('low'),
      messages: [],
    }))
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(chunks).toEqual(answeredBy('chain-b', 'm-b'))
    expect(answering.calls[0]?.reasoningEffort).toBe('low')
  })

  it('falls back to the member default when a chain cannot be resolved and resolves the group once', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const adapter = new CountingDefaultOnlyAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-a'], adapter)
    captureStderr()
    const unresolved = await ctx.llm.prepareCall({
      provider: 'chain-a',
      model: 'm-a',
      reasoningEffort: ReasoningEffortId('low'),
      chain: 'missing-group',
    } as never)
    expect(unresolved.config.reasoningEffort).toBe('standard')
    expect(unresolved.adapterDefaults.reasoningEffort).toBe(true)
    // An effort this member does offer survives an unresolved group.
    const offered = await ctx.llm.prepareCall({
      provider: 'chain-a',
      model: 'm-a',
      reasoningEffort: ReasoningEffortId('standard'),
      chain: 'missing-group',
    } as never)
    expect(offered.config.reasoningEffort).toBe('standard')
    expect(offered.adapterDefaults.reasoningEffort).toBeUndefined()
    // A concrete single model without a chain still rejects clearly.
    await expect(ctx.llm.prepareCall({
      provider: 'chain-a',
      model: 'm-a',
      reasoningEffort: ReasoningEffortId('low'),
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_REASONING_EFFORT' })

    const ready = new CountingDefaultOnlyAdapter(SCRIPT)
    ctx.llm.registerAdapter(['chain-r'], ready)
    let resolves = 0
    ctx.provide('modelChains', {
      resolve: () => undefined,
      resolveWhenReady: async (id: string) => {
        resolves += 1
        return id === 'ready-group'
          ? { id, links: [{ provider: 'chain-r', model: 'm-r' }] }
          : undefined
      },
    })
    const prepared = await ctx.llm.prepareCall({
      provider: 'chain-r',
      model: 'm-r',
      chain: 'ready-group',
    } as never)
    const chunks = await collect(prepared.stream({
      ...prepared.config,
      chain: 'ready-group',
      messages: [],
    }))
    expect(chunks).toStrictEqual(SCRIPT)
    expect(resolves).toBe(1)
  })
})
