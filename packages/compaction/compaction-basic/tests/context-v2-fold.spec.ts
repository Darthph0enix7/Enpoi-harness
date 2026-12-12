/**
 * Live v2 fold controller: prepare/hold/apply, Keeper and deterministic paths.
 * The controller is driven directly on a real agent loop + real token meter, so
 * the apply moment is chosen by the test rather than by wall-clock timing.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  ContextV2Fold,
  type KeeperChunkResult,
  type KeeperRunner,
} from '@deepseek-ai/dsh-compaction-basic/src/context-v2-fold.ts'
import { readContextSettings, resolveV2Budget } from '@deepseek-ai/dsh-compaction-basic/src/context-v2.ts'
import {
  createUserMessage,
  LlmAdapter,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmResolvedModelInfo,
  StreamChunk,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { KeeperOutput } from '@deepseek-ai/dsh-context-engine'

const MODEL = 'mock'
const RESULT_TEXT = 'result line '.repeat(100)

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function callChunks(id: string, name: string, args: object): StreamChunk[] {
  const callId = brandString<ToolCallId>(id)
  const argumentsJson = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: argumentsJson },
    {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: callId, name, arguments: argumentsJson },
    },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly script: StreamChunk[][]) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 200_000, source: 'configured', maxInputTokensSource: 'configured' },
      defaultMaxTokens: 2_000,
    })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const next = this.script.shift()
    if (next === undefined) throw new Error('ScriptedAdapter: script exhausted')
    for (const chunk of next) {
      if (options.signal?.aborted === true) throw new Error('aborted')
      yield chunk
    }
  }
}

function contextSettings(soft: number, minWorkingTokens = 0, compartments?: Record<string, unknown>): string {
  return JSON.stringify({
    engine: 'v2',
    budget: { minWorkingTokens, overrides: { [`${MODEL}/${MODEL}`]: { soft, tail: Math.round(soft * 0.2) } } },
    ...compartments === undefined ? {} : { compartments },
  })
}

interface Harness {
  ctx: Context
  agent: Agent
  events: SessionEvent[]
}

async function harness(
  script: StreamChunk[][],
  soft = 1_500,
  injectRuntimeContext = false,
  duplicateRuntimeContext = false,
  minWorkingTokens = 0,
  compartments?: Record<string, unknown>,
): Promise<Harness> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.reflect.provide('settings', {
    describe: () => [{
      ns: 'enpoi-orchestration',
      value: { parameters: { context: JSON.parse(contextSettings(soft, minWorkingTokens, compartments)) } },
    }],
  })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TokenMeter)
  ctx.tools.register(defineContentToolFixture({
    name: 'dig',
    description: 'return a large deterministic result',
    parameters: { turn: { type: 'number' }, call: { type: 'number' } },
    async execute(args, exec) {
      // Inject one live runtime-context node between the turn's foldable L4
      // nodes, the way the profile's per-step runtime-context snapshot does.
      const input = args as { turn?: number; call?: number }
      const inject = injectRuntimeContext && (
        (input.turn === 0 && input.call === 1)
        || (duplicateRuntimeContext && input.turn === 4 && input.call === 0)
      )
      if (inject) {
        exec.agent?.session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: '<system-reminder>live runtime context</system-reminder>' }],
          source: { kind: 'runtime-context' },
        }), { surfaceOp: 'append' })
      }
      return [{ type: 'text', text: RESULT_TEXT }]
    },
  }))
  const adapter = new ScriptedAdapter(script)
  ctx.llm.registerAdapter([MODEL], adapter)
  const events: SessionEvent[] = []
  ctx.on('session/event', (_session, event) => { events.push(event) })
  const agent = await ctx.agentLoop.create(brandString<SessionId>('context-fold'), {
    provider: MODEL,
    model: MODEL,
  })
  return { ctx, agent, events }
}

function turnScript(turns: number, calls = 3): StreamChunk[][] {
  const script: StreamChunk[][] = []
  for (let turn = 0; turn < turns; turn += 1) {
    for (let call = 0; call < calls; call += 1) {
      script.push(callChunks(`t${String(turn)}-c${String(call)}`, 'dig', { turn, call }))
    }
    script.push(textChunks(`answer ${String(turn)}`))
  }
  return script
}

async function drive(h: Harness, turns: number): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    h.agent.followup(createUserMessage({
      content: [{ type: 'text', text: `prompt ${String(turn)}` }],
      source: { kind: 'user' },
    }))
    await h.agent.whenIdle()
  }
}

function budgetOf(h: Harness) {
  const header = h.agent.session.requestHeader()
  if (header === undefined) throw new Error('no request header')
  return resolveV2Budget(h.ctx, {
    window: 200_000,
    outputReserve: 2_000,
    provider: header.config.provider,
    model: header.config.model,
  })
}

interface KeeperChunkLike {
  fromSeq: number
  toSeq: number
  turns: readonly { nodes: readonly { kind: string; seq: number; text: string }[] }[]
}

function keeperOutput(chunk: KeeperChunkLike): KeeperOutput {
  const firstUser = chunk.turns
    .flatMap(turn => turn.nodes)
    .find(node => node.kind === 'U')
  return {
    title: 'Fold of finished work',
    period: { fromSeq: chunk.fromSeq, toSeq: chunk.toSeq },
    summary: ['Finished three tool calls and answered.'],
    userDirectives: firstUser === undefined
      ? []
      : [{ seq: firstUser.seq, quote: firstUser.text, status: 'active' as const }],
    decisions: [],
    changes: [],
    fixes: [],
    openItems: [],
    vision: [],
    memoryCandidates: [],
  }
}

const keeperRunner: KeeperRunner = async (input): Promise<KeeperChunkResult> => ({
  ok: true,
  output: keeperOutput(input.chunk),
  provider: MODEL,
  model: MODEL,
})

const failingRunner: KeeperRunner = async (): Promise<KeeperChunkResult> => ({
  ok: false,
  reason: 'invalid json',
})

describe('context v2 fold controller', () => {
  it('prepares a held fold, runs the Keeper, and applies it at a turn boundary', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)

    expect(await controller.prepare(h.agent, budget, settings, { force: true })).toBe(true)
    expect(h.events.some(event => event.type === 'context/fold-prepared')).toBe(true)
    await controller.whenPrepared(h.agent.session)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)

    const compartments = h.events.filter(event => event.type === 'context/compartment')
    expect(compartments.length).toBeGreaterThan(0)
    expect(compartments.every(event => event.type !== 'context/compartment'
      || event.data.compartment.tier === 'keeper')).toBe(true)
    expect(h.events.some(event => event.type === 'context/keeper-block')).toBe(true)
    expect(h.events.some(event => event.type === 'context/ledger')).toBe(true)
    const surface = h.agent.session.surface.nodes
      .map(seq => h.agent.session.eventAt(seq))
    expect(surface.some(event => event?.type === 'user/message'
      && event.data.source.kind === 'context-compartment')).toBe(true)
  })

  it('falls back to deterministic compartments when the Keeper fails twice', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: failingRunner })
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budget, settings, { force: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    const compartments = h.events.filter(event => event.type === 'context/compartment')
    expect(compartments.length).toBeGreaterThan(0)
    expect(compartments.every(event => event.type !== 'context/compartment'
      || (event.data.compartment.tier === 'deterministic' && event.data.compartment.deterministic))).toBe(true)
  })

  it('keeps the user prompt verbatim when a live runtime-context node interleaves a turn', async () => {
    const h = await harness(turnScript(3), 1_500, true)
    await drive(h, 3)
    expect(h.events.some(event => event.type === 'user/message'
      && event.data.source.kind === 'runtime-context')).toBe(true)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budget, settings, { force: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    const starts = h.events.filter(event => event.type === 'compaction/start')
    const ends = h.events.filter(event => event.type === 'compaction/end')
    expect(starts.length).toBeGreaterThan(0)
    expect(ends).toHaveLength(starts.length)
    const compartment = h.events.find(event => event.type === 'context/compartment')
    expect(compartment?.type).toBe('context/compartment')
    const body = compartment?.type === 'context/compartment' ? compartment.data.compartment.body : ''
    expect(body).toContain('prompt 0')
    const injected = h.agent.session.surface.nodes
      .map(seq => h.agent.session.eventAt(seq))
      .filter(event => event?.type === 'user/message'
        && event.data.source.kind === 'runtime-context'
        && JSON.stringify(event.data).includes('live runtime context'))
    expect(injected).toHaveLength(1)
  })

  it('does not duplicate a live node that is already present later in the surface', async () => {
    const h = await harness(turnScript(5), 1_500, true, true)
    await drive(h, 5)
    const count = (): number => h.agent.session.surface.nodes
      .map(seq => h.agent.session.eventAt(seq))
      .filter(event => event?.type === 'user/message'
        && event.data.source.kind === 'runtime-context'
        && JSON.stringify(event.data).includes('live runtime context'))
      .length
    expect(count()).toBe(2)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budget, settings, { force: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    expect(count()).toBe(1)
  })

  it('does not fold when the fixed-layer floor leaves no reachable target', async () => {
    // configured soft is far below the fixed-layer floor; the effective target
    // sits above the small surface, so the controller must not fold it away.
    const h = await harness(turnScript(2), 100, false, false, 8_192)
    await drive(h, 2)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budget, settings, { force: true })).toBe(false)
    expect(controller.applyDeterministic(h.agent, budget, settings, 'hard')).toBe(false)
    expect(h.events.some(event => event.type === 'context/fold-prepared')).toBe(false)
  })

  it('tier-merges the oldest compartments inside a fold transaction when L2 is over budget', async () => {
    const h = await harness(turnScript(2), 1_500, false, false, 0, {
      budgetRatio: 0.00001,
      tierMinAgeEpochs: 0,
      tierMaxDepth: 2,
    })
    await drive(h, 2)
    for (const [of, body] of [[[1, 2], 'x'.repeat(4_000)], [[3, 4], 'y'.repeat(4_000)]] as const) {
      h.agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `tier: deterministic\n${body}` }],
        source: { kind: 'context-compartment', of: [...of] },
      }), { surfaceOp: 'append' })
    }
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    const settings = readContextSettings(h.ctx)
    ;(controller as unknown as {
      applyTierMerge: (session: unknown, payload: { soft: number }, runtime: object, settings: unknown) => void
    }).applyTierMerge(h.agent.session, { soft: 1_500 }, {}, settings)
    const merged = h.events.filter(event => event.type === 'context/compartment'
      && (event.data.compartment.tier === 'tier-merged' || event.data.compartment.tier === 'tier-stub'))
    expect(merged.length).toBeGreaterThan(0)
    const surface = h.agent.session.surface.nodes
      .map(seq => h.agent.session.eventAt(seq))
      .filter(event => event?.type === 'user/message'
        && event.data.source.kind === 'context-compartment'
        && JSON.stringify(event.data.source).includes('4'))
    expect(surface.length).toBeGreaterThan(0)
  })

  it('applies deterministic compartments immediately at the hard limit', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(controller.applyDeterministic(h.agent, budget, settings, 'hard')).toBe(true)
    const compartments = h.events.filter(event => event.type === 'context/compartment')
    expect(compartments.length).toBeGreaterThan(0)
    const telemetry = h.events.filter(event => event.type === 'compaction/telemetry')
    expect(telemetry.some(event => event.type === 'compaction/telemetry' && event.data.trigger === 'hard')).toBe(true)
  })
})
