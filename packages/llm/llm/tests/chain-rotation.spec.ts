import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  LlmAdapter,
  LlmError,
  MODEL_CHAIN_EXHAUSTED_CODE,
  createUserMessage,
  type GenerateOptions,
  type ResolvedModelChain,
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
})
