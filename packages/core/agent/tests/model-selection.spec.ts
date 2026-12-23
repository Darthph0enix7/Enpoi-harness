import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import {
  AgentModel,
  agentEvents,
  liveDefaultModelOptions,
  installModelSelection,
  modelSelectionProjectionDefinition,
  type Agent,
  type ModelSelection,
  type ModelSelectionProjectionState,
  type ModelSelectionRef,
} from '../src/index.ts'
import {
  createUserMessage,
  ReasoningEffortId,
  type LlmCallConfig,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import { Session, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'

const SIGNAL = new AbortController().signal
const INPUT = createUserMessage({
  content: [{ type: 'text', text: 'continue' }],
  source: { kind: 'user' },
})
/** Route the loop would announce for a step; this spec asserts no notice is appended, so it stays constant. */
const STEP_SELECTION: ModelSelection = { provider: 'alpha', model: 'a1' }

function createAgent(): Agent {
  return { session: Session.create(SessionId('model-selection')) } as Agent
}

async function switchHarness(current: ModelSelection, previous?: ModelSelection) {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  const selection: ModelSelectionRef = { current, assembled: undefined }
  const dispose = installModelSelection(ctx, selection)
  const agent = createAgent()
  if (previous !== undefined) {
    agent.session.append('request/header', { header: { config: previous }, reason: 'initial' })
  }
  await ctx.systemPrompt.assemble()
  return { agent, ctx, dispose, selection }
}

async function preStep(
  ctx: Context,
  agent: Agent,
  {
    messages = [INPUT],
    offered = [INPUT],
    step = 1,
    signal = SIGNAL,
  }: {
    messages?: UserMessage[]
    offered?: UserMessage[]
    step?: number
    signal?: AbortSignal
  } = {},
) {
  return agentEvents(ctx, agent).waterfall(
    'agent/pre-step',
    { turn: 1, step, messages: offered, signal, modelSelection: STEP_SELECTION },
    () => Promise.resolve({ kind: 'enter' as const, messages }),
  )
}

describe('installModelSelection()', () => {
  it('snapshots prompt variables and request routing together, then disposes its listeners', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    const selection: ModelSelectionRef = { current: undefined, assembled: undefined }
    const dispose = installModelSelection(ctx, selection)
    const agent = createAgent()
    const seed: LlmCallConfig = { provider: 'seed', model: 'seed', temperature: 0.2 }
    const signal = new AbortController().signal

    expect((await ctx.systemPrompt.assemble()).variables).toEqual({})
    await expect(agentEvents(ctx, agent).waterfall(
      'agent/request', { turn: 1, step: 0, signal }, () => Promise.resolve(seed),
    )).resolves.toBe(seed)

    selection.current = {
      provider: 'alpha',
      model: 'a1',
      reasoningEffort: ReasoningEffortId('high'),
    }
    expect((await ctx.systemPrompt.assemble()).variables).toMatchObject({ provider: 'alpha', model: 'a1' })
    selection.current = { provider: 'beta', model: 'b1' }
    await expect(agentEvents(ctx, agent).waterfall(
      'agent/request', { turn: 1, step: 0, signal }, () => Promise.resolve(seed),
    )).resolves.toEqual({
      provider: 'alpha',
      model: 'a1',
      reasoningEffort: ReasoningEffortId('high'),
      temperature: 0.2,
    })

    expect((await ctx.systemPrompt.assemble()).variables).toMatchObject({ provider: 'beta', model: 'b1' })
    const inherited: LlmCallConfig = {
      provider: 'alpha',
      model: 'a1',
      reasoningEffort: ReasoningEffortId('max'),
      temperature: 0.2,
    }
    await expect(agentEvents(ctx, agent).waterfall(
      'agent/request', { turn: 1, step: 1, signal }, () => Promise.resolve(inherited),
    )).resolves.toEqual({ provider: 'beta', model: 'b1', temperature: 0.2 })

    dispose()
    expect((await ctx.systemPrompt.assemble()).variables).toEqual({})
    await expect(agentEvents(ctx, agent).waterfall(
      'agent/request', { turn: 2, step: 0, signal }, () => Promise.resolve(seed),
    )).resolves.toBe(seed)
    await ctx.fiber.dispose()
  })

  it('applies same-provider and cross-provider route changes without appending a notice', async () => {
    const { agent, ctx, dispose, selection } = await switchHarness(
      { provider: 'alpha', model: 'a1' },
      { provider: 'alpha', model: 'a0' },
    )
    await expect(preStep(ctx, agent)).resolves.toMatchObject({ messages: [INPUT] })

    selection.current = { provider: 'beta', model: 'b1' }
    await ctx.systemPrompt.assemble()
    selection.current = { provider: 'alpha', model: 'a2' }
    await expect(preStep(ctx, agent)).resolves.toMatchObject({ messages: [INPUT] })
    await ctx.systemPrompt.assemble()
    await expect(preStep(ctx, agent)).resolves.toMatchObject({ messages: [INPUT] })

    dispose()
    await ctx.fiber.dispose()
  })

  it('leaves initial, same-route, effort-only, rejected, aborted, or disposed steps unchanged', async () => {
    const { agent, ctx, dispose, selection } = await switchHarness({ provider: 'alpha', model: 'a0' })
    await expect(preStep(ctx, agent)).resolves.toMatchObject({ kind: 'enter', messages: [INPUT] })
    agent.session.append('request/header', {
      header: { config: { provider: 'alpha', model: 'a0' } }, reason: 'initial',
    })
    selection.current = {
      provider: 'alpha',
      model: 'a0',
      reasoningEffort: ReasoningEffortId('high'),
    }
    await ctx.systemPrompt.assemble()
    await expect(preStep(ctx, agent)).resolves.toMatchObject({ kind: 'enter', messages: [INPUT] })

    selection.current = { provider: 'alpha', model: 'a1' }
    await ctx.systemPrompt.assemble()
    const rejected = await agentEvents(ctx, agent).waterfall(
      'agent/pre-step',
      { turn: 1, step: 1, messages: [], signal: SIGNAL, modelSelection: STEP_SELECTION },
      () => Promise.resolve({ kind: 'reject' as const }),
    )
    expect(rejected).toEqual({ kind: 'reject' })
    const aborted = new AbortController()
    aborted.abort()
    await expect(preStep(ctx, agent, { signal: aborted.signal })).resolves.toMatchObject({ messages: [INPUT] })

    dispose()
    await expect(preStep(ctx, agent)).resolves.toMatchObject({ kind: 'enter', messages: [INPUT] })
    await ctx.fiber.dispose()
  })

  it('routes an assigned model group with the selection and clears an inherited group', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    const selection: ModelSelectionRef = { current: undefined, assembled: undefined }
    installModelSelection(ctx, selection)
    const agent = createAgent()
    const signal = new AbortController().signal

    selection.current = { provider: 'alpha', model: 'a1', chain: 'stable' }
    await ctx.systemPrompt.assemble()
    const inherited = { provider: 'seed', model: 'seed', chain: 'inherited' }
    await expect(agentEvents(ctx, agent).waterfall(
      'agent/request', { turn: 1, step: 0, signal },
      () => Promise.resolve(inherited as LlmCallConfig),
    )).resolves.toEqual({ provider: 'alpha', model: 'a1', chain: 'stable' })

    selection.current = { provider: 'beta', model: 'b1' }
    await ctx.systemPrompt.assemble()
    await expect(agentEvents(ctx, agent).waterfall(
      'agent/request', { turn: 1, step: 1, signal },
      () => Promise.resolve({ provider: 'alpha', model: 'a1', chain: 'stable' } as LlmCallConfig),
    )).resolves.toEqual({ provider: 'beta', model: 'b1' })

    await ctx.fiber.dispose()
  })

  it('pins the step modelSelection passed to assembly instead of re-reading the live selection', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    const selection: ModelSelectionRef = {
      current: { provider: 'alpha', model: 'a1' },
      assembled: undefined,
    }
    installModelSelection(ctx, selection)
    const agent = createAgent()
    const signal = new AbortController().signal

    const assembled = await ctx.systemPrompt.assemble({
      modelSelection: { provider: 'alpha', model: 'a2' },
    })
    expect(assembled.variables).toMatchObject({ provider: 'alpha', model: 'a2' })
    await expect(agentEvents(ctx, agent).waterfall(
      'agent/request', { turn: 1, step: 0, signal },
      () => Promise.resolve({ provider: 'seed', model: 'seed' } as LlmCallConfig),
    )).resolves.toEqual({ provider: 'alpha', model: 'a2' })
    await ctx.fiber.dispose()
  })

  it('resolves a group head without promoting its link effort into a selection effort', async () => {
    const ctx = new Context()
    const options = liveDefaultModelOptions(
      {
        get: (name: string) => name === 'modelChains'
          ? { resolve: () => ({ links: [{ provider: 'kilo', model: 'member/free', effort: 'high' }] }) }
          : undefined,
      },
      { currentSelection: () => ({ provider: 'kilo', model: 'member/free' }) },
    )
    expect(options.resolveGroupHead?.('free')).toEqual({ provider: 'kilo', model: 'member/free' })
    expect(ctx).toBeInstanceOf(Context)
    await ctx.fiber.dispose()
  })

  it('passes empty no-call decisions and tool continuations through unchanged', async () => {
    const { agent, ctx } = await switchHarness(
      { provider: 'alpha', model: 'a1' },
      { provider: 'alpha', model: 'a0' },
    )
    await expect(preStep(ctx, agent, { messages: [] })).resolves.toEqual({ kind: 'enter', messages: [] })
    await expect(preStep(ctx, agent, { messages: [], step: 2 })).resolves.toEqual({ kind: 'enter', messages: [] })
    await expect(preStep(ctx, agent, { messages: [], offered: [], step: 2 })).resolves.toEqual({ kind: 'enter', messages: [] })
    await ctx.fiber.dispose()
  })
})

describe('modelSelectionProjectionDefinition', () => {
  const empty: ModelSelectionProjectionState = { lastUsed: null, pending: null }
  const header = (config: LlmCallConfig, adapterDefaults?: { reasoningEffort?: boolean }): SessionEvent => ({
    type: 'request/header',
    data: {
      header: { config, ...(adapterDefaults === undefined ? {} : { adapterDefaults }) },
    },
  } as unknown as SessionEvent)

  it('records an explicitly chosen effort on the request header', () => {
    const state = modelSelectionProjectionDefinition.apply(empty, header({
      provider: 'alpha',
      model: 'a1',
      reasoningEffort: ReasoningEffortId('high'),
    }))
    expect(state.lastUsed).toEqual({
      provider: 'alpha',
      model: 'a1',
      reasoningEffort: ReasoningEffortId('high'),
    })
    expect(state.pending).toBeNull()
  })

  it('omits an effort the adapter defaulted so the client shows the live default', () => {
    const state = modelSelectionProjectionDefinition.apply(empty, header({
      provider: 'alpha',
      model: 'a1',
      reasoningEffort: ReasoningEffortId('high'),
    }, { reasoningEffort: true }))
    // Omitting, not pinning: a consumer that stored `high` would keep showing
    // it after the installed adapter's default moved. The client resolves the
    // displayed effort from the catalogue default instead.
    expect(state.lastUsed).toEqual({ provider: 'alpha', model: 'a1' })
  })

  it('retires a matching pending selection and keeps an effort-only difference', () => {
    const chosen = modelSelectionProjectionDefinition.apply(empty, {
      type: 'model/selection',
      data: { provider: 'alpha', model: 'a1', reasoningEffort: ReasoningEffortId('max') },
    } as unknown as SessionEvent)
    expect(chosen.pending).toEqual({
      provider: 'alpha',
      model: 'a1',
      reasoningEffort: ReasoningEffortId('max'),
    })
    const retired = modelSelectionProjectionDefinition.apply(chosen, header({
      provider: 'alpha',
      model: 'a1',
      reasoningEffort: ReasoningEffortId('max'),
    }))
    expect(retired).toEqual({
      lastUsed: { provider: 'alpha', model: 'a1', reasoningEffort: ReasoningEffortId('max') },
      pending: null,
    })
    // An effort-only change is not the same selection; it stays pending.
    const effortOnly = modelSelectionProjectionDefinition.apply(retired, header({
      provider: 'alpha',
      model: 'a1',
      reasoningEffort: ReasoningEffortId('low'),
    }))
    expect(effortOnly.pending).toBeNull()
    expect(effortOnly.lastUsed).toEqual({
      provider: 'alpha',
      model: 'a1',
      reasoningEffort: ReasoningEffortId('low'),
    })
  })
})

describe('group-only selection intent', () => {
  const empty: ModelSelectionProjectionState = { lastUsed: null, pending: null }
  const header = (provider: string, model: string, chain: string): SessionEvent => ({
    type: 'request/header',
    data: { header: { config: { provider, model, chain } } },
  } as unknown as SessionEvent)

  it('keeps the group-only selection across every request header on the chain', () => {
    const pending = modelSelectionProjectionDefinition.apply(empty, {
      type: 'model/selection',
      data: { provider: '', model: '', chain: 'free' },
    } as unknown as SessionEvent)
    expect(pending.pending).toEqual({ provider: '', model: '', chain: 'free' })
    const first = modelSelectionProjectionDefinition.apply(pending, header('kilo', 'first/free', 'free'))
    expect(first).toEqual({ lastUsed: { provider: '', model: '', chain: 'free' }, pending: null })
    // A later request on another member of the same group keeps the intent.
    const second = modelSelectionProjectionDefinition.apply(first, header('kilo', 'second/free', 'free'))
    expect(second).toEqual(first)
  })

  it('resolves a group-only recorded selection live on every read', async () => {
    let head = { provider: 'kilo', model: 'first/free' }
    const session = Session.create(SessionId('group-model'))
    const projection = await ctxProjection()
    const model = new AgentModel(
      () => projection.stateOf(session),
      session,
      { resolveGroupHead: () => head },
    )
    model.select({ provider: '', model: '', chain: 'free' })
    expect(model.current()).toEqual({ provider: 'kilo', model: 'first/free', chain: 'free' })
    head = { provider: 'kilo', model: 'second/free' }
    expect(model.current()).toEqual({ provider: 'kilo', model: 'second/free', chain: 'free' })
  })

  it('keeps an explicit member pick inside a group as that member', () => {
    const pending = modelSelectionProjectionDefinition.apply(empty, {
      type: 'model/selection',
      data: { provider: 'kilo', model: 'first/free', chain: 'free' },
    } as unknown as SessionEvent)
    const used = modelSelectionProjectionDefinition.apply(pending, header('kilo', 'first/free', 'free'))
    expect(used).toEqual({
      lastUsed: { provider: 'kilo', model: 'first/free', chain: 'free' },
      pending: null,
    })
  })
})

async function ctxProjection() {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  const projection = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
  return projection
}
