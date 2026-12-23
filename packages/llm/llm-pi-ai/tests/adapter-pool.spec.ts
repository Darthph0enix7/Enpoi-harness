import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LLM_ATTEMPT_FAILED_EVENT, LlmError, POLICY_REFUSAL_CODE } from '@deepseek-ai/dsh-llm'
import type { AttemptRecordSink, StreamChunk } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import type { Api, AssistantMessage, AssistantMessageEvent, Model, Provider } from '@earendil-works/pi-ai'
import { resolveProfiles } from '../src/config.ts'
import { PoolEngine } from '../src/pool.ts'
import { memoryAuth } from './auth-double.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

let stateDir: string
/** Every engine and state directory this test created. */
const engines: PoolEngine[] = []
const stateDirs: string[] = []

beforeEach(async () => {
  stateDir = await tempStateDir('adapter-pool-spec-')
  engines.length = 0
  stateDirs.length = 0
  stateDirs.push(stateDir)
})

afterEach(async () => {
  await closeMockServers()
  // Drain debounce timers before the fixture disappears so a stray 5ms write
  // cannot land during a later test or recreate a removed directory.
  await Promise.all(engines.map(engine => engine.flush().catch(() => {})))
  await Promise.all(stateDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

async function tempStateDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix))
}

function track(engine: PoolEngine): PoolEngine {
  engines.push(engine)
  return engine
}

async function engineOf(): Promise<PoolEngine> {
  return track(new PoolEngine({ stateDir, saveDebounceMs: 5 }))
}

/** A pooled anthropic-messages route: the reset hint arrives in the SSE error body. */
const POOLED_ANTHROPIC = (baseURL: string) => ({
  deepseek: {
    api: 'anthropic-messages',
    baseURL,
    models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 8192 }],
    pool: {
      identities: [
        { id: 'exhausted', credentialRef: 'POOL_KEY_A', priority: 1 },
        { id: 'healthy', credentialRef: 'POOL_KEY_B', priority: 2 },
      ],
    },
  },
})

/** One Anthropic Messages SSE error frame carrying a millisecond reset hint. */
const anthropicError = (message: string, retryAfterMs: number): string[] => [
  `event: error\ndata: ${JSON.stringify({
    type: 'error',
    error: { type: 'rate_limit_error', message, retry_after_ms: retryAfterMs },
  })}\n\n`,
]

const anthropicStart = (input_tokens: number, output_tokens: number): string =>
  `event: message_start\ndata: ${JSON.stringify({
    type: 'message_start',
    message: {
      id: 'msg_1', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens, output_tokens },
    },
  })}\n\n`

const anthropicText = [
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
]

const POOLED_PROVIDERS = (baseURL: string) => ({
  deepseek: {
    baseURL,
    pool: {
      identities: [
        { id: 'exhausted', credentialRef: 'POOL_KEY_A', priority: 1 },
        { id: 'healthy', credentialRef: 'POOL_KEY_B', priority: 2 },
      ],
    },
  },
})

function pooledAdapter(
  providers: Record<string, unknown>,
  engine: PoolEngine,
  credentials: Record<string, string | undefined>,
  attemptRecords?: () => AttemptRecordSink | undefined,
): PiAiAdapter {
  return new PiAiAdapter({
    profiles: () => resolveProfiles(providers as Parameters<typeof resolveProfiles>[0]),
    resolveApiKey: () => Promise.resolve('unused'),
    pool: engine,
    resolveCredential: async reference => credentials[reference],
    log: () => {},
    ...attemptRecords === undefined ? {} : { attemptRecords },
    auth: memoryAuth(),
  })
}

async function collect(adapter: PiAiAdapter, baseURL: string, sessionId?: string): Promise<{ chunks: StreamChunk[] }> {
  const chunks: StreamChunk[] = []
  const stream = adapter.stream({
    provider: 'deepseek',
    model: 'deepseek-flash',
    messages: [],
    ...sessionId === undefined ? {} : { sessionId: sessionId as never },
  })
  for await (const chunk of stream) chunks.push(chunk)
  void baseURL
  return { chunks }
}

describe('PiAiAdapter credential pools', () => {
  it('rotates to the next identity on a pre-commit quota failure and serves the answer', async () => {
    const server = await mockServer([
      { status: 429, body: JSON.stringify({ error: { message: 'Rate limit exceeded. Resets in 46min.' } }) },
      { events: textEvents },
    ])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {
      POOL_KEY_A: 'key-a',
      POOL_KEY_B: 'key-b',
    })

    const { chunks } = await collect(adapter, server.url)

    expect(chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'text-delta', text: 'hello' }),
      expect.objectContaining({ type: 'finish', reason: { kind: 'stop' } }),
    ]))
    // Both identities were tried, in order, with their own keys.
    expect(server.requests).toHaveLength(2)
    expect(server.headers[0]?.authorization).toBe('Bearer key-a')
    expect(server.headers[1]?.authorization).toBe('Bearer key-b')
    // The failed identity is cooling; the served one is clean.
    expect(engine.cooldownRemaining('deepseek', 'exhausted', 'deepseek-flash')).toBeGreaterThan(0)
    expect(engine.cooldownRemaining('deepseek', 'healthy', 'deepseek-flash')).toBe(0)
  })

  it('leaves one durable attempt record per rotation, naming the next identity', async () => {
    const server = await mockServer([
      { status: 429, body: JSON.stringify({ error: { message: 'Rate limit exceeded. Resets in 46min.' } }) },
      { events: textEvents },
    ])
    const engine = await engineOf()
    const records: { type: string; data: unknown; opts: unknown }[] = []
    const lookedUp: string[] = []
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {
      POOL_KEY_A: 'key-a',
      POOL_KEY_B: 'key-b',
    }, () => ({
      get: (id: string) => {
        lookedUp.push(id)
        return {
          append: (type: string, data: unknown, opts: unknown) => {
            records.push({ type, data, opts })
          },
        }
      },
    }))

    await collect(adapter, server.url, 'pool-session')

    // One record for the one rotation, durable as `llm/attempt-failed`.
    expect(records).toEqual([{
      type: LLM_ATTEMPT_FAILED_EVENT,
      data: {
        provider: 'deepseek',
        model: 'deepseek-flash',
        identity: 'exhausted',
        code: 'RATE_LIMIT',
        message: '429: {"message":"Rate limit exceeded. Resets in 46min."}',
        status: 429,
        providerRetryAfterMs: 2_760_000,
        providerRetryAfterSource: 'message:resets-in',
        next: { identity: 'healthy' },
      },
      opts: { ignorable: true },
    }])
    // Identity ids are durable routing facts; credential values never are.
    expect(lookedUp).toEqual(['pool-session'])
    expect(JSON.stringify(records)).not.toContain('key-a')
  })

  it('surfaces transient gateway model outages without burning the pool', async () => {
    const server = await mockServer([
      { status: 400, body: JSON.stringify({ error: { message: 'The supported API model names are: a, b.'
        + ' But you passed  deepseek-flash.' } }) },
      { events: textEvents },
    ])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {
      POOL_KEY_A: 'key-a',
      POOL_KEY_B: 'key-b',
    })

    await expect(collect(adapter, server.url)).rejects.toMatchObject({
      code: 'PROVIDER_MODEL_OUTAGE',
    })
    // Exactly one attempt: rotation would cool every valid key for a gateway hiccup.
    expect(server.requests).toHaveLength(1)
    expect(engine.cooldownRemaining('deepseek', 'exhausted', 'deepseek-flash')).toBe(0)
  })

  it('skips identities whose credential is missing and still serves the request', async () => {
    const server = await mockServer([{ events: textEvents }])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {
      POOL_KEY_B: 'key-b',
    })

    const { chunks } = await collect(adapter, server.url)
    expect(chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'finish', reason: { kind: 'stop' } }),
    ]))
    expect(server.requests).toHaveLength(1)
    expect(server.headers[0]?.authorization).toBe('Bearer key-b')
  })

  it('fails with MISSING_CREDENTIAL when no enabled identity resolves', async () => {
    const server = await mockServer([])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {})

    await expect(collect(adapter, server.url)).rejects.toMatchObject({
      code: 'MISSING_CREDENTIAL',
    })
    // Plain credential language naming the references to fill, never pool
    // vocabulary the configuration surface cannot act on.
    await expect(collect(adapter, server.url)).rejects.toThrow(
      /provider "deepseek" needs a credential, but none of its key-pool references \(POOL_KEY_A, POOL_KEY_B\) resolve/,
    )
    expect(server.requests).toHaveLength(0)
  })

  it('names the disabled pool when no identity is enabled', async () => {
    const server = await mockServer([])
    const engine = await engineOf()
    const adapter = pooledAdapter({
      deepseek: {
        baseURL: server.url,
        pool: { identities: [{ id: 'off', credentialRef: 'POOL_KEY_A', enabled: false }] },
      },
    }, engine, { POOL_KEY_A: 'key-a' })

    await expect(collect(adapter, server.url)).rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })
    await expect(collect(adapter, server.url)).rejects.toThrow(/has no enabled key-pool identity/)
    expect(server.requests).toHaveLength(0)
  })

  it('keeps serving after a cooldown expires (sticky recovery)', async () => {
    let now = 1_000_000
    const engine = track(new PoolEngine({ stateDir, now: () => now, saveDebounceMs: 5 }))
    const server = await mockServer([
      { status: 429, body: JSON.stringify({ error: { message: 'quota. Resets in 1min.' } }) },
      { events: textEvents },
      { events: textEvents },
      { events: textEvents },
    ])
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {
      POOL_KEY_A: 'key-a',
      POOL_KEY_B: 'key-b',
    })

    await collect(adapter, server.url)
    expect(server.requests).toHaveLength(2)

    // Priority-1 identity is cooling → next request goes straight to key-b.
    await collect(adapter, server.url)
    expect(server.headers[2]?.authorization).toBe('Bearer key-b')

    // After the reset window the sticky order resumes at key-a.
    now += 2 * 60_000
    await collect(adapter, server.url)
    expect(server.headers[3]?.authorization).toBe('Bearer key-a')
  })

  it('rejects an invalid pool configuration up front', () => {
    expect(() => resolveProfiles({
      deepseek: {
        baseURL: 'http://x',
        pool: { identities: [{ id: 'a', credentialRef: 'K' }, { id: 'a', credentialRef: 'K2' }] },
      },
    })).toThrow(/duplicate pool identity/)
    // An identities-less pool IS no pool (schemastery materializes absent
    // object keys' arrays as empty lists): it must resolve dormant, not throw.
    const dormant = resolveProfiles({
      deepseek: { baseURL: 'http://x', pool: { identities: [] } },
    })
    expect(dormant.get('deepseek')?.pool).toBeUndefined()
  })

  it('throws LlmError instances that carry stable codes', async () => {
    const server = await mockServer([
      { status: 400, body: JSON.stringify({ error: { message: '400: {"code":"invalid_request_error","message":"bad schema"}' } }) },
    ])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {
      POOL_KEY_A: 'key-a',
      POOL_KEY_B: 'key-b',
    })
    const error = await collect(adapter, server.url).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).failure.code).toBe('INVALID_REQUEST')
  })

  it('rotates past an entitlement-gated identity to an entitled one, cooling the gated identity long', async () => {
    const server = await mockServer([
      { status: 403, body: JSON.stringify({ error: { message: 'An active OpenCode Go subscription is required to use Go models.' } }) },
      { events: textEvents },
    ])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {
      POOL_KEY_A: 'key-a',
      POOL_KEY_B: 'key-b',
    })

    const { chunks } = await collect(adapter, server.url)

    // The sibling identity served the request: the gate is identity-specific.
    expect(chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'text-delta', text: 'hello' }),
      expect.objectContaining({ type: 'finish', reason: { kind: 'stop' } }),
    ]))
    expect(server.requests).toHaveLength(2)
    expect(server.headers[0]?.authorization).toBe('Bearer key-a')
    expect(server.headers[1]?.authorization).toBe('Bearer key-b')
    // Gated identity rotated away and cooled for the long entitlement window.
    expect(engine.cooldownRemaining('deepseek', 'exhausted', 'deepseek-flash')).toBeGreaterThan(5.9 * 3600_000)
    // Entitled identity is clean.
    expect(engine.cooldownRemaining('deepseek', 'healthy', 'deepseek-flash')).toBe(0)
  })

  it('exhausts with an honest entitlement message when every identity is gated', async () => {
    const server = await mockServer([
      { status: 403, body: JSON.stringify({ error: { message: 'An active OpenCode Go subscription is required to use Go models.' } }) },
      { status: 403, body: JSON.stringify({ error: { message: 'An active OpenCode Go subscription is required to use Go models.' } }) },
    ])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {
      POOL_KEY_A: 'key-a',
      POOL_KEY_B: 'key-b',
    })

    const error = await collect(adapter, server.url).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).failure.code).toBe('PROVIDER_POOL_EXHAUSTED')
    // The message names the entitlement cause, not a generic pool failure.
    expect((error as LlmError).message).toContain('plan does not include this model')
    expect(server.requests).toHaveLength(2)
    expect(engine.cooldownRemaining('deepseek', 'exhausted', 'deepseek-flash')).toBeGreaterThan(5.9 * 3600_000)
    expect(engine.cooldownRemaining('deepseek', 'healthy', 'deepseek-flash')).toBeGreaterThan(5.9 * 3600_000)
  })

  it('still terminates on the route-wide free-tier gate (POLICY never rotates)', async () => {
    const server = await mockServer([
      { status: 403, body: JSON.stringify({ error: { type: 'FreeTierError', message: "OpenCode's free tier can only be used from within OpenCode" } }) },
    ])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {
      POOL_KEY_A: 'key-a',
      POOL_KEY_B: 'key-b',
    })
    const error = await collect(adapter, server.url).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).failure.code).toBe('FREE_TIER_GATED')
    expect(server.requests).toHaveLength(1)
    expect(engine.cooldownRemaining('deepseek', 'exhausted', 'deepseek-flash')).toBe(0)
  })

  it('keeps a structured policy refusal terminal without touching pool state', async () => {
    // Refusal prose that also names every rotatable failure signal. The
    // structured POLICY_REFUSAL code must win over all of it.
    const refusal = 'This request was blocked by our content policy: 429 rate limit,'
      + ' 401 authentication, a 500 and a timeout in the safety service'
    const server = await mockServer([
      { status: 500, body: JSON.stringify({ error: { message: refusal } }) },
      { events: textEvents },
    ])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {
      POOL_KEY_A: 'key-a',
      POOL_KEY_B: 'key-b',
    })

    const error = await collect(adapter, server.url).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).failure.code).toBe(POLICY_REFUSAL_CODE)
    expect((error as LlmError).failure.status).toBe(500)
    expect((error as LlmError).failure.message).toContain('blocked by our content policy')
    // Original message preserved at the top level, not replaced by pool prose.
    expect((error as LlmError).message).toBe((error as LlmError).failure.message)
    // Exactly one provider request: two configured identities, no rotation.
    expect(server.requests).toHaveLength(1)
    // Neither identity nor the pool was touched: no cooldown, failure, or success.
    expect(engine.snapshot('deepseek')).toEqual({})
    expect(engine.cooldownRemaining('deepseek', 'exhausted', 'deepseek-flash')).toBe(0)
    expect(engine.cooldownRemaining('deepseek', 'healthy', 'deepseek-flash')).toBe(0)
  })

  it('retains reported usage on a refusal before any content commits', async () => {
    const server = await mockServer([{
      events: [
        '{"choices":[{"delta":{},"index":0,"finish_reason":"content_filter"}],"usage":{"prompt_tokens":37,"completion_tokens":11}}',
        '[DONE]',
      ],
    }])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {
      POOL_KEY_A: 'key-a', POOL_KEY_B: 'key-b',
    })
    const chunks: unknown[] = []
    const drain = async (): Promise<void> => {
      for await (const chunk of adapter.stream({
        provider: 'deepseek', model: 'deepseek-flash', messages: [],
      })) chunks.push(chunk)
    }
    await expect(drain()).rejects.toMatchObject({ code: POLICY_REFUSAL_CODE })
    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toMatchObject({ type: 'usage', usage: { inputTokens: 37, outputTokens: 11 } })
    expect(server.requests).toHaveLength(1)
    expect(engine.snapshot('deepseek')).toEqual({})
  })

  it.each([
    { name: 'a non-rotating rejection', failures: [100], message: 'invalid argument: bad schema', code: 'INVALID_REQUEST', input: 100, output: 5, total: 105 },
    { name: 'a keyless auth failure', failures: [100], message: '401 authentication failed', code: 'AUTH', keyless: true, input: 100, output: 5, total: 105 },
    { name: 'pool exhaustion', failures: [200, 100], message: 'rate limit exceeded, retry later', code: 'PROVIDER_POOL_EXHAUSTED', input: 300, output: 10, total: 310 },
  ])('accumulates usage from every billed identity on $name', async ({ failures, message, code, keyless = false, input, output, total }) => {
    const server = await mockServer(failures.map(input => ({
      rawEvents: [anthropicStart(input, 5), ...anthropicError(message, 2_500)],
    })))
    const engine = await engineOf()
    const route = POOLED_ANTHROPIC(server.url).deepseek
    const adapter = pooledAdapter({ deepseek: { ...route, keyless } }, engine, {
      POOL_KEY_A: 'key-a', POOL_KEY_B: 'key-b',
    })
    const chunks: StreamChunk[] = []

    await expect((async (): Promise<void> => {
      for await (const chunk of adapter.stream({
        provider: 'deepseek', model: 'deepseek-flash', messages: [],
      })) chunks.push(chunk)
    })()).rejects.toMatchObject({ code, failure: { providerRetryAfterMs: 2_500 } })
    expect(chunks).toEqual([{ type: 'usage', usage: expect.objectContaining({ inputTokens: input, outputTokens: output, totalTokens: total }) }])
    expect(server.requests).toHaveLength(failures.length)
  })

  it('accumulates a billed identity failure with the answering identity after rotation', async () => {
    const server = await mockServer([
      { rawEvents: [anthropicStart(100, 5), ...anthropicError('rate limit exceeded, retry later', 2_500)] },
      { rawEvents: [
        anthropicStart(3, 0),
        ...anthropicText,
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ] },
    ])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_ANTHROPIC(server.url), engine, {
      POOL_KEY_A: 'key-a', POOL_KEY_B: 'key-b',
    })
    const { chunks } = await collect(adapter, server.url)

    expect(chunks.filter(chunk => chunk.type === 'usage')).toEqual([
      { type: 'usage', usage: expect.objectContaining({ inputTokens: 103, outputTokens: 6, totalTokens: 109 }) },
    ])
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(server.headers.map(headers => headers['x-api-key'])).toEqual(['key-a', 'key-b'])
  })

  it('keeps usage and the error finish after a pooled answer has committed', async () => {
    const server = await mockServer([{
      rawEvents: [anthropicStart(100, 5), ...anthropicText, ...anthropicError('rate limit exceeded, retry later', 2_500)],
    }])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_ANTHROPIC(server.url), engine, {
      POOL_KEY_A: 'key-a', POOL_KEY_B: 'key-b',
    })

    const { chunks } = await collect(adapter, server.url)

    expect(chunks.map(chunk => chunk.type)).toEqual(['block-start', 'text-delta', 'block-end', 'usage', 'finish'])
    expect(chunks.at(-2)).toMatchObject({ type: 'usage', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } })
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code: 'RATE_LIMIT',
          pool: {
            category: 'rate_limit',
            scope: 'key',
            attempts: [{ identity: 'exhausted', category: 'rate_limit' }],
          },
        },
      },
    })
    expect(server.requests).toHaveLength(1)
  })

  it('does not mark a pre-commit caller abort as a successful identity', async () => {
    const server = await mockServer([{ events: textEvents, firstEventDelayMs: 100 }])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {
      POOL_KEY_A: 'key-a',
      POOL_KEY_B: 'key-b',
    })
    const controller = new AbortController()
    const chunks: unknown[] = []
    const drain = async (): Promise<void> => {
      for await (const chunk of adapter.stream({
        provider: 'deepseek',
        model: 'deepseek-flash',
        messages: [],
        signal: controller.signal,
      })) chunks.push(chunk)
    }
    const drained = drain()
    // Abort while the provider request is in flight but before its first
    // event: the attempt must end as the caller's cancellation, not a commit.
    while (server.requests.length === 0) await new Promise(resolve => setTimeout(resolve, 2))
    controller.abort('stopped before first content')
    await expect(drained).resolves.toBeUndefined()

    // The caller's aborted terminal survives, without synthesized usage.
    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toMatchObject({
      type: 'finish',
      reason: { kind: 'aborted', failure: { code: 'ABORTED' } },
    })
    // No provider call beyond the cancelled attempt, and no pool mutation.
    expect(server.requests).toHaveLength(1)
    expect(engine.snapshot('deepseek')).toEqual({})
  })

  it('rotates past an idle-timed-out pre-commit attempt without marking it successful', async () => {
    const server = await mockServer([
      { events: textEvents, firstEventDelayMs: 200 },
      { events: textEvents },
    ])
    const engine = await engineOf()
    const adapter = pooledAdapter({
      deepseek: {
        baseURL: server.url,
        streamIdleTimeoutMs: 20,
        pool: {
          identities: [
            { id: 'exhausted', credentialRef: 'POOL_KEY_A', priority: 1 },
            { id: 'healthy', credentialRef: 'POOL_KEY_B', priority: 2 },
          ],
        },
      },
    }, engine, {
      POOL_KEY_A: 'key-a',
      POOL_KEY_B: 'key-b',
    })

    const { chunks } = await collect(adapter, server.url)

    expect(chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'finish', reason: { kind: 'stop' } }),
    ]))
    // The stalled identity rotated to the healthy sibling and was recorded as
    // failed, never as a success; the answering identity stayed clean.
    expect(server.requests).toHaveLength(2)
    expect(server.headers[0]?.authorization).toBe('Bearer key-a')
    expect(server.headers[1]?.authorization).toBe('Bearer key-b')
    expect(engine.cooldownRemaining('deepseek', 'exhausted', 'deepseek-flash')).toBeGreaterThan(0)
    expect(engine.cooldownRemaining('deepseek', 'healthy', 'deepseek-flash')).toBe(0)
  })

  it('hands a pooled Anthropic reset hint to the caller and the attempt record', async () => {
    const server = await mockServer([
      { rawEvents: anthropicError('rate limit exceeded, retry later', 2_500) },
      { rawEvents: anthropicError('rate limit exceeded, retry later', 2_500) },
    ])
    const engine = await engineOf()
    const records: { type: string; data: unknown }[] = []
    const adapter = pooledAdapter(POOLED_ANTHROPIC(server.url), engine, {
      POOL_KEY_A: 'key-a',
      POOL_KEY_B: 'key-b',
    }, () => ({
      get: () => ({
        append: (type: string, data: unknown) => { records.push({ type, data }) },
      }),
    }))

    const error = await collect(adapter, server.url, 'reset-hint-session').catch((e: unknown) => e)

    // Exhaustion keeps the LAST attempt's facts, including the reset window.
    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).failure).toMatchObject({
      code: 'PROVIDER_POOL_EXHAUSTED',
      providerRetryAfterMs: 2_500,
    })
    // The rotation record keeps the same window for diagnostics.
    expect(records).toHaveLength(1)
    expect(records[0]?.data).toMatchObject({
      code: 'RATE_LIMIT',
      providerRetryAfterMs: 2_500,
      next: { identity: 'healthy' },
    })
  })

  it('keeps the reset hint on a non-rotating pool failure too', async () => {
    const server = await mockServer([
      { rawEvents: anthropicError('invalid argument: bad schema', 2_500) },
      { rawEvents: anthropicError('invalid argument: bad schema', 2_500) },
    ])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_ANTHROPIC(server.url), engine, {
      POOL_KEY_A: 'key-a',
      POOL_KEY_B: 'key-b',
    })

    const error = await collect(adapter, server.url).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).failure).toMatchObject({
      code: 'INVALID_REQUEST',
      providerRetryAfterMs: 2_500,
    })
    // A payload rejection never rotates: only the first identity was tried.
    expect(server.requests).toHaveLength(1)
  })

  it('records quota headers from a pooled response against the serving identity', async () => {
    const server = await mockServer([{
      events: textEvents,
      headers: {
        'x-ratelimit-remaining-requests': '8',
        'x-ratelimit-limit-requests': '10',
        'x-ratelimit-reset-requests': '30s',
      },
    }])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {
      POOL_KEY_A: 'key-a',
      POOL_KEY_B: 'key-b',
    })

    await collect(adapter, server.url)

    expect(engine.snapshot('deepseek')['exhausted']?.['deepseek-flash']?.quota).toEqual({
      remainingFraction: 0.8,
      resetTime: '30s',
      source: 'headers',
    })
  })

  it('skips a CAPACITY backoff tier that would consume the pool deadline', async () => {
    const t0 = 1_000_000
    const sleeps: number[] = []
    const clampStateDir = await tempStateDir('adapter-pool-clamp-')
    stateDirs.push(clampStateDir)
    const engine = track(new PoolEngine({
      stateDir: clampStateDir,
      now: () => t0,
      saveDebounceMs: 5,
      sleep: async (milliseconds) => { sleeps.push(milliseconds) },
    }))
    // Both identities start cooling, so the pass probes both (priority-first)
    // and the first CAPACITY failure sees no healthy peer. Five prior CAPACITY
    // failures on the priority-1 identity select the 60 s tier.
    for (let attempt = 0; attempt < 5; attempt++) {
      engine.recordFailure('deepseek', 'exhausted', 'deepseek-flash', 'CAPACITY', '503 server busy')
    }
    engine.recordFailure('deepseek', 'healthy', 'deepseek-flash', 'CAPACITY', '503 server busy')
    const server = await mockServer([
      { status: 503, body: JSON.stringify({ error: { message: 'model is overloaded: server is busy (503)' } }) },
      { status: 503, body: JSON.stringify({ error: { message: 'model is overloaded: server is busy (503)' } }) },
    ])
    let clockCalls = 0
    const adapter = new PiAiAdapter({
      profiles: () => resolveProfiles(POOLED_PROVIDERS(server.url)),
      resolveApiKey: () => Promise.resolve('unused'),
      pool: engine,
      resolveCredential: async reference => ({ POOL_KEY_A: 'key-a', POOL_KEY_B: 'key-b' })[reference],
      log: () => {},
      auth: memoryAuth(),
      poolDeadlineMs: 30_000,
      // The deadline is fixed at the first call; every later read is 25 s in,
      // leaving 5 s of the 30 s budget at the CAPACITY backoff.
      now: () => {
        clockCalls += 1
        return clockCalls === 1 ? t0 : t0 + 25_000
      },
    })

    await collect(adapter, server.url).catch(() => undefined)

    // The 60 s tier did not fit the 5 s left: no sleep, and the second identity
    // was still attempted before the deadline instead of being skipped.
    expect(sleeps).toEqual([])
    expect(server.requests).toHaveLength(2)
  })

  it('keeps a CAPACITY backoff tier that fits inside the pool deadline', async () => {
    const t0 = 1_000_000
    const sleeps: number[] = []
    const fitStateDir = await tempStateDir('adapter-pool-fit-')
    stateDirs.push(fitStateDir)
    const engine = track(new PoolEngine({
      stateDir: fitStateDir,
      now: () => t0,
      saveDebounceMs: 5,
      sleep: async (milliseconds) => { sleeps.push(milliseconds) },
    }))
    // Two prior CAPACITY failures: the next one selects the 20 s tier.
    for (let attempt = 0; attempt < 2; attempt++) {
      engine.recordFailure('deepseek', 'exhausted', 'deepseek-flash', 'CAPACITY', '503 server busy')
    }
    engine.recordFailure('deepseek', 'healthy', 'deepseek-flash', 'CAPACITY', '503 server busy')
    const server = await mockServer([
      { status: 503, body: JSON.stringify({ error: { message: 'model is overloaded: server is busy (503)' } }) },
      { status: 503, body: JSON.stringify({ error: { message: 'model is overloaded: server is busy (503)' } }) },
    ])
    let clockCalls = 0
    const adapter = new PiAiAdapter({
      profiles: () => resolveProfiles(POOLED_PROVIDERS(server.url)),
      resolveApiKey: () => Promise.resolve('unused'),
      pool: engine,
      resolveCredential: async reference => ({ POOL_KEY_A: 'key-a', POOL_KEY_B: 'key-b' })[reference],
      log: () => {},
      auth: memoryAuth(),
      poolDeadlineMs: 30_000,
      now: () => {
        clockCalls += 1
        return clockCalls === 1 ? t0 : t0 + 1_000
      },
    })

    await collect(adapter, server.url).catch(() => undefined)

    // 20 s fits in the 29 s left: the full tier is awaited.
    expect(sleeps).toEqual([20_000])
  })
})


/** Minimal assistant message for the in-process fake provider. */
function assistantMessage(model: Model<Api>, text: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 3,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 4,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  }
}

/** Complete text event sequence for the fake provider. */
function completeEvents(model: Model<Api>, text: string): AssistantMessageEvent[] {
  const partial = assistantMessage(model, '')
  return [
    { type: 'start', partial },
    { type: 'text_start', contentIndex: 0, partial },
    { type: 'text_delta', contentIndex: 0, delta: text, partial },
    { type: 'text_end', contentIndex: 0, content: text, partial },
    { type: 'done', reason: 'stop', message: assistantMessage(model, text) },
  ]
}

/**
 * A pooled adapter over an in-process provider whose per-key event scripts can
 * end early (thrown STREAM_CLOSED) or after partial content (committed).
 */
function fakePooledAdapter(
  engine: PoolEngine,
  credentials: Record<string, string | undefined>,
  scripts: Record<string, (model: Model<Api>) => AssistantMessageEvent[]>,
  calls: string[] = [],
): PiAiAdapter {
  const providerDef = {
    deepseek: {
      api: 'openai-completions' as const,
      baseURL: 'http://127.0.0.1:1',
      models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 8192 }],
      pool: {
        identities: [
          { id: 'exhausted', credentialRef: 'POOL_KEY_A', priority: 1 },
          { id: 'healthy', credentialRef: 'POOL_KEY_B', priority: 2 },
        ],
      },
    },
  }
  const resolved = resolveProfiles(providerDef as Parameters<typeof resolveProfiles>[0]).get('deepseek')
  if (resolved?.piProvider === undefined) throw new Error('fake provider fixture did not resolve')
  const model = resolved.piProvider.getModels()[0]
  if (model === undefined) throw new Error('fake provider fixture has no model')
  const provider: Provider = {
    ...resolved.piProvider,
    getModels: () => [model],
    streamSimple: (_model, _context, options) => {
      const key = options?.apiKey ?? ''
      calls.push(key)
      const stream = new AssistantMessageEventStream()
      const script = scripts[key]
      for (const event of script === undefined ? [] : script(model)) stream.push(event)
      // Resolve the result promise even when no done/error event was pushed so
      // the SDK's lazy forwarding finishes and toStreamChunks raises STREAM_CLOSED.
      stream.end(assistantMessage(model, ''))
      return stream
    },
  }
  const profiles = new Map([['deepseek', { ...resolved, piProvider: provider }]])
  return new PiAiAdapter({
    profiles: () => profiles,
    resolveApiKey: () => Promise.resolve('unused'),
    pool: engine,
    resolveCredential: async reference => credentials[reference],
    log: () => {},
    auth: memoryAuth(),
  })
}

describe('pooled attempt executor reliability', () => {
  it('rotates past a thrown STREAM_CLOSED on the first identity', async () => {
    const engine = await engineOf()
    const calls: string[] = []
    const adapter = fakePooledAdapter(engine, { POOL_KEY_A: 'key-a', POOL_KEY_B: 'key-b' }, {
      'key-a': model => [{ type: 'start', partial: assistantMessage(model, '') }],
      'key-b': model => completeEvents(model, 'hello'),
    }, calls)

    const { chunks } = await collect(adapter, 'http://unused')

    expect(calls).toEqual(['key-a', 'key-b'])
    expect(chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'text-delta', text: 'hello' }),
      expect.objectContaining({ type: 'finish', reason: { kind: 'stop' } }),
    ]))
    expect(engine.cooldownRemaining('deepseek', 'exhausted', 'deepseek-flash')).toBeGreaterThan(0)
    expect(engine.cooldownRemaining('deepseek', 'healthy', 'deepseek-flash')).toBe(0)
  })

  it('surfaces a structured pool failure when output committed before STREAM_CLOSED', async () => {
    const engine = await engineOf()
    const calls: string[] = []
    const adapter = fakePooledAdapter(engine, { POOL_KEY_A: 'key-a', POOL_KEY_B: 'key-b' }, {
      'key-a': (model) => {
        const partial = assistantMessage(model, '')
        return [
          { type: 'start', partial },
          { type: 'text_start', contentIndex: 0, partial },
          { type: 'text_delta', contentIndex: 0, delta: 'partial', partial },
        ]
      },
      'key-b': model => completeEvents(model, 'never'),
    }, calls)

    const chunks: StreamChunk[] = []
    const error = await (async (): Promise<unknown> => {
      try {
        for await (const chunk of adapter.stream({
          provider: 'deepseek', model: 'deepseek-flash', messages: [],
        })) chunks.push(chunk)
        return undefined
      } catch (caught) {
        return caught
      }
    })()

    expect(chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'text-delta', text: 'partial' }),
    ]))
    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).failure.code).toBe('STREAM_CLOSED')
    expect((error as LlmError).failure.pool).toMatchObject({
      category: 'stream_closed',
      scope: 'key',
      attempts: [{ identity: 'exhausted', category: 'stream_closed' }],
    })
    // Committed output never rotates to the healthy sibling.
    expect(calls).toEqual(['key-a'])
    expect(engine.cooldownRemaining('deepseek', 'exhausted', 'deepseek-flash')).toBeGreaterThan(0)
    expect(engine.cooldownRemaining('deepseek', 'healthy', 'deepseek-flash')).toBe(0)
  })

  it('does not rotate or cool keys on a model-scope 410 ModelDeprecated', async () => {
    const server = await mockServer([{
      status: 410,
      body: JSON.stringify({
        error: { type: 'ModelDeprecated', message: 'Model muse-ember-1.1-free has been deprecated. Use muse-ember-1.1 instead.' },
      }),
    }])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {
      POOL_KEY_A: 'key-a', POOL_KEY_B: 'key-b',
    })

    const error = await collect(adapter, server.url).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).failure.code).toBe('PROVIDER_MODEL_OUTAGE')
    expect((error as LlmError).failure.pool).toMatchObject({
      category: 'model_unavailable',
      scope: 'model',
      attempts: [{ identity: 'exhausted', category: 'model_unavailable' }],
    })
    expect(server.requests).toHaveLength(1)
    expect(engine.cooldownRemaining('deepseek', 'exhausted', 'deepseek-flash')).toBe(0)
    expect(engine.cooldownRemaining('deepseek', 'healthy', 'deepseek-flash')).toBe(0)
    expect(engine.snapshot('deepseek')).toEqual({})
  })

  it('rotates a stalled key on the caller per-attempt deadline', async () => {
    const server = await mockServer([
      { events: textEvents, firstEventDelayMs: 200 },
      { events: textEvents },
    ])
    const engine = await engineOf()
    const adapter = pooledAdapter({
      deepseek: {
        baseURL: server.url,
        streamIdleTimeoutMs: 5_000,
        attemptFirstByteTimeoutMs: 500,
        attemptIdleTimeoutMs: 500,
        pool: {
          identities: [
            { id: 'exhausted', credentialRef: 'POOL_KEY_A', priority: 1 },
            { id: 'healthy', credentialRef: 'POOL_KEY_B', priority: 2 },
          ],
        },
      },
    }, engine, { POOL_KEY_A: 'key-a', POOL_KEY_B: 'key-b' })

    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'deepseek',
      model: 'deepseek-flash',
      messages: [],
      attemptDeadlines: { firstByteMs: 25, idleMs: 25 },
    })) chunks.push(chunk)

    expect(chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'text-delta', text: 'hello' }),
      expect.objectContaining({ type: 'finish', reason: { kind: 'stop' } }),
    ]))
    expect(server.requests).toHaveLength(2)
    expect(server.headers[0]?.authorization).toBe('Bearer key-a')
    expect(server.headers[1]?.authorization).toBe('Bearer key-b')
    expect(engine.cooldownRemaining('deepseek', 'exhausted', 'deepseek-flash')).toBeGreaterThan(0)
    expect(engine.cooldownRemaining('deepseek', 'healthy', 'deepseek-flash')).toBe(0)
  })

  it('counts keepalive bytes as activity so a live attempt is not rotated', async () => {
    const server = await mockServer([{
      events: textEvents,
      firstEventDelayMs: 250,
      keepAliveMs: 25,
    }])
    const engine = await engineOf()
    const adapter = pooledAdapter({
      deepseek: {
        baseURL: server.url,
        streamIdleTimeoutMs: 5_000,
        attemptFirstByteTimeoutMs: 80,
        attemptIdleTimeoutMs: 80,
        pool: {
          identities: [
            { id: 'first', credentialRef: 'POOL_KEY_A', priority: 1 },
            { id: 'second', credentialRef: 'POOL_KEY_B', priority: 2 },
          ],
        },
      },
    }, engine, { POOL_KEY_A: 'key-a', POOL_KEY_B: 'key-b' })

    const { chunks } = await collect(adapter, server.url)

    expect(chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'finish', reason: { kind: 'stop' } }),
    ]))
    expect(server.requests).toHaveLength(1)
    expect(server.headers[0]?.authorization).toBe('Bearer key-a')
    expect(engine.cooldownRemaining('deepseek', 'first', 'deepseek-flash')).toBe(0)
  })

  it('never reports exhausted after one attempt when a dead identity leaves healthy siblings', async () => {
    const server = await mockServer([
      { status: 500, body: JSON.stringify({ error: { message: 'internal server error' } }) },
      { status: 500, body: JSON.stringify({ error: { message: 'internal server error' } }) },
    ])
    const engine = await engineOf()
    // A subscription-ended identity is dead and must not be probed or shadow siblings.
    engine.recordFailure(
      'deepseek', 'dead', 'deepseek-flash', 'SUBSCRIPTION',
      "permission_error: The OpenCode Go subscription for this API key's workspace has ended.",
      403,
      { category: 'subscription' },
    )
    const adapter = pooledAdapter({
      deepseek: {
        baseURL: server.url,
        pool: {
          identities: [
            { id: 'dead', credentialRef: 'POOL_KEY_A', priority: 1 },
            { id: 'two', credentialRef: 'POOL_KEY_B', priority: 2 },
            { id: 'three', credentialRef: 'POOL_KEY_C', priority: 3 },
          ],
        },
      },
    }, engine, { POOL_KEY_A: 'key-a', POOL_KEY_B: 'key-b', POOL_KEY_C: 'key-c' })

    const error = await collect(adapter, server.url).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).failure.code).toBe('PROVIDER_POOL_EXHAUSTED')
    expect((error as LlmError).message).toContain('after 2 attempt(s)')
    expect((error as LlmError).message).not.toContain('after 1 attempt')
    expect((error as LlmError).failure.pool).toMatchObject({
      category: 'provider_5xx',
      scope: 'provider',
      attempts: [
        { identity: 'two', category: 'provider_5xx' },
        { identity: 'three', category: 'provider_5xx' },
      ],
    })
    expect(server.requests).toHaveLength(2)
    expect(server.headers[0]?.authorization).toBe('Bearer key-b')
    expect(server.headers[1]?.authorization).toBe('Bearer key-c')
  })

  it('carries quota resetAt on the structured pool exhaustion', async () => {
    const quota = JSON.stringify({ error: { message: 'Quota exhausted for this workspace. Resets in 5min.' } })
    const server = await mockServer([
      { status: 429, body: quota },
      { status: 429, body: quota },
    ])
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_PROVIDERS(server.url), engine, {
      POOL_KEY_A: 'key-a', POOL_KEY_B: 'key-b',
    })
    const before = Date.now()
    const error = await collect(adapter, server.url).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).failure.code).toBe('PROVIDER_POOL_EXHAUSTED')
    const pool = (error as LlmError).failure.pool
    expect(pool).toMatchObject({
      category: 'quota',
      scope: 'key',
      attempts: [
        { identity: 'exhausted', category: 'quota' },
        { identity: 'healthy', category: 'quota' },
      ],
    })
    expect(pool?.resetAt).toBeGreaterThanOrEqual(before + 5 * 60_000 - 1_000)
    expect(pool?.resetAt).toBeLessThanOrEqual(Date.now() + 5 * 60_000 + 1_000)
  })

  it('never turns the pool-exhausted diagnostic text into a provider reset hint', async () => {
    const dead = await mockServer([{ status: 500, body: 'unused' }])
    const deadUrl = dead.url
    await closeMockServers()
    const engine = await engineOf()
    const adapter = pooledAdapter(POOLED_PROVIDERS(deadUrl), engine, {
      POOL_KEY_A: 'key-a', POOL_KEY_B: 'key-b',
    })
    const error = await collect(adapter, deadUrl).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(LlmError)
    const failure = (error as LlmError).failure
    expect(failure.code).toBe('PROVIDER_POOL_EXHAUSTED')
    // The failure carries no provider-supplied reset, and the synthesized
    // diagnostic must not read like a provider reset phrase either.
    expect(failure.providerRetryAfterMs).toBeUndefined()
    expect(failure.providerRetryAfterSource).toBeUndefined()
    expect(failure.message).not.toMatch(/resets?\s+in\s+\d/iu)
    const pool = failure.pool
    expect(pool?.category).not.toBe('quota')
    expect(pool?.category).not.toBe('rate_limit')
    expect(pool?.resetAt).toBeDefined()
  })

  it('attempts every healthy identity beyond five unless a cap is configured', async () => {
    const server = await mockServer(Array.from({ length: 6 }, () => ({
      status: 500,
      body: JSON.stringify({ error: { message: 'internal server error' } }),
    })))
    const engine = await engineOf()
    const identities = Array.from({ length: 6 }, (_, index) => ({
      id: `key-${index + 1}`, credentialRef: `POOL_KEY_${index + 1}`, priority: index + 1,
    }))
    const credentials = Object.fromEntries(identities.map((identity, index) => [identity.credentialRef, `secret-${index + 1}`]))
    const adapter = pooledAdapter({
      deepseek: { baseURL: server.url, pool: { identities } },
    }, engine, credentials)

    const error = await collect(adapter, server.url).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).failure.code).toBe('PROVIDER_POOL_EXHAUSTED')
    expect((error as LlmError).message).toContain('after 6 attempt(s)')
    expect((error as LlmError).failure.pool?.attempts).toHaveLength(6)
    expect(server.requests).toHaveLength(6)
  })
})

describe('Vercel Token Pass pooled cooling through the adapter', () => {
  const providers = (baseURL: string) => ({
    'vercel-token-pass': {
      api: 'openai-completions',
      baseURL: `${baseURL}/v1`,
      compat: { vercelGatewayRouting: { only: ['token-pass'] } },
      models: [{ id: 'zai/glm-5.3', contextWindow: 1_000_000, maxTokens: 131_072 }],
      pool: {
        identities: [
          { id: 'k1', credentialRef: 'KEY_A', priority: 1 },
          { id: 'k2', credentialRef: 'KEY_B', priority: 2 },
        ],
      },
    },
  })

  async function run(serverUrl: string, engine: PoolEngine): Promise<LlmError> {
    const adapter = pooledAdapter(providers(serverUrl), engine, { KEY_A: 'key-a', KEY_B: 'key-b' })
    try {
      for await (const _chunk of adapter.stream({
        provider: 'vercel-token-pass',
        model: 'zai/glm-5.3',
        messages: [],
      })) { /* drain */ }
    } catch (error: unknown) {
      if (error instanceof LlmError) return error
      throw error
    }
    throw new Error('expected the request to fail')
  }

  it('cools every key until the 5-hour reset given by Retry-After', async () => {
    const body = JSON.stringify({
      error: {
        message: 'Your Vercel Token Pass 5-hour limit is used up. Resets at 2026-12-23T17:00:00Z.',
        type: 'rate_limit_exceeded',
      },
    })
    const server = await mockServer([
      { status: 429, headers: { 'retry-after': '18000' }, body },
      { status: 429, headers: { 'retry-after': '18000' }, body },
    ])
    const engine = await engineOf()
    const error = await run(server.url, engine)
    expect(error.failure).toMatchObject({
      code: 'PROVIDER_POOL_EXHAUSTED',
      providerRetryAfterMs: 18_000_000,
      providerRetryAfterSource: 'retry-after',
    })
    expect(error.failure.pool).toMatchObject({ category: 'quota' })
    expect(engine.cooldownRemaining('vercel-token-pass', 'k1', 'zai/glm-5.3')).toBeGreaterThan(17_999_000)
    expect(engine.cooldownRemaining('vercel-token-pass', 'k2', 'zai/glm-5.3')).toBeGreaterThan(17_999_000)
  })

  it('cools every key for the long billing-period window on the 403 monthly exhaustion', async () => {
    const body = JSON.stringify({
      error: {
        message: 'Your Vercel Token Pass credits are used up until your next billing cycle.',
        type: 'no_providers_available',
      },
    })
    const server = await mockServer([
      { status: 403, body },
      { status: 404, body: '{}' },
      { status: 403, body },
      { status: 404, body: '{}' },
    ])
    const engine = await engineOf()
    const error = await run(server.url, engine)
    expect(error.failure.code).toBe('PROVIDER_POOL_EXHAUSTED')
    expect(error.failure.pool).toMatchObject({ category: 'quota' })
    expect(error.failure.message).toContain('usage allowance for this billing period is used up')
    expect(engine.cooldownRemaining('vercel-token-pass', 'k1', 'zai/glm-5.3')).toBeGreaterThan(6 * 3600_000 - 5_000)
    expect(engine.cooldownRemaining('vercel-token-pass', 'k2', 'zai/glm-5.3')).toBeGreaterThan(6 * 3600_000 - 5_000)
  })

  it('uses the exact monthly reset from the usage endpoint when the 403 states none', async () => {
    const body = JSON.stringify({
      error: {
        message: 'Your Vercel Token Pass credits are used up until your next billing cycle.',
        type: 'no_providers_available',
      },
    })
    const resetsAt = new Date(Date.now() + 10 * 24 * 3600_000).toISOString()
    const credits = JSON.stringify({ token_pass: {
      granted: '5', remaining: '0', resets_at: resetsAt,
      window: { limit: '1', used: '0', started_at: null, resets_at: null },
    } })
    const server = await mockServer([
      { status: 403, body },
      { status: 200, body: credits },
      { status: 403, body },
      { status: 200, body: credits },
    ])
    const engine = await engineOf()
    const error = await run(server.url, engine)
    expect(server.paths.filter(path => path === '/v1/credits')).toHaveLength(2)
    expect(error.failure.providerRetryAfterSource).toBe('plan-usage')
    expect(error.failure.providerRetryAfterMs).toBeGreaterThan(10 * 24 * 3600_000 - 60_000)
    // A pooled key is retried at least daily, whatever the stated reset.
    expect(engine.cooldownRemaining('vercel-token-pass', 'k1', 'zai/glm-5.3')).toBeGreaterThan(24 * 3600_000 - 60_000)
  })
})
