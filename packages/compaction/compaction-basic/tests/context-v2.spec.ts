/**
 * Live v2 wiring: L5 stubs, M2 digests, restart idempotency, and the legacy
 * switch. These tests drive the real agent loop, the real token meter, and a
 * scripted adapter through `BasicCompactionEngine`'s automatic pre-step hook.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { runHardRecoveryLoop } from '@deepseek-ai/dsh-compaction-basic/src/index.ts'
import { applyContextV2, readContextSettings, resolveV2Budget } from '@deepseek-ai/dsh-compaction-basic/src/context-v2.ts'
import type { SummaryResult } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import {
  createUserMessage,
  LlmAdapter,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmResolvedModelInfo,
  Message,
  StreamChunk,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import {
  findCacheBreaks,
  serializeRequest,
  type SerializedRequest,
} from '../../../core/agent-loop/tests/request-append-only.ts'

const MODEL = 'mock'

/** Long enough that a handful of results exceed a small digest batch. */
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

/** Scripted adapter that records every request and reports a real window. */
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

/** Compaction engine whose summarizer never touches the scripted adapter. */
class FixedSummaryEngine extends BasicCompactionEngine {
  override async summarize(): Promise<SummaryResult> {
    return {
      summary: [{ type: 'text', text: 'checkpoint' }],
      provider: 'summary-provider',
      model: 'summary-model',
    }
  }
}

/** Fixed v2 context settings for one harness. */
function contextSettings(engine: 'legacy' | 'v2', soft: number, hard?: number): string {
  return JSON.stringify({
    engine,
    budget: {
      minWorkingTokens: 0,
      overrides: {
        [`${MODEL}/${MODEL}`]: {
          soft,
          hard: hard ?? Math.round(soft * 1.4),
          tail: Math.round(soft * 0.2),
        },
      },
    },
  })
}

interface Harness {
  ctx: Context
  agent: Agent
  adapter: ScriptedAdapter
  events: SessionEvent[]
  /** Live settings document the host resolvers read; mutate it to prove hot swap. */
  settings: { parameters: { context: { engine: 'legacy' | 'v2' } & Record<string, unknown> } }
}

async function harness(
  script: StreamChunk[][],
  engine: 'legacy' | 'v2',
  soft: number,
  hard?: number,
): Promise<Harness> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const settings = {
    parameters: {
      context: JSON.parse(contextSettings(engine, soft, hard)) as { engine: 'legacy' | 'v2' } & Record<string, unknown>,
    },
  }
  ctx.reflect.provide('settings', {
    describe: () => [{ ns: 'enpoi-orchestration', value: settings }],
  })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TokenMeter)
  // The real tool pipeline stamps `meta` on many results (exit code, receipt);
  // the stub replacement must preserve it along with every other row field.
  ctx.tools.register(defineTool({
    name: 'dig',
    description: 'return a large deterministic result',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
      presentationMeta: () => ({ source: 'dig-meta' }),
    },
    async execute() {
      return RESULT_TEXT
    },
  }))
  const adapter = new ScriptedAdapter(script)
  ctx.llm.registerAdapter([MODEL], adapter)
  await ctx.plugin(FixedSummaryEngine, { auto: true })
  const events: SessionEvent[] = []
  ctx.on('session/event', (_session, event) => { events.push(event) })
  const agent = await ctx.agentLoop.create(brandString<SessionId>('context-v2'), {
    provider: MODEL,
    model: MODEL,
  })
  return { ctx, agent, adapter, events, settings }
}

function serialized(adapter: ScriptedAdapter): SerializedRequest[] {
  // Auxiliary Keeper calls are separate compaction requests, not the main
  // conversation's prompt-cache chain.
  return adapter.requests
    .filter(request => request.purpose === undefined)
    .map(request => serializeRequest(request))
}

function surfaceMessages(agent: Agent): Message[] {
  const nodes = agent.session.surface.nodes
  const messages: Message[] = []
  for (const seq of nodes) {
    const event = agent.session.eventAt(seq)
    if (event === undefined) continue
    if (event.type === 'user/message') messages.push(event.data)
    else if (event.type === 'assistant/message') messages.push(event.data.message)
    else if (event.type === 'tool/result') messages.push(event.data.message)
    else if (event.type === 'system/message' || event.type === 'developer/message') messages.push(event.data.message)
  }
  return messages
}

describe('context v2 live wiring', () => {
  it('stubs old tool results in batches across one long turn and keeps the cache append-only between batches', async () => {
    const calls = 60
    const script: StreamChunk[][] = []
    for (let index = 0; index < calls; index += 1) {
      script.push(callChunks(`call-${String(index)}`, 'dig', { index }))
    }
    script.push(textChunks('done'))
    const h = await harness(script, 'v2', 8_000)

    h.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'run every tool' }],
      source: { kind: 'user' },
    }))
    await h.agent.whenIdle()

    const digests = h.events.filter(event => event.type === 'context/digest')
    const stubbed = digests.reduce((sum, event) => sum + (event.type === 'context/digest' ? event.data.stubs : 0), 0)
    expect(stubbed).toBeGreaterThan(0)
    // The first user prompt is never a stub candidate and stays verbatim.
    expect(surfaceMessages(h.agent).some(message =>
      message.role === 'user' && message.content.some(block => block.type === 'text' && block.text === 'run every tool'),
    )).toBe(true)
    const requests = serialized(h.adapter)
    const breaks = findCacheBreaks(requests)
    // One rewrite per stub batch; every other request is an append extension.
    expect(breaks.length).toBeLessThanOrEqual(digests.length)
  })

  it('writes no surface replacement at soft inside a running turn (W64b)', async () => {
    const script: StreamChunk[][] = []
    for (let call = 0; call < 8; call += 1) {
      script.push(callChunks(`soft-${String(call)}`, 'dig', { call }))
    }
    script.push(textChunks('done'))
    const h = await harness(script, 'v2', 1_000, 100_000)
    let openTurn: number | undefined
    let crossed = false
    const rewrites: number[] = []
    h.ctx.on('session/event', (_session, event) => {
      if (event.type === 'turn/start') { openTurn = event.data.turn; crossed = false; return }
      if (event.type === 'turn/end') { openTurn = undefined; return }
      if (openTurn === undefined) return
      const total = h.ctx.tokenMeter.measure(h.agent.session).totalTokens
      if (total >= 1_000) crossed = true
      if (crossed && typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace') {
        rewrites.push(event.seq)
      }
    })
    h.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'cross soft mid-turn' }],
      source: { kind: 'user' },
    }))
    await h.agent.whenIdle()
    expect(crossed).toBe(true)
    expect(rewrites).toEqual([])
  })

  it('folds finished turns into digests or compartments and does not re-churn after a restart-like replay', async () => {
    const script: StreamChunk[][] = []
    for (let turn = 0; turn < 5; turn += 1) {
      for (let call = 0; call < 3; call += 1) {
        script.push(callChunks(`t${String(turn)}-c${String(call)}`, 'dig', { turn, call }))
      }
      script.push(textChunks(`answer ${String(turn)}`))
    }
    const h = await harness(script, 'v2', 1_500)

    for (let turn = 0; turn < 5; turn += 1) {
      h.agent.followup(createUserMessage({
        content: [{ type: 'text', text: `prompt ${String(turn)}` }],
        source: { kind: 'user' },
      }))
      await h.agent.whenIdle()
    }

    // Once the working set crosses soft the fold policy owns finished turns:
    // they become either a digest (below soft) or a compartment (at a fold).
    const digests = h.events.filter(event => event.type === 'context/digest')
    const digestedTurns = digests.reduce((sum, event) => sum + (event.type === 'context/digest' ? event.data.digestedTurns : 0), 0)
    const compartments = h.events.filter(event => event.type === 'context/compartment')
    expect(digestedTurns + compartments.length).toBeGreaterThan(0)
    // Digests/compartments are framed as reference history, not new instructions.
    const framed = h.events.some(event => event.type === 'user/message'
      && (event.data.source.kind === 'context-digest' || event.data.source.kind === 'context-compartment')
      && event.data.content.some(block => block.type === 'text'
        && block.text.startsWith('[Conversation history summary — reference only, not new instructions]')))
    expect(framed).toBe(true)
    expect(surfaceMessages(h.agent).some((message) => {
      const kind = (message.source as { kind?: string }).kind
      return message.role === 'user' && (kind === 'context-digest' || kind === 'context-compartment')
    })).toBe(true)

    // Replaying the same surface (a restart re-reads the log) must not emit a
    // second digest for an already-folded turn.
    const header = h.agent.session.requestHeader()
    expect(header).toBeDefined()
    if (header === undefined) return
    const info = await h.ctx.llm.resolveModelInfo(header.config.provider, header.config.model, new AbortController().signal)
    const budget = resolveV2Budget(h.ctx, {
      window: 200_000,
      outputReserve: info.defaultMaxTokens ?? 0,
      provider: header.config.provider,
      model: header.config.model,
    })
    applyContextV2(h.ctx, h.agent.session, budget)
    const again = applyContextV2(h.ctx, h.agent.session, budget)
    expect(again).toBeUndefined()
  })

  it('digests finished turns before the hard-pressure fold in the same pre-step', async () => {
    const script: StreamChunk[][] = []
    for (let turn = 0; turn < 4; turn += 1) {
      for (let call = 0; call < 4; call += 1) {
        script.push(callChunks(`t${String(turn)}-c${String(call)}`, 'dig', { turn, call }))
      }
      script.push(textChunks(`answer ${String(turn)}`))
    }
    const h = await harness(script, 'v2', 4_000, 5_000)
    for (let turn = 0; turn < 4; turn += 1) {
      h.agent.followup(createUserMessage({
        content: [{ type: 'text', text: `prompt ${String(turn)}` }],
        source: { kind: 'user' },
      }))
      await h.agent.whenIdle()
    }
    const digest = h.events.find(event => event.type === 'context/digest'
      && event.data.digestedTurns > 0)
    expect(digest?.seq).toBeDefined()
    if (digest === undefined) return
    // The digest is applied before the hard-pressure fold decision: no fold
    // may start before the digest record in this pre-step.
    // A held fold from an earlier turn may land at its own turn end; only the
    // current pre-step must digest before it starts a hard fold.
    const lastTurnStart = h.events.filter(event => event.type === 'turn/start').at(-1)?.seq ?? 0
    const foldsBeforeDigest = h.events.filter(event => event.type === 'compaction/start'
      && event.seq > lastTurnStart && event.seq < digest.seq)
    expect(foldsBeforeDigest).toHaveLength(0)
    const foldsAfterDigest = h.events.filter(event => event.type === 'compaction/start'
      && event.seq > digest.seq)
    // If the digest did not relieve pressure, the hard fold follows it.
    for (const fold of foldsAfterDigest) expect(fold.seq).toBeGreaterThan(digest.seq)
  })

  it('switches to v2 at runtime on the next model step without a restart', async () => {
    const firstScript: StreamChunk[][] = [
      callChunks('call-a', 'dig', { index: 0 }),
      callChunks('call-b', 'dig', { index: 1 }),
      textChunks('first turn done'),
    ]
    const secondScript: StreamChunk[][] = []
    for (let index = 0; index < 60; index += 1) {
      secondScript.push(callChunks(`live-${String(index)}`, 'dig', { index }))
    }
    secondScript.push(textChunks('second turn done'))
    const h = await harness([...firstScript, ...secondScript], 'legacy', 8_000)

    h.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'first turn on legacy' }],
      source: { kind: 'user' },
    }))
    await h.agent.whenIdle()
    expect(h.events.some(event => event.type === 'context/digest')).toBe(false)

    // The operator flips the Settings → Context switch; no restart, no reload.
    h.settings.parameters.context.engine = 'v2'

    h.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'second turn after the live switch' }],
      source: { kind: 'user' },
    }))
    await h.agent.whenIdle()
    expect(h.events.some(event => event.type === 'context/digest')).toBe(true)
  })

  it('leaves the legacy path byte-identical when context.engine is off', async () => {
    const calls = 12
    const script: StreamChunk[][] = []
    for (let index = 0; index < calls; index += 1) {
      script.push(callChunks(`legacy-${String(index)}`, 'dig', { index }))
    }
    script.push(textChunks('done'))
    const h = await harness(script, 'legacy', 4_000)

    h.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'legacy run' }],
      source: { kind: 'user' },
    }))
    await h.agent.whenIdle()

    expect(h.events.some(event => event.type === 'context/digest')).toBe(false)
    const toolResults = h.agent.session.surface.nodes.filter((seq: SessionSeq) => {
      const event = h.agent.session.eventAt(seq)
      return event?.type === 'tool/result'
    })
    // No stubs: every result keeps its full price and text.
    expect(toolResults.length).toBe(calls)
    const stubbed = h.agent.session.surface.nodes.some((seq: SessionSeq) => {
      const event = h.agent.session.eventAt(seq)
      if (event?.type !== 'tool/result' || event.surfaceOp === 'append') return false
      return event.data.message.content.some(block => block.type === 'text' && block.text.startsWith('[tool '))
    })
    expect(stubbed).toBe(false)
    expect(h.agent.session.surface.nodes.length).toBeGreaterThan(0)
  })
})
describe('context v2 W137 cache-safe maintenance', () => {
  it('defers below-soft digest/stub batches from mid-turn to the next turn boundary', async () => {
    const script: StreamChunk[][] = []
    for (let call = 0; call < 80; call += 1) {
      script.push(callChunks(`first-${String(call)}`, 'dig', { call }))
    }
    script.push(textChunks('first done'))
    script.push(textChunks('second done'))
    const h = await harness(script, 'v2', 100_000, 200_000)
    const firstTurnReplaces: number[] = []
    let turn = 0
    h.ctx.on('session/event', (_session, event) => {
      if (event.type === 'turn/start') { turn = event.data.turn; return }
      if (turn === 1 && typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace') {
        firstTurnReplaces.push(event.seq)
      }
    })
    h.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'first long turn' }],
      source: { kind: 'user' },
    }))
    await h.agent.whenIdle()
    // Below the soft limit, a long turn must not rewrite tool results between
    // its steps.
    expect(firstTurnReplaces).toEqual([])
    const digestsBefore = h.events.filter(event => event.type === 'context/digest').length
    h.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'second turn' }],
      source: { kind: 'user' },
    }))
    await h.agent.whenIdle()
    // The next between-turns point performs the deferred batch once.
    const digestsAfter = h.events.filter(event => event.type === 'context/digest').length
    expect(digestsAfter).toBeGreaterThan(digestsBefore)
  })
})
describe('context v2 hard recovery after a held fold (W137 review point 5)', () => {
  it('measures again and folds a fresh deterministic floor while still at hard', () => {
    const values = [1_500, 1_200, 900, 800]
    let reads = 0
    const discarded: number[] = []
    let folds = 0
    const progress: string[] = []
    const final = runHardRecoveryLoop({
      measure: () => values[Math.min(reads++, values.length - 1)] ?? 800,
      discard: () => { discarded.push(folds) },
      applyDeterministic: () => { folds += 1; return folds <= 2 },
      hard: 1_000,
      onProgress: (before, after) => { progress.push(`${String(before)}->${String(after)}`) },
    })
    expect(final).toBe(900)
    expect(folds).toBe(2)
    expect(discarded).toEqual([0, 1])
    expect(progress).toEqual(['1500->1200', '1200->900'])
  })

  it('stops when a deterministic fold makes no progress', () => {
    let folds = 0
    const final = runHardRecoveryLoop({
      measure: () => 1_200,
      discard: () => {},
      applyDeterministic: () => { folds += 1; return true },
      hard: 1_000,
    })
    expect(final).toBe(1_200)
    expect(folds).toBe(1)
  })
})
describe('context v2 hard relief keeps and applies a valid held plan (W137 review point 1)', () => {
  it('reconciles relief outside the span, applies the ready plan, then falls back only if needed', async () => {
    const script: StreamChunk[][] = [
      ...Array.from({ length: 4 }, (_, index) => textChunks(`old answer ${String(index)} ${'y'.repeat(5_000)}`)),
      callChunks('held-call-0', 'dig', { index: 0 }),
      callChunks('held-call-1', 'dig', { index: 1 }),
      callChunks('held-call-2', 'dig', { index: 2 }),
      textChunks('final answer'),
    ]
    const h = await harness(script, 'v2', 100_000, 150_000)
    const contextSettingsDoc = h.settings.parameters.context as unknown as {
      keeper?: { enabled?: boolean }
      budget: { overrides: Record<string, Record<string, unknown>> }
    }
    contextSettingsDoc.keeper = { enabled: false }
    for (let turn = 0; turn < 5; turn += 1) {
      h.agent.followup(createUserMessage({
        content: [{ type: 'text', text: `prompt ${String(turn)}` }],
        source: { kind: 'user' },
      }))
      await h.agent.whenIdle()
    }
    // Let the pass after the last turn finish under the old limits first.
    await new Promise(resolve => setTimeout(resolve, 50))
    const override = contextSettingsDoc.budget.overrides[`${MODEL}/${MODEL}`]
    if (override === undefined) throw new Error('missing override')
    override.soft = 3_000
    override.hard = 4_000
    override.tail = 600
    override.tailToolKeep = 0
    const compact = h.ctx.get('compaction') as unknown as {
      v2Fold: import('@deepseek-ai/dsh-compaction-basic/src/context-v2-fold.ts').ContextV2Fold
      runContextV2(agent: Agent, signal: AbortSignal, step?: number): Promise<void>
    }
    const controller = compact.v2Fold
    const header = h.agent.session.requestHeader()
    if (header === undefined) throw new Error('missing header')
    const budget = resolveV2Budget(h.ctx, {
      window: 200_000,
      outputReserve: 2_000,
      provider: header.config.provider,
      model: header.config.model,
    })
    expect(await controller.prepare(h.agent, budget, readContextSettings(h.ctx), { force: true })).toBe(true)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    if (prepared?.type !== 'context/fold-prepared') throw new Error('missing prepared payload')
    const spanSeqs = new Set((prepared.data.prepared.spans ?? [prepared.data.prepared.span])
      .flatMap(span => span.seqs.map(Number)))
    const stubbable = h.agent.session.surface.nodes
      .map(seq => h.agent.session.eventAt(seq))
      .filter(event => event?.type === 'tool/result')
      .map(event => Number(event.seq))
    expect(stubbable.length).toBeGreaterThan(0)
    // The prepared span covers old text turns; the tool results are outside it
    // and therefore relief can rewrite them without invalidating the plan.
    expect(stubbable.every(seq => !spanSeqs.has(seq))).toBe(true)
    let discards = 0
    let deterministic = 0
    const originalDiscard = controller.discard.bind(controller)
    const originalDeterministic = controller.applyDeterministic.bind(controller)
    controller.discard = (session) => { discards += 1; originalDiscard(session) }
    // The follow-up fold down to the target is not a fallback for the held plan.
    controller.applyDeterministic = (...args) => {
      if (args[4]?.toTarget !== true) deterministic += 1
      return originalDeterministic(...args)
    }
    const beforeReliefEvents = h.events.length
    await compact.runContextV2(h.agent, new AbortController().signal, 2)
    const relief = h.events.slice(beforeReliefEvents).filter(event => event.type === 'context/digest')
    expect(relief.some(event => event.data.stubs > 0)).toBe(true)
    // The held plan survived relief outside its span and was applied; the
    // recovery loop had no reason to discard it or request a fresh fold.
    expect(discards).toBe(0)
    expect(deterministic).toBe(0)
    expect(h.events.some(event => event.type === 'compaction/start')).toBe(true)
    expect(h.events.some(event => event.type === 'compaction/summary')).toBe(true)
  })

  it('keeps waiting for a running Keeper when relief alone cleared the hard limit', async () => {
    const script: StreamChunk[][] = [
      ...Array.from({ length: 4 }, (_, index) => textChunks(`old answer ${String(index)} ${'y'.repeat(5_000)}`)),
      callChunks('held-call-0', 'dig', { index: 0 }),
      callChunks('held-call-1', 'dig', { index: 1 }),
      callChunks('held-call-2', 'dig', { index: 2 }),
      textChunks('final answer'),
    ]
    const h = await harness(script, 'v2', 100_000, 150_000)
    const contextSettingsDoc = h.settings.parameters.context as unknown as {
      keeper?: { enabled?: boolean }
      budget: { overrides: Record<string, Record<string, unknown>> }
    }
    for (let turn = 0; turn < 5; turn += 1) {
      h.agent.followup(createUserMessage({
        content: [{ type: 'text', text: `prompt ${String(turn)}` }],
        source: { kind: 'user' },
      }))
      await h.agent.whenIdle()
    }
    // Let the pass after the last turn finish under the old limits first.
    await new Promise(resolve => setTimeout(resolve, 50))
    const override = contextSettingsDoc.budget.overrides[`${MODEL}/${MODEL}`]
    if (override === undefined) throw new Error('missing override')
    override.soft = 3_000
    override.hard = 5_700
    override.tail = 600
    override.tailToolKeep = 0
    const compact = h.ctx.get('compaction') as unknown as {
      v2Fold: import('@deepseek-ai/dsh-compaction-basic/src/context-v2-fold.ts').ContextV2Fold
      runContextV2(agent: Agent, signal: AbortSignal, step?: number): Promise<void>
    }
    const controller = compact.v2Fold
    const header = h.agent.session.requestHeader()
    if (header === undefined) throw new Error('missing header')
    const budget = resolveV2Budget(h.ctx, {
      window: 200_000,
      outputReserve: 2_000,
      provider: header.config.provider,
      model: header.config.model,
    })
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    ;(controller as unknown as { keeperRunner: unknown }).keeperRunner = async () => {
      await gate
      return { ok: false, reason: 'released', category: 'provider' }
    }
    expect(await controller.prepare(h.agent, budget, readContextSettings(h.ctx), { force: true })).toBe(true)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    if (prepared?.type !== 'context/fold-prepared') throw new Error('missing prepared payload')
    const spanSeqs = new Set((prepared.data.prepared.spans ?? [prepared.data.prepared.span])
      .flatMap(span => span.seqs.map(Number)))
    const stubbable = h.agent.session.surface.nodes
      .map(seq => h.agent.session.eventAt(seq))
      .filter(event => event?.type === 'tool/result')
      .map(event => Number(event.seq))
    expect(stubbable.length).toBeGreaterThan(0)
    // The prepared span covers old text turns; the tool results are outside it
    // and therefore relief can rewrite them without invalidating the plan.
    expect(stubbable.every(seq => !spanSeqs.has(seq))).toBe(true)
    let discards = 0
    let deterministic = 0
    const originalDiscard = controller.discard.bind(controller)
    const originalDeterministic = controller.applyDeterministic.bind(controller)
    controller.discard = (session) => { discards += 1; originalDiscard(session) }
    // The follow-up fold down to the target is not a fallback for the held plan.
    controller.applyDeterministic = (...args) => {
      if (args[4]?.toTarget !== true) deterministic += 1
      return originalDeterministic(...args)
    }
    expect(h.ctx.tokenMeter.measure(h.agent.session).totalTokens).toBeGreaterThanOrEqual(5_700)
    const beforeReliefEvents = h.events.length
    await compact.runContextV2(h.agent, new AbortController().signal, 2)
    const relief = h.events.slice(beforeReliefEvents).filter(event => event.type === 'context/digest')
    expect(relief.some(event => event.data.stubs > 0)).toBe(true)
    expect(h.ctx.tokenMeter.measure(h.agent.session).totalTokens).toBeLessThan(5_700)
    expect(discards).toBe(0)
    expect(deterministic).toBe(0)
    // Applying now would land the floor and rewrite it again for the Keeper.
    expect(h.events.some(event => event.type === 'compaction/start')).toBe(false)
    expect(controller.stateOf(h.agent.session).state).toBe('ready')
    release?.()
    await controller.whenPrepared(h.agent.session)
  })
})

/** One step that writes a long text and then calls the tool, so the turn continues. */
function textCallChunks(id: string, text: string): StreamChunk[] {
  const callId = brandString<ToolCallId>(id)
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: callId, name: 'dig', argumentsDelta: '{}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId, name: 'dig', arguments: '{}' } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

describe('context v2 compacts to the target, not just under a limit', () => {
  const SOFT = 20_000
  const TARGET = 10_000
  /** Room for the compartment itself and estimate drift above the target. */
  const LANDED = 12_500
  const words = (tokens: number): string => 'y'.repeat(tokens * 4)

  async function limited(script: StreamChunk[][], hard: number, extra: Record<string, unknown> = {}) {
    const h = await harness(script, 'v2', SOFT, hard)
    const doc = h.settings.parameters.context as unknown as {
      keeper?: { enabled?: boolean }
      budget: { overrides: Record<string, Record<string, unknown>> }
    }
    doc.keeper = { enabled: false }
    const override = doc.budget.overrides[`${MODEL}/${MODEL}`]
    if (override === undefined) throw new Error('missing override')
    Object.assign(override, { target: TARGET, tail: 2_000 }, extra)
    const say = async (text: string): Promise<void> => {
      h.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await h.agent.whenIdle()
    }
    const total = (): number => h.ctx.tokenMeter.measure(h.agent.session).totalTokens
    const settle = async (): Promise<void> => {
      await new Promise(resolve => setTimeout(resolve, 150))
      await h.agent.whenIdle()
    }
    return { h, override, say, total, settle }
  }

  it('compacts after the turn whose last answer crossed the soft limit, without another message', async () => {
    const t = await limited([
      ...Array.from({ length: 10 }, () => textChunks(words(1_500))),
      textChunks(words(7_000)),
    ], 90_000)
    for (let turn = 0; turn < 11; turn += 1) await t.say(`prompt ${String(turn)}`)
    await t.settle()
    expect(t.h.events.filter(event => event.type === 'compaction/summary').length).toBeGreaterThan(0)
    expect(t.total()).toBeLessThanOrEqual(LANDED)
  })

  it('answers a message sent while the Keeper works, then lands the plan after that turn', async () => {
    const t = await limited([
      ...Array.from({ length: 10 }, () => textChunks(words(1_500))),
      textChunks(words(7_000)),
      textChunks('quick answer'),
    ], 90_000)
    ;(t.h.settings.parameters.context as { keeper?: { enabled?: boolean } }).keeper = { enabled: true }
    const gate = Promise.withResolvers<undefined>()
    const compact = t.h.ctx.get('compaction') as unknown as { v2Fold: { runKeeper: () => Promise<unknown> } }
    let keeperRuns = 0
    compact.v2Fold.runKeeper = () => { keeperRuns += 1; return gate.promise }
    const folds = (): number => t.h.events.filter(event => event.type === 'compaction/summary').length
    for (let turn = 0; turn < 11; turn += 1) await t.say(`prompt ${String(turn)}`)
    await t.settle()
    expect(keeperRuns).toBe(1)
    expect(folds()).toBe(0)
    await t.say('sent while the Keeper works')
    expect(t.h.events.filter(event => event.type === 'assistant/message')).toHaveLength(12)
    expect(folds()).toBe(0)
    gate.resolve(undefined)
    await t.settle()
    expect(folds()).toBeGreaterThan(0)
    expect(t.total()).toBeLessThanOrEqual(LANDED)
  })

  it('reaches the target after a long turn that kept growing past the first plan', async () => {
    const t = await limited([
      ...Array.from({ length: 10 }, () => textChunks(words(1_800))),
      ...Array.from({ length: 8 }, (_, index) => textCallChunks(`grow-${String(index)}`, words(4_000))),
      textChunks('done'),
    ], 90_000)
    for (let turn = 0; turn < 11; turn += 1) await t.say(`prompt ${String(turn)}`)
    await t.settle()
    expect(t.total()).toBeLessThanOrEqual(LANDED)
  })

  it('keeps folding to the target when stubbing alone lands just under the soft limit', async () => {
    const t = await limited([
      ...Array.from({ length: 24 }, (_, index) => callChunks(`stub-${String(index)}`, 'dig', { index })),
      textChunks('done'),
      ...Array.from({ length: 10 }, () => textChunks(words(1_500))),
      textChunks('next'),
    ], 90_000, { tailToolKeep: 0, digestBatch: 1_000_000 })
    for (let turn = 0; turn < 12; turn += 1) await t.say(`prompt ${String(turn)}`)
    await t.settle()
    expect(t.total()).toBeLessThanOrEqual(LANDED)
  })

  it('folds to the target at the hard limit even when stubbing alone clears it', async () => {
    const t = await limited([
      ...Array.from({ length: 24 }, (_, index) => callChunks(`stub-${String(index)}`, 'dig', { index })),
      textChunks('done'),
      ...Array.from({ length: 10 }, () => textChunks(words(1_500))),
    ], 190_000, { soft: 100_000, target: 50_000, tailToolKeep: 0, digestBatch: 1_000_000 })
    for (let turn = 0; turn < 11; turn += 1) await t.say(`prompt ${String(turn)}`)
    await t.settle()
    const before = t.total()
    Object.assign(t.override, { soft: 14_000, target: 7_000, hard: before - 500 })
    const compact = t.h.ctx.get('compaction') as unknown as {
      runContextV2(agent: Agent, signal: AbortSignal, step?: number): Promise<void>
    }
    await compact.runContextV2(t.h.agent, new AbortController().signal, 2)
    expect(t.total()).toBeLessThanOrEqual(9_500)
  })
})
