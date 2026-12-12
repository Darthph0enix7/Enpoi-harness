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

function contextSettings(soft: number): string {
  return JSON.stringify({
    engine: 'v2',
    budget: { overrides: { [`${MODEL}/${MODEL}`]: { soft, tail: Math.round(soft * 0.2) } } },
  })
}

interface Harness {
  ctx: Context
  agent: Agent
  events: SessionEvent[]
}

async function harness(script: StreamChunk[][], soft = 1_500, injectRuntimeContext = false): Promise<Harness> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.reflect.provide('settings', {
    describe: () => [{
      ns: 'enpoi-orchestration',
      value: { parameters: { context: JSON.parse(contextSettings(soft)) } },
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
      if (injectRuntimeContext && input.turn === 0 && input.call === 1) {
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

  it('folds only the contiguous suffix when a live runtime-context node interleaves a turn', async () => {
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

    // The transaction closed: no orphaned compaction/start without its end.
    const starts = h.events.filter(event => event.type === 'compaction/start')
    const ends = h.events.filter(event => event.type === 'compaction/end')
    expect(starts.length).toBeGreaterThan(0)
    expect(ends).toHaveLength(starts.length)
    // The live runtime-context node survived on the surface.
    const surface = h.agent.session.surface.nodes
      .map(seq => h.agent.session.eventAt(seq))
    expect(surface.some(event => event?.type === 'user/message'
      && event.data.source.kind === 'runtime-context')).toBe(true)
    // The fold compartment is on the surface and the span it replaced contains
    // no live X node.
    const summary = h.events.find(event => event.type === 'compaction/summary')
    expect(summary?.type).toBe('compaction/summary')
    const shadowed = summary?.type === 'compaction/summary' ? summary.data.shadowedSeqs : []
    expect(shadowed.length).toBeGreaterThan(0)
    for (const seq of shadowed) {
      const event = h.agent.session.eventAt(seq)
      expect(event?.type === 'user/message' && event.data.source.kind === 'runtime-context').toBe(false)
    }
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
    expect(telemetry.some(event => event.type === 'compaction/telemetry' && event.data.trigger === 'pressure')).toBe(true)
  })
})
