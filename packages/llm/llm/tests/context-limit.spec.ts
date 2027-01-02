import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  CONTEXT_WINDOW_EXCEEDED_CODE, contextLimitFacts, createUserMessage, fittingCompletionTokens, LlmAdapter, LlmError,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmFailure, StreamChunk } from '@deepseek-ai/dsh-llm'

const GATEWAY = 'Requested token count exceeds the model\'s maximum context length of 262144 tokens. You requested a total of '
  + '300096 tokens: 172096 tokens from the input messages and 128000 tokens for the completion.'
const TOO_LONG = 'This model\'s maximum context length is 1000 tokens. However, your messages resulted in 2000 tokens.'

const ANSWER: StreamChunk[] = [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: 'ok' },
  { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } },
  { type: 'finish', reason: { kind: 'stop' } },
]

class LimitedAdapter extends LlmAdapter {
  readonly sizes: (number | undefined)[] = []

  constructor(private readonly replies: (string | StreamChunk[])[], private readonly delivery: 'thrown' | 'in-band' = 'in-band') {
    super()
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.sizes.push(options.maxTokens)
    const reply = this.replies.shift() ?? ANSWER
    if (typeof reply !== 'string') {
      yield* reply
      return
    }
    if (this.delivery === 'thrown') throw new LlmError(reply, CONTEXT_WINDOW_EXCEEDED_CODE)
    yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'error', failure: { message: reply, code: CONTEXT_WINDOW_EXCEEDED_CODE } } }
  }
}

async function run(ctx: Context, maxTokens?: number, text = 'go', provider = 'mock'): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of ctx.llm.stream({
    provider, model: 'm', ...maxTokens === undefined ? {} : { maxTokens },
    messages: [createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })],
  })) chunks.push(chunk)
  return chunks
}

async function runtime(adapter: LlmAdapter): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function failureOf(chunks: StreamChunk[]): LlmFailure {
  const last = chunks.at(-1)
  if (last?.type !== 'finish' || last.reason.kind !== 'error') throw new Error('expected a failure')
  return last.reason.failure
}

describe('contextLimitFacts', () => {
  it.each([
    [GATEWAY, { limitTokens: 262144, inputTokens: 172096 }],
    ['This model\'s maximum context length is 128000 tokens. However, you requested 130000 tokens (120000 in the messages, 10000 in the completion).',
      { limitTokens: 128000, inputTokens: 120000 }],
    ['input length and `max_tokens` exceed context limit: 190000 + 20000 > 200000, decrease input length',
      { limitTokens: 200000, inputTokens: 190000 }],
    ['prompt is too long: 210000 tokens > 200000 maximum', { limitTokens: 200000, inputTokens: 210000 }],
    ['This endpoint\'s maximum context length is 262,144 tokens. However, you requested about 300,096 tokens (172,096 of text input, 128,000 in the output).',
      { limitTokens: 262144, inputTokens: 172096 }],
  ])('reads %s', (text, facts) => {
    expect(contextLimitFacts(text)).toEqual(facts)
  })

  it('names nothing when the refusal states no limit', () => {
    expect(contextLimitFacts('context window exceeded')).toBeUndefined()
    expect(contextLimitFacts('rate limit of 5000 tokens per minute reached')).toBeUndefined()
  })
})

describe('fittingCompletionTokens', () => {
  it('fits beside the input and never grows or cramps the answer', () => {
    const facts = { limitTokens: 262144, inputTokens: 172096 }
    const fitted = fittingCompletionTokens(facts, 1, 128000)!
    expect(fitted).toBeGreaterThan(80_000)
    expect(172096 + fitted).toBeLessThan(262144)
    expect(fittingCompletionTokens(facts, 1, 8_000)).toBeUndefined()
    expect(fittingCompletionTokens({ limitTokens: 200000, inputTokens: 199000 }, 1, 128000)).toBeUndefined()
  })
})

describe('completion refit at the adapter boundary', () => {
  it.each(['thrown', 'in-band'] as const)('retries a %s refusal once with a size that fits', async (delivery) => {
    const adapter = new LimitedAdapter([GATEWAY], delivery)
    const chunks = await run(await runtime(adapter), 128000)
    expect(chunks).toEqual(ANSWER)
    expect(adapter.sizes).toHaveLength(2)
    expect(172096 + adapter.sizes[1]!).toBeLessThan(262144)
  })

  it('remembers the limit, so the next request starts with a size that fits', async () => {
    const adapter = new LimitedAdapter([GATEWAY])
    const ctx = await runtime(adapter)
    await run(ctx, 128000)
    await run(ctx, 128000, 'x'.repeat(600_000))
    expect(adapter.sizes).toHaveLength(3)
    expect(adapter.sizes[2]).toBeLessThan(128000)
    await run(ctx, 128000)
    expect(adapter.sizes[3]).toBe(128000)
  })

  it('hands an oversized input on unchanged instead of retrying', async () => {
    const adapter = new LimitedAdapter([TOO_LONG])
    const failure = failureOf(await run(await runtime(adapter), 500))
    expect(adapter.sizes).toEqual([500])
    expect(failure).toMatchObject({ code: CONTEXT_WINDOW_EXCEEDED_CODE, message: TOO_LONG })
  })

  it('stops after two refits', async () => {
    const shrinking = [262144, 250000, 240000, 230000].map(limit => GATEWAY.replace('262144', String(limit)))
    const adapter = new LimitedAdapter(shrinking)
    expect(failureOf(await run(await runtime(adapter), 128000)).code).toBe(CONTEXT_WINDOW_EXCEEDED_CODE)
    expect(adapter.sizes).toHaveLength(3)
  })

  it('never retries once the answer has started', async () => {
    const adapter = new LimitedAdapter([[
      ...ANSWER.slice(0, 2),
      { type: 'finish', reason: { kind: 'error', failure: { message: GATEWAY, code: CONTEXT_WINDOW_EXCEEDED_CODE } } },
    ]])
    expect(failureOf(await run(await runtime(adapter), 128000)).message).toBe(GATEWAY)
    expect(adapter.sizes).toHaveLength(1)
  })
})
