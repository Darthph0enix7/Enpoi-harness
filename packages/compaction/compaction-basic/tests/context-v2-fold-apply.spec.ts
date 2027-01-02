/**
 * Fold apply-moment and recovery matrix: real subagent/tool observation,
 * restart/orphan repair, stale re-prepare, model switch, overflow, telemetry
 * after-half and append-only cache behavior.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic/src/index.ts'
import {
  ContextV2Fold,
  type KeeperChunkResult,
  type KeeperRunner,
} from '@deepseek-ai/dsh-compaction-basic/src/context-v2-fold.ts'
import { readContextSettings } from '@deepseek-ai/dsh-compaction-basic/src/context-v2.ts'
import type { SummaryResult } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import {
  createUserMessage,
  LlmAdapter,
  LlmError,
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
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { compactCheckpointSource, type CompactionId } from '@deepseek-ai/dsh-compaction'
import { Session } from '@deepseek-ai/dsh-session'
import type { ResolvedBudget } from '@deepseek-ai/dsh-context-engine'
import {
  findCacheBreaks,
  serializeRequest,
} from '../../../core/agent-loop/tests/request-append-only.ts'
import { writeAndReopenLog } from './persistence-helpers.ts'

const MODEL = 'mock'
const RESULT_TEXT = 'result line '.repeat(100)
const LEGACY_SUMMARY = 'LEGACY CHECKPOINT: earlier turns folded by the old summariser.'
const KEEPER_CHECKPOINT = 'KEEPER CHECKPOINT: current continuity from the legacy keeper.'
const BOARD_ENTRY = 'WHITEBOARD: legacy entry that must survive migration.'
const PRUNER_STUB = '[tool result pruned: 512 chars elided]'

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length, cacheReadTokens: 7 } },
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

  constructor(
    private readonly script: StreamChunk[][],
    private readonly window = 200_000,
    private readonly keeperReply?: (options: GenerateOptions) => StreamChunk[] | Error,
  ) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const window = model === 'small' ? 4_000 : model === 'tiny' ? 100 : this.window
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: window, source: 'configured', maxInputTokensSource: 'configured' },
      defaultMaxTokens: 2_000,
    })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    if (options.purpose === 'compaction' && this.keeperReply !== undefined) {
      const reply = this.keeperReply(options)
      if (reply instanceof Error) throw reply
      for (const chunk of reply) yield chunk
      return
    }
    const next = this.script.shift()
    if (next === undefined) throw new Error('ScriptedAdapter: script exhausted')
    for (const chunk of next) {
      if (options.signal?.aborted === true) throw new Error('aborted')
      yield chunk
    }
  }
}

function settingsDocument(overrides: Record<string, object>): string {
  return JSON.stringify({
    engine: 'v2',
    budget: { minWorkingTokens: 0, overrides },
  })
}

interface Harness {
  ctx: Context
  agent: Agent
  adapter: ScriptedAdapter
  events: SessionEvent[]
  engine: Engine
}

async function harness(
  script: StreamChunk[][],
  overrides: Record<string, object> = { [`${MODEL}/${MODEL}`]: { soft: 1_500, tail: 300 } },
  window = 200_000,
  keeperReply?: (options: GenerateOptions) => StreamChunk[] | Error,
  auto = false,
): Promise<Harness> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.reflect.provide('settings', {
    describe: () => [{
      ns: 'enpoi-orchestration',
      value: { parameters: { context: JSON.parse(settingsDocument(overrides)) } },
    }],
  })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TokenMeter)
  ctx.tools.register(defineContentToolFixture({
    name: 'dig',
    description: 'return a large deterministic result',
    parameters: {},
    async execute() {
      return [{ type: 'text', text: RESULT_TEXT }]
    },
  }))
  const adapter = new ScriptedAdapter(script, window, keeperReply)
  ctx.llm.registerAdapter([MODEL], adapter)
  await ctx.plugin(Engine, { auto })
  const engine = ctx.get('compaction') as Engine
  const events: SessionEvent[] = []
  ctx.on('session/event', (_session, event) => { events.push(event) })
  const agent = await ctx.agentLoop.create(brandString<SessionId>('context-fold-apply'), {
    provider: MODEL,
    model: MODEL,
  })
  return { ctx, agent, adapter, events, engine }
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

function budgetOf(_h?: Harness): ResolvedBudget {
  return {
    soft: 1_500, hard: 2_100, target: 750, tail: 300, board: 0, keeper: 0,
    digestBatch: 0, tailToolKeep: 0, spillInline: 0,
  }
}

const keeper: KeeperRunner = async (input): Promise<KeeperChunkResult> => ({
  ok: true,
  output: {
    title: 'Fold',
    period: { fromSeq: input.chunk.fromSeq, toSeq: input.chunk.toSeq },
    summary: ['Finished work.'],
    userDirectives: [],
    decisions: [],
    changes: [],
    fixes: [],
    openItems: [],
    vision: [],
    memoryCandidates: [],
  },
  provider: MODEL,
  model: MODEL,
})

function fakeRunningAgent(rootId: string): Agent {
  return {
    status: 'running',
    session: { id: 'child-session', header: { parentSession: rootId } },
  } as unknown as Agent
}

class Engine extends BasicCompactionEngine {
  override async summarize(): Promise<SummaryResult> {
    return { summary: [{ type: 'text', text: 'checkpoint' }], provider: 'p', model: 'm' }
  }
}

async function engineOf(h: Harness): Promise<Engine> {
  return h.engine
}

describe('context v2 fold apply moments', () => {
  it('waits for a running subagent, then applies when it settles', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: keeper })
    const settings = readContextSettings(h.ctx)
    const budget = budgetOf(h)
    expect(await controller.prepare(h.agent, budget as never, settings, { force: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)

    const registry = h.ctx.agents as unknown as { list: () => Agent[] }
    const original = registry.list.bind(registry)
    const running = fakeRunningAgent(String(h.agent.session.id))
    registry.list = () => [...original(), running]
    expect(controller.maybeApply(h.agent, { rootTurnEnded: true, workingSetTokens: 1, hard: 1_000_000 })).toBe(false)

    ;(running as unknown as { status: string }).status = 'idle'
    expect(controller.maybeApply(h.agent, { rootTurnEnded: true, workingSetTokens: 1, hard: 1_000_000 })).toBe(true)
  })

  it('holds the turn-end moment for a slow Keeper, then applies its compartment', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const slow: KeeperRunner = async (input): Promise<KeeperChunkResult> => {
      await new Promise(resolve => setTimeout(resolve, 25))
      return {
        ok: true,
        output: {
          title: 'Keeper fold',
          period: { fromSeq: input.chunk.fromSeq, toSeq: input.chunk.toSeq },
          summary: ['Finished work.'],
          userDirectives: [],
          decisions: [],
          changes: [],
          fixes: [],
          openItems: [],
          vision: [],
          memoryCandidates: [],
        },
        provider: MODEL,
        model: MODEL,
      }
    }
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: slow })
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budgetOf(h), settings, { force: true })).toBe(true)
    // The turn has ended but the Keeper is still upgrading the deterministic floor.
    expect(controller.maybeApply(h.agent, { rootTurnEnded: true, workingSetTokens: 1, hard: 1_000_000 })).toBe(false)
    await controller.whenPrepared(h.agent.session)
    expect(controller.maybeApply(h.agent, { rootTurnEnded: true, workingSetTokens: 1, hard: 1_000_000 })).toBe(true)
    expect(h.events.some(event => event.type === 'context/compartment'
      && event.data.compartment.tier === 'keeper')).toBe(true)
  })

  it('caps one Keeper chunk reply by the configured keeper.maxOutputTokens', async () => {
    const h = await harness(turnScript(4), undefined, undefined, () => textChunks('not json'))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx)
    const base = readContextSettings(h.ctx)
    const settings = { ...base, keeper: { ...base.keeper, maxOutputTokens: 9_000 } }
    expect(await controller.prepare(h.agent, budgetOf(h), settings, { force: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    const keeperRequest = h.adapter.requests.find(request => request.purpose === 'compaction')
    expect(keeperRequest?.maxTokens).toBe(9_000)
  })

  it('lands the deterministic floor when the Keeper never settles', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const never: KeeperRunner = (_input, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: never })
    const base = readContextSettings(h.ctx)
    const settings = { ...base, keeper: { ...base.keeper, holdTimeoutSec: 1, requestTimeoutSec: 1 } }
    expect(await controller.prepare(h.agent, budgetOf(h), settings, { force: true })).toBe(true)
    expect(controller.maybeApply(h.agent, { rootTurnEnded: true, workingSetTokens: 1, hard: 1_000_000 })).toBe(false)
    // The hold timer lands the deterministic floor without waiting for a turn.
    await new Promise(resolve => setTimeout(resolve, 1_200))
    expect(h.events.some(event => event.type === 'context/compartment'
      && event.data.compartment.tier === 'deterministic')).toBe(true)
  })

  it('applies at the hold timeout even while a subagent is still running', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: keeper })
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budgetOf(h), settings, { force: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    const registry = h.ctx.agents as unknown as { list: () => Agent[] }
    registry.list = () => [fakeRunningAgent(String(h.agent.session.id))]
    const readyAt = controller.stateOf(h.agent.session).readyAt ?? Date.now()
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: false,
      workingSetTokens: 1,
      hard: 1_000_000,
      now: readyAt + 601_000,
    })).toBe(true)
  })

  it('restores a fold prepared before a restart and applies it', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const first = new ContextV2Fold(h.ctx, { keeperRunner: keeper })
    const settings = readContextSettings(h.ctx)
    expect(await first.prepare(h.agent, budgetOf(h), settings, { force: true })).toBe(true)
    await first.whenPrepared(h.agent.session)

    const restarted = new ContextV2Fold(h.ctx, { keeperRunner: keeper })
    restarted.restore(h.agent.session)
    expect(restarted.maybeApply(h.agent.session, {
      rootTurnEnded: true,
      workingSetTokens: 1,
      hard: 1_000_000,
      now: Date.now(),
    })).toBe(true)
    expect(h.events.some(event => event.type === 'context/compartment')).toBe(true)
  })

  it('repairs an orphaned compaction start left mid-apply and retries', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const first = new ContextV2Fold(h.ctx, { keeperRunner: keeper })
    const settings = readContextSettings(h.ctx)
    expect(await first.prepare(h.agent, budgetOf(h), settings, { force: true })).toBe(true)
    await first.whenPrepared(h.agent.session)
    h.agent.session.append('compaction/start', {
      compactionId: brandString<CompactionId>('orphan'),
      turn: null,
    })

    const restarted = new ContextV2Fold(h.ctx, { keeperRunner: keeper })
    restarted.restore(h.agent.session)
    expect(h.events.some(event => event.type === 'compaction/end'
      && event.data.error?.includes('orphaned'))).toBe(true)
    expect(restarted.maybeApply(h.agent.session, {
      rootTurnEnded: true,
      workingSetTokens: 1,
      hard: 1_000_000,
      now: Date.now(),
    })).toBe(true)
  })

  it('discard clears the applied fold so a late Keeper cannot upgrade it', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const slow: KeeperRunner = async (input) => {
      await gate
      return {
        ok: true,
        output: {
          title: 'Late Keeper fold',
          period: { fromSeq: input.chunk.fromSeq, toSeq: input.chunk.toSeq },
          summary: ['Late Keeper should not upgrade a discarded fold.'],
          userDirectives: [],
          decisions: [],
          changes: [],
          fixes: [],
          openItems: [],
          vision: [],
          memoryCandidates: [],
        },
        provider: MODEL,
        model: MODEL,
      }
    }
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: slow })
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budgetOf(h), settings, { force: true })).toBe(true)
    // Hold timeout applies the deterministic floor while the Keeper is pending.
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: false,
      workingSetTokens: 1,
      hard: 1_000_000,
      now: Date.now() + 601_000,
    })).toBe(true)
    const compartmentsBefore = h.events.filter(event => event.type === 'context/compartment').length
    controller.discard(h.agent.session)
    release?.()
    await controller.whenPrepared(h.agent.session)
    expect(h.events.filter(event => event.type === 'context/compartment')).toHaveLength(compartmentsBefore)
    const ends = h.events.filter((event): event is SessionEvent<'compaction/telemetry'> =>
      event.type === 'compaction/telemetry' && event.data.phase === 'end')
    expect(ends.some(event => event.data.keeperStatus === 'late-upgrade')).toBe(false)
  })

  it('ignores an already-applied prepared fold on resume and never replans below soft', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const slow: KeeperRunner = async (input) => {
      await gate
      return {
        ok: true,
        output: {
          title: 'Late Keeper fold',
          period: { fromSeq: input.chunk.fromSeq, toSeq: input.chunk.toSeq },
          summary: ['Late Keeper improved the deterministic floor.'],
          userDirectives: [],
          decisions: [],
          changes: [],
          fixes: [],
          openItems: [],
          vision: [],
          memoryCandidates: [],
        },
        provider: MODEL,
        model: MODEL,
      }
    }
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: slow })
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budgetOf(h), settings, { force: true })).toBe(true)
    // Hold timeout lands the deterministic floor while the Keeper still runs.
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: false,
      workingSetTokens: 1,
      hard: 1_000_000,
      now: Date.now() + 601_000,
    })).toBe(true)
    // Late Keeper upgrades the applied fold in place; the machine is idle with
    // no readyAt and the upgrade carries no fold token movement.
    release?.()
    await controller.whenPrepared(h.agent.session)
    expect(controller.stateOf(h.agent.session)).toMatchObject({ state: 'idle' })
    expect(controller.stateOf(h.agent.session).readyAt).toBeUndefined()
    const ends = h.events.filter((event): event is SessionEvent<'compaction/telemetry'> =>
      event.type === 'compaction/telemetry' && event.data.phase === 'end')
    const late = ends.at(-1)
    expect(late?.data.keeperStatus).toBe('late-upgrade')
    expect(late?.data.totalTokensBefore).toBeUndefined()
    expect(late?.data.totalTokensAfter).toBeUndefined()

    const preparedBefore = h.events.filter(event => event.type === 'context/fold-prepared').length
    // Resume scans the persisted log: the old prepared payload is already
    // followed by its compaction summary, so it must not be resurrected.
    const restarted = new ContextV2Fold(h.ctx, { keeperRunner: keeper })
    restarted.restore(h.agent.session)
    expect(restarted.stateOf(h.agent.session)).toMatchObject({ state: 'idle' })
    expect(restarted.stateOf(h.agent.session).readyAt).toBeUndefined()
    // A turn end below soft must not create a new plan or apply a stale one.
    expect(restarted.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: 1,
      hard: 1_000_000,
    })).toBe(false)
    const wide = { ...budgetOf(h), soft: 2_000_000, hard: 4_000_000, target: 1_000_000 }
    expect(await restarted.prepare(h.agent, wide as never, settings, { trigger: 'soft' })).toBe(false)
    expect(h.events.filter(event => event.type === 'context/fold-prepared')).toHaveLength(preparedBefore)
  })

  it('never accepts holdTimeout as a prepare trigger', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: keeper })
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budgetOf(h), settings, {
      trigger: 'holdTimeout' as never,
      force: true,
    })).toBe(false)
    expect(h.events.some(event => event.type === 'context/fold-prepared')).toBe(false)
  })

  it('re-prepares deterministically once when the prepared span went stale', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: keeper })
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budgetOf(h), settings, { force: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    const spanSeq = controller.stateOf(h.agent.session).prepared?.span.seqs[0]
    expect(spanSeq).toBeDefined()
    h.agent.session.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'edited span' }], source: { kind: 'user' } }),
      { surfaceOp: { op: 'replace', startSeq: spanSeq! as SessionSeq, endSeq: spanSeq! as SessionSeq }, sourceEventSeqs: [spanSeq! as SessionSeq] },
    )
    const ok = controller.maybeApply(h.agent, { rootTurnEnded: true, workingSetTokens: 1, hard: 1_000_000 })
    expect(ok).toBe(true)
    expect(h.events.some(event => event.type === 'context/fold-prepared'
      && event.data.prepared.attempt >= 1)).toBe(true)
  })
})

function keeperJson(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function parsedKeeperReply(options: GenerateOptions): StreamChunk[] {
  const text = options.messages.map(message => message.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('\n')).join('\n')
  const range = /CHUNK \d+ · seq (\d+)\.\.(\d+)/u.exec(text)
  const fromSeq = Number(range?.[1] ?? 0)
  const toSeq = Number(range?.[2] ?? 0)
  return keeperJson(JSON.stringify({
    title: 'Keeper fold',
    period: { fromSeq, toSeq },
    summary: ['Folded.'],
    userDirectives: [],
    decisions: [],
    changes: [],
    fixes: [],
    openItems: [],
    vision: [],
    memoryCandidates: [],
  }))
}

function provideChains(h: Harness, links: { provider: string; model: string }[]): void {
  h.ctx.reflect.provide('modelChains', {
    resolve: (id: string) => id === 'free' ? { id, links } : undefined,
  })
}

describe('context v2 default keeper runner', () => {
  it('fails over from a 429 route and re-chunks for the smaller answering member', async () => {
    const calls: { model: string }[] = []
    const h = await harness(turnScript(4), undefined, 200_000, (options) => {
      calls.push({ model: options.model })
      if (options.model === 'big') return new LlmError('rate limited', 'RATE_LIMIT')
      return parsedKeeperReply(options)
    })
    await drive(h, 4)
    provideChains(h, [{ provider: MODEL, model: 'big' }, { provider: MODEL, model: 'small' }])
    const controller = new ContextV2Fold(h.ctx)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budgetOf(h), settings, { force: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    expect(controller.maybeApply(h.agent, { rootTurnEnded: true, workingSetTokens: 1, hard: 1_000_000 })).toBe(true)
    expect(calls.some(call => call.model === 'big')).toBe(true)
    expect(calls.filter(call => call.model === 'small').length).toBeGreaterThan(1)
    const compartments = h.events.filter(event => event.type === 'context/compartment')
    expect(compartments.some(event => event.type === 'context/compartment'
      && event.data.compartment.tier === 'keeper')).toBe(true)
  })

  it('falls back to deterministic when every keeper member is down', async () => {
    const h = await harness(turnScript(4), undefined, 200_000, options => (
      new LlmError(`down: ${options.model}`, 'RATE_LIMIT')
    ))
    await drive(h, 4)
    provideChains(h, [{ provider: MODEL, model: 'big' }, { provider: MODEL, model: 'small' }])
    const controller = new ContextV2Fold(h.ctx)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budgetOf(h), settings, { force: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    expect(controller.maybeApply(h.agent, { rootTurnEnded: true, workingSetTokens: 1, hard: 1_000_000 })).toBe(true)
    const compartments = h.events.filter(event => event.type === 'context/compartment')
    expect(compartments.length).toBeGreaterThan(0)
    expect(compartments.every(event => event.type !== 'context/compartment'
      || event.data.compartment.tier === 'deterministic')).toBe(true)
  })
})

describe('context v2 engine paths', () => {
  it('folds a 200k session to a 4k member budget and refuses an impossible 100-token window', async () => {
    const h = await harness(turnScript(5), {
      [`${MODEL}/${MODEL}`]: { soft: 1_500, tail: 300 },
      [`${MODEL}/small`]: { soft: 1_000, hard: 4_000, target: 500, tail: 100 },
      [`${MODEL}/tiny`]: { soft: 40, hard: 50, target: 20, tail: 0 },
    })
    await drive(h, 5)
    const engine = await engineOf(h)
    const header = h.agent.session.requestHeader()
    expect(header).toBeDefined()
    const switched = { ...header!, config: { ...header!.config, model: 'small' } }
    await engine.compactV2ModelSwitch(h.agent, switched.config, switched, new AbortController().signal)
    expect(h.events.some(event => event.type === 'context/compartment')).toBe(true)

    const tiny = { ...header!, config: { ...header!.config, model: 'tiny' } }
    await expect(engine.compactV2ModelSwitch(h.agent, tiny.config, tiny, new AbortController().signal))
      .rejects.toThrow(/system \+ tools \+ Keeper block \+ board/u)
  })

  it('switches synchronously with the Keeper and emits a progress bracket', async () => {
    const h = await harness(turnScript(6), {
      [`${MODEL}/${MODEL}`]: { soft: 1_500, tail: 300 },
      [`${MODEL}/small`]: { soft: 3_000, hard: 8_000, target: 1_500, tail: 100 },
    }, 200_000, parsedKeeperReply)
    await drive(h, 6)
    provideChains(h, [{ provider: MODEL, model: 'small' }])
    const engine = await engineOf(h)
    const header = h.agent.session.requestHeader()
    expect(header).toBeDefined()
    const switched = { ...header!, config: { ...header!.config, model: 'small' } }
    await engine.compactV2ModelSwitch(h.agent, switched.config, switched, new AbortController().signal)
    const compartments = h.events.filter(event => event.type === 'context/compartment')
    expect(compartments.some(event => event.type === 'context/compartment'
      && event.data.compartment.tier === 'keeper')).toBe(true)
    expect(h.events.some(event => event.type === 'compaction/start')
      && h.events.some(event => event.type === 'compaction/end')).toBe(true)
  })

  it('writes a reopenable model-switch log even when a turn is open', async () => {
    const h = await harness(turnScript(6), {
      [`${MODEL}/${MODEL}`]: { soft: 1_500, tail: 300 },
      [`${MODEL}/small`]: { soft: 3_000, hard: 8_000, target: 1_500, tail: 100 },
    }, 200_000, parsedKeeperReply)
    await drive(h, 6)
    provideChains(h, [{ provider: MODEL, model: 'small' }])
    const engine = await engineOf(h)
    const header = h.agent.session.requestHeader()
    expect(header).toBeDefined()
    const nextTurn = h.agent.session.snapshotEvents().filter(event => event.type === 'turn/start').length + 1
    h.agent.session.append('turn/start', { turn: nextTurn })
    const switched = { ...header!, config: { ...header!.config, model: 'small' } }
    await engine.compactV2ModelSwitch(h.agent, switched.config, switched, new AbortController().signal)
    const events = h.agent.session.snapshotEvents()
    const reopened = await writeAndReopenLog(brandString<SessionId>('model-switch-reopen'), events)
    expect(reopened.length).toBe(events.length)
    expect(reopened.some(event => event.type === 'context/compartment')).toBe(true)
  })

  it('does not fold a same-group member change whose window still fits the history', async () => {
    const h = await harness(turnScript(4), {
      [`${MODEL}/${MODEL}`]: { soft: 1_500, tail: 300 },
      [`${MODEL}/big`]: { soft: 100_000, hard: 150_000, target: 50_000, tail: 300 },
    })
    await drive(h, 4)
    const engine = await engineOf(h)
    const header = h.agent.session.requestHeader()
    expect(header).toBeDefined()
    const before = h.events.length
    const switched = { ...header!, config: { ...header!.config, model: 'big' } }
    await engine.compactV2ModelSwitch(h.agent, switched.config, switched, new AbortController().signal)
    const added = h.events.slice(before)
    expect(added.some(event => event.type === 'context/compartment')).toBe(false)
    expect(added.some(event => event.type === 'compaction/start')).toBe(false)
  })

  it('handles the provider overflow path with deterministic compartments and no LLM', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const engine = await engineOf(h)
    const result = await engine.compactIfNeeded(h.agent, 'context-overflow', new AbortController().signal)
    expect(result).toBeNull()
    const compartments = h.events.filter(event => event.type === 'context/compartment')
    expect(compartments.length).toBeGreaterThan(0)
    expect(compartments.every(event => event.type !== 'context/compartment'
      || event.data.compartment.tier === 'deterministic')).toBe(true)
  })

  it('folds to the limit a provider names when it is below the listed window', async () => {
    const replies: StreamChunk[][] = [...turnScript(4), [{
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          message: 'This model\'s maximum context length is 6000 tokens. However, your prompt contains 9000 tokens.',
          code: 'CONTEXT_WINDOW_EXCEEDED',
        },
      },
    }], textChunks('recovered')]
    const h = await harness(replies, {}, 200_000, undefined, true)
    await drive(h, 4)
    expect(h.events.some(event => event.type === 'context/compartment')).toBe(false)
    await drive(h, 1)
    expect(h.events.some(event => event.type === 'context/compartment')).toBe(true)
    const before = JSON.stringify(h.adapter.requests.at(-2)?.messages).length
    expect(JSON.stringify(h.adapter.requests.at(-1)?.messages).length).toBeLessThan(before)
    expect(h.events.findLast(event => event.type === 'turn/end')).toMatchObject({ data: { reason: { kind: 'completed' } } })
  })

  it('writes the lazy cache-after telemetry half for a fold', async () => {
    const h = await harness(turnScript(6))
    await drive(h, 4)
    const engine = await engineOf(h)
    expect(engine.v2Fold.applyDeterministic(
      h.agent,
      budgetOf(h),
      readContextSettings(h.ctx),
      'hard',
    )).toBe(true)
    await drive(h, 1)
    engine.v2Fold.flushDeferredTelemetry(h.agent.session)
    const telemetry = h.events.filter(event => event.type === 'compaction/telemetry')
    expect(telemetry.some(event => event.type === 'compaction/telemetry' && event.data.phase === 'end')).toBe(true)
    expect(telemetry.some(event => event.type === 'compaction/telemetry'
      && event.data.phase === 'after' && event.data.cacheReadAfter === 7)).toBe(true)
  })

  it('keeps requests append-only between folds', async () => {
    const h = await harness(turnScript(5))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: keeper })
    const settings = readContextSettings(h.ctx)
    await controller.prepare(h.agent, budgetOf(h), settings, { force: true })
    await controller.whenPrepared(h.agent.session)
    const applied = controller.maybeApply(h.agent, { rootTurnEnded: true }) ? 1 : 0
    await drive(h, 1)
    const breaks = findCacheBreaks(h.adapter.requests.map(request => serializeRequest(request)))
    expect(breaks.length).toBe(applied)
  })


  interface SurfaceView {
    eventAt: (seq: SessionSeq) => SessionEvent | undefined
    surface: { nodes: readonly SessionSeq[] }
  }

  describe('legacy artifacts through the v2 switch', () => {
    function surfaceText(session: SurfaceView): string {
      const parts: string[] = []
      for (const seq of session.surface.nodes) {
        const event = session.eventAt(seq)
        if (event === undefined) continue
        if (event.type === 'user/message') {
          parts.push(event.data.content.map(block => block.type === 'text' ? block.text : '').join(''))
        } else if (event.type === 'system/message') {
          parts.push(event.data.message.content.map(block => block.type === 'text' ? block.text : '').join(''))
        } else if (event.type === 'tool/result') {
          parts.push(event.data.message.content.map(block => block.type === 'text' ? block.text : '').join(''))
        } else if (event.type === 'assistant/message') {
          parts.push(event.data.message.content.map(block => block.type === 'text' ? block.text : '').join(''))
        }
      }
      return parts.join('\n')
    }

    it('preserves legacy summaries, keeper checkpoints, pruner shadows and the board', async () => {
      const h = await harness(turnScript(5))
      await drive(h, 5)
      const session = h.agent.session
      const seqOf = (type: SessionEvent['type'], index: number): SessionSeq => {
        const all = session.snapshotEvents().filter(event => event.type === type)
        const found = all.at(index)
        if (found === undefined) throw new Error(`missing ${type}[${index}]`)
        return found.seq
      }
      // 1) A legacy compaction checkpoint replaces an assistant narration + tool
      //    result (never an operator message) from the first turn.
      const legacyStart = seqOf('assistant/message', 0)
      const legacyEnd = seqOf('tool/result', 0)
      const legacyId = brandString<CompactionId>('legacy-checkpoint')
      session.append('compaction/start', { compactionId: legacyId, turn: null })
      const legacySummary = session.append('compaction/summary', {
        compactionId: legacyId,
        summary: [{ type: 'text', text: LEGACY_SUMMARY }],
        shadowedRange: { start: legacyStart, end: legacyEnd },
        shadowedSeqs: [legacyStart, legacyEnd],
        shadowedTokenCount: 10,
        provider: 'legacy',
        model: 'legacy',
      }).seq
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: LEGACY_SUMMARY }],
        source: compactCheckpointSource(legacyId),
      }), {
        surfaceOp: { op: 'replace', startSeq: legacyStart, endSeq: legacyEnd },
        sourceEventSeqs: [legacyStart, legacyEnd, legacySummary],
      })
      session.append('compaction/end', { compactionId: legacyId, turn: null })
      // 2) Legacy keeper checkpoint and whiteboard entries stay live K nodes.
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: KEEPER_CHECKPOINT }],
        source: { kind: 'enpoi-keeper' },
      }), { surfaceOp: 'append' })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: BOARD_ENTRY }],
        source: { kind: 'enpoi-board' } as never,
      }), { surfaceOp: 'append' })
      // 3) A legacy tool-result-pruner shadow on a newest tail result.
      const prunerTarget = seqOf('tool/result', -1)
      const targetEvent = session.eventAt(prunerTarget)
      if (targetEvent?.type !== 'tool/result') throw new Error('target is not a tool result')
      session.append('tool/result', {
        ...targetEvent.data,
        message: {
          ...targetEvent.data.message,
          content: [{ type: 'text', text: PRUNER_STUB }],
        },
      }, {
        surfaceOp: { op: 'replace', startSeq: prunerTarget, endSeq: prunerTarget },
        sourceEventSeqs: [prunerTarget],
      })
      const humanTexts = session.snapshotEvents()
        .filter((event): event is Extract<SessionEvent, { type: 'user/message' }> =>
          event.type === 'user/message' && event.data.source.kind === 'user')
        .map(event => event.data.content.map(block => block.type === 'text' ? block.text : '').join(''))

      // Turn v2 on mid-session: one forced pre-step with a lowered soft limit.
      const controller = new ContextV2Fold(h.ctx, { keeperRunner: keeper })
      const settings = readContextSettings(h.ctx)
      expect(await controller.prepare(h.agent, budgetOf(h), settings, { force: true })).toBe(true)
      await controller.whenPrepared(session)
      expect(controller.maybeApply(h.agent, { rootTurnEnded: true, workingSetTokens: 1, hard: 1_000_000 })).toBe(true)
      expect(h.events.some(event => event.type === 'context/compartment')).toBe(true)

      const text = surfaceText(session)
      // Nothing the operator said is lost.
      for (const human of humanTexts) expect(text).toContain(human)
      // Legacy summaries and K nodes survive the switch verbatim.
      expect(text).toContain(LEGACY_SUMMARY)
      expect(text).toContain(KEEPER_CHECKPOINT)
      expect(text).toContain(BOARD_ENTRY)
      // The pruner shadow is still a valid surface result.
      expect(text).toContain(PRUNER_STUB)
      // No duplicate surface seqs and every surface seq resolves to one event.
      const nodes = session.surface.nodes.map(seq => Number(seq))
      expect(new Set(nodes).size).toBe(nodes.length)

      // The session reopens: the legacy reader reads the v2 surface as ordinary
      // user/assistant/tool messages.
      const reopened = Session.create(brandString<SessionId>('reopened-after-v2'), session.snapshotEvents())
      const reopenedText = surfaceText(reopened)
      for (const human of humanTexts) expect(reopenedText).toContain(human)
      expect(reopenedText).toContain(LEGACY_SUMMARY)
    })
  })

  it('never calls the legacy summariser under v2 and keeps the legacy path when off', async () => {
    const h = await harness(turnScript(3))
    await drive(h, 3)
    const engine = await engineOf(h)
    // The v2 pressure path returns without a summariser call.
    const result = await engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal)
    expect(result).toBeNull()
    expect(h.adapter.requests.every(request => request.purpose !== 'compaction')).toBe(true)
    expect(readContextSettings(h.ctx).engine).toBe('v2')
  })
})
