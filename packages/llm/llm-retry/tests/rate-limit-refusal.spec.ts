import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, {
  LlmAdapter,
  LlmError,
  createUserMessage,
  resolveRetryPolicy,
  type GenerateOptions,
  type ModelChainResolver,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import * as retry from '../src/index.ts'
import { apply as applyQuotaPark, type Config as QuotaParkConfig } from '../src/quota-park.ts'

type ScriptEntry = Error | Iterable<StreamChunk>

class RecordedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly queues = new Map<string, ScriptEntry[]>()
  private readonly policy: ResolvedRetryPolicy

  constructor(script: Record<string, ScriptEntry[]>, policy: ResolvedRetryPolicy) {
    super()
    for (const [model, entries] of Object.entries(script)) this.queues.set(model, [...entries])
    this.policy = policy
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return this.policy
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const queue = this.queues.get(options.model)
    const entry = queue?.shift()
    if (entry === undefined) throw new Error(`recorded script exhausted for ${options.model}`)
    if (entry instanceof Error) throw entry
    yield* entry
  }
}

const RESOURCE_EXHAUSTED = '429: {"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}'

function noReset429(): LlmError {
  return new LlmError(RESOURCE_EXHAUSTED, 'RATE_LIMIT', { status: 429 })
}

function proxyCooldown(resetSeconds: number): LlmError {
  return new LlmError(
    `429: {"error":{"code":"model_cooldown","message":"model is cooling down","reset_seconds":${String(resetSeconds)}}}`,
    'RATE_LIMIT',
    { status: 429, providerRetryAfterMs: resetSeconds * 1_000, providerRetryAfterSource: 'retry-after' },
  )
}

function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function recordedSequence(): ScriptEntry[] {
  return [
    noReset429(),
    proxyCooldown(1),
    proxyCooldown(2),
    proxyCooldown(4),
    proxyCooldown(8),
    proxyCooldown(16),
    proxyCooldown(32),
  ]
}

let tempHome: string
let previousDshHome: string | undefined
let context: Context | undefined

beforeEach(() => {
  vi.useFakeTimers()
  previousDshHome = process.env.DSH_HOME
  tempHome = mkdtempSync(join(tmpdir(), 'w156-retry-'))
  process.env.DSH_HOME = tempHome
})

afterEach(async () => {
  vi.useRealTimers()
  await context?.fiber.dispose()
  context = undefined
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  rmSync(tempHome, { recursive: true, force: true })
})

async function harness(adapter: RecordedAdapter, chains: Record<string, readonly { provider: string; model: string }[]>): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime, { chainRetryInitialDelayMs: 2_000, chainRetryMaxDelayMs: 30_000, chainRounds: 2 })
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(Object.assign(async (inner: Context) => {
    await retry.apply(inner, {}, { random: () => 0 })
  }, { inject: retry.inject }))
  await ctx.plugin(Object.assign((inner: Context) => {
    applyQuotaPark(inner, {
      parkMaxHours: 12,
      parkMinSeconds: 60,
      parentNoticeDelaySeconds: 60,
      inlineWaitMaxMinutes: 10,
    } as unknown as QuotaParkConfig, {
      now: () => Date.now(),
      random: () => 0,
      log: () => {},
      bootScanDelayMs: 60_000_000,
    })
  }, { inject: ['agents'] }))
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  ctx.provide('modelChains', {
    resolve: (id: string) => {
      const links = chains[id]
      return links === undefined ? undefined : { id, links: links.map(link => ({ ...link })) }
    },
    declared: (id: string) => chains[id] !== undefined,
  } satisfies ModelChainResolver)
  return ctx
}

async function runTurn(ctx: Context, agent: Agent, maxMs = 180_000): Promise<number> {
  const start = Date.now()
  let ended = false
  const dispose = ctx.on('session/event', (session, event) => {
    if (session === agent.session && event.type === 'turn/end') ended = true
  })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
  while (!ended && Date.now() - start < maxMs) {
    await Promise.resolve()
    if (ended) break
    await vi.advanceTimersByTimeAsync(10)
  }
  dispose()
  await agent.whenIdle()
  return Date.now() - start
}

describe('rate-limit refusal without reset information', () => {
  it('replays the recorded no-reset 429 sequence through retry, parking and model-group code and fails fast', async () => {
    const policy = resolveRetryPolicy({
      mode: 'normal',
      maxRetries: 5,
      backoff: { initialDelayMs: 1_000, maxDelayMs: 8_000, jitterRatio: 0 },
    }, 'recorded provider retryPolicy')
    const adapter = new RecordedAdapter({ mock: recordedSequence() }, policy)
    context = await harness(adapter, { solo: [{ provider: 'mock', model: 'mock' }] })
    const agent = await context.agentLoop.create(SessionId('recorded-no-reset-429'), {
      provider: 'mock',
      model: 'mock',
      chain: 'solo',
    })

    const elapsed = await runTurn(context, agent)
    const events = agent.session.snapshotEvents()
    const turnEnd = events.findLast(event => event.type === 'turn/end')
    const reason = (turnEnd?.data as { reason?: { kind?: string; error?: { code?: string; message?: string } } } | undefined)?.reason
    // The recorded sequence used to retry at 1, 2, 4 and 8 s and then park or
    // surface "rate limited by the provider; retry in 16s". The measured wait
    // is kept in the assertion message so a regression shows its real cost.
    expect(elapsed, `measured wait ${String(elapsed)} ms; requests=${String(adapter.requests.length)}; reason=${JSON.stringify(reason)}`)
      .toBeLessThanOrEqual(3_000)
    expect(adapter.requests.length).toBeLessThanOrEqual(2)
    expect(reason?.kind).toBe('error')
    expect(reason?.error?.code).toBe('RATE_LIMIT_REFUSED')
    expect(reason?.error?.message).toContain('without a reset time')
    expect(events.some(event => event.type === 'quota/parked')).toBe(false)
  })

  it('stops a single-model no-reset 429 after one retry even when a proxy cooldown follows', async () => {
    const policy = resolveRetryPolicy({
      mode: 'normal',
      maxRetries: 5,
      backoff: { initialDelayMs: 1_000, maxDelayMs: 8_000, jitterRatio: 0 },
    }, 'single provider retryPolicy')
    const adapter = new RecordedAdapter({
      mock: [noReset429(), proxyCooldown(1), textResponse('never reached')],
    }, policy)
    context = await harness(adapter, {})
    const agent = await context.agentLoop.create(SessionId('single-no-reset-429'), {
      provider: 'mock',
      model: 'mock',
    })

    const elapsed = await runTurn(context, agent)
    const events = agent.session.snapshotEvents()
    const reason = (events.findLast(event => event.type === 'turn/end')?.data as {
      reason?: { kind?: string; error?: { code?: string; message?: string } }
    } | undefined)?.reason
    expect(elapsed).toBeLessThanOrEqual(1_500)
    expect(adapter.requests).toHaveLength(2)
    expect(events.some(event => event.type === 'quota/parked')).toBe(false)
    expect(reason?.kind).toBe('error')
    expect(reason?.error?.code).toBe('RATE_LIMIT_REFUSED')
    expect(reason?.error?.message).toContain('without a reset time')
    expect(reason?.error?.message).toContain('quota is exhausted')
    expect(reason?.error?.message).toContain('does not accept this request or client')
    expect(reason?.error?.message).toContain('Choose another model')
  })

  it('moves a model group to the next member after a no-reset 429 without a long cooldown', async () => {
    const policy = resolveRetryPolicy({
      mode: 'normal',
      maxRetries: 5,
      backoff: { initialDelayMs: 1_000, maxDelayMs: 8_000, jitterRatio: 0 },
    }, 'group provider retryPolicy')
    const adapter = new RecordedAdapter({
      alpha: [noReset429(), proxyCooldown(1)],
      beta: [textResponse('beta answered')],
    }, policy)
    context = await harness(adapter, {
      fallback: [{ provider: 'mock', model: 'alpha' }, { provider: 'mock', model: 'beta' }],
    })
    const agent = await context.agentLoop.create(SessionId('group-no-reset-429'), {
      provider: 'mock',
      model: 'alpha',
      chain: 'fallback',
    })

    const elapsed = await runTurn(context, agent)
    const events = agent.session.snapshotEvents()
    expect(elapsed).toBeLessThanOrEqual(1_000)
    expect(adapter.requests.map(request => request.model)).toEqual(['alpha', 'beta'])
    expect(events.some(event => event.type === 'quota/parked')).toBe(false)
    expect(events.findLast(event => event.type === 'assistant/message')).toMatchObject({
      data: { message: { source: { provider: 'mock', model: 'beta' } } },
    })
    const alphaHealth = context.llm.routeHealth().find(entry => entry.provider === 'mock' && entry.model === 'alpha')
    if (alphaHealth !== undefined) {
      expect(alphaHealth.coolingUntil - Date.now()).toBeLessThanOrEqual(60_000)
    }
  })

  it('keeps a real rate limit with a reset time parking and resuming automatically', async () => {
    const policy = resolveRetryPolicy({
      mode: 'normal',
      maxRetries: 5,
      backoff: { initialDelayMs: 1_000, maxDelayMs: 8_000, jitterRatio: 0 },
    }, 'real reset provider retryPolicy')
    const adapter = new RecordedAdapter({
      mock: [
        new LlmError('rate limited', 'RATE_LIMIT', {
          status: 429,
          providerRetryAfterMs: 60_000,
          providerRetryAfterSource: 'retry-after',
        }),
        textResponse('resumed after reset'),
      ],
    }, policy)
    context = await harness(adapter, {})
    const agent = await context.agentLoop.create(SessionId('real-reset-park'), {
      provider: 'mock',
      model: 'mock',
    })

    const elapsed = await runTurn(context, agent, 120_000)
    const events = agent.session.snapshotEvents()
    expect(elapsed).toBeGreaterThanOrEqual(60_000)
    expect(events.some(event => event.type === 'quota/parked')).toBe(true)
    expect(events.some(event => event.type === 'quota/resumed')).toBe(true)
    expect(adapter.requests).toHaveLength(2)
    expect(events.findLast(event => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'completed' } },
    })
  })

  it('keeps 5xx and connection losses retrying as before after a no-reset 429', async () => {
    const policy = resolveRetryPolicy({
      mode: 'normal',
      maxRetries: 5,
      backoff: { initialDelayMs: 1_000, maxDelayMs: 8_000, jitterRatio: 0 },
    }, 'transient provider retryPolicy')
    const adapter = new RecordedAdapter({
      mock: [
        noReset429(),
        new LlmError('server down', 'SERVER', { status: 500 }),
        new LlmError('connection lost', 'TRANSPORT'),
        textResponse('recovered'),
      ],
    }, policy)
    context = await harness(adapter, {})
    const agent = await context.agentLoop.create(SessionId('transient-after-no-reset'), {
      provider: 'mock',
      model: 'mock',
    })

    await runTurn(context, agent, 30_000)
    const events = agent.session.snapshotEvents()
    expect(adapter.requests).toHaveLength(4)
    expect(events.findLast(event => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'completed' } },
    })
  })

  it('applies the same fast stop to a subagent session', async () => {
    const policy = resolveRetryPolicy({
      mode: 'normal',
      maxRetries: 5,
      backoff: { initialDelayMs: 1_000, maxDelayMs: 8_000, jitterRatio: 0 },
    }, 'subagent provider retryPolicy')
    const adapter = new RecordedAdapter({
      mock: [noReset429(), proxyCooldown(1)],
    }, policy)
    context = await harness(adapter, { solo: [{ provider: 'mock', model: 'mock' }] })
    const parent = await context.agentLoop.create(SessionId('subagent-parent'), {
      provider: 'mock',
      model: 'mock',
    })
    const child = await context.agentLoop.createAgent(context, {
      sessionId: SessionId('subagent-child'),
      meta: { origin: 'subagent', parentSession: parent.id },
      agentOptions: { provider: 'mock', model: 'mock', chain: 'solo' },
    })

    const elapsed = await runTurn(context, child.agent)
    const events = child.agent.session.snapshotEvents()
    const reason = (events.findLast(event => event.type === 'turn/end')?.data as {
      reason?: { kind?: string; error?: { code?: string } }
    } | undefined)?.reason
    expect(elapsed).toBeLessThanOrEqual(3_000)
    expect(adapter.requests).toHaveLength(2)
    expect(events.some(event => event.type === 'quota/parked')).toBe(false)
    expect(reason?.kind).toBe('error')
    expect(reason?.error?.code).toBe('RATE_LIMIT_REFUSED')
  })
})
