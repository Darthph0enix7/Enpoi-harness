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
  collectFoldTurns,
  resolveKeeperRoute,
  splitAtHardBarriers,
  type KeeperChunkResult,
  type KeeperRunner,
} from '@deepseek-ai/dsh-compaction-basic/src/context-v2-fold.ts'
import { readContextSettings, resolveV2Budget } from '@deepseek-ai/dsh-compaction-basic/src/context-v2.ts'
import {
  createDeveloperMessage,
  createSystemMessage,
  createUserMessage,
  LlmAdapter,
  reportAttemptActivity,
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
import { Session } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session'
import { assertReleasedV5Relationships } from '@deepseek-ai/dsh-session-format-v4-to-v5'
import type { KeeperOutput } from '@deepseek-ai/dsh-context-engine'
import { writeAndReopenLog } from './persistence-helpers.ts'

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
    budget: {
      minWorkingTokens,
      overrides: { [`${MODEL}/${MODEL}`]: { soft, hard: Math.round(soft * 1.4), tail: Math.round(soft * 0.2) } },
    },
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
  injectDeveloper = false,
  orchestration?: Record<string, unknown>,
  injectSystemAt?: { turn: number; call: number },
): Promise<Harness> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.reflect.provide('settings', {
    describe: () => [{
      ns: 'enpoi-orchestration',
      value: orchestration ?? { parameters: { context: JSON.parse(contextSettings(soft, minWorkingTokens, compartments)) } },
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
          source: { kind: 'runtime-context', form: 'notice', summary: 'runtime notice' },
        }), { surfaceOp: 'append' })
      }
      // Inject one step-owned developer node inside the current step the way a
      // provider tool-registry update does. A fold that later re-appends it at a
      // turn boundary makes the log unloadable (W55).
      if (injectDeveloper && input.turn === 0 && input.call === 1) {
        const session = exec.agent?.session
        const lastStep = session?.snapshotEvents().filter(event => event.type === 'step/start').at(-1)
        if (session !== undefined && lastStep?.type === 'step/start') {
          session.append('developer/message', {
            turn: lastStep.data.turn,
            step: lastStep.data.step,
            message: createDeveloperMessage({
              source: { kind: 'tool-registry' },
              content: [],
            }),
          }, { surfaceOp: 'append' })
        }
      }
      if (injectSystemAt !== undefined
        && input.turn === injectSystemAt.turn && input.call === injectSystemAt.call) {
        const session = exec.agent?.session
        const lastStep = session?.snapshotEvents().filter(event => event.type === 'step/start').at(-1)
        if (session !== undefined && lastStep?.type === 'step/start') {
          session.append('system/message', {
            turn: lastStep.data.turn,
            step: lastStep.data.step,
            message: createSystemMessage('BARRIER system update inside the foldable span'),
          }, { surfaceOp: 'append' })
        }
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

/** Run the exact V5 relationships gate the JSONL loader applies on reopen. */
function assertSnapshotRelationships(session: Session): void {
  assertReleasedV5Relationships({
    header: session.header,
    inheritedEventCount: 0,
    events: session.snapshotEvents(),
  } as never, KNOWN_SESSION_EVENT_TYPES)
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

  it('records Keeper background usage durably on the session log', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const runner: KeeperRunner = async (input): Promise<KeeperChunkResult> => ({
      ok: true,
      output: keeperOutput(input.chunk),
      provider: MODEL,
      model: MODEL,
      usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 4 },
    })
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: runner })
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budget, settings, { force: true, awaitKeeper: true })).toBe(true)
    const records = h.agent.session.snapshotEvents().filter(event => event.type === 'llm/background-usage')
    expect(records.length).toBeGreaterThan(0)
    expect(records[0]?.type === 'llm/background-usage' && records[0].data).toMatchObject({
      source: 'compaction-keeper',
      provider: MODEL,
      model: MODEL,
      usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 4 },
    })
  })

  it('skips a fixed-dominated soft fold, reports it, and still honors force (W59)', async () => {
    const h = await harness(turnScript(3), 500, false, false, 0)
    // One large injected context block (a runtime-context X node) survives every
    // fold. It dominates the window, leaving only tiny finished L4 turns.
    h.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'un-foldable fixed layer '.repeat(12_000) }],
      source: { kind: 'runtime-context', form: 'notice', summary: 'runtime notice' },
    }), { surfaceOp: 'append' })
    await drive(h, 3)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    // Soft is raised to the fixed floor, so a fold can only reclaim the tiny
    // eligible turn. Applying it would repeat after a few hundred tokens.
    expect(await controller.prepare(h.agent, budget, settings)).toBe(false)
    expect(h.events.some(event => event.type === 'context/fold-prepared')).toBe(false)
    const dominance = controller.dominanceOf(h.agent.session)
    expect(dominance).toBeDefined()
    expect(dominance?.fixedTokens).toBeGreaterThan(dominance?.configuredTarget ?? 0)
    // Recovery paths (model switch / hard / overflow) still force a fold.
    expect(await controller.prepare(h.agent, budget, settings, { force: true })).toBe(true)
    expect(h.events.some(event => event.type === 'context/fold-prepared')).toBe(true)
  })

  it('treats superseded injected context as foldable history, keeping only the newest (W64)', async () => {
    const h = await harness(turnScript(6), 1_500, true, true)
    await drive(h, 6)
    const prices = new Map(h.agent.session.surface.nodes.map(seq => [seq, 100]))
    const turns = collectFoldTurns(h.agent.session, prices)
    const fixedNodes = turns.flatMap(turn => turn.nodes).filter(node => node.kind === 'X')
    const runtimeNodes = h.agent.session.surface.nodes
      .map(seq => h.agent.session.eventAt(seq))
      .filter(event => event?.type === 'user/message'
        && (event.data.source as { kind?: string }).kind === 'runtime-context')
    expect(runtimeNodes.length).toBeGreaterThan(1)
    // Only the newest runtime snapshot stays fixed; older ones are reclaimable.
    const fixedRuntime = fixedNodes.filter((node) => {
      const event = node.event
      return event?.type === 'user/message' && event.data.source.kind === 'runtime-context'
    })
    expect(fixedRuntime.length).toBe(runtimeNodes.length - 1)
  })

  it('targets half-soft and lands comfortably below soft instead of just under it (W64b)', async () => {
    const h = await harness(turnScript(10), 1_500)
    await drive(h, 10)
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
    const after = h.ctx.tokenMeter.measure(h.agent.session).totalTokens
    // The fold plans to the half-soft target; a system barrier can leave the
    // final transaction above it, but never in the just-under-soft band.
    expect(budget.target).toBe(Math.round(budget.soft * 0.5))
    expect(after).toBeLessThanOrEqual(Math.round(budget.soft * 0.8))
    const telemetry = h.events.find(event => event.type === 'compaction/telemetry' && event.data.phase === 'end')
    if (telemetry?.type === 'compaction/telemetry') {
      expect(telemetry.data.retainTokens).toBe(budget.target)
    }
  })

  it('applies a soft fold that reclaims more than the churn floor and records the target facts', async () => {
    const h = await harness(turnScript(6), 1_500, false, false, 0)
    // A fixed block large enough to overtake half-soft; the raised target sits
    // above the fixed floor, so the finished turns still reach it.
    h.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'fixed context block '.repeat(12_000) }],
      source: { kind: 'runtime-context', form: 'notice', summary: 'runtime notice' },
    }), { surfaceOp: 'append' })
    await drive(h, 6)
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
    const telemetry = h.events.find(event => event.type === 'compaction/telemetry' && event.data.phase === 'end')
    expect(telemetry?.type).toBe('compaction/telemetry')
    if (telemetry?.type === 'compaction/telemetry') {
      expect(telemetry.data.fixedTokens).toBeGreaterThan(0)
      expect(telemetry.data.targetReached).toBe(true)
      expect(telemetry.data.reclaimTokens).toBeGreaterThan(0)
    }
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
    // W92: a failed Keeper is a visible failure, not a silent deterministic fold.
    const telemetry = h.events.find(event => event.type === 'compaction/telemetry' && event.data.phase === 'end')
    expect(telemetry?.type).toBe('compaction/telemetry')
    if (telemetry?.type === 'compaction/telemetry') {
      expect(telemetry.data.keeperStatus).toBe('failed')
      expect(telemetry.data.foldTier).toBe('deterministic')
      expect(telemetry.data.keeperFailure?.reason).toContain('invalid json')
    }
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
    // The superseded per-step snapshot is foldable history; the newest
    // runtime-context node must stay live (W64).
    const runtime = h.agent.session.surface.nodes
      .map(seq => h.agent.session.eventAt(seq))
      .filter(event => event?.type === 'user/message'
        && event.data.source.kind === 'runtime-context')
    expect(runtime).toHaveLength(1)
  })

  it('emits shadowedSeqs as the live positional span when a replacement leaves the surface out of seq order (W55)', async () => {
    const h = await harness(turnScript(4), 1_500, true)
    await drive(h, 4)
    const session = h.agent.session
    // A single-node replacement takes a fresh, larger seq but stays at the old
    // node's surface position. Every later surface node now has a smaller seq,
    // so the surface is positionally — not numerically — ordered, exactly like
    // the production prune/checkpoint rewrite that corrupted the live log.
    const target = session.surface.nodes
      .map(seq => Number(seq))
      .find((seq) => {
        const event = session.eventAt(seq as SessionSeq)
        return event?.type === 'user/message' && event.data.source.kind === 'runtime-context'
      })
    expect(target).toBeDefined()
    const replaced = session.eventAt(target as SessionSeq)
    if (replaced?.type !== 'user/message') throw new Error('target is not a user message')
    session.append('user/message', replaced.data, {
      surfaceOp: { op: 'replace', startSeq: target as SessionSeq, endSeq: target as SessionSeq },
      sourceEventSeqs: [target as SessionSeq],
    })
    const nodes = session.surface.nodes.map(seq => Number(seq))
    expect(nodes.some((seq, index) => index > 0 && seq < (nodes[index - 1] ?? 0))).toBe(true)

    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budget, settings, { force: true })).toBe(true)
    await controller.whenPrepared(session)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)

    // Every summary names exactly the positional slice the loader recomputes,
    // so the whole snapshot passes the same V5 relationships gate storage uses.
    expect(h.events.some(event => event.type === 'compaction/summary')).toBe(true)
    expect(() => assertSnapshotRelationships(session)).not.toThrow()
  })

  it('does not re-append a step-owned developer message outside its step (W55)', async () => {
    const h = await harness(turnScript(4), 1_500, false, false, 0, undefined, true)
    await drive(h, 4)
    const session = h.agent.session
    const developer = session.snapshotEvents().filter(event => event.type === 'developer/message')
    expect(developer.length).toBeGreaterThan(0)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budget, settings, { force: true })).toBe(true)
    await controller.whenPrepared(session)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    // The fold shadowed the developer node but must not replay it at the closed
    // turn boundary; the whole snapshot still passes the loader's V5 gate.
    expect(() => assertSnapshotRelationships(session)).not.toThrow()
    const reAppendedDeveloper = h.events.filter((event, index) => event.type === 'developer/message'
      && index > h.events.findIndex(candidate => candidate.type === 'compaction/start'))
    expect(reAppendedDeveloper).toHaveLength(0)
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
    // The fold must not replay a second copy of the same live snapshot.
    expect(count()).toBeLessThanOrEqual(1)
  })

  it('folds both sides of a system barrier instead of only one (W59)', () => {
    // A step-owned system message inside the planned span cannot be re-appended
    // at a fold boundary. The barrier only splits the span; both sides fold in
    // the same transaction.
    const events = new Map<number, { type: string }>([
      [4, { type: 'system/message' }],
    ])
    const fake = {
      surface: { nodes: [1, 2, 3, 4, 5, 6] },
      eventAt: (seq: number) => events.get(seq) ?? { type: 'assistant/message' },
    } as unknown as Session
    const node = (seq: number, tokens: number) => ({ seq: seq as SessionSeq, kind: 'U' as const, text: '', tokens })
    const span = {
      turns: [
        { turn: 0, nodes: [node(1, 1_000), node(2, 1_000)], finished: true },
        { turn: 1, nodes: [node(3, 1_000)], finished: true },
        { turn: 2, nodes: [node(5, 500), node(6, 500)], finished: true },
      ],
      fromTurn: 0,
      toTurn: 2,
      fromSeq: 1 as SessionSeq,
      toSeq: 6 as SessionSeq,
      seqs: [1, 2, 3, 5, 6] as SessionSeq[],
      rawTokens: 4_000,
      projectedTokens: 400,
    }
    const split = splitAtHardBarriers(fake, span)
    expect(split.map(part => part.seqs)).toEqual([[1, 2, 3], [5, 6]])
    expect(split.map(part => part.rawTokens)).toEqual([3_000, 1_000])
    expect(split.map(part => [part.fromTurn, part.toTurn])).toEqual([[0, 1], [2, 2]])
  })

  it('keeps a tool result shortened between turns in its own turn, next to its call', () => {
    const user = (seq: number) => ({ seq, type: 'user/message', time: 0, surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'ask' }] } })
    const call = (seq: number, id: string) => ({ seq, type: 'assistant/message', time: 0, surfaceOp: 'append', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id, name: 'read', arguments: '{}' }], source: { kind: 'model' } } } })
    const result = (seq: number, id: string, surfaceOp: unknown = 'append') => ({ seq, type: 'tool/result', time: 0, surfaceOp, data: { message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'out' }], source: { kind: 'tool' } } } })
    const replace = (seq: number) => ({ op: 'replace', startSeq: seq, endSeq: seq })
    const events = [
      { seq: 0, type: 'turn/start', time: 0, data: { turn: 1 } },
      user(1), call(2, 'a'), result(3, 'a'), call(4, 'b'), result(5, 'b'),
      { seq: 6, type: 'turn/end', time: 0, data: { turn: 1 } },
      { seq: 7, type: 'turn/start', time: 0, data: { turn: 2 } },
      user(8),
      { seq: 9, type: 'turn/end', time: 0, data: { turn: 2 } },
      // Shortened after turn 2 closed, then shortened once more.
      result(10, 'a', replace(3)),
      result(11, 'a', replace(10)),
    ]
    const fake = {
      seq: events.length,
      surface: { nodes: [1, 2, 11, 4, 5, 8] },
      eventAt: (seq: number) => events[seq],
    } as unknown as Session
    const turns = collectFoldTurns(fake, new Map())
    expect(turns.map(turn => [turn.turn, turn.nodes.map(node => Number(node.seq))]))
      .toEqual([[1, [1, 2, 11, 4, 5]], [2, [8]]])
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

  it('tier-merges across a positional descent without dropping the interleaved surface node (W55)', async () => {
    const h = await harness(turnScript(2), 1_500, false, false, 0, {
      budgetRatio: 0.00001,
      tierMinAgeEpochs: 0,
      tierMaxDepth: 2,
    })
    await drive(h, 2)
    const session = h.agent.session
    const appendCompartment = (of: readonly number[], body: string) => session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `tier: deterministic\n\n${body}` }],
      source: { kind: 'context-compartment', of: [...of] },
    }), { surfaceOp: 'append' })
    appendCompartment([1, 2], 'x'.repeat(4_000))
    const middle = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'live interleaved note' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    appendCompartment([3, 4], 'y'.repeat(4_000))
    // Replace the middle node only after the later compartment exists: the fresh
    // seq is numerically largest while the node stays positionally between the
    // two compartments, so a numeric sourceEventSeqs range would omit it.
    const middleEvent = session.eventAt(middle.seq)
    if (middleEvent?.type !== 'user/message') throw new Error('middle is not a user message')
    session.append('user/message', middleEvent.data, {
      surfaceOp: { op: 'replace', startSeq: middle.seq, endSeq: middle.seq },
      sourceEventSeqs: [middle.seq],
    })
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    const settings = readContextSettings(h.ctx)
    ;(controller as unknown as {
      applyTierMerge: (session: unknown, payload: { soft: number }, runtime: object, settings: unknown) => void
    }).applyTierMerge(session, { soft: 1_500 }, {}, settings)
    const merged = h.events.filter(event => event.type === 'context/compartment'
      && (event.data.compartment.tier === 'tier-merged' || event.data.compartment.tier === 'tier-stub'))
    expect(merged.length).toBeGreaterThan(0)
    expect(() => assertSnapshotRelationships(session)).not.toThrow()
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

  it('falls back from a missing Keeper group to the summariser seat (W60)', async () => {
    const h = await harness(turnScript(2), 1_500, false, false, 0, undefined, false, {
      parameters: {
        context: {
          engine: 'v2',
          budget: { minWorkingTokens: 0, overrides: { [`${MODEL}/${MODEL}`]: { soft: 1_500, tail: 300 } } },
          keeper: { chain: 'free' },
        },
      },
      personas: { compaction: { provider: MODEL, model: 'seat-model' } },
    })
    await drive(h, 2)
    h.ctx.reflect.provide('modelChains', { resolve: () => undefined })
    const settings = readContextSettings(h.ctx)
    const route = await resolveKeeperRoute(h.ctx, settings, h.agent.session)
    expect(route?.source).toBe('summarizer')
    expect(route?.links[0]).toEqual({ provider: MODEL, model: 'seat-model' })
  })

  it('falls back to the session route when neither configured nor summariser seat resolves (W60)', async () => {
    const h = await harness(turnScript(2), 1_500, false, false, 0, undefined, false, {
      parameters: {
        context: {
          engine: 'v2',
          budget: { minWorkingTokens: 0, overrides: { [`${MODEL}/${MODEL}`]: { soft: 1_500, tail: 300 } } },
          keeper: { chain: 'free' },
        },
      },
    })
    await drive(h, 2)
    h.ctx.reflect.provide('modelChains', { resolve: () => undefined })
    const settings = readContextSettings(h.ctx)
    const route = await resolveKeeperRoute(h.ctx, settings, h.agent.session)
    expect(route?.source).toBe('session')
    expect(route?.links).toEqual([{ provider: MODEL, model: MODEL }])
  })

  it('keeps a configured Keeper group and records the configured source (W60)', async () => {
    const h = await harness(turnScript(2), 1_500, false, false, 0, undefined, false, {
      parameters: {
        context: {
          engine: 'v2',
          budget: { minWorkingTokens: 0, overrides: { [`${MODEL}/${MODEL}`]: { soft: 1_500, tail: 300 } } },
          keeper: { chain: 'keeper-group' },
        },
      },
    })
    await drive(h, 2)
    h.ctx.reflect.provide('modelChains', {
      resolve: (id: string) => id === 'keeper-group'
        ? { id, links: [{ provider: MODEL, model: 'keeper-model' }] }
        : undefined,
    })
    const settings = readContextSettings(h.ctx)
    const route = await resolveKeeperRoute(h.ctx, settings, h.agent.session)
    expect(route?.source).toBe('configured')
    expect(route?.links[0]).toEqual({ provider: MODEL, model: 'keeper-model' })
  })
})


class KeeperFailoverAdapter extends LlmAdapter {
  deadCalls = 0
  liveCalls = 0
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider, id: model, name: model,
      context: { contextWindow: 200_000, source: 'configured' },
      defaultMaxTokens: 2_000,
    })
  }
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.provider === 'dead') {
      this.deadCalls += 1
      throw new Error('AUTH 401: subscription to the free seat has ended')
    }
    this.liveCalls += 1
    const prompt = options.messages
      .flatMap(message => message.content)
      .map(block => block.type === 'text' ? block.text : '')
      .join('\n')
    const match = /CHUNK \d+ · seq (\d+)\.\.(\d+)/u.exec(prompt)
    const json = JSON.stringify({
      title: 'Live keeper fold',
      period: { fromSeq: Number(match?.[1] ?? 0), toSeq: Number(match?.[2] ?? 0) },
      summary: ['The next live link answered.'],
      userDirectives: [],
      decisions: [],
      changes: [],
      fixes: [],
      openItems: [],
      vision: [],
      memoryCandidates: [],
    })
    for (const chunk of textChunks(json)) yield chunk
  }
}

describe('context v2 keeper failover (W92)', () => {
  it('appends summariser and session seats after a configured chain group', async () => {
    const h = await harness(turnScript(2), 1_500, false, false, 0, undefined, false, {
      parameters: {
        context: {
          engine: 'v2',
          budget: { minWorkingTokens: 0, overrides: { [`${MODEL}/${MODEL}`]: { soft: 1_500, tail: 300 } } },
          keeper: { chain: 'keeper-group' },
        },
      },
      personas: { compaction: { provider: MODEL, model: 'seat-model' } },
    })
    await drive(h, 2)
    h.ctx.reflect.provide('modelChains', {
      resolve: (id: string) => id === 'keeper-group'
        ? { id, links: [{ provider: MODEL, model: 'keeper-model' }] }
        : undefined,
    })
    const settings = readContextSettings(h.ctx)
    const route = await resolveKeeperRoute(h.ctx, settings, h.agent.session)
    expect(route?.source).toBe('configured')
    expect(route?.links.slice(0, 3)).toEqual([
      { provider: MODEL, model: 'keeper-model' },
      { provider: MODEL, model: 'seat-model' },
      { provider: MODEL, model: MODEL },
    ])
  })

  it('fails over past an AUTH-dead chain link and lands a real Keeper compartment', async () => {
    const h = await harness(turnScript(4), 1_500, false, false, 0, undefined, false, {
      parameters: {
        context: {
          engine: 'v2',
          budget: { minWorkingTokens: 0, overrides: { [`${MODEL}/${MODEL}`]: { soft: 1_500, tail: 300 } } },
          keeper: { chain: 'free', enabled: true },
        },
      },
    })
    await drive(h, 4)
    const adapter = new KeeperFailoverAdapter()
    h.ctx.llm.registerAdapter(['dead', 'liveker'], adapter)
    h.ctx.reflect.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { links: [{ provider: 'dead', model: 'dead-model' }, { provider: 'liveker', model: 'live-model' }] }
        : undefined,
    })
    const controller = new ContextV2Fold(h.ctx)
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budget, settings, { force: true, awaitKeeper: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    expect(adapter.deadCalls).toBeGreaterThan(0)
    expect(adapter.liveCalls).toBeGreaterThan(0)
    const compartments = h.events.filter(event => event.type === 'context/compartment')
    expect(compartments.some(event => event.type === 'context/compartment'
      && event.data.compartment.tier === 'keeper'
      && event.data.compartment.sourceRoute === 'liveker/live-model')).toBe(true)
    const telemetry = h.events.find(event => event.type === 'compaction/telemetry' && event.data.phase === 'end')
    expect(telemetry?.type).toBe('compaction/telemetry')
    if (telemetry?.type === 'compaction/telemetry') {
      expect(telemetry.data.keeperStatus).toBe('finished')
      expect(telemetry.data.foldTier).toBe('Keeper')
      expect(telemetry.data.answeredProvider).toBe('liveker')
      expect(telemetry.data.answeredModel).toBe('live-model')
      expect(telemetry.data.keeperFailure).toBeUndefined()
    }
    // The shared route-health ledger records the dead link's cooldown; the
    // link that answered has no ledger entry.
    const health = h.ctx.llm.routeHealth()
    expect(health.find(entry => entry.provider === 'dead' && entry.model === 'dead-model')?.cooling).toBe(true)
    expect(health.find(entry => entry.provider === 'liveker' && entry.model === 'live-model')).toBeUndefined()
  })
})

describe('context v2 keeper timeouts, late upgrade, chunking and pool rotation (W93)', () => {
  it('marks a hold-timeout fold timed-out and upgrades it in place when the Keeper finishes late', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const slowRunner: KeeperRunner = async (input) => {
      await gate
      return { ok: true, output: keeperOutput(input.chunk), provider: MODEL, model: MODEL }
    }
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: slowRunner })
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budget, settings, { force: true })).toBe(true)
    // The hold timer applies the deterministic floor while the Keeper blocks.
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: false,
      now: Date.now() + 601_000,
    })).toBe(true)
    const ends = (): SessionEvent<'compaction/telemetry'>[] => h.events
      .filter((event): event is SessionEvent<'compaction/telemetry'> =>
        event.type === 'compaction/telemetry' && event.data.phase === 'end')
    const timedOut = ends()[0]
    expect(timedOut?.data.keeperStatus).toBe('timed-out')
    expect(timedOut?.data.foldTier).toBe('deterministic')
    expect(timedOut?.data.keeperFailure?.reason).toContain('did not finish within 600s')
    expect(timedOut?.data.keeperFailure?.model).toBe(MODEL)
    const surfaceText = (): string => h.agent.session.surface.nodes
      .map(seq => h.agent.session.eventAt(seq))
      .filter((event): event is SessionEvent<'user/message'> =>
        event?.type === 'user/message' && event.data.source.kind === 'context-compartment')
      .map(event => event.data.content.map(block => block.type === 'text' ? block.text : '').join(''))
      .join('\n')
    expect(surfaceText()).not.toContain('· Keeper]')
    release?.()
    await controller.whenPrepared(h.agent.session)
    // The late Keeper replaced the deterministic compartment in place: still
    // exactly one surface compartment, now carrying the Keeper version.
    const latePrepared = h.events.find(event => event.type === 'context/fold-prepared')
    const spanCount = latePrepared?.type === 'context/fold-prepared'
      ? (latePrepared.data.prepared.spans?.length ?? 1)
      : 1
    expect(surfaceText()).toContain('· Keeper]')
    expect(surfaceText().match(/\[compartment /gu) ?? []).toHaveLength(spanCount)
    const late = ends().at(-1)
    expect(late?.data.keeperStatus).toBe('late-upgrade')
    expect(late?.data.compactionId).not.toBe(timedOut?.data.compactionId)
    // A late upgrade is an in-place summary improvement, not a new fold: its
    // telemetry must not report fold token movement that looks like a cut.
    expect(late?.data.totalTokensBefore).toBeUndefined()
    expect(late?.data.totalTokensAfter).toBeUndefined()
    expect(late?.data.projectedTokensAfter).toBeUndefined()
    expect(late?.data.answeredProvider).toBe(MODEL)
    expect(h.events.some(event => event.type === 'context/compartment'
      && event.data.compartment.tier === 'keeper')).toBe(true)
    const block = h.events.filter(event => event.type === 'context/keeper-block').at(-1)
    expect(block?.type === 'context/keeper-block' ? block.data.version.source : undefined).toBe('keeper')
    expect(() => assertSnapshotRelationships(h.agent.session)).not.toThrow()
  })

  it('chunks a large span and runs Keeper chunks with bounded concurrency', async () => {
    const h = await harness(turnScript(6), 1_500, false, false, 0, undefined, false, {
      parameters: {
        context: {
          engine: 'v2',
          budget: { minWorkingTokens: 0, overrides: { [`${MODEL}/${MODEL}`]: { soft: 1_500, tail: 300 } } },
          keeper: { chunkTokens: 250, concurrency: 2 },
        },
      },
    })
    await drive(h, 6)
    let active = 0
    let maxActive = 0
    const calls: number[] = []
    const parallelRunner: KeeperRunner = async (input) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      calls.push(input.chunk.index)
      await new Promise(resolve => setTimeout(resolve, 5))
      active -= 1
      return { ok: true, output: keeperOutput(input.chunk), provider: MODEL, model: MODEL }
    }
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: parallelRunner })
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budget, settings, { force: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    const chunkCount = prepared?.type === 'context/fold-prepared' ? prepared.data.prepared.chunks.length : 0
    expect(chunkCount).toBeGreaterThanOrEqual(2)
    expect(calls).toHaveLength(chunkCount)
    expect(maxActive).toBe(2)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    const telemetry = h.events.find(event => event.type === 'compaction/telemetry' && event.data.phase === 'end')
    expect(telemetry?.type === 'compaction/telemetry' ? telemetry.data.keeperStatus : undefined).toBe('finished')
    expect(h.events.filter(event => event.type === 'context/compartment'
      && event.data.compartment.tier === 'keeper')).toHaveLength(chunkCount)
    const surface = h.agent.session.surface.nodes
      .map(seq => h.agent.session.eventAt(seq))
      .filter((event): event is SessionEvent<'user/message'> =>
        event?.type === 'user/message' && event.data.source.kind === 'context-compartment')
      .map(event => event.data.content.map(block => block.type === 'text' ? block.text : '').join(''))
      .join('\n')
    expect(surface.match(/· Keeper\]/gu) ?? []).toHaveLength(chunkCount)
    expect(() => assertSnapshotRelationships(h.agent.session)).not.toThrow()
  })

  it('treats a keypool identity rotation (identity-1 AUTH → identity-2 OK) as a Keeper success, not a dead link', async () => {
    const h = await harness(turnScript(4), 1_500, false, false, 0, undefined, false, {
      parameters: {
        context: {
          engine: 'v2',
          budget: { minWorkingTokens: 0, overrides: { [`${MODEL}/${MODEL}`]: { soft: 1_500, tail: 300 } } },
          keeper: { chain: 'free', enabled: true },
        },
      },
    })
    await drive(h, 4)
    const session = h.agent.session
    let rotations = 0
    class KeypoolAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider, id: model, name: 'pooled free seat',
          context: { contextWindow: 128_000, source: 'configured' },
          defaultMaxTokens: 4_000,
        })
      }
      async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        // The credential pool tries identity 1 (AUTH 403), records the rotation
        // on the session, and answers with identity 2 inside the same request.
        rotations += 1
        session.append('llm/attempt-failed', {
          provider: options.provider,
          model: options.model,
          identity: '1',
          code: 'AUTH',
          message: 'AUTH 403: subscription to the free seat has ended',
          next: { identity: '2' },
        }, { ignorable: true })
        const prompt = options.messages
          .flatMap(message => message.content)
          .map(block => block.type === 'text' ? block.text : '')
          .join('\n')
        const match = /CHUNK \d+ · seq (\d+)\.\.(\d+)/u.exec(prompt)
        const json = JSON.stringify({
          title: 'Pooled keeper fold',
          period: { fromSeq: Number(match?.[1] ?? 0), toSeq: Number(match?.[2] ?? 0) },
          summary: ['The second pool identity answered.'],
          userDirectives: [],
          decisions: [],
          changes: [],
          fixes: [],
          openItems: [],
          vision: [],
          memoryCandidates: [],
        })
        for (const chunk of textChunks(json)) yield chunk
      }
    }
    h.ctx.llm.registerAdapter(['freekp'], new KeypoolAdapter())
    h.ctx.reflect.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { links: [{ provider: 'freekp', model: 'free-model' }] }
        : undefined,
    })
    const controller = new ContextV2Fold(h.ctx)
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budget, settings, { force: true, awaitKeeper: true })).toBe(true)
    await controller.whenPrepared(session)
    expect(rotations).toBeGreaterThan(0)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    const telemetry = h.events.find(event => event.type === 'compaction/telemetry' && event.data.phase === 'end')
    expect(telemetry?.type).toBe('compaction/telemetry')
    if (telemetry?.type === 'compaction/telemetry') {
      expect(telemetry.data.keeperStatus).toBe('finished')
      expect(telemetry.data.keeperFailure).toBeUndefined()
      expect(telemetry.data.answeredProvider).toBe('freekp')
    }
    expect(h.events.some(event => event.type === 'context/compartment'
      && event.data.compartment.tier === 'keeper'
      && event.data.compartment.sourceRoute === 'freekp/free-model')).toBe(true)
    // The intermediate identity rotation is internal to the pool: the shared
    // route-health ledger holds no cooldown for the answered route.
    expect(h.ctx.llm.routeHealth().find(entry => entry.provider === 'freekp' && entry.model === 'free-model')).toBeUndefined()
  })
})

// W102: per-attempt Keeper deadlines, full-chain failover and visible failure.
class HangingAdapter extends LlmAdapter {
  calls = 0

  constructor(private readonly mode: 'never' | 'after-first' | 'fail-once' | 'answer') {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: 'hanging keeper seat',
      context: { contextWindow: 128_000, source: 'configured' },
      defaultMaxTokens: 4_000,
    })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls += 1
    if (this.mode === 'never') {
      await new Promise<never>(() => {})
      return
    }
    if (this.mode === 'fail-once' && this.calls === 1) {
      throw new Error('transient upstream failure')
    }
    if (this.mode === 'after-first') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'partial answer' }
      await new Promise<never>(() => {})
      return
    }
    const prompt = options.messages
      .flatMap(message => message.content)
      .map(block => block.type === 'text' ? block.text : '')
      .join('\n')
    const match = /CHUNK \d+ · seq (\d+)\.\.(\d+)/u.exec(prompt)
    const json = JSON.stringify({
      title: 'Answered after failover',
      period: { fromSeq: Number(match?.[1] ?? 0), toSeq: Number(match?.[2] ?? 0) },
      summary: ['A later link answered the Keeper chunk.'],
      userDirectives: [],
      decisions: [],
      changes: [],
      fixes: [],
      openItems: [],
      vision: [],
      memoryCandidates: [],
    })
    for (const chunk of textChunks(json)) yield chunk
  }
}

function keeperOrchestration(keeper: Record<string, unknown>, personas?: Record<string, unknown>): Record<string, unknown> {
  return {
    parameters: {
      context: {
        engine: 'v2',
        budget: { minWorkingTokens: 0, overrides: { [`${MODEL}/${MODEL}`]: { soft: 1_500, hard: 2_100, tail: 300 } } },
        keeper: { chain: 'free', enabled: true, ...keeper },
      },
    },
    ...(personas === undefined ? {} : { personas }),
  }
}

describe('context v2 keeper deadlines and failover (W102)', () => {
  it('resolves every member of a configured selector group in declared order through resolveWhenReady', async () => {
    const h = await harness(turnScript(2), 1_500, false, false, 0, undefined, false, keeperOrchestration({ chain: 'free' }))
    await drive(h, 2)
    h.ctx.reflect.provide('modelChains', {
      resolve: () => undefined,
      resolveWhenReady: async (id: string) => id === 'free'
        ? {
          links: [
            { provider: 'one', model: 'first' },
            { provider: 'two', model: 'second' },
            { provider: 'three', model: 'third' },
          ],
        }
        : undefined,
    })
    const settings = readContextSettings(h.ctx)
    const route = await resolveKeeperRoute(h.ctx, settings, h.agent.session)
    expect(route?.source).toBe('configured')
    expect(route?.links.slice(0, 3)).toEqual([
      { provider: 'one', model: 'first' },
      { provider: 'two', model: 'second' },
      { provider: 'three', model: 'third' },
    ])
  })

  it('keeps each link effort on its own link and never sends the first one as the chosen effort', async () => {
    const h = await harness(turnScript(4), 1_500, false, false, 0, undefined, false, keeperOrchestration(
      { chain: 'free' }, { compaction: { chain: 'seat' } },
    ))
    await drive(h, 4)
    h.ctx.reflect.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { links: [{ provider: 'one', model: 'a', effort: 'low' }, { provider: 'two', model: 'b', effort: 'high' }] }
        : id === 'seat' ? { links: [{ provider: 'three', model: 'c', effort: 'medium' }] } : undefined,
    })
    const calls: { options: GenerateOptions; links: unknown }[] = []
    const llm = h.ctx.llm as unknown as { callValidated: (...args: never[]) => Promise<unknown> }
    llm.callValidated = async (options: GenerateOptions, _validate: unknown, config: { chainLinks: unknown }) => {
      calls.push({ options, links: config.chainLinks })
      return { ok: false, reason: 'scripted', category: 'provider' }
    }
    const controller = new ContextV2Fold(h.ctx)
    expect(await controller.prepare(
      h.agent, budgetOf(h), readContextSettings(h.ctx), { force: true, awaitKeeper: true },
    )).toBe(true)
    expect(calls.length).toBeGreaterThan(0)
    expect(calls[0]?.options.reasoningEffort).toBeUndefined()
    expect(calls[0]?.links).toEqual(expect.arrayContaining([
      { provider: 'one', model: 'a', effort: 'low' },
      { provider: 'two', model: 'b', effort: 'high' },
      { provider: 'three', model: 'c', effort: 'medium' },
    ]))
  })

  it('fails over from a first link that never yields and lands Keeper well before the hold', async () => {
    const h = await harness(turnScript(4), 1_500, false, false, 0, undefined, false, keeperOrchestration({
      chain: 'free',
      firstByteTimeoutSec: 1,
      idleTimeoutSec: 1,
      requestTimeoutSec: 5,
      softFailureCooldownSec: 7,
      holdTimeoutSec: 60,
    }))
    await drive(h, 4)
    const stall = new HangingAdapter('never')
    const live = new HangingAdapter('answer')
    h.ctx.llm.registerAdapter(['stall'], stall)
    h.ctx.llm.registerAdapter(['live'], live)
    h.ctx.reflect.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { links: [{ provider: 'stall', model: 'one' }, { provider: 'live', model: 'two' }] }
        : undefined,
    })
    const controller = new ContextV2Fold(h.ctx)
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    const startedAt = Date.now()
    expect(await controller.prepare(h.agent, budget, settings, { force: true, awaitKeeper: true })).toBe(true)
    const elapsed = Date.now() - startedAt
    expect(elapsed).toBeLessThan(5_000)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    const chunkCount = prepared?.type === 'context/fold-prepared' ? prepared.data.prepared.chunks.length : 1
    expect(stall.calls).toBe(chunkCount)
    expect(live.calls).toBeGreaterThanOrEqual(chunkCount)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    const telemetry = h.events.find(event => event.type === 'compaction/telemetry' && event.data.phase === 'end')
    expect(telemetry?.type).toBe('compaction/telemetry')
    if (telemetry?.type === 'compaction/telemetry') {
      expect(telemetry.data.keeperStatus).toBe('finished')
      expect(telemetry.data.keeperFailure).toBeUndefined()
      expect(telemetry.data.answeredProvider).toBe('live')
      expect(telemetry.data.answeredModel).toBe('two')
    }
    expect(h.events.some(event => event.type === 'context/compartment'
      && event.data.compartment.tier === 'keeper'
      && event.data.compartment.sourceRoute === 'live/two')).toBe(true)
    const entry = h.ctx.llm.routeHealth().find(row => row.provider === 'stall' && row.model === 'one')
    expect(entry?.cooling).toBe(true)
    expect(entry?.failures).toBe(chunkCount)
    expect((entry?.coolingUntil ?? 0) - Date.now()).toBeGreaterThan(0)
  })

  it('fails over when the first link stalls after its first chunk (idle deadline)', async () => {
    const h = await harness(turnScript(4), 1_500, false, false, 0, undefined, false, keeperOrchestration({
      chain: 'free',
      firstByteTimeoutSec: 2,
      idleTimeoutSec: 1,
      requestTimeoutSec: 5,
      holdTimeoutSec: 60,
    }))
    await drive(h, 4)
    const stall = new HangingAdapter('after-first')
    const live = new HangingAdapter('answer')
    h.ctx.llm.registerAdapter(['stall'], stall)
    h.ctx.llm.registerAdapter(['live'], live)
    h.ctx.reflect.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { links: [{ provider: 'stall', model: 'one' }, { provider: 'live', model: 'two' }] }
        : undefined,
    })
    const controller = new ContextV2Fold(h.ctx)
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    const startedAt = Date.now()
    expect(await controller.prepare(h.agent, budget, settings, { force: true, awaitKeeper: true })).toBe(true)
    expect(Date.now() - startedAt).toBeLessThan(5_000)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    const chunkCount = prepared?.type === 'context/fold-prepared' ? prepared.data.prepared.chunks.length : 1
    expect(stall.calls).toBe(chunkCount)
    expect(live.calls).toBeGreaterThanOrEqual(chunkCount)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    const telemetry = h.events.find(event => event.type === 'compaction/telemetry' && event.data.phase === 'end')
    expect(telemetry?.type === 'compaction/telemetry' ? telemetry.data.keeperStatus : undefined).toBe('finished')
    expect(h.events.some(event => event.type === 'context/compartment'
      && event.data.compartment.tier === 'keeper'
      && event.data.compartment.sourceRoute === 'live/two')).toBe(true)
  })

  it('reports a visible all-links failure listing every tried link before the hold', async () => {
    const h = await harness(turnScript(4), 1_500, false, false, 0, undefined, false, keeperOrchestration({
      chain: 'free',
      firstByteTimeoutSec: 1,
      idleTimeoutSec: 1,
      requestTimeoutSec: 2,
      failoverRounds: 1,
      holdTimeoutSec: 30,
    }))
    await drive(h, 4)
    const stallA = new HangingAdapter('never')
    const stallB = new HangingAdapter('never')
    h.ctx.llm.registerAdapter(['stallA'], stallA)
    h.ctx.llm.registerAdapter(['stallB'], stallB)
    h.ctx.reflect.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { links: [{ provider: 'stallA', model: 'a' }, { provider: 'stallB', model: 'b' }] }
        : undefined,
    })
    const controller = new ContextV2Fold(h.ctx)
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    const startedAt = Date.now()
    expect(await controller.prepare(h.agent, budget, settings, { force: true, awaitKeeper: true })).toBe(true)
    expect(Date.now() - startedAt).toBeLessThan(7_000)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    const chunkCount = prepared?.type === 'context/fold-prepared' ? prepared.data.prepared.chunks.length : 1
    expect(stallA.calls).toBe(chunkCount)
    expect(stallB.calls).toBe(chunkCount)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    const telemetry = h.events.find(event => event.type === 'compaction/telemetry' && event.data.phase === 'end')
    expect(telemetry?.type).toBe('compaction/telemetry')
    if (telemetry?.type === 'compaction/telemetry') {
      expect(telemetry.data.keeperStatus).toBe('failed')
      expect(telemetry.data.keeperFailure?.reason).toContain('stallA/a')
      expect(telemetry.data.keeperFailure?.reason).toContain('stallB/b')
      expect(telemetry.data.keeperFailure?.reason).toContain('timeout')
      expect(telemetry.data.keeperFailure?.reason).not.toContain('did not finish within')
    }
  })

  it('skips a link cooling in the shared runtime route-health ledger when a live member remains', async () => {
    const h = await harness(turnScript(4), 1_500, false, false, 0, undefined, false, keeperOrchestration({
      chain: 'free',
      firstByteTimeoutSec: 1,
      idleTimeoutSec: 1,
      requestTimeoutSec: 3,
      holdTimeoutSec: 30,
    }))
    await drive(h, 4)
    const cool = new HangingAdapter('never')
    const live = new HangingAdapter('answer')
    h.ctx.llm.registerAdapter(['cool'], cool)
    h.ctx.llm.registerAdapter(['live'], live)
    h.ctx.reflect.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { links: [{ provider: 'cool', model: 'c' }, { provider: 'live', model: 'l' }] }
        : undefined,
    })
    h.ctx.llm.reportRouteFailure({ provider: 'cool', model: 'c', category: 'timeout', code: 'TIMEOUT', message: 'cooling' })
    const controller = new ContextV2Fold(h.ctx)
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budget, settings, { force: true, awaitKeeper: true })).toBe(true)
    expect(cool.calls).toBe(0)
    expect(live.calls).toBeGreaterThanOrEqual(1)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    const telemetry = h.events.find(event => event.type === 'compaction/telemetry' && event.data.phase === 'end')
    expect(telemetry?.type === 'compaction/telemetry' ? telemetry.data.keeperStatus : undefined).toBe('finished')
  })

  it('retries a failed link on the next failover round', async () => {
    const h = await harness(turnScript(4), 1_500, false, false, 0, undefined, false, keeperOrchestration({
      chain: 'free',
      firstByteTimeoutSec: 1,
      idleTimeoutSec: 1,
      requestTimeoutSec: 3,
      failoverRounds: 2,
      holdTimeoutSec: 30,
    }))
    await drive(h, 4)
    const flaky = new HangingAdapter('fail-once')
    h.ctx.llm.registerAdapter(['flaky'], flaky)
    h.ctx.reflect.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { links: [{ provider: 'flaky', model: 'one' }] }
        : undefined,
    })
    const controller = new ContextV2Fold(h.ctx)
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budget, settings, { force: true, awaitKeeper: true })).toBe(true)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    const chunkCount = prepared?.type === 'context/fold-prepared' ? prepared.data.prepared.chunks.length : 1
    // One failed first attempt per chunk plus the retried round that succeeds.
    expect(flaky.calls).toBe(chunkCount + 1)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    const telemetry = h.events.find(event => event.type === 'compaction/telemetry' && event.data.phase === 'end')
    expect(telemetry?.type === 'compaction/telemetry' ? telemetry.data.keeperStatus : undefined).toBe('finished')
  })
})

/** A Keeper member that never answers, but emits transport keepalives forever. */
class KeepaliveHangKeeperAdapter extends LlmAdapter {
  calls = 0
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 200_000, source: 'configured' }, defaultMaxTokens: 2_000 })
  }
  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls += 1
    const signal = options.signal
    return (async function* () {
      if (signal === undefined) throw new Error('need signal')
      await new Promise<never>((_resolve, reject) => {
        if (signal.aborted) { reject(new Error('aborted')); return }
        const stop = (): void => { reject(new Error('aborted')) }
        signal.addEventListener('abort', stop, { once: true })
        const timer = setInterval(() => { reportAttemptActivity(signal) }, 100)
        signal.addEventListener('abort', () => { clearInterval(timer) }, { once: true })
      })
    })()
  }
}

/** A Keeper member that answers a valid fold compartment for every chunk. */
class KeeperAnswerAdapter extends LlmAdapter {
  calls = 0
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 200_000, source: 'configured' }, defaultMaxTokens: 2_000 })
  }
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls += 1
    const prompt = options.messages
      .flatMap(message => message.content)
      .map(block => block.type === 'text' ? block.text : '')
      .join('\n')
    const match = /CHUNK \d+ · seq (\d+)\.\.(\d+)/u.exec(prompt)
    const json = JSON.stringify({
      title: 'Live keeper fold',
      period: { fromSeq: Number(match?.[1] ?? 0), toSeq: Number(match?.[2] ?? 0) },
      summary: ['The second member answered after the first stalled.'],
      userDirectives: [], decisions: [], changes: [], fixes: [], openItems: [], vision: [], memoryCandidates: [],
    })
    for (const chunk of textChunks(json)) yield chunk
  }
}

describe('context v2 fold W122 regressions', () => {
  it('reports the routed window in the prepared payload instead of the hard cap', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    const budget = budgetOf(h)
    expect(await controller.prepare(h.agent, budget, readContextSettings(h.ctx), { force: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    expect(prepared?.type).toBe('context/fold-prepared')
    if (prepared?.type === 'context/fold-prepared') {
      expect(prepared.data.prepared.window).toBe(budget.window)
      expect(prepared.data.prepared.hard).toBeLessThanOrEqual(budget.window ?? 0)
      expect(prepared.data.prepared.window).not.toBe(prepared.data.prepared.hard)
    }
  })

  it('shadows a system section delta that a later system message supersedes instead of splitting the fold', () => {
    const system = (text: string) => ({
      type: 'system/message',
      data: { message: { content: [{ type: 'text', text }], source: { kind: 'system-prompt', sections: [{ name: 'harness:identity' }] } } },
    })
    const events = new Map<number, unknown>([
      [4, system('The following replaces the earlier instructions from harness:identity.')],
      [7, system('The following replaces the earlier instructions from harness:identity.')],
    ])
    const fake = {
      surface: { nodes: [1, 2, 3, 4, 5, 6, 7] },
      eventAt: (seq: number) => events.get(seq) ?? { type: 'assistant/message' },
    } as unknown as Session
    const node = (seq: number, tokens: number) => ({ seq: seq as SessionSeq, kind: 'U' as const, text: '', tokens })
    const span = {
      turns: [
        { turn: 0, nodes: [node(1, 1_000), node(2, 1_000)], finished: true },
        { turn: 1, nodes: [node(3, 1_000)], finished: true },
        { turn: 2, nodes: [node(5, 500), node(6, 500)], finished: true },
      ],
      fromTurn: 0,
      toTurn: 2,
      fromSeq: 1 as SessionSeq,
      toSeq: 6 as SessionSeq,
      seqs: [1, 2, 3, 5, 6] as SessionSeq[],
      rawTokens: 4_000,
      projectedTokens: 400,
    }
    const split = splitAtHardBarriers(fake, span)
    expect(split).toHaveLength(1)
    expect(split[0]?.turns.map(turn => turn.turn)).toEqual([0, 1, 2])
    expect(split[0]?.rawTokens).toBe(4_000)
  })

  it('does not re-append one-off optimizer notices or turn digests after a fold', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const lastSeq = h.agent.session.surface.nodes.at(-1) as SessionSeq
    h.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Tools optimized: old notice' }],
      source: { kind: 'tool-optimization', form: 'notice', summary: 'Tools optimized' } as never,
    }), { surfaceOp: 'append' })
    h.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '[turn digest] old digest' }],
      source: { kind: 'context-digest', of: [lastSeq] } as never,
    }), { surfaceOp: 'append' })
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
    const surface = h.agent.session.surface.nodes
      .map(seq => h.agent.session.eventAt(seq))
      .filter(event => event?.type === 'user/message')
      .map(event => event as SessionEvent<'user/message'>)
    // A notice/digest inside the protected raw tail may remain once; what a
    // fold must never do is re-append or duplicate it (W122/W137).
    expect(surface.filter(event => (event.data.source as { kind?: string }).kind === 'tool-optimization').length)
      .toBeLessThanOrEqual(1)
    expect(surface.filter(event => event.data.source.kind === 'context-digest').length)
      .toBeLessThanOrEqual(1)
    expect(() => assertSnapshotRelationships(h.agent.session)).not.toThrow()
  })

  it('lifts the target above fixed layers so a fixed-dominated surface still reaches it', async () => {
    const h = await harness(turnScript(3), 500, false, false, 0)
    h.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'un-foldable fixed layer '.repeat(12_000) }],
      source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
    }), { surfaceOp: 'append' })
    await drive(h, 3)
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
    const telemetry = h.events.find(event => event.type === 'compaction/telemetry' && event.data.phase === 'end')
    expect(telemetry?.type).toBe('compaction/telemetry')
    if (telemetry?.type === 'compaction/telemetry') {
      expect(telemetry.data.targetReached).toBe(true)
      expect(telemetry.data.targetUnreachableReason).toBeUndefined()
    }
  })

  it('fails over from a keepalive-hanging Keeper member to the next member inside the first-byte deadline', async () => {
    const h = await harness(turnScript(4), 1_500, false, false, 0, undefined, false, {
      parameters: {
        context: {
          engine: 'v2',
          budget: { minWorkingTokens: 0, overrides: { [`${MODEL}/${MODEL}`]: { soft: 1_500, tail: 300 } } },
          keeper: { chain: 'free', enabled: true, firstByteTimeoutSec: 1, idleTimeoutSec: 1, failoverRounds: 2 },
        },
      },
      personas: { compaction: { provider: 'kilo', model: 'subquadratic/subq-savant-1.4', chain: 'free' } },
    })
    await drive(h, 4)
    const hang = new KeepaliveHangKeeperAdapter()
    const live = new KeeperAnswerAdapter()
    h.ctx.llm.registerAdapter(['opencode-go'], hang)
    h.ctx.llm.registerAdapter(['kilo'], live)
    h.ctx.reflect.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { id, links: [
          { provider: 'opencode-go', model: 'subq-savant-1.4-free' },
          { provider: 'kilo', model: 'baidu/ernie-5.5-flash-preview:free' },
        ] }
        : undefined,
    })
    const controller = new ContextV2Fold(h.ctx)
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    const started = Date.now()
    expect(await controller.prepare(h.agent, budget, settings, { force: true, awaitKeeper: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(hang.calls).toBeGreaterThan(0)
    expect(live.calls).toBeGreaterThan(0)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    const telemetry = h.events.find(event => event.type === 'compaction/telemetry' && event.data.phase === 'end')
    expect(telemetry?.type).toBe('compaction/telemetry')
    if (telemetry?.type === 'compaction/telemetry') {
      expect(telemetry.data.keeperStatus).toBe('finished')
      expect(telemetry.data.foldTier).toBe('Keeper')
      expect(telemetry.data.answeredProvider).toBe('kilo')
    }
  }, 30_000)
})
describe('context v2 fold W137 regressions', () => {
  it('bounds the Keeper prompt to ledger entries touched by its chunk', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    for (let index = 0; index < 80; index += 1) {
      h.agent.session.append('context/ledger', {
        entry: {
          id: `stale-ledger-${String(index)}`,
          kind: 'fact',
          projectId: 'session-test',
          sessionId: String(h.agent.session.id),
          createdAt: new Date().toISOString(),
          seqs: [9_999_999],
          source: 'keeper',
          actor: 'keeper',
          status: 'active',
          supersedes: [],
          data: { quote: `LEAK_MARKER ${'x'.repeat(2_000)}` },
        },
      } as never, { ignorable: true })
    }
    let prompt = ''
    const capture: KeeperRunner = async (input) => {
      prompt = input.prompt.user
      return { ok: true, output: keeperOutput(input.chunk), provider: MODEL, model: MODEL }
    }
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: capture })
    expect(await controller.prepare(h.agent, budgetOf(h), readContextSettings(h.ctx), { force: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    expect(prompt.length).toBeLessThan(100_000)
    expect(prompt).not.toContain('LEAK_MARKER')
  })

  it('restore keeps the prepared tail budget but only an applied fold sets lastFoldTurn', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const first = new ContextV2Fold(h.ctx, { keeperRunner })
    expect(await first.prepare(h.agent, budgetOf(h), readContextSettings(h.ctx), { force: true })).toBe(true)
    await first.whenPrepared(h.agent.session)
    const restarted = new ContextV2Fold(h.ctx, { keeperRunner })
    restarted.restore(h.agent.session)
    const runtime = (restarted as unknown as {
      runtime(session: unknown): { lastFoldTurn?: number; budget?: { tail: number } }
    }).runtime(h.agent.session)
    expect(runtime.lastFoldTurn).toBeUndefined()
    expect(runtime.budget?.tail).toBeGreaterThan(0)
  })

  it('records the applied turn for the churn guard and restores it only after an applied fold', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    const budget = budgetOf(h)
    expect(await controller.prepare(h.agent, budget, readContextSettings(h.ctx), { force: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    if (prepared?.type !== 'context/fold-prepared') return
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    const runtime = (controller as unknown as {
      runtime(session: unknown): { lastFoldTurn?: number }
    }).runtime(h.agent.session)
    expect(runtime.lastFoldTurn).toBe(4)
    const restarted = new ContextV2Fold(h.ctx, { keeperRunner })
    restarted.restore(h.agent.session)
    const restored = (restarted as unknown as {
      runtime(session: unknown): { lastFoldTurn?: number }
    }).runtime(h.agent.session)
    expect(restored.lastFoldTurn).toBe(4)
  })

  it('marks a pre-relief plan stale when a replace changed its span content', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    expect(await controller.prepare(h.agent, budgetOf(h), readContextSettings(h.ctx), { force: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    if (prepared?.type !== 'context/fold-prepared') return
    const first = prepared.data.prepared.span.seqs[0] as SessionSeq
    expect(first).toBeDefined()
    const replaceOptions = {
      surfaceOp: { op: 'replace' as const, startSeq: first, endSeq: first },
      sourceEventSeqs: [first],
    } as never
    const event = h.agent.session.eventAt(first)
    if (event?.type === 'user/message') {
      h.agent.session.append('user/message', createUserMessage({
        source: event.data.source,
        content: [{ type: 'text', text: `${event.data.content.map(block => block.type === 'text' ? block.text : '').join('')} edited` }],
      }), replaceOptions)
    } else if (event?.type === 'tool/result') {
      h.agent.session.append('tool/result', {
        ...event.data,
        message: { ...event.data.message, content: [{ type: 'text', text: 'edited tool result' }] },
      } as never, replaceOptions)
    } else if (event?.type === 'assistant/message') {
      h.agent.session.append('assistant/message', {
        ...event.data,
        message: { ...event.data.message, content: [{ type: 'text', text: 'edited assistant' }] },
      } as never, replaceOptions)
    }
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budgetOf(h).hard + 1,
      hard: budgetOf(h).hard,
    })).toBe(true)
    expect(h.events.some(event => event.type === 'compaction/end')).toBe(true)
  })

  it('does not leave duplicate active compartment rows for a late Keeper on a covered fold', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const slow: KeeperRunner = async (input) => {
      await gate
      return { ok: true, output: keeperOutput(input.chunk), provider: MODEL, model: MODEL }
    }
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: slow })
    const budget = budgetOf(h)
    expect(await controller.prepare(h.agent, budget, readContextSettings(h.ctx), { force: true })).toBe(true)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: false,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
      now: Date.now() + 601_000,
    })).toBe(true)
    // Simulate a newer fold covering the applied one before the old Keeper
    // settles; the late result must store knowledge without duplicate rows.
    const surfaceSeq = h.agent.session.surface.nodes.at(-1) as SessionSeq
    const compactionId = brandString<import('@deepseek-ai/dsh-compaction').CompactionId>('newer-fold')
    h.agent.session.append('compaction/start', { compactionId, turn: null })
    h.agent.session.append('compaction/summary', {
      compactionId,
      summary: [{ type: 'text', text: 'newer fold' }],
      shadowedRange: { start: surfaceSeq, end: surfaceSeq },
      shadowedSeqs: [surfaceSeq],
      shadowedTokenCount: 1,
      provider: MODEL,
      model: MODEL,
    }, { ignorable: true })
    release?.()
    await controller.whenPrepared(h.agent.session)
    const rows = new Map<string, { seqFrom: number; seqTo: number; supersededBy?: string }>()
    for (const event of h.events) {
      if (event.type !== 'context/compartment') continue
      const row = event.data.compartment
      rows.set(row.id, {
        seqFrom: row.seqFrom,
        seqTo: row.seqTo,
        ...row.supersededBy === undefined ? {} : { supersededBy: row.supersededBy },
      })
    }
    const active = [...rows.values()].filter(row => row.supersededBy === undefined)
    const ranges = new Map<string, number>()
    for (const row of active) {
      const key = `${String(row.seqFrom)}-${String(row.seqTo)}`
      ranges.set(key, (ranges.get(key) ?? 0) + 1)
    }
    for (const count of ranges.values()) expect(count).toBe(1)
  })

  it('keeps a held plan across hard relief only while its span is unchanged', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const slow: KeeperRunner = async (input) => {
      await gate
      return { ok: true, output: keeperOutput(input.chunk), provider: MODEL, model: MODEL }
    }
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: slow })
    try {
      expect(await controller.prepare(h.agent, budgetOf(h), readContextSettings(h.ctx), { force: true })).toBe(true)
      // Relief touching a node outside the prepared span keeps the plan.
      h.agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'relief outside span' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      expect(controller.reconcileHeldPlan(h.agent.session)).toBe(true)

      // A replacement inside the span changes its content digest and discards.
      const prepared = h.events.find(event => event.type === 'context/fold-prepared')
      if (prepared?.type !== 'context/fold-prepared') return
      const first = prepared.data.prepared.span.seqs[0] as SessionSeq
      const event = h.agent.session.eventAt(first)
      const replaceOptions = {
        surfaceOp: { op: 'replace' as const, startSeq: first, endSeq: first },
        sourceEventSeqs: [first],
      } as never
      if (event?.type === 'user/message') {
        h.agent.session.append('user/message', createUserMessage({
          source: event.data.source,
          content: [{ type: 'text', text: 'edited inside span' }],
        }), replaceOptions)
      } else if (event?.type === 'tool/result') {
        h.agent.session.append('tool/result', {
          ...event.data,
          message: { ...event.data.message, content: [{ type: 'text', text: 'edited inside span' }] },
        } as never, replaceOptions)
      } else if (event?.type === 'assistant/message') {
        h.agent.session.append('assistant/message', {
          ...event.data,
          message: { ...event.data.message, content: [{ type: 'text', text: 'edited inside span' }] },
        } as never, replaceOptions)
      }
      expect(controller.reconcileHeldPlan(h.agent.session)).toBe(false)
      expect(controller.stateOf(h.agent.session).state).toBe('idle')
    } finally {
      release?.()
      await controller.whenPrepared(h.agent.session)
    }
  })

  it('folds multiple runs in one transaction and keeps the protected user message in place', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budget, settings, { force: true })).toBe(true)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    if (prepared?.type !== 'context/fold-prepared') return
    const spans = prepared.data.prepared.spans ?? [prepared.data.prepared.span]
    expect(spans.length).toBeGreaterThan(1)
    await controller.whenPrepared(h.agent.session)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    const surface = h.agent.session.surface.nodes.map(seq => h.agent.session.eventAt(seq))
    const compartments = surface
      .map((event, index) => ({ event, index }))
      .filter(entry => entry.event?.type === 'user/message'
        && (entry.event.data.source as { kind?: string }).kind === 'context-compartment')
    expect(compartments).toHaveLength(spans.length)
    // Exactly one compaction transaction/card for the whole multi-run fold.
    expect(h.events.filter(event => event.type === 'compaction/start')).toHaveLength(1)
    expect(h.events.filter(event => event.type === 'compaction/summary')).toHaveLength(1)
    const lastUserSeq = [...spans]
      .flatMap(span => span.seqs)
      .map(Number)
      .reduce((max, seq) => Math.max(max, seq), -1)
    void lastUserSeq
    const userIndexes = surface
      .map((event, index) => ({ event, index }))
      .filter(entry => entry.event?.type === 'user/message' && entry.event.data.source.kind === 'user')
      .map(entry => entry.index)
    const lastUser = userIndexes.at(-1)
    expect(lastUser).toBeDefined()
    if (lastUser !== undefined) {
      // A foldable run after the protected user message is represented by a
      // compartment that comes after the user message, not before it.
      expect(compartments.some(entry => entry.index > lastUser)).toBe(true)
      expect(compartments.some(entry => entry.index < lastUser)).toBe(true)
      expect(surface[lastUser]?.type).toBe('user/message')
      const summary = h.events.find(event => event.type === 'compaction/summary')
      if (summary?.type === 'compaction/summary') {
        const protectedSeq = Number(surface[lastUser]?.seq ?? -1)
        expect(summary.data.shadowedSeqs.map(Number)).not.toContain(protectedSeq)
        expect(new Set(summary.data.shadowedSeqs.map(Number))).toEqual(
          new Set(spans[0]?.seqs.map(Number) ?? []),
        )
      }
      // Additional replaced runs are recorded honestly as prune spans.
      expect(h.events.filter(event => event.type === 'compaction/prune').length)
        .toBeGreaterThanOrEqual(spans.length - 1)
    }
    expect(() => assertSnapshotRelationships(h.agent.session)).not.toThrow()
  })

  it('restores an old single-span prepared payload that has no spans array', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    expect(await controller.prepare(h.agent, budgetOf(h), readContextSettings(h.ctx), { force: true })).toBe(true)
    await controller.whenPrepared(h.agent.session)
    const events = h.agent.session.snapshotEvents().map((event) => {
      if (event.type !== 'context/fold-prepared') return event
      const prepared = { ...event.data.prepared }
      delete (prepared as { spans?: unknown }).spans
      return { ...event, data: { prepared } }
    })
    const legacy = Session.create(brandString<SessionId>('legacy-span'), events)
    const restarted = new ContextV2Fold(h.ctx, { keeperRunner })
    const state = restarted.restore(legacy)
    expect(['deterministic-ready', 'ready', 'none'].includes(state.state)).toBe(true)
    const restored = (restarted as unknown as {
      runtime(session: unknown): { lastPayload?: { span: { seqs: number[] }; chunks: unknown[] } }
    }).runtime(legacy)
    expect(restored.lastPayload?.span.seqs.length).toBeGreaterThan(0)
    expect(restored.lastPayload?.chunks.length).toBeGreaterThan(0)
  })

  it('stays deterministic in mechanical mode even with keeper enabled', async () => {
    const orchestration = {
      parameters: {
        context: JSON.parse(contextSettings(1_500)),
        compaction: { mode: 'mechanical' },
      },
    }
    const h = await harness(turnScript(3), 1_500, false, false, 0, undefined, false, orchestration)
    await drive(h, 3)
    let keeperCalls = 0
    const controller = new ContextV2Fold(h.ctx, {
      keeperRunner: async (input) => {
        keeperCalls += 1
        return { ok: true, output: keeperOutput(input.chunk), provider: MODEL, model: MODEL }
      },
    })
    expect(await controller.prepare(h.agent, budgetOf(h), readContextSettings(h.ctx), { force: true })).toBe(true)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    if (prepared?.type !== 'context/fold-prepared') return
    expect(prepared.data.prepared.deterministic).toBe(true)
    await controller.whenPrepared(h.agent.session)
    expect(keeperCalls).toBe(0)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budgetOf(h).hard + 1,
      hard: budgetOf(h).hard,
    })).toBe(true)
    expect(h.events.some(event => event.type === 'context/compartment'
      && event.data.compartment.tier === 'keeper')).toBe(false)
  })

  it('discards a late Keeper upgrade once mechanical mode is switched on', async () => {
    const orchestration: { parameters: { context: Record<string, unknown>; compaction: Record<string, unknown> } } = {
      parameters: {
        context: JSON.parse(contextSettings(1_500)),
        compaction: { mode: 'llm' },
      },
    }
    const h = await harness(turnScript(3), 1_500, false, false, 0, undefined, false, orchestration as never)
    await drive(h, 3)
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const controller = new ContextV2Fold(h.ctx, {
      keeperRunner: async (input) => {
        await gate
        return { ok: true, output: keeperOutput(input.chunk), provider: MODEL, model: MODEL }
      },
    })
    const budget = budgetOf(h)
    expect(await controller.prepare(h.agent, budget, readContextSettings(h.ctx), { force: true })).toBe(true)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: false,
      now: Date.now() + 601_000,
    })).toBe(true)
    orchestration.parameters.compaction = { mode: 'mechanical' }
    release?.()
    await controller.whenPrepared(h.agent.session)
    expect(h.events.some(event => event.type === 'compaction/telemetry'
      && event.data.keeperStatus === 'late-upgrade')).toBe(false)
    expect(h.events.some(event => event.type === 'context/compartment'
      && event.data.compartment.tier === 'keeper')).toBe(false)
  })

  it('upgrades a multi-run fold late without claiming protected nodes or duplicating compartments', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const controller = new ContextV2Fold(h.ctx, {
      keeperRunner: async (input) => {
        await gate
        return { ok: true, output: keeperOutput(input.chunk), provider: MODEL, model: MODEL }
      },
    })
    const budget = budgetOf(h)
    expect(await controller.prepare(h.agent, budget, readContextSettings(h.ctx), { force: true })).toBe(true)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    if (prepared?.type !== 'context/fold-prepared') return
    const spans = prepared.data.prepared.spans ?? [prepared.data.prepared.span]
    expect(spans.length).toBeGreaterThan(1)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: false,
      now: Date.now() + 601_000,
    })).toBe(true)
    release?.()
    await controller.whenPrepared(h.agent.session)
    const surface = h.agent.session.surface.nodes.map(seq => h.agent.session.eventAt(seq))
    const compartments = surface
      .map((event, index) => ({ event, index }))
      .filter(entry => entry.event?.type === 'user/message'
        && (entry.event.data.source as { kind?: string }).kind === 'context-compartment')
    expect(compartments).toHaveLength(spans.length)
    expect(h.events.filter(event => event.type === 'context/compartment'
      && event.data.compartment.tier === 'keeper' && event.data.compartment.supersededBy === undefined).length)
      .toBe(spans.length)
    const lateSummary = h.events.findLast(event => event.type === 'compaction/summary')
    if (lateSummary?.type === 'compaction/summary') {
      const protectedSeqs = new Set(spans.flatMap(span => span.seqs.map(Number)))
      // Late summary only names the single old compartment it really replaced.
      for (const seq of lateSummary.data.shadowedSeqs) {
        expect(protectedSeqs.has(Number(seq))).toBe(false)
      }
      expect(lateSummary.data.shadowedSeqs).toHaveLength(1)
    }
    expect(() => assertSnapshotRelationships(h.agent.session)).not.toThrow()
  })

  it('writes no compartment rows or brackets when applyNow refuses its surface checks', async () => {
    const h = await harness(turnScript(3))
    await drive(h, 3)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    expect(await controller.prepare(h.agent, budgetOf(h), readContextSettings(h.ctx), { force: true })).toBe(true)
    const before = h.events.length
    const internal = controller as unknown as {
      prepareSpanApply(session: unknown, span: unknown): { rangeStart: number; rangeEnd: number; shadowedSeqs: number[]; reAppend: never[] }
    }
    const original = internal.prepareSpanApply.bind(controller)
    internal.prepareSpanApply = (session, span) => {
      const info = original(session, span)
      return { ...info, rangeStart: 999_999 }
    }
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budgetOf(h).hard + 1,
      hard: budgetOf(h).hard,
    })).toBe(false)
    const added = h.events.slice(before)
    expect(added.some(event => event.type === 'context/compartment')).toBe(false)
    expect(added.some(event => event.type === 'compaction/start')).toBe(false)
    expect(controller.stateOf(h.agent.session).state).toBe('idle')
    delete (internal as { prepareSpanApply?: unknown }).prepareSpanApply
  })

  it('keeps a later span aligned to its own position when an earlier span has no deterministic chunks', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    expect(await controller.prepare(h.agent, budgetOf(h), readContextSettings(h.ctx), { force: true })).toBe(true)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    if (prepared?.type !== 'context/fold-prepared') return
    const spans = prepared.data.prepared.spans ?? [prepared.data.prepared.span]
    expect(spans.length).toBeGreaterThan(1)
    const runtime = (controller as unknown as {
      runtime(session: unknown): { deterministic: Map<number, unknown> }
    }).runtime(h.agent.session)
    // Drop every chunk of the first span's deterministic map entry.
    const firstChunkIndices = prepared.data.prepared.chunks
      .filter(chunk => (chunk.spanIndex ?? 0) === 0)
      .map(chunk => chunk.index)
    for (const index of firstChunkIndices) runtime.deterministic.delete(index)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: true,
      workingSetTokens: budgetOf(h).hard + 1,
      hard: budgetOf(h).hard,
    })).toBe(true)
    const summary = h.events.find(event => event.type === 'compaction/summary')
    if (summary?.type === 'compaction/summary') {
      const firstSpanSeqs = new Set(spans[0]?.seqs.map(Number) ?? [])
      expect(summary.data.shadowedSeqs.some(seq => firstSpanSeqs.has(Number(seq)))).toBe(false)
    }
    expect(() => assertSnapshotRelationships(h.agent.session)).not.toThrow()
  })
})

describe('context v2 fold restart rebuilds deterministic compartment bodies', () => {
  async function appliedSurfaceTexts(
    turns: number,
    calls: number,
    restart: boolean,
    expectedSpans: number,
  ): Promise<string[]> {
    const h = await harness(turnScript(turns, calls))
    await drive(h, turns)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: failingRunner })
    const settings = readContextSettings(h.ctx)
    const budget = budgetOf(h)
    expect(await controller.prepare(h.agent, budget, settings, { force: true, awaitKeeper: true })).toBe(true)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    if (prepared?.type !== 'context/fold-prepared') throw new Error('no prepared fold')
    const spans = prepared.data.prepared.spans ?? [prepared.data.prepared.span]
    expect(spans.length).toBe(expectedSpans)
    let session = h.agent.session
    if (restart) {
      const reopened = await writeAndReopenLog(
        brandString<SessionId>('restart-log'),
        session.snapshotEvents(),
      )
      session = Session.create(brandString<SessionId>('restart-session'), reopened)
      const restarted = new ContextV2Fold(h.ctx, { keeperRunner: failingRunner })
      restarted.restore(session)
      expect(restarted.maybeApply(session, {
        rootTurnEnded: true,
        workingSetTokens: 1,
        hard: 1_000_000,
      })).toBe(true)
    } else {
      expect(controller.maybeApply(session, {
        rootTurnEnded: true,
        workingSetTokens: 1,
        hard: 1_000_000,
      })).toBe(true)
    }
    return session.surface.nodes
      .map(seq => session.eventAt(seq))
      .filter((event): event is SessionEvent => event !== undefined)
      .map((event) => {
        if (event.type === 'user/message') {
          return event.data.content.map(block => block.type === 'text' ? block.text : '').join('')
        }
        if (event.type === 'assistant/message' || event.type === 'tool/result') {
          return event.data.message.content.map(block => block.type === 'text' ? block.text : '').join('')
        }
        if (event.type === 'system/message') {
          return event.data.message.content.map(block => block.type === 'text' ? block.text : '').join('')
        }
        return ''
      })
  }

  it('rebuilds the full body for one span after a restart', async () => {
    const uninterrupted = await appliedSurfaceTexts(1, 8, false, 1)
    const restarted = await appliedSurfaceTexts(1, 8, true, 1)
    expect(restarted).toEqual(uninterrupted)
    expect(restarted.join('\n')).toContain('folded deterministically')
  })

  it('rebuilds the full bodies for several spans after a restart', async () => {
    const uninterrupted = await appliedSurfaceTexts(4, 3, false, 2)
    const restarted = await appliedSurfaceTexts(4, 3, true, 2)
    expect(restarted).toEqual(uninterrupted)
    expect(restarted.join('\n')).toContain('folded deterministically')
  })
})

describe('context v2 fold atomic apply and crash-prefix repair (W137 release)', () => {
  function surfaceText(session: Session): string {
    return session.surface.nodes.map(seq => session.eventAt(seq)).filter((event): event is SessionEvent => event !== undefined)
      .map((event) => {
        if (event.type === 'user/message') {
          return event.data.content.map(block => block.type === 'text' ? block.text : '').join('')
        }
        if (event.type === 'assistant/message' || event.type === 'tool/result') {
          return event.data.message.content.map(block => block.type === 'text' ? block.text : '').join('')
        }
        if (event.type === 'system/message') {
          return event.data.message.content.map(block => block.type === 'text' ? block.text : '').join('')
        }
        return ''
      }).join('\n')
  }

  function accountedSeqs(events: readonly SessionEvent[]): Set<number> {
    const seen = new Set<number>()
    for (const event of events) {
      const raw = event as unknown as { sourceEventSeqs?: readonly number[] }
      for (const seq of raw.sourceEventSeqs ?? []) seen.add(Number(seq))
      if (event.type === 'user/message') {
        for (const seq of (event.data.source as { of?: readonly number[] }).of ?? []) seen.add(Number(seq))
      }
      if (event.type === 'compaction/summary') {
        for (const seq of event.data.shadowedSeqs) seen.add(Number(seq))
        seen.add(Number(event.data.shadowedRange.start))
        seen.add(Number(event.data.shadowedRange.end))
      }
    }
    return seen
  }

  function nextTurnNumber(session: Session): number {
    return session.snapshotEvents().filter(event => event.type === 'turn/start').length + 1
  }

  function appendLargeProbeTurn(session: Session): void {
    const firstTurn = nextTurnNumber(session)
    session.append('turn/start', { turn: firstTurn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `probe next fold ${String(firstTurn)} `.repeat(2_000) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn: firstTurn, reason: { kind: 'completed' } })
    const tailTurn = firstTurn + 1
    session.append('turn/start', { turn: tailTurn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `probe tail ${String(tailTurn)}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn: tailTurn, reason: { kind: 'completed' } })
  }

  async function nextFoldWorks(h: Harness, session: Session): Promise<void> {
    appendLargeProbeTurn(session)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner: failingRunner })
    const agent = { session } as unknown as Agent
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(agent, budgetOf(h), settings, { force: true, awaitKeeper: true })).toBe(true)
    expect(controller.maybeApply(session, {
      rootTurnEnded: true,
      workingSetTokens: 1,
      hard: 1_000_000,
    })).toBe(true)
    expect(() => assertSnapshotRelationships(session)).not.toThrow()
  }

  function assertSurfaceConsistent(
    session: Session,
    preSurface: readonly SessionSeq[],
    prompts: readonly string[],
    label = '',
  ): void {
    const nodes = session.surface.nodes.map(Number)
    expect(new Set(nodes).size).toBe(nodes.length)
    const live = new Set(nodes)
    const accounted = accountedSeqs(session.snapshotEvents())
    for (const seq of preSurface) {
      expect(live.has(Number(seq)) || accounted.has(Number(seq))).toBe(true)
    }
    const text = surfaceText(session)
    const liveHuman = session.surface.nodes
      .map(seq => session.eventAt(seq))
      .filter((event): event is SessionEvent<'user/message'> => event?.type === 'user/message'
        && event.data.source.kind === 'user')
      .map(event => event.data.content.map(block => block.type === 'text' ? block.text : '').join(''))
    for (const prompt of prompts) {
      expect(text.includes(prompt), `${label} lost prompt=${prompt} text=${text}`).toBe(true)
      expect(liveHuman.filter(value => value === prompt).length, `${label} duplicate prompt=${prompt}`).toBeLessThanOrEqual(1)
    }
  }

  async function reopenPrefix(prefix: readonly SessionEvent[], id: string): Promise<Session> {
    const session = Session.create(brandString<SessionId>(id), prefix)
    expect(() => assertSnapshotRelationships(session)).not.toThrow()
    return session
  }

  it('applies a multi-span fold as one atomic batch when an append refuses', async () => {
    for (const target of ['compaction/summary', 'compaction/prune', 'user/message', 'compaction/end'] as const) {
      const h = await harness(turnScript(4))
      await drive(h, 4)
      const controller = new ContextV2Fold(h.ctx, { keeperRunner })
      expect(await controller.prepare(h.agent, budgetOf(h), readContextSettings(h.ctx), {
        force: true,
        awaitKeeper: true,
      })).toBe(true)
      const session = h.agent.session
      const beforeSeq = session.seq
      const beforeSurface = [...session.surface.nodes]
      const original = session.append.bind(session)
      const spy = ((type: unknown, ...rest: unknown[]) => {
        const types = typeof type === 'string' ? [type] : Array.isArray(type)
          ? type.map(input => (input as readonly [string])[0])
          : []
        if (types.includes(target)) throw new Error(`refused ${target}`)
        return (original as (...args: unknown[]) => unknown)(type, ...rest)
      }) as typeof session.append
      ;(session as unknown as { append: typeof session.append }).append = spy
      try {
        expect(() => controller.maybeApply(session, {
          rootTurnEnded: true,
          workingSetTokens: 1,
          hard: 1_000_000,
        })).toThrow(`refused ${target}`)
      } finally {
        ;(session as unknown as { append: typeof session.append }).append = original
      }
      expect(session.seq).toBe(beforeSeq)
      expect([...session.surface.nodes]).toEqual(beforeSurface)
      const reopened = await writeAndReopenLog(brandString<SessionId>(`atomic-${target}`), session.snapshotEvents())
      expect(reopened.length).toBe(session.snapshotEvents().length)
      const next = await reopenPrefix(session.snapshotEvents(), `atomic-next-${target}`)
      await nextFoldWorks(h, next)
    }
  })

  it('drops a refused plan so the next prepare can fold again', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    const prepare = async () => controller.prepare(h.agent, budgetOf(h), readContextSettings(h.ctx), {
      force: true,
      awaitKeeper: true,
    })
    const observation = { rootTurnEnded: true, workingSetTokens: 1, hard: 1_000_000 }
    expect(await prepare()).toBe(true)
    const session = h.agent.session
    const original = session.append.bind(session)
    ;(session as unknown as { append: typeof session.append }).append = ((type: unknown, ...rest: unknown[]) => {
      if (Array.isArray(type)) throw new Error('refused batch')
      return (original as (...args: unknown[]) => unknown)(type, ...rest)
    }) as typeof session.append
    try {
      expect(() => controller.maybeApply(session, observation)).toThrow('refused batch')
      expect(controller.maybeApply(session, observation)).toBe(false)
    } finally {
      ;(session as unknown as { append: typeof session.append }).append = original
    }
    expect(await prepare()).toBe(true)
    expect(controller.maybeApply(session, observation)).toBe(true)
  })

  it('upgrades a late Keeper as one atomic batch when an append refuses', async () => {
    for (const target of ['context/compartment', 'user/message', 'compaction/end'] as const) {
      const h = await harness(turnScript(4))
      await drive(h, 4)
      let release: (() => void) | undefined
      const gate = new Promise<void>((resolve) => { release = resolve })
      const controller = new ContextV2Fold(h.ctx, {
        keeperRunner: async (input) => {
          await gate
          return { ok: true, output: keeperOutput(input.chunk), provider: MODEL, model: MODEL }
        },
      })
      expect(await controller.prepare(h.agent, budgetOf(h), readContextSettings(h.ctx), {
        force: true,
      })).toBe(true)
      expect(controller.maybeApply(h.agent, {
        rootTurnEnded: false,
        workingSetTokens: 1,
        hard: 1_000_000,
        now: Date.now() + 601_000,
      })).toBe(true)
      const session = h.agent.session
      const beforeSeq = session.seq
      const beforeSurface = [...session.surface.nodes]
      const beforeRows = session.snapshotEvents()
        .filter(event => event.type === 'context/compartment')
        .map(event => event.type === 'context/compartment'
          ? { id: event.data.compartment.id, supersededBy: event.data.compartment.supersededBy }
          : undefined)
      const original = session.append.bind(session)
      const spy = ((type: unknown, ...rest: unknown[]) => {
        const types = typeof type === 'string' ? [type] : Array.isArray(type)
          ? type.map(input => (input as readonly [string])[0])
          : []
        if (types.includes(target)) throw new Error(`refused ${target}`)
        return (original as (...args: unknown[]) => unknown)(type, ...rest)
      }) as typeof session.append
      ;(session as unknown as { append: typeof session.append }).append = spy
      try {
        release?.()
        await controller.whenPrepared(session)
      } finally {
        ;(session as unknown as { append: typeof session.append }).append = original
      }
      expect(session.seq).toBe(beforeSeq)
      expect([...session.surface.nodes]).toEqual(beforeSurface)
      const afterRows = session.snapshotEvents()
        .filter(event => event.type === 'context/compartment')
        .map(event => event.type === 'context/compartment'
          ? { id: event.data.compartment.id, supersededBy: event.data.compartment.supersededBy }
          : undefined)
      expect(afterRows).toEqual(beforeRows)
      const reopened = await writeAndReopenLog(brandString<SessionId>(`late-atomic-${target}`), session.snapshotEvents())
      expect(reopened.length).toBe(session.snapshotEvents().length)
      const next = await reopenPrefix(session.snapshotEvents(), `late-atomic-next-${target}`)
      await nextFoldWorks(h, next)
    }
  })

  it('reopens and continues after every crash cut of a multi-span apply', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    expect(await controller.prepare(h.agent, budgetOf(h), readContextSettings(h.ctx), {
      force: true,
      awaitKeeper: true,
    })).toBe(true)
    const session = h.agent.session
    const before = session.snapshotEvents()
    const preSurface = [...session.surface.nodes]
    const prompts = before
      .filter((event): event is SessionEvent<'user/message'> => event.type === 'user/message'
        && event.data.source.kind === 'user')
      .map(event => event.data.content.map(block => block.type === 'text' ? block.text : '').join(''))
    expect(controller.maybeApply(session, {
      rootTurnEnded: true,
      workingSetTokens: 1,
      hard: 1_000_000,
    })).toBe(true)
    const full = session.snapshotEvents()
    expect(full.length).toBeGreaterThan(before.length)
    for (let cut = before.length; cut <= full.length; cut += 1) {
      const prefix = full.slice(0, cut)
      const reopened = await reopenPrefix(prefix, `crash-apply-${String(cut)}`)
      const restarted = new ContextV2Fold(h.ctx, { keeperRunner: failingRunner })
      restarted.restore(reopened)
      if (restarted.stateOf(reopened).state === 'ready'
        || restarted.stateOf(reopened).state === 'deterministic-ready') {
        restarted.maybeApply(reopened, {
          rootTurnEnded: true,
          workingSetTokens: 1,
          hard: 1_000_000,
        })
      }
      expect(() => assertSnapshotRelationships(reopened)).not.toThrow()
      assertSurfaceConsistent(reopened, preSurface, prompts, `cut-${String(cut)}/${String(full.length)}`)
      await nextFoldWorks(h, reopened)
    }
  }, 120_000)

  it('reopens and continues after every crash cut of a late Keeper upgrade', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const controller = new ContextV2Fold(h.ctx, {
      keeperRunner: async (input) => {
        await gate
        return { ok: true, output: keeperOutput(input.chunk), provider: MODEL, model: MODEL }
      },
    })
    expect(await controller.prepare(h.agent, budgetOf(h), readContextSettings(h.ctx), {
      force: true,
    })).toBe(true)
    expect(controller.maybeApply(h.agent, {
      rootTurnEnded: false,
      workingSetTokens: 1,
      hard: 1_000_000,
      now: Date.now() + 601_000,
    })).toBe(true)
    const session = h.agent.session
    const before = session.snapshotEvents()
    const preSurface = [...session.surface.nodes]
    const prompts = before
      .filter((event): event is SessionEvent<'user/message'> => event.type === 'user/message'
        && event.data.source.kind === 'user')
      .map(event => event.data.content.map(block => block.type === 'text' ? block.text : '').join(''))
    release?.()
    await controller.whenPrepared(session)
    const full = session.snapshotEvents()
    expect(full.length).toBeGreaterThan(before.length)
    for (let cut = before.length; cut <= full.length; cut += 1) {
      const prefix = full.slice(0, cut)
      const reopened = await reopenPrefix(prefix, `crash-late-${String(cut)}`)
      const restarted = new ContextV2Fold(h.ctx, { keeperRunner: failingRunner })
      restarted.restore(reopened)
      expect(() => assertSnapshotRelationships(reopened)).not.toThrow()
      assertSurfaceConsistent(reopened, preSurface, prompts, `cut-${String(cut)}/${String(full.length)}`)
      await nextFoldWorks(h, reopened)
    }
  }, 120_000)

  it('keeps each summariser link effort and passes the seat effort as operator effort', async () => {
    const h = await harness(turnScript(4), 1_500, false, false, 0, undefined, false, keeperOrchestration(
      { chain: 'free' },
      { compaction: { provider: 'three', model: 'c', chain: 'seat', effort: 'high' } },
    ))
    await drive(h, 4)
    h.ctx.reflect.provide('modelChains', {
      resolve: (id: string) => id === 'seat'
        ? { links: [{ provider: 'three', model: 'c', effort: 'low' }, { provider: 'four', model: 'd', effort: 'medium' }] }
        : undefined,
    })
    const calls: { options: GenerateOptions; links: unknown }[] = []
    const llm = h.ctx.llm as unknown as { callValidated: (...args: never[]) => Promise<unknown> }
    llm.callValidated = async (options: GenerateOptions, _validate: unknown, config: { chainLinks: unknown }) => {
      calls.push({ options, links: config.chainLinks })
      return { ok: false, reason: 'scripted', category: 'provider' }
    }
    const controller = new ContextV2Fold(h.ctx)
    expect(await controller.prepare(
      h.agent, budgetOf(h), readContextSettings(h.ctx), { force: true, awaitKeeper: true },
    )).toBe(true)
    expect(calls.length).toBeGreaterThan(0)
    expect(calls[0]?.options.operatorReasoningEffort).toBe('high')
    expect(calls[0]?.options.reasoningEffort).toBeUndefined()
    expect(calls[0]?.links).toEqual(expect.arrayContaining([
      { provider: 'three', model: 'c', effort: 'low' },
      { provider: 'four', model: 'd', effort: 'medium' },
    ]))
  })
})

describe('context v2 fold deferred orphan repair and combined invariants (W137 release)', () => {
  it('defers orphan compaction repair when restore runs inside a session event publication', async () => {
    const h = await harness(turnScript(4))
    await drive(h, 4)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    expect(await controller.prepare(h.agent, budgetOf(h), readContextSettings(h.ctx), {
      force: true,
      awaitKeeper: true,
    })).toBe(true)
    const session = h.agent.session
    const openId = brandString<import('@deepseek-ai/dsh-compaction').CompactionId>('orphan-reentrant')
    const nextTurn = session.snapshotEvents().filter(event => event.type === 'turn/start').length + 1
    session.append('turn/start', { turn: nextTurn })
    session.append('compaction/start', { compactionId: openId, turn: nextTurn })
    const restarted = new ContextV2Fold(h.ctx, { keeperRunner })
    let thrown: unknown
    h.ctx.on('session/event', (observed, event) => {
      if (observed !== session || event.type !== 'request/header') return
      try {
        restarted.restore(session)
      } catch (error: unknown) {
        thrown = error
      }
    })
    const header = session.requestHeader()
    expect(header).toBeDefined()
    session.append('request/header', { header: header!, reason: 'resume' })
    expect(thrown).toBeUndefined()
    expect(session.snapshotEvents().some(event => event.type === 'compaction/end'
      && event.data.compactionId === openId
      && event.data.error !== undefined)).toBe(false)
    await Promise.resolve()
    expect(session.snapshotEvents().some(event => event.type === 'compaction/end'
      && event.data.compactionId === openId
      && event.data.error !== undefined)).toBe(true)
    session.append('turn/end', { turn: nextTurn, reason: { kind: 'completed' } })
    expect(() => assertSnapshotRelationships(session)).not.toThrow()
  })

  it('keeps tool pairs whole through stubs, barrier trimming and tier merge in one multi-span fold', async () => {
    const h = await harness(turnScript(4), 1_500, false, false, 0, {
      budgetRatio: 0.00001,
      tierMinAgeEpochs: 0,
      tierMaxDepth: 2,
    }, false, undefined, { turn: 0, call: 1 })
    await drive(h, 4)
    const session = h.agent.session
    const firstResult = session.snapshotEvents().find(event => event.type === 'tool/result')
    expect(firstResult?.type).toBe('tool/result')
    if (firstResult?.type !== 'tool/result') return
    const stubTurn = session.snapshotEvents().filter(event => event.type === 'turn/start').length + 1
    session.append('turn/start', { turn: stubTurn })
    session.append('tool/result', {
      ...firstResult.data,
      message: {
        ...firstResult.data.message,
        content: [{
          type: 'text',
          text: `[tool dig · 1 lines/10 tok · ok · → expand seq ${String(firstResult.seq)}]`,
        }],
      },
    } as never, {
      surfaceOp: { op: 'replace', startSeq: firstResult.seq, endSeq: firstResult.seq },
      sourceEventSeqs: [firstResult.seq],
    })
    session.append('turn/end', { turn: stubTurn, reason: { kind: 'completed' } })
    const preSurface = [...session.surface.nodes]
    const pendingCalls = new Map<string, number[]>()
    const pairs: { call: number; result: number }[] = []
    for (const seq of preSurface) {
      const event = session.eventAt(seq)
      if (event?.type === 'assistant/message') {
        for (const block of event.data.message.content) {
          if (block.type !== 'tool-call') continue
          const list = pendingCalls.get(block.id) ?? []
          list.push(Number(seq))
          pendingCalls.set(block.id, list)
        }
      } else if (event?.type === 'tool/result') {
        const call = pendingCalls.get(event.data.message.toolCallId)?.shift()
        if (call !== undefined) pairs.push({ call, result: Number(seq) })
      }
    }
    expect(pairs.length).toBeGreaterThan(0)
    const controller = new ContextV2Fold(h.ctx, { keeperRunner })
    const budget = budgetOf(h)
    const settings = readContextSettings(h.ctx)
    expect(await controller.prepare(h.agent, budget, settings, { force: true, awaitKeeper: true })).toBe(true)
    const prepared = h.events.find(event => event.type === 'context/fold-prepared')
    if (prepared?.type !== 'context/fold-prepared') throw new Error('no prepared fold')
    const spans = prepared.data.prepared.spans ?? [prepared.data.prepared.span]
    expect(spans.length).toBeGreaterThan(1)
    const barrier = session.snapshotEvents().find(event => event.type === 'system/message'
      && event.data.message.content.some(block => block.type === 'text' && block.text.includes('BARRIER')))
    expect(barrier).toBeDefined()
    expect(spans.every(span => !span.seqs.some(seq => Number(seq) === Number(barrier?.seq)))).toBe(true)
    expect(controller.maybeApply(session, {
      rootTurnEnded: true,
      workingSetTokens: budget.hard + 1,
      hard: budget.hard,
    })).toBe(true)
    expect(h.events.some(event => event.type === 'context/compartment'
      && (event.data.compartment.tier === 'tier-merged' || event.data.compartment.tier === 'tier-stub'))).toBe(true)
    const postSurface = new Set(session.surface.nodes.map(Number))
    for (const pair of pairs) {
      expect(postSurface.has(pair.call), `call ${String(pair.call)}/result ${String(pair.result)} split`).toBe(
        postSurface.has(pair.result),
      )
    }
    const live = new Set(session.surface.nodes.map(Number))
    const accounted = new Set<number>()
    for (const event of session.snapshotEvents()) {
      for (const seq of (event as unknown as { sourceEventSeqs?: readonly number[] }).sourceEventSeqs ?? []) {
        accounted.add(Number(seq))
      }
      if (event.type === 'user/message') {
        for (const seq of (event.data.source as { of?: readonly number[] }).of ?? []) accounted.add(Number(seq))
      }
    }
    expect(live.has(Number(barrier?.seq)) || accounted.has(Number(barrier?.seq))).toBe(true)
    expect(() => assertSnapshotRelationships(session)).not.toThrow()
  })
})
