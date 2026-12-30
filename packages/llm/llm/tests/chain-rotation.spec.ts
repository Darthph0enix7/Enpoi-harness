import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  LlmAdapter,
  LlmError,
  MODEL_CHAIN_EXHAUSTED_CODE,
  createUserMessage,
  resolveRetryPolicy,
  type GenerateOptions,
  type ResolvedModelChain,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { createIsolatedTestEnvironment } from './test-env.ts'

const testEnv = await createIsolatedTestEnvironment('dsh-llm-chain-rotation-')
afterAll(async () => {
  await new Promise(resolve => setTimeout(resolve, 300))
  await testEnv.restore()
})

const SCRIPT: StreamChunk[] = [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: 'ok' },
  { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } },
  { type: 'finish', reason: { kind: 'stop' } },
]

class ScriptedAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  constructor(private readonly script: StreamChunk[]) { super() }
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    yield* this.script
  }
}

class FailingAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  constructor(private readonly failure: Error) { super() }
  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    throw this.failure
  }
}

/** Fails with a fixed LlmError once, then answers. */
class FlakyAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  private remaining: number
  constructor(private readonly failure: LlmError, private readonly script: StreamChunk[], failures = 1) {
    super()
    this.remaining = failures
  }
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    if (this.remaining > 0) {
      this.remaining -= 1
      throw this.failure
    }
    yield* this.script
  }
}

/** Fails with a scripted sequence of errors, then answers. */
class SequenceAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  constructor(private readonly failures: readonly Error[], private readonly script: StreamChunk[]) { super() }
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const failure = this.failures[this.calls.length - 1]
    if (failure !== undefined) throw failure
    yield* this.script
  }
}

/** Fails until a wall-clock instant, then answers. */
class RecoveringAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  constructor(private readonly recoverAt: number, private readonly failure: LlmError, private readonly script: StreamChunk[]) {
    super()
  }
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    if (Date.now() < this.recoverAt) throw this.failure
    yield* this.script
  }
}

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
          reject(reason instanceof Error ? reason : new Error('aborted'))
        }
        if (signal.aborted) { stop(); return }
        signal.addEventListener('abort', stop, { once: true })
      })
    })()
  }
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function finishOf(chunks: readonly StreamChunk[]): Extract<StreamChunk, { type: 'finish' }> {
  const finish = chunks.at(-1)
  if (finish?.type !== 'finish') throw new Error('expected a finish chunk')
  return finish
}

function group(id: string, ...links: Array<[string, string]>): ResolvedModelChain {
  return { id, links: links.map(([provider, model]) => ({ provider, model })) }
}

function provideChains(ctx: Context, resolve: (id: string) => ResolvedModelChain | undefined): void {
  ctx.provide('modelChains', { resolve })
}

function msg(): GenerateOptions['messages'] {
  return [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })]
}

function quiet(): void {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('model chain rotation findings (w135)', () => {
  it('finding 1: first-byte budget scales with member count so silent members cannot starve later ones', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const hangA = new HangingAdapter()
    const hangB = new HangingAdapter()
    const answer = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['p-a'], hangA)
    ctx.llm.registerAdapter(['p-b'], hangB)
    ctx.llm.registerAdapter(['p-c'], answer)
    provideChains(ctx, id => id === 'slow' ? group('slow', ['p-a', 'm-a'], ['p-b', 'm-b'], ['p-c', 'm-c']) : undefined)
    quiet()

    const draining = collect(ctx.llm.stream({
      provider: 'p-a', model: 'm-a', chain: 'slow', messages: msg(),
    }))
    for (let i = 0; i < 4; i += 1) await vi.advanceTimersByTimeAsync(45_000)
    const chunks = await draining

    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(hangA.calls).toHaveLength(1)
    expect(hangB.calls).toHaveLength(1)
    expect(answer.calls).toHaveLength(1)
  })

  it('finding 2a: a long route-health cooldown on one member does not block a sibling retry', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 5_000,
      chainRetryInitialDelayMs: 10,
      chainRetryMaxDelayMs: 10,
      serverCooldownMs: 180_000,
      rateLimitCooldownMs: 0,
    })
    const server = new FailingAdapter(new LlmError('server down', 'SERVER'))
    const limited = new FlakyAdapter(new LlmError('rate limited', 'RATE_LIMIT'), SCRIPT, 1)
    ctx.llm.registerAdapter(['p-a'], server)
    ctx.llm.registerAdapter(['p-b'], limited)
    provideChains(ctx, id => id === 'mixed' ? group('mixed', ['p-a', 'm-a'], ['p-b', 'm-b']) : undefined)
    quiet()

    const chunks = await collect(ctx.llm.stream({
      provider: 'p-a', model: 'm-a', chain: 'mixed', messages: msg(),
    }))

    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(server.calls).toHaveLength(1)
    expect(limited.calls).toHaveLength(2)
  })

  it('finding 2b: a SERVER pass retries inside the retry budget despite the 3-minute cooldown', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 5_000,
      chainRetryInitialDelayMs: 10,
      chainRetryMaxDelayMs: 10,
      serverCooldownMs: 180_000,
    })
    const flaky = new FlakyAdapter(new LlmError('server down', 'SERVER'), SCRIPT, 1)
    ctx.llm.registerAdapter(['p-a'], flaky)
    provideChains(ctx, id => id === 'server' ? group('server', ['p-a', 'm-a']) : undefined)
    quiet()

    const chunks = await collect(ctx.llm.stream({
      provider: 'p-a', model: 'm-a', chain: 'server', messages: msg(),
    }))

    expect(chunks).toEqual(SCRIPT)
    expect(flaky.calls).toHaveLength(2)
  })

  it('finding 3a: one permanent AUTH member does not cancel the retry for a rate-limited sibling', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 2_000,
      chainRetryInitialDelayMs: 10,
      chainRetryMaxDelayMs: 10,
      rateLimitCooldownMs: 0,
    })
    const auth = new FailingAdapter(new LlmError('sign in required', 'AUTH'))
    const limited = new FlakyAdapter(new LlmError('rate limited', 'RATE_LIMIT'), SCRIPT, 1)
    ctx.llm.registerAdapter(['p-a'], auth)
    ctx.llm.registerAdapter(['p-b'], limited)
    provideChains(ctx, id => id === 'auth-mixed' ? group('auth-mixed', ['p-a', 'm-a'], ['p-b', 'm-b']) : undefined)
    quiet()

    const chunks = await collect(ctx.llm.stream({
      provider: 'p-a', model: 'm-a', chain: 'auth-mixed', messages: msg(),
    }))

    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(auth.calls).toHaveLength(1)
    expect(limited.calls).toHaveLength(2)
  })

  it.each(['TRANSPORT', 'STREAM_CLOSED', 'STREAM_CUT', 'EMPTY_RESPONSE', 'PROVIDER_MODEL_OUTAGE'])(
    'finding 3b: %s is retried on the next chain pass',
    async (code) => {
      const ctx = new Context()
      await ctx.plugin(LlmRuntime, {
        chainRetryBudgetMs: 2_000,
        chainRetryInitialDelayMs: 10,
        chainRetryMaxDelayMs: 10,
        serverCooldownMs: 0,
        emptyResponseCooldownMs: 0,
      })
      const flaky = new FlakyAdapter(new LlmError(`${code} failure`, code), SCRIPT, 1)
      ctx.llm.registerAdapter(['p-a'], flaky)
      provideChains(ctx, id => id === 'transient' ? group('transient', ['p-a', 'm-a']) : undefined)
      quiet()

      const chunks = await collect(ctx.llm.stream({
        provider: 'p-a', model: 'm-a', chain: 'transient', messages: msg(),
      }))

      expect(chunks).toEqual(SCRIPT)
      expect(flaky.calls).toHaveLength(2)
    },
  )

  it('finding 4: a named member starts the pass, visits later members, then wraps to earlier ones without replay', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const calls: Array<{ provider: string; model: string }> = []
    for (const n of [1, 2, 3, 4, 5]) {
      ctx.llm.registerAdapter([`p${String(n)}`], new class extends LlmAdapter {
        stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          calls.push({ provider: options.provider, model: options.model })
          throw new LlmError('rate limited', 'RATE_LIMIT')
        }
      }())
    }
    provideChains(ctx, id => id === 'five' ? group(
      'five', ['p1', 'm1'], ['p2', 'm2'], ['p3', 'm3'], ['p4', 'm4'], ['p5', 'm5'],
    ) : undefined)
    quiet()

    const chunks = await collect(ctx.llm.stream({
      provider: 'p3', model: 'm3', chain: 'five', messages: msg(),
    }))

    expect(calls.map(call => `${call.provider}/${call.model}`)).toEqual([
      'p3/m3', 'p4/m4', 'p5/m5', 'p1/m1', 'p2/m2',
    ])
    const finish = chunks.at(-1)
    expect(finish?.type).toBe('finish')
    if (finish?.type === 'finish' && finish.reason.kind === 'error') {
      expect(finish.reason.failure.code).toBe(MODEL_CHAIN_EXHAUSTED_CODE)
    }
  })

  it('finding 4b: naming the last member wraps to the first', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const calls: string[] = []
    for (const n of [1, 2, 3]) {
      ctx.llm.registerAdapter([`p${String(n)}`], new class extends LlmAdapter {
        stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          calls.push(`${options.provider}/${options.model}`)
          throw new LlmError('rate limited', 'RATE_LIMIT')
        }
      }())
    }
    provideChains(ctx, id => id === 'three' ? group(
      'three', ['p1', 'm1'], ['p2', 'm2'], ['p3', 'm3'],
    ) : undefined)
    quiet()

    await collect(ctx.llm.stream({
      provider: 'p3', model: 'm3', chain: 'three', messages: msg(),
    }))

    expect(calls).toEqual(['p3/m3', 'p1/m1', 'p2/m2'])
  })

  it('finding 4c: a blank provider/model selection uses the group order and never dispatches an empty provider', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const first = new FailingAdapter(new LlmError('rate limited', 'RATE_LIMIT'))
    const second = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['p-a'], first)
    ctx.llm.registerAdapter(['p-b'], second)
    provideChains(ctx, id => id === 'free' ? group('free', ['p-a', 'm-a'], ['p-b', 'm-b']) : undefined)
    const lines: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      lines.push(String(chunk))
      return true
    })

    const chunks = await collect(ctx.llm.stream({
      provider: '', model: '', chain: 'free', messages: msg(),
    }))

    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'stop' },
      answeringLink: { provider: 'p-b', model: 'm-b' },
    })
    expect(first.calls.map(call => `${call.provider}/${call.model}`)).toEqual(['p-a/m-a'])
    expect(second.calls.map(call => `${call.provider}/${call.model}`)).toEqual(['p-b/m-b'])
    const stderr = lines.join('')
    expect(stderr).toContain('link 1 p-a/m-a → RETRYABLE (RATE_LIMIT) → link 2 p-b/m-b')
    expect(stderr).not.toContain('link 1 /')
  })

  it('finding 4d: a blank selection with an unresolvable group fails naming the group, not an empty provider', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const adapter = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['p-a'], adapter)
    provideChains(ctx, id => id === 'empty' ? { id, links: [] } : undefined)
    quiet()

    const chunks = await collect(ctx.llm.stream({
      provider: '', model: '', chain: 'ghost', messages: msg(),
    }))

    expect(adapter.calls).toHaveLength(0)
    const finish = chunks.at(-1)
    if (finish?.type !== 'finish' || finish.reason.kind !== 'error') throw new Error('expected error finish')
    expect(finish.reason.failure.message).toContain('ghost')
    expect(finish.reason.failure.code).toBe(MODEL_CHAIN_EXHAUSTED_CODE)
  })

  it('finding 6: callValidated waits between rounds for a recovering member and names an empty group', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 2_000,
      chainRetryInitialDelayMs: 40,
      chainRetryMaxDelayMs: 40,
      rateLimitCooldownMs: 0,
    })
    const recovering = new RecoveringAdapter(Date.now() + 20, new LlmError('rate limited', 'RATE_LIMIT'), SCRIPT)
    ctx.llm.registerAdapter(['p-a'], recovering)
    provideChains(ctx, id => id === 'free' ? group('free', ['p-a', 'm-a']) : undefined)
    quiet()

    const result = await ctx.llm.callValidated(
      {
        provider: 'p-a',
        model: 'm-a',
        messages: msg(),
        chainDeadlines: { firstByteTimeoutMs: 1_000, idleTimeoutMs: 1_000, rounds: 2 },
      },
      () => ({ ok: true }),
      {
        chainLinks: [{ provider: 'p-a', model: 'm-a' }],
        chain: 'recover',
        maxRepairs: 0,
      },
    )
    expect(result).toMatchObject({ ok: true, provider: 'p-a', model: 'm-a' })
    expect(recovering.calls).toHaveLength(2)

    const missing = await ctx.llm.callValidated(
      { provider: '', model: '', chain: 'ghost-group', messages: msg() },
      () => ({ ok: true }),
      { chain: 'ghost-group' },
    )
    expect(missing.ok).toBe(false)
    expect(missing.reason).toContain('ghost-group')

    const fromGroup = await ctx.llm.callValidated(
      { provider: '', model: '', chain: 'free', messages: msg() },
      () => ({ ok: true }),
      {},
    )
    expect(fromGroup).toMatchObject({ ok: true, provider: 'p-a', model: 'm-a' })
  })
  it('review item 1a: nextChainStep skips permanent links so a later pass still runs', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 5_000,
      chainRetryInitialDelayMs: 10,
      chainRetryMaxDelayMs: 10,
      chainRounds: 3,
      rateLimitCooldownMs: 0,
      invalidCooldownMs: 0,
    })
    const transient = new FlakyAdapter(new LlmError('rate limited', 'RATE_LIMIT'), SCRIPT, 2)
    const permanent = new FailingAdapter(new LlmError('unknown model', 'UNKNOWN_MODEL'))
    ctx.llm.registerAdapter(['p-a'], transient)
    ctx.llm.registerAdapter(['p-b'], permanent)
    provideChains(ctx, id => id === 'permanent-after' ? group('permanent-after', ['p-a', 'm-a'], ['p-b', 'm-b']) : undefined)
    const lines: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      lines.push(String(chunk))
      return true
    })

    const chunks = await collect(ctx.llm.stream({
      provider: 'p-a', model: 'm-a', chain: 'permanent-after', messages: msg(),
    }))

    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(transient.calls).toHaveLength(3)
    expect(permanent.calls).toHaveLength(1)
    const escalations = lines.join('').split('\n').filter(line => line.includes('→ RETRYABLE'))
    expect(escalations.filter(line => line.includes('p-a/m-a → RETRYABLE (RATE_LIMIT) → link 2 p-b/m-b'))).toHaveLength(1)
  })

  it('review item 1b: permanent links before and after a transient member do not end later passes early', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 5_000,
      chainRetryInitialDelayMs: 10,
      chainRetryMaxDelayMs: 10,
      chainRounds: 3,
      rateLimitCooldownMs: 0,
      invalidCooldownMs: 0,
    })
    const before = new FailingAdapter(new LlmError('unknown before', 'UNKNOWN_MODEL'))
    const transient = new FlakyAdapter(new LlmError('rate limited', 'RATE_LIMIT'), SCRIPT, 2)
    const after = new FailingAdapter(new LlmError('unknown after', 'UNKNOWN_MODEL'))
    ctx.llm.registerAdapter(['p-before'], before)
    ctx.llm.registerAdapter(['p-mid'], transient)
    ctx.llm.registerAdapter(['p-after'], after)
    provideChains(ctx, id => id === 'permanent-around' ? group(
      'permanent-around',
      ['p-before', 'm-before'],
      ['p-mid', 'm-mid'],
      ['p-after', 'm-after'],
    ) : undefined)
    const lines: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      lines.push(String(chunk))
      return true
    })

    const chunks = await collect(ctx.llm.stream({
      provider: 'p-before', model: 'm-before', chain: 'permanent-around', messages: msg(),
    }))

    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(transient.calls).toHaveLength(3)
    expect(before.calls).toHaveLength(1)
    expect(after.calls).toHaveLength(1)
    const escalations = lines.join('').split('\n').filter(line => line.includes('p-mid/m-mid → RETRYABLE (RATE_LIMIT) → link 3 p-after/m-after'))
    expect(escalations).toHaveLength(1)
  })

  it.each([
    ['IDLE_TIMEOUT', 'idle'],
    ['HTTP_503', 'provider_5xx'],
    ['UNCLASSIFIED_ROUTE_ERROR', 'provider'],
  ] as const)('review item 2a: callValidated retries a round failed only by %s', async (code, _category) => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 2_000,
      chainRetryInitialDelayMs: 10,
      chainRetryMaxDelayMs: 10,
      idleCooldownMs: 0,
      serverCooldownMs: 0,
    })
    const flaky = new FlakyAdapter(new LlmError(`${code} failure`, code), SCRIPT, 1)
    ctx.llm.registerAdapter(['p-a'], flaky)
    quiet()

    const result = await ctx.llm.callValidated(
      {
        provider: 'p-a',
        model: 'm-a',
        messages: msg(),
        chainDeadlines: { firstByteTimeoutMs: 1_000, idleTimeoutMs: 1_000, rounds: 2 },
      },
      () => ({ ok: true }),
      {
        chainLinks: [{ provider: 'p-a', model: 'm-a' }],
        chain: `validated-${code}`,
        maxRepairs: 0,
      },
    )
    expect(result).toMatchObject({ ok: true, provider: 'p-a', model: 'm-a' })
    expect(flaky.calls).toHaveLength(2)
  })

  it('review item 2b: callValidated runs the next round immediately when only the local floor exceeds the budget', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 5,
      chainRetryInitialDelayMs: 500,
      chainRetryMaxDelayMs: 500,
      rateLimitCooldownMs: 0,
    })
    const flaky = new FlakyAdapter(new LlmError('rate limited', 'RATE_LIMIT'), SCRIPT, 1)
    ctx.llm.registerAdapter(['p-a'], flaky)
    quiet()

    const result = await ctx.llm.callValidated(
      {
        provider: 'p-a',
        model: 'm-a',
        messages: msg(),
        chainDeadlines: { firstByteTimeoutMs: 1_000, idleTimeoutMs: 1_000, rounds: 2 },
      },
      () => ({ ok: true }),
      { chainLinks: [{ provider: 'p-a', model: 'm-a' }], chain: 'tiny-budget', maxRepairs: 0 },
    )
    expect(result).toMatchObject({ ok: true, provider: 'p-a', model: 'm-a' })
    expect(flaky.calls).toHaveLength(2)
  })

  it('review item 2b: callValidated gives up when every failed member has a known reset beyond the budget', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 50,
      chainRetryInitialDelayMs: 1,
      chainRetryMaxDelayMs: 1,
      rateLimitCooldownMs: 0,
    })
    const hinted = new FlakyAdapter(new LlmError('reset later', 'RATE_LIMIT', {
      providerRetryAfterMs: 3_600_000,
    }), SCRIPT, 1)
    ctx.llm.registerAdapter(['p-a'], hinted)
    quiet()

    const result = await ctx.llm.callValidated(
      {
        provider: 'p-a',
        model: 'm-a',
        messages: msg(),
        chainDeadlines: { firstByteTimeoutMs: 1_000, idleTimeoutMs: 1_000, rounds: 2 },
      },
      () => ({ ok: true }),
      { chainLinks: [{ provider: 'p-a', model: 'm-a' }], chain: 'known-reset', maxRepairs: 0 },
    )
    expect(result.ok).toBe(false)
    expect(hinted.calls).toHaveLength(1)
  })

  it('review item 2c: chainStream retries an HTTP_5xx code accepted by the link retry policy', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 2_000,
      chainRetryInitialDelayMs: 10,
      chainRetryMaxDelayMs: 10,
      serverCooldownMs: 0,
    })
    class Http503Adapter extends FlakyAdapter {
      override providerRetryPolicy(): ResolvedRetryPolicy {
        return resolveRetryPolicy({ mode: 'normal', retryableCodes: ['HTTP_503'] }, 'http 503 fixture')
      }
    }
    const flaky = new Http503Adapter(new LlmError('bad gateway', 'HTTP_503'), SCRIPT, 1)
    ctx.llm.registerAdapter(['p-a'], flaky)
    provideChains(ctx, id => id === 'http-503' ? group('http-503', ['p-a', 'm-a']) : undefined)
    quiet()

    const chunks = await collect(ctx.llm.stream({
      provider: 'p-a', model: 'm-a', chain: 'http-503', messages: msg(),
    }))

    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(flaky.calls).toHaveLength(2)
  })

  it('review budget bound: chainAttemptBudgetMs caps total attempt wall clock across passes', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainAttemptBudgetMs: 2_500,
      chainRetryBudgetMs: 0,
      firstByteTimeoutMs: 1_000,
      chainRounds: 1,
    })
    const hanging = new HangingAdapter()
    ctx.llm.registerAdapter(['p1', 'p2', 'p3', 'p4'], hanging)
    provideChains(ctx, id => id === 'many' ? group(
      'many', ['p1', 'm1'], ['p2', 'm2'], ['p3', 'm3'], ['p4', 'm4'],
    ) : undefined)
    quiet()

    const draining = collect(ctx.llm.stream({
      provider: 'p1', model: 'm1', chain: 'many', messages: msg(),
    }))
    await vi.advanceTimersByTimeAsync(5_000)
    const chunks = await draining

    expect(hanging.calls.map(call => call.provider)).toEqual(['p1', 'p2', 'p3'])
    const finish = chunks.at(-1)
    if (finish?.type !== 'finish' || finish.reason.kind !== 'error') throw new Error('expected error finish')
    expect(finish.reason.failure.message).toContain('failover budget elapsed')
  })

  it('review budget bound: 30 silent members across 4 providers stay bounded and still try every provider', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainAttemptBudgetMs: 1_000,
      chainRetryBudgetMs: 5_000,
      chainRetryInitialDelayMs: 1,
      chainRetryMaxDelayMs: 1,
      chainRounds: 2,
      firstByteTimeoutMs: 50,
    })
    const hanging = new HangingAdapter()
    const providers = ['p1', 'p2', 'p3', 'p4']
    ctx.llm.registerAdapter(providers, hanging)
    const links: Array<[string, string]> = []
    for (let index = 0; index < 30; index += 1) {
      const provider = providers[index % providers.length]!
      links.push([provider, `m-${String(index)}`])
    }
    provideChains(ctx, id => id === 'thirty' ? group('thirty', ...links) : undefined)
    quiet()

    const draining = collect(ctx.llm.stream({
      provider: 'p1', model: 'm-0', chain: 'thirty', messages: msg(),
    }))
    await vi.advanceTimersByTimeAsync(5_000)
    const chunks = await draining

    expect(hanging.calls.length).toBeLessThanOrEqual(21)
    expect(new Set(hanging.calls.map(call => call.provider))).toEqual(new Set(providers))
    expect(finishOf(chunks).reason.kind).toBe('error')
  })

})

describe('a group keeps going while any member can still answer', () => {
  const retired = (): LlmError => new LlmError(
    'request failed without failover (MODEL_UNAVAILABLE): 410: {"type":"ModelDeprecated","message":"Model old-1 has been deprecated. Use old-2 instead."}',
    'PROVIDER_MODEL_OUTAGE',
    { status: 410 },
  )

  it('asks a retired member once and reports the reset of the members that can recover', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, {
      chainRetryBudgetMs: 1_000, chainRetryInitialDelayMs: 1, chainRetryMaxDelayMs: 1,
    })
    const limited = new FailingAdapter(new LlmError('limited', 'RATE_LIMIT', { status: 429, providerRetryAfterMs: 30_000 }))
    const gone = new FailingAdapter(retired())
    ctx.llm.registerAdapter(['p-a'], limited)
    ctx.llm.registerAdapter(['p-b'], gone)
    provideChains(ctx, id => id === 'g' ? group('g', ['p-a', 'm-a'], ['p-b', 'old-1']) : undefined)
    quiet()

    const finish = finishOf(await collect(ctx.llm.stream({ provider: 'p-a', model: 'm-a', chain: 'g', messages: msg() })))

    expect(gone.calls).toHaveLength(1)
    if (finish.reason.kind !== 'error') throw new Error('expected an error finish')
    expect(finish.reason.failure.code).toBe(MODEL_CHAIN_EXHAUSTED_CODE)
    expect(finish.reason.failure.providerRetryAfterMs).toBe(30_000)
  })

  it('moves on when one member rejects the request and asks it only once', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const picky = new FailingAdapter(new LlmError('400: unsupported parameter', 'INVALID_REQUEST'))
    const answer = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['p-a'], picky)
    ctx.llm.registerAdapter(['p-b'], answer)
    ctx.provide('modelChains', { resolve: (id: string) => id === 'g' ? group('g', ['p-a', 'm-a'], ['p-b', 'm-b']) : undefined })
    quiet()

    const finish = finishOf(await collect(ctx.llm.stream({ provider: 'p-a', model: 'm-a', chain: 'g', messages: msg() })))

    expect(picky.calls).toHaveLength(1)
    expect(answer.calls).toHaveLength(1)
    expect(finish.reason.kind).toBe('stop')
  })

  it('skips a retired start model when the group has other members', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const gone = new FailingAdapter(retired())
    const answer = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['p-old'], gone)
    ctx.llm.registerAdapter(['p-a'], answer)
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'g' ? group('g', ['p-a', 'm-a']) : undefined,
      usable: (provider: string) => provider !== 'p-old',
    })
    quiet()

    const finish = finishOf(await collect(ctx.llm.stream({ provider: 'p-old', model: 'old-1', chain: 'g', messages: msg() })))

    expect(gone.calls).toHaveLength(0)
    expect(answer.calls).toHaveLength(1)
    expect(finish.reason.kind).toBe('stop')
  })

  it('still reaches a working model after three siblings of its provider are limited', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const calls: string[] = []
    ctx.llm.registerAdapter(['p-a'], new class extends LlmAdapter {
      async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        calls.push(options.model)
        if (options.model !== 'm-4') throw new LlmError(`${options.model} is limited upstream`, 'RATE_LIMIT')
        yield* SCRIPT
      }
    }())
    provideChains(ctx, id => id === 'g'
      ? group('g', ['p-a', 'm-1'], ['p-a', 'm-2'], ['p-a', 'm-3'], ['p-a', 'm-4'])
      : undefined)
    quiet()

    const finish = finishOf(await collect(ctx.llm.stream({ provider: 'p-a', model: 'm-1', chain: 'g', messages: msg() })))

    expect(calls).toEqual(['m-1', 'm-2', 'm-3', 'm-4'])
    expect(finish.reason.kind).toBe('stop')
  })

  it('moves a direct group caller past a no-reset 429 and stops after one retry on the same route', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const limited = new SequenceAdapter([
      new LlmError('429: {"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}', 'RATE_LIMIT', { status: 429 }),
      new LlmError('429: {"error":{"code":"model_cooldown","message":"cooling","reset_seconds":1}}', 'RATE_LIMIT', {
        status: 429, providerRetryAfterMs: 1_000, providerRetryAfterSource: 'retry-after',
      }),
    ], SCRIPT)
    const answer = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['p-a'], limited)
    ctx.llm.registerAdapter(['p-b'], answer)
    provideChains(ctx, id => id === 'g' ? group('g', ['p-a', 'm-a'], ['p-b', 'm-b']) : undefined)
    quiet()

    const finish = finishOf(await collect(ctx.llm.stream({ provider: 'p-a', model: 'm-a', chain: 'g', messages: msg() })))

    expect(limited.calls).toHaveLength(1)
    expect(answer.calls).toHaveLength(1)
    expect(finish.reason.kind).toBe('stop')
  })

  it('moves a validated caller past a no-reset 429 and stops after one retry on the same route', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const limited = new SequenceAdapter([
      new LlmError('429: {"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}', 'RATE_LIMIT', { status: 429 }),
      new LlmError('429: {"error":{"code":"model_cooldown","message":"cooling","reset_seconds":1}}', 'RATE_LIMIT', {
        status: 429, providerRetryAfterMs: 1_000, providerRetryAfterSource: 'retry-after',
      }),
    ], SCRIPT)
    const answer = new ScriptedAdapter(SCRIPT)
    ctx.llm.registerAdapter(['p-a'], limited)
    ctx.llm.registerAdapter(['p-b'], answer)
    quiet()

    const result = await ctx.llm.callValidated(
      { provider: 'p-a', model: 'm-a', messages: msg() },
      () => ({ ok: true }),
      { chainLinks: [{ provider: 'p-a', model: 'm-a' }, { provider: 'p-b', model: 'm-b' }], chain: 'validated' },
    )

    expect(result.ok).toBe(true)
    expect(limited.calls).toHaveLength(1)
    expect(answer.calls).toHaveLength(1)
  })
})
