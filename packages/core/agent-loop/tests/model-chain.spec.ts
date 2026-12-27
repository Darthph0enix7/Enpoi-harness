/**
 * Step-level model-group escalation: a request-error retry prepares the
 * group's next link for the same turn/step, links are snapshotted at step
 * start, and an absent or unusable group keeps single-model routing.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { liveDefaultModelOptions } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LlmRuntime, { LLM_CHAIN_SWITCHED_EVENT, MODEL_CHAIN_EXHAUSTED_CODE, createUserMessage, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { ModelChainLink, ModelChainResolver } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MockAdapter, textResponse } from './mock-adapter.ts'

async function harness(adapter: MockAdapter, config: Record<string, unknown> = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime, config)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function fail(message: string, code: string): () => never {
  return () => {
    throw new LlmError(message, code)
  }
}

function send(agent: Agent): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
}

/** Adapter whose exact-model resolution rejects a retired model id like pi-ai's `UNKNOWN_MODEL`. */
class DeadRouteAdapter extends MockAdapter {
  constructor(
    script: ConstructorParameters<typeof MockAdapter>[0],
    private readonly dead: ReadonlySet<string>,
  ) {
    super(script)
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal) {
    if (this.dead.has(model)) throw new LlmError(`no configured model "${model}"`, 'UNKNOWN_MODEL')
    return super.prepareCall(provider, model, signal)
  }
}

/** A failure the runtime's own chain loop leaves to its caller, so the consumer retry owns escalation. */
const CONSUMER_ONLY = 'REQUEST_EXTENSION'

describe('step model-group escalation', () => {
  it('retries a failed step on the next link with the same turn and step', async () => {
    const adapter = new MockAdapter([
      fail('busy', CONSUMER_ONLY),
      fail('busy', CONSUMER_ONLY),
      textResponse('ok'),
    ])
    const ctx = await harness(adapter)
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'stable'
        ? {
          id,
          links: [
            { provider: 'mock', model: 'alpha' },
            { provider: 'mock', model: 'beta' },
            { provider: 'mock', model: 'gamma' },
          ],
        }
        : undefined,
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('model-chain-escalation'), {
      provider: 'mock',
      model: 'alpha',
      chain: 'stable',
    })
    const seen: { turn: number; step: number }[] = []
    ctx.on('agent/request-error', async ({ turn, step }) => {
      seen.push({ turn, step })
      return { kind: 'retry' }
    })

    send(agent)
    await agent.whenIdle()

    expect(adapter.requests.map(request => request.model)).toEqual(['alpha', 'beta', 'gamma'])
    expect(adapter.requests.map(request => request.chain)).toEqual(['stable', 'stable', 'stable'])
    expect(seen).toEqual([
      { turn: 1, step: 1 },
      { turn: 1, step: 1 },
    ])
    const events = agent.session.snapshotEvents()
    expect(events.filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(events.filter(event => event.type === 'step/start')).toHaveLength(1)
    expect(events.find(event => event.type === 'assistant/message')).toMatchObject({
      data: { message: { source: { provider: 'mock', model: 'gamma' } } },
    })
  })

  it('waits for a declared group that has no member yet before failing the step', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    let links: ModelChainLink[] = []
    let waits = 0
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'free' ? { id, links } : undefined,
      declared: (id: string) => id === 'free',
      resolveWhenReady: async (id: string) => {
        waits += 1
        links = [{ provider: 'mock', model: 'alpha' }]
        return { id, links }
      },
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('empty-group-loads'), liveDefaultModelOptions(ctx, {
      currentSelection: () => ({ provider: '', model: '', chain: 'free' }),
      currentStoredSelection: () => ({ provider: '', model: '', chain: 'free' }),
    }))

    send(agent)
    await agent.whenIdle()

    expect(waits).toBeGreaterThan(0)
    expect(adapter.requests.map(request => request.model)).toEqual(['alpha'])
    expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'completed' } },
    })
  })

  it('names the empty group when no member becomes available', async () => {
    const adapter = new MockAdapter([textResponse('first'), textResponse('second')])
    const ctx = await harness(adapter)
    let links: ModelChainLink[] = []
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'free' ? { id, links } : undefined,
      declared: (id: string) => id === 'free',
      resolveWhenReady: async (id: string) => ({ id, links }),
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('empty-group-stays'), liveDefaultModelOptions(ctx, {
      currentSelection: () => ({ provider: '', model: '', chain: 'free' }),
      currentStoredSelection: () => ({ provider: '', model: '', chain: 'free' }),
    }))

    send(agent)
    await agent.whenIdle()

    expect(adapter.requests).toEqual([])
    const reason = (agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data as {
      reason: { kind: string; error: { code: string; message: string } }
    }).reason
    expect(reason.error.code).toBe(MODEL_CHAIN_EXHAUSTED_CODE)
    expect(reason.error.message).toContain('model group "free"')
    expect(reason.error.message).toContain('no model available')
    // The message the user sent stays queued instead of vanishing with the failed turn.
    expect(JSON.stringify(agent.inbox.nextTurn)).toContain('"go"')

    // Once a member returns, the next message runs both, in order.
    links = [{ provider: 'mock', model: 'alpha' }]
    send(agent)
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(2)
    expect(agent.inbox.nextTurn).toEqual([])
  })

  it('keeps billing usage cumulative while recording the answering attempt sample', async () => {
    const adapter = new MockAdapter([
      [
        { type: 'usage', usage: { inputTokens: 100, outputTokens: 0 } },
        { type: 'finish', reason: { kind: 'error', failure: { message: 'busy', code: 'RATE_LIMIT' } } },
      ],
      textResponse('ok'),
    ])
    const ctx = await harness(adapter, { chainRetryBudgetMs: 0 })
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'stable'
        ? { id, links: [{ provider: 'mock', model: 'alpha' }, { provider: 'mock', model: 'beta' }] }
        : undefined,
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('chain-answering-usage'), {
      provider: 'mock', model: 'alpha', chain: 'stable',
    })
    send(agent)
    await agent.whenIdle()
    const message = agent.session.snapshotEvents().find(event => event.type === 'assistant/message')
    expect(message).toMatchObject({
      type: 'assistant/message',
      data: {
        usage: { inputTokens: 110, outputTokens: 2 },
        answeringUsage: { inputTokens: 10, outputTokens: 2 },
        message: { source: { provider: 'mock', model: 'beta' } },
      },
    })
  })

  it('keeps the single-model route when no group registry is mounted', async () => {
    const adapter = new MockAdapter([fail('busy', CONSUMER_ONLY), textResponse('ok')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('model-chain-no-service'), {
      provider: 'mock',
      model: 'alpha',
      chain: 'stable',
    })
    ctx.on('agent/request-error', async () => ({ kind: 'retry' }))

    send(agent)
    await agent.whenIdle()

    expect(adapter.requests.map(request => request.model)).toEqual(['alpha', 'alpha'])
    expect(adapter.requests.map(request => request.chain)).toEqual(['stable', 'stable'])
    expect(agent.session.snapshotEvents().filter(event => event.type === 'step/start')).toHaveLength(1)
  })

  it('fails open to the current model with one warning when the group id is unknown', async () => {
    const adapter = new MockAdapter([fail('busy', CONSUMER_ONLY), textResponse('ok')])
    const ctx = await harness(adapter)
    ctx.provide('modelChains', { resolve: () => undefined } satisfies ModelChainResolver)
    const lines: string[] = []
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk))
      return true
    })
    try {
      const agent = await ctx.agentLoop.create(SessionId('model-chain-dangling'), {
        provider: 'mock',
        model: 'alpha',
        chain: 'dangling-group',
      })
      ctx.on('agent/request-error', async () => ({ kind: 'retry' }))

      send(agent)
      await agent.whenIdle()

      expect(adapter.requests.map(request => request.model)).toEqual(['alpha', 'alpha'])
      const stepWarnings = lines.filter(line => line.includes('step retries keep the current model'))
      expect(stepWarnings).toHaveLength(1)
      expect(stepWarnings[0]).toContain('dangling-group')
    } finally {
      stderr.mockRestore()
    }
  })

  it('keeps the requested effort when a retry lands on the same link', async () => {
    const adapter = new MockAdapter(
      [fail('busy', CONSUMER_ONLY), textResponse('ok')],
      { efforts: [{ id: ReasoningEffortId('high'), name: 'High' }] },
    )
    const ctx = await harness(adapter)
    ctx.provide('modelChains', {
      resolve: (id: string) => (id === 'stable'
        ? { id, links: [{ provider: 'mock', model: 'alpha' }] }
        : undefined),
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('model-chain-single-link'), {
      provider: 'mock',
      model: 'alpha',
      chain: 'stable',
      reasoningEffort: ReasoningEffortId('high'),
    })
    ctx.on('agent/request-error', async () => ({ kind: 'retry' }))

    send(agent)
    await agent.whenIdle()

    expect(adapter.requests.map(request => request.model)).toEqual(['alpha', 'alpha'])
    expect(adapter.requests.map(request => request.reasoningEffort)).toEqual(['high', 'high'])
  })

  it('does not re-read group links between the attempts of one step', async () => {
    const links: ModelChainLink[] = [
      { provider: 'mock', model: 'alpha' },
      { provider: 'mock', model: 'beta' },
    ]
    const adapter = new MockAdapter([fail('busy', CONSUMER_ONLY), textResponse('ok')])
    const ctx = await harness(adapter)
    ctx.provide('modelChains', {
      resolve: (id: string) => (id === 'stable' ? { id, links } : undefined),
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('model-chain-snapshot'), {
      provider: 'mock',
      model: 'alpha',
      chain: 'stable',
    })
    ctx.on('agent/request-error', async () => {
      // Inserting before the active link must not change this step's retry:
      // the attempt resolves against the links snapshotted at step start.
      links.unshift({ provider: 'mock', model: 'zero' })
      return { kind: 'retry' }
    })

    send(agent)
    await agent.whenIdle()

    expect(links.map(link => link.model)).toEqual(['zero', 'alpha', 'beta'])
    expect(adapter.requests.map(request => request.model)).toEqual(['alpha', 'beta'])
  })

  it('binds a live group link when a recorded session model is no longer configured', async () => {
    // A 2.134 session persisted `inclusionai/ling-3.2-flash:free` as its head;
    // this build no longer configures it, so preparation rejects before the
    // chain loop would run. The group (Free) is still the durable choice.
    const adapter = new DeadRouteAdapter(
      [textResponse('ok')],
      new Set(['stale']),
    )
    const ctx = await harness(adapter)
    ctx.provide('modelChains', {
      resolve: (id: string) => (id === 'free'
        ? {
          id,
          links: [
            { provider: 'mock', model: 'stale' },
            { provider: 'mock', model: 'alpha' },
            { provider: 'mock', model: 'beta' },
          ],
        }
        : undefined),
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('model-chain-stale-head'), {
      provider: 'mock',
      model: 'stale',
      chain: 'free',
    })

    send(agent)
    await agent.whenIdle()

    expect(adapter.requests.map(request => request.model)).toEqual(['alpha'])
    const events = agent.session.snapshotEvents()
    expect(events.find(event => event.type === 'request/header')).toMatchObject({
      data: { header: { config: { provider: 'mock', model: 'alpha', chain: 'free' } } },
    })
    expect(events.find(event => event.type === 'assistant/message')).toMatchObject({
      data: { message: { source: { provider: 'mock', model: 'alpha' } } },
    })
    // The logged header heals the durable selection without rewriting the log,
    // so the composer and the effort pill read a live route afterwards.
    expect(ctx.sessionProjections.snapshot(agent.session).values.modelSelection).toMatchObject({
      lastUsed: { provider: 'mock', model: 'alpha', chain: 'free' },
      next: { provider: 'mock', model: 'alpha', chain: 'free' },
    })
  })

  it('falls back to the configured default when a stale single-model selection no longer binds', async () => {
    // The session recorded a bare provider/model before the fork retired it and
    // carries no group, so the Agent's configured default is the only live route.
    const adapter = new DeadRouteAdapter([textResponse('ok')], new Set(['stale']))
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('model-stale-single'), {
      provider: 'mock',
      model: 'alpha',
    })
    agent.model.select({ provider: 'mock', model: 'stale' })

    send(agent)
    await agent.whenIdle()

    expect(adapter.requests.map(request => request.model)).toEqual(['alpha'])
    expect(agent.session.snapshotEvents().find(event => event.type === 'request/header')).toMatchObject({
      data: { header: { config: { provider: 'mock', model: 'alpha' } } },
    })
    expect(ctx.sessionProjections.snapshot(agent.session).values.modelSelection).toMatchObject({
      lastUsed: { provider: 'mock', model: 'alpha' },
      next: { provider: 'mock', model: 'alpha' },
    })
  })

  it('keeps the stale-route failure when the group has no bindable link', async () => {
    const adapter = new DeadRouteAdapter([textResponse('ok')], new Set(['stale', 'alpha']))
    const ctx = await harness(adapter)
    ctx.provide('modelChains', {
      resolve: (id: string) => (id === 'free'
        ? { id, links: [{ provider: 'mock', model: 'stale' }, { provider: 'mock', model: 'alpha' }] }
        : undefined),
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('model-chain-stale-exhausted'), {
      provider: 'mock',
      model: 'stale',
      chain: 'free',
    })

    send(agent)
    await agent.whenIdle()

    expect(adapter.requests).toEqual([])
    expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'error', error: { code: 'UNKNOWN_MODEL' } } },
    })
  })
})

describe('stream stall failover with per-attempt deadlines (w106)', () => {
  it('rotates a first-byte stall with no bytes so the interactive turn completes', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const adapter = new MockAdapter([
      { hangAfter: [] },
      textResponse('answered by beta'),
    ])
    const ctx = await harness(adapter, { firstByteTimeoutMs: 50, idleTimeoutMs: 50, chainRetryBudgetMs: 0 })
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'stable'
        ? { id, links: [{ provider: 'mock', model: 'alpha' }, { provider: 'mock', model: 'beta' }] }
        : undefined,
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('stall-first-byte'), {
      provider: 'mock', model: 'alpha', chain: 'stable',
    })

    send(agent)
    await agent.whenIdle()

    expect(adapter.requests.map(request => request.model)).toEqual(['alpha', 'beta'])
    const events = agent.session.snapshotEvents()
    expect(events.filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(events.filter(event => event.type === 'step/start')).toHaveLength(1)
    expect(events.find(event => event.type === 'assistant/message')).toMatchObject({
      data: { message: { source: { provider: 'mock', model: 'beta' } } },
    })
    expect(events.find(event => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'completed' } },
    })
  })

  it('retries a committed stall on the next member and emits a visible switch notice', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const adapter = new MockAdapter([
      {
        hangAfter: [
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'text-delta', index: 0, text: 'partial that must be discarded' },
        ],
      },
      textResponse('the full answer'),
    ])
    const ctx = await harness(adapter, { firstByteTimeoutMs: 50, idleTimeoutMs: 50, chainRetryBudgetMs: 0 })
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'stable'
        ? { id, links: [{ provider: 'mock', model: 'alpha' }, { provider: 'mock', model: 'beta' }] }
        : undefined,
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('stall-after-partial'), {
      provider: 'mock', model: 'alpha', chain: 'stable',
    })
    const retries: number[] = []
    ctx.on('agent/request-error', async () => { retries.push(1); return undefined })

    send(agent)
    await agent.whenIdle()

    expect(adapter.requests.map(request => request.model)).toEqual(['alpha', 'beta'])
    expect(retries).toEqual([])
    const events = agent.session.snapshotEvents()
    expect(events.filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(events.filter(event => event.type === 'step/start')).toHaveLength(1)
    const switched = events.find(event => event.type === LLM_CHAIN_SWITCHED_EVENT)
    expect(switched?.data).toMatchObject({
      chain: 'stable',
      turn: 1,
      step: 1,
      from: { provider: 'mock', model: 'alpha' },
      to: { provider: 'mock', model: 'beta' },
      message: 'switched to beta after stall',
    })
    expect(events.find(event => event.type === 'assistant/message')).toMatchObject({
      data: { message: { source: { provider: 'mock', model: 'beta' } } },
    })
    expect(events.find(event => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'completed' } },
    })
  })

  it('surfaces an error listing every stalled member when all members stall', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const partial = {
      hangAfter: [
        { type: 'block-start' as const, index: 0, blockType: 'text' as const },
        { type: 'text-delta' as const, index: 0, text: 'partial' },
      ],
    }
    const adapter = new MockAdapter([partial, partial])
    const ctx = await harness(adapter, { firstByteTimeoutMs: 50, idleTimeoutMs: 50, chainRetryBudgetMs: 0 })
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'stable'
        ? { id, links: [{ provider: 'mock', model: 'alpha' }, { provider: 'mock', model: 'beta' }] }
        : undefined,
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('stall-all'), {
      provider: 'mock', model: 'alpha', chain: 'stable',
    })

    send(agent)
    await agent.whenIdle()

    const events = agent.session.snapshotEvents()
    const ended = events.find(event => event.type === 'turn/end')
    expect(ended).toMatchObject({ data: { reason: { kind: 'error' } } })
    const reason = (ended?.data as { reason: { error: { code: string; message: string } } }).reason
    expect(reason.error.code).toBe(MODEL_CHAIN_EXHAUSTED_CODE)
    expect(reason.error.message).toContain('mock/alpha')
    expect(reason.error.message).toContain('mock/beta')
  })
})

describe('stall retry cursor and shared step budget', () => {
  it('tries the earlier members when the last named member stalls after output', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const adapter = new MockAdapter([
      {
        hangAfter: [
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'text-delta', index: 0, text: 'partial from gamma' },
        ],
      },
      textResponse('answered by alpha'),
    ])
    const ctx = await harness(adapter, { firstByteTimeoutMs: 50, idleTimeoutMs: 50, chainRetryBudgetMs: 0 })
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'stable'
        ? { id, links: [
          { provider: 'mock', model: 'alpha' },
          { provider: 'mock', model: 'beta' },
          { provider: 'mock', model: 'gamma' },
        ] }
        : undefined,
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('stall-named-last'), {
      provider: 'mock', model: 'gamma', chain: 'stable',
    })
    send(agent)
    await agent.whenIdle()
    expect(adapter.requests.map(request => request.model)).toEqual(['gamma', 'alpha'])
    const events = agent.session.snapshotEvents()
    expect(events.find(event => event.type === LLM_CHAIN_SWITCHED_EVENT)?.data).toMatchObject({
      from: { provider: 'mock', model: 'gamma' },
      to: { provider: 'mock', model: 'alpha' },
    })
    expect(events.find(event => event.type === 'assistant/message')).toMatchObject({
      data: { message: { source: { provider: 'mock', model: 'alpha' } } },
    })
    expect(events.find(event => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'completed' } },
    })
  })

  it('advances from the member that actually ran after an internal escalation stall', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const adapter = new MockAdapter([
      () => { throw new LlmError('rate limited', 'RATE_LIMIT') },
      {
        hangAfter: [
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'text-delta', index: 0, text: 'partial from alpha' },
        ],
      },
      textResponse('answered by beta'),
    ])
    const ctx = await harness(adapter, { firstByteTimeoutMs: 50, idleTimeoutMs: 50, chainRetryBudgetMs: 0 })
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'stable'
        ? { id, links: [
          { provider: 'mock', model: 'alpha' },
          { provider: 'mock', model: 'beta' },
          { provider: 'mock', model: 'gamma' },
        ] }
        : undefined,
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('stall-actual-member'), {
      provider: 'mock', model: 'gamma', chain: 'stable',
    })
    send(agent)
    await agent.whenIdle()
    expect(adapter.requests.map(request => request.model)).toEqual(['gamma', 'alpha', 'beta'])
    expect(agent.session.snapshotEvents().find(event => event.type === 'assistant/message')).toMatchObject({
      data: { message: { source: { provider: 'mock', model: 'beta' } } },
    })
  })

  it('does not grant a retried step a fresh active-call budget', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const calls: string[] = []
    class NeverAdapter extends MockAdapter {
      override async * stream(options: import('@deepseek-ai/dsh-llm').GenerateOptions) {
        calls.push(options.model)
        this.requests.push(options)
        await new Promise<never>(() => {})
      }
    }
    const adapter = new NeverAdapter([textResponse('never')])
    const ctx = await harness(adapter, {
      chainAttemptBudgetMs: 30,
      firstByteTimeoutMs: 30,
      chainRetryBudgetMs: 0,
      chainRounds: 1,
    })
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'stable'
        ? { id, links: [
          { provider: 'mock', model: 'alpha' },
          { provider: 'mock', model: 'beta' },
        ] }
        : undefined,
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('shared-step-budget'), {
      provider: 'mock', model: 'alpha', chain: 'stable',
    })
    let retries = 0
    ctx.on('agent/request-error', async () => {
      retries += 1
      return retries === 1 ? { kind: 'retry' as const, sameRoute: true as const } : undefined
    })
    send(agent)
    await agent.whenIdle()
    expect(calls).toEqual(['alpha'])
    expect(retries).toBeGreaterThanOrEqual(1)
  })

  it('keeps a deliberate quota-park wait outside the active-call budget', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const adapter = new MockAdapter([
      () => { throw new LlmError('parked route', 'MIDDLEWARE_FAILURE') },
      textResponse('after park'),
    ])
    const ctx = await harness(adapter, {
      chainAttemptBudgetMs: 60,
      firstByteTimeoutMs: 60,
      chainRetryBudgetMs: 0,
    })
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'stable'
        ? { id, links: [{ provider: 'mock', model: 'alpha' }] }
        : undefined,
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('parked-budget'), {
      provider: 'mock', model: 'alpha', chain: 'stable',
    })
    let retries = 0
    ctx.on('agent/request-error', async () => {
      retries += 1
      await new Promise(resolve => setTimeout(resolve, 90))
      return { kind: 'retry' as const, sameRoute: true as const }
    })
    send(agent)
    await agent.whenIdle()
    expect(retries).toBe(1)
    expect(adapter.requests.map(request => request.model)).toEqual(['alpha', 'alpha'])
    expect(agent.session.snapshotEvents().find(event => event.type === 'assistant/message')).toMatchObject({
      data: { message: { source: { provider: 'mock', model: 'alpha' } } },
    })
  })
})

describe('retry after the whole group was tried', () => {
  const group = {
    resolve: (id: string) => id === 'stable'
      ? { id, links: [
        { provider: 'mock', model: 'alpha' },
        { provider: 'mock', model: 'beta' },
        { provider: 'mock', model: 'gamma' },
      ] }
      : undefined,
  } satisfies ModelChainResolver

  /** Every member is limited in the first pass; afterwards only beta answers. */
  class RecoveringAdapter extends MockAdapter {
    readonly calls: string[] = []
    override async * stream(options: import('@deepseek-ai/dsh-llm').GenerateOptions) {
      this.calls.push(options.model)
      if (this.calls.length <= 3 || options.model !== 'beta') throw new LlmError('limited', 'RATE_LIMIT')
      yield* textResponse('beta recovered')
    }
  }

  for (const sameRoute of [true, false]) {
    it(`tries every member again after ${sameRoute ? 'a quota wait' : 'a normal retry'}`, async () => {
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      const adapter = new RecoveringAdapter([])
      const ctx = await harness(adapter, { chainRetryBudgetMs: 0, chainRounds: 1 })
      ctx.provide('modelChains', group)
      const agent = await ctx.agentLoop.create(SessionId(`group-again-${String(sameRoute)}`), {
        provider: 'mock', model: 'alpha', chain: 'stable',
      })
      let retries = 0
      ctx.on('agent/request-error', async () => {
        retries += 1
        if (retries > 1) return undefined
        return sameRoute ? { kind: 'retry' as const, sameRoute: true as const } : { kind: 'retry' as const }
      })
      send(agent)
      await agent.whenIdle()
      expect(adapter.calls.slice(0, 3)).toEqual(['alpha', 'beta', 'gamma'])
      expect(adapter.calls.slice(3)).toContain('beta')
      expect(agent.session.snapshotEvents().find(event => event.type === 'assistant/message')).toMatchObject({
        data: { message: { source: { provider: 'mock', model: 'beta' } } },
      })
    })
  }
})

describe('group that resolves only on the retry', () => {
  it('keeps the recovery record away from the adapter and usable by the next attempt', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const adapter = new MockAdapter([fail('limited', 'RATE_LIMIT'), textResponse('ok')])
    const ctx = await harness(adapter, { chainRetryBudgetMs: 0, chainRounds: 1 })
    let ready = false
    ctx.provide('modelChains', {
      resolve: (id: string) => ready && id === 'stable'
        ? { id, links: [{ provider: 'mock', model: 'alpha' }, { provider: 'mock', model: 'beta' }] }
        : undefined,
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('group-late'), {
      provider: 'mock', model: 'alpha', chain: 'stable',
    })
    ctx.on('agent/request-error', async () => {
      if (ready) return undefined
      ready = true
      return { kind: 'retry' as const, sameRoute: true as const }
    })
    send(agent)
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(2)
    for (const request of adapter.requests) expect(request).not.toHaveProperty('chainRecovery')
    expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'completed' } },
    })
  })
})

describe('search budget edges', () => {
  const pair = {
    resolve: (id: string) => id === 'stable'
      ? { id, links: [{ provider: 'mock', model: 'alpha' }, { provider: 'mock', model: 'beta' }] }
      : undefined,
  } satisfies ModelChainResolver

  it('still runs a member when both the first-byte limit and the total budget are off', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter, {
      firstByteTimeoutMs: 0, chainAttemptBudgetMs: 0, chainRetryBudgetMs: 0, chainRounds: 1,
    })
    ctx.provide('modelChains', pair)
    const agent = await ctx.agentLoop.create(SessionId('limits-off'), {
      provider: 'mock', model: 'alpha', chain: 'stable',
    })
    send(agent)
    await agent.whenIdle()
    expect(adapter.requests.map(request => request.model)).toEqual(['alpha'])
    expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'completed' } },
    })
  })

  it('does not start another member on the sliver an early timer leaves', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    let now = 1_000
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      const calls: string[] = []
      class SliverAdapter extends MockAdapter {
        override async * stream(options: import('@deepseek-ai/dsh-llm').GenerateOptions) {
          calls.push(options.model)
          now = 1_000 + 30 - 0.04
          throw new LlmError('limited', 'RATE_LIMIT')
          yield* textResponse('never')
        }
      }
      const ctx = await harness(new SliverAdapter([]), {
        firstByteTimeoutMs: 30, chainAttemptBudgetMs: 30, chainRetryBudgetMs: 0, chainRounds: 1,
      })
      ctx.provide('modelChains', pair)
      const agent = await ctx.agentLoop.create(SessionId('sliver'), {
        provider: 'mock', model: 'alpha', chain: 'stable',
      })
      send(agent)
      await agent.whenIdle()
      expect(calls).toEqual(['alpha'])
    } finally {
      clock.mockRestore()
    }
  })
})

describe('default group intent recording', () => {
  it('records the group-only intent at the first request, never on open or resume', async () => {
    const adapter = new MockAdapter([textResponse('ok'), textResponse('ok again')])
    const ctx = await harness(adapter)
    const intent = { provider: '', model: '', chain: 'free' }
    const agent = await ctx.agentLoop.create(SessionId('group-intent'), {
      provider: 'mock',
      model: 'alpha',
      chain: 'free',
      groupIntent: () => intent,
    })
    // Opening a blank chat writes nothing.
    expect(agent.session.snapshotEvents()).toEqual([])
    send(agent)
    await agent.whenIdle()
    const events = agent.session.snapshotEvents()
    const selectionIndex = events.findIndex(event => event.type === 'model/selection')
    const headerIndex = events.findIndex(event => event.type === 'request/header')
    expect(selectionIndex).toBeGreaterThanOrEqual(0)
    expect(selectionIndex).toBeLessThan(headerIndex)
    expect(events[selectionIndex]).toMatchObject({ type: 'model/selection', data: intent })
    expect(events[headerIndex]).toMatchObject({
      type: 'request/header',
      data: { header: { config: { provider: 'mock', model: 'alpha', chain: 'free' } } },
    })
    expect(ctx.sessionProjections.snapshot(agent.session).values.modelSelection).toMatchObject({
      lastUsed: intent,
      next: intent,
    })
    // A second turn keeps the single durable group intent.
    send(agent)
    await agent.whenIdle()
    expect(agent.session.snapshotEvents().filter(event => event.type === 'model/selection')).toHaveLength(1)
  })

  it('records a stored default effort with the group intent', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    const intent = { provider: '', model: '', chain: 'free', reasoningEffort: ReasoningEffortId('max') }
    const agent = await ctx.agentLoop.create(SessionId('group-intent-effort'), {
      provider: 'mock',
      model: 'alpha',
      chain: 'free',
      groupIntent: () => intent,
    })
    send(agent)
    await agent.whenIdle()
    expect(agent.session.snapshotEvents().find(event => event.type === 'model/selection')?.data)
      .toEqual(intent)
  })
})

describe('group effort header match', () => {
  const levels = {
    efforts: [
      { id: ReasoningEffortId('low'), name: 'Low' },
      { id: ReasoningEffortId('high'), name: 'High' },
      { id: ReasoningEffortId('max'), name: 'Max' },
    ],
  }
  it('records the operator effort in the header when the start member offers it', async () => {
    const adapter = new MockAdapter([textResponse('ok')], levels)
    const ctx = await harness(adapter)
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { id, links: [{ provider: 'mock', model: 'alpha', effort: 'high' }, { provider: 'mock', model: 'beta' }] }
        : undefined,
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('effort-header-operator'), {
      provider: 'mock', model: 'alpha', chain: 'free', reasoningEffort: ReasoningEffortId('low'),
    })
    send(agent)
    await agent.whenIdle()
    const header = agent.session.snapshotEvents().find(event => event.type === 'request/header')
    expect(header?.type === 'request/header' && header.data.header.config.reasoningEffort).toBe('low')
    expect(header?.type === 'request/header' && header.data.header.adapterDefaults?.reasoningEffort).toBeUndefined()
    expect(adapter.requests[0]?.reasoningEffort).toBe('low')
  })

  it('records the link effort as an adapter default when the start member cannot offer the operator effort', async () => {
    const adapter = new MockAdapter([textResponse('ok')], levels)
    const ctx = await harness(adapter)
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { id, links: [{ provider: 'mock', model: 'alpha', effort: 'high' }, { provider: 'mock', model: 'beta' }] }
        : undefined,
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('effort-header-link'), {
      provider: 'mock', model: 'alpha', chain: 'free', reasoningEffort: ReasoningEffortId('standard' as never),
    })
    send(agent)
    await agent.whenIdle()
    const header = agent.session.snapshotEvents().find(event => event.type === 'request/header')
    expect(header?.type === 'request/header' && header.data.header.config.reasoningEffort).toBe('high')
    expect(header?.type === 'request/header' && header.data.header.adapterDefaults?.reasoningEffort).toBe(true)
    expect(adapter.requests[0]?.reasoningEffort).toBe('high')
  })
})

describe('group-only selection rescue', () => {
  it('keeps the group-only selection when an unusable head falls back to another member', async () => {
    const adapter = new DeadRouteAdapter([textResponse('ok')], new Set(['alpha']))
    const ctx = await harness(adapter)
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { id, links: [{ provider: 'mock', model: 'alpha' }, { provider: 'mock', model: 'beta' }] }
        : undefined,
    } satisfies ModelChainResolver)
    const agent = await ctx.agentLoop.create(SessionId('group-rescue-members'), {
      provider: 'mock',
      model: 'alpha',
      chain: 'free',
      groupIntent: () => ({ provider: '', model: '', chain: 'free' }),
      resolveGroupHead: () => ({ provider: 'mock', model: 'beta' }),
    })
    send(agent)
    await agent.whenIdle()
    const events = agent.session.snapshotEvents()
    const selections = events.filter(event => event.type === 'model/selection')
    expect(selections).toHaveLength(1)
    expect(selections[0]?.data).toEqual({ provider: '', model: '', chain: 'free' })
    expect(events.find(event => event.type === 'request/header')).toMatchObject({
      data: { header: { config: { provider: 'mock', model: 'beta', chain: 'free' } } },
    })
    expect(agent.model.current()).toMatchObject({ provider: 'mock', model: 'beta', chain: 'free' })
  })

  it('keeps the group-only selection while a declared group is still loading', async () => {
    const adapter = new DeadRouteAdapter([textResponse('ok')], new Set(['alpha']))
    const ctx = await harness(adapter)
    // A selector group resolves no links until the catalogue loads, but it is declared.
    ctx.provide('modelChains', {
      resolve: () => undefined,
      declared: (id: string) => id === 'free',
    } satisfies ModelChainResolver)
    const { agent } = await ctx.agents.create({
      sessionId: SessionId('group-rescue-loading'),
      agentOptions: {
        provider: 'mock',
        model: 'beta',
        chain: 'free',
        resolveGroupHead: () => ({ provider: 'mock', model: 'alpha' }),
      },
      setup: (_ctx, created) => {
        created.model.select({ provider: '', model: '', chain: 'free' })
      },
    })
    send(agent)
    await agent.whenIdle()
    const events = agent.session.snapshotEvents()
    expect(events.find(event => event.type === 'request/header')).toMatchObject({
      data: { header: { config: { provider: 'mock', model: 'beta' } } },
    })
    const selections = events.filter(event => event.type === 'model/selection')
    expect(selections.at(-1)?.data).toEqual({ provider: '', model: '', chain: 'free' })
  })

  it('records the concrete fallback route when the group itself is empty', async () => {
    const adapter = new DeadRouteAdapter([textResponse('ok')], new Set(['alpha']))
    const ctx = await harness(adapter)
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'ghost' ? { id, links: [] } : undefined,
    } satisfies ModelChainResolver)
    const { agent } = await ctx.agents.create({
      sessionId: SessionId('group-rescue-empty'),
      agentOptions: {
        provider: 'mock',
        model: 'beta',
        chain: 'ghost',
        resolveGroupHead: (chain: string) => chain === 'ghost'
          ? { provider: 'mock', model: 'alpha' }
          : undefined,
      },
      setup: (_ctx, created) => {
        created.model.select({ provider: '', model: '', chain: 'ghost' })
      },
    })
    send(agent)
    await agent.whenIdle()
    const selections = agent.session.snapshotEvents().filter(event => event.type === 'model/selection')
    expect(selections.at(-1)?.data).toEqual({ provider: 'mock', model: 'beta' })
  })
})

describe('live default model options', () => {
  it('starts the second request at another member once the first is cooling', async () => {
    const adapter = new MockAdapter([textResponse('first'), textResponse('second')])
    const ctx = await harness(adapter)
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { id, links: [{ provider: 'mock', model: 'alpha' }, { provider: 'mock', model: 'beta' }] }
        : undefined,
    } satisfies ModelChainResolver)
    const source = {
      currentSelection: () => ({ provider: 'mock', model: 'alpha', chain: 'free' }),
      currentStoredSelection: () => ({ provider: '', model: '', chain: 'free' }),
    }
    const options = liveDefaultModelOptions(ctx, source)
    const agent = await ctx.agentLoop.create(SessionId('live-group-options'), options)
    send(agent)
    await agent.whenIdle()
    expect(adapter.requests.map(request => request.model)).toEqual(['alpha'])
    vi.spyOn(ctx.llm, 'routeHealth').mockReturnValue([
      { provider: 'mock', model: 'alpha', coolingUntil: Date.now() + 60_000 },
    ] as never)
    send(agent)
    await agent.whenIdle()
    expect(adapter.requests.map(request => request.model)).toEqual(['alpha', 'beta'])
    expect(agent.session.snapshotEvents().find(event => event.type === 'request/header')).toMatchObject({
      data: { header: { config: { provider: 'mock', model: 'alpha', chain: 'free' } } },
    })
    expect(agent.session.snapshotEvents().filter(event => event.type === 'model/selection'))
      .toHaveLength(1)
  })
})
