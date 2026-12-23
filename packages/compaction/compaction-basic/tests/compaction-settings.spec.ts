/**
 * Live settings, the compaction summariser seat, window-aware framing, and
 * the deterministic mechanical fallback.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import {
  applySettingsOverrides,
  resolveConfig,
} from '@deepseek-ai/dsh-compaction-basic/src/config.ts'
import {
  readCompactionMode,
  readCompactionSettings,
  resolveCompactionSeat,
} from '@deepseek-ai/dsh-compaction-basic/src/settings.ts'
import { summarizeWithLlm } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import LlmRuntime, {
  createMessage,
  createUserMessage,
  LlmAdapter,
  LlmError,
} from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  GenerateOptions,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'

const SIGNAL = new AbortController().signal
const MODEL = 'conversation-model'
const SEAT = 'seat-model'
const SEAT_PROVIDER = 'seat-provider'

/** Per-context document holder so a spec can replace the document in place. */
const documents = new WeakMap<Context, { current: Record<string, unknown> }>()

/** Provide (once) one structurally valid `enpoi-orchestration` document. */
function withDocument(ctx: Context, document: Record<string, unknown>): void {
  const existing = documents.get(ctx)
  if (existing !== undefined) {
    existing.current = document
    return
  }
  const holder = { current: document }
  documents.set(ctx, holder)
  ctx.reflect.provide('settings', {
    describe: () => [{ ns: 'enpoi-orchestration', value: holder.current }],
  })
}

/** Context with the LLM runtime, projection registry, meter, and one adapter. */
function createContext(): Context {
  const ctx = new Context()
  void new LlmRuntime(ctx)
  new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)
  provideTools(ctx, ['session_event_search', 'session_event_read'])
  return ctx
}

/** One group snapshot as the optional `modelChains` service answers it. */
interface StubGroup {
  readonly id: string
  readonly links: ReadonlyArray<{ provider: string; model: string; effort?: string }>
  /** Legacy document keys the settings schema still accepts; the core loop ignores them. */
  readonly attempts?: number
  readonly onCut?: 'failover' | 'continue'
}

/** Provide the optional `modelChains` service with one stub resolver. */
function provideModelChains(ctx: Context, groups: Record<string, StubGroup>): void {
  ctx.reflect.provide('modelChains', { resolve: (id: string) => groups[id] })
}

/** Structural tools service: only the named tools resolve, as one scope would see them. */
function provideTools(ctx: Context, names: readonly string[]): void {
  const visible = new Set(names)
  ctx.reflect.provide('tools', {
    get: (name: string) => visible.has(name) ? { name } : undefined,
  })
}

/** Recording adapter: known window, deterministic text summary. */
class RecordingAdapter extends LlmAdapter {
  lastOptions: GenerateOptions | undefined

  constructor(
    private readonly contextWindow: number,
    private readonly text = 'condensed summary',
  ) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: this.contextWindow },
      reasoning: {
        efforts: [
          { id: 'high' as never, name: 'High' },
          { id: 'member-low' as never, name: 'Member low' },
        ],
      },
    })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.lastOptions = options
    const block: ContentBlock = { type: 'text', text: this.text }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: this.text }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** Adapter that rejects every attempt with one classified failure. */
class FailingAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  constructor(private readonly error: LlmError) {
    super()
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    throw this.error
  }
}

/** Engine whose summarizer always fails, to force the mechanical fallback. */
class FailingSummaryEngine extends BasicCompactionEngine {
  protected override async summarize(): Promise<never> {
    throw new Error('summarizer offline')
  }
}/** Closed two-message turns followed by one open turn. */
function conversation(turns = 4, text = 'fixture '.repeat(40).trim()): Session {
  const session = Session.create(SessionId(`settings-${turns}-${text.length}`))
  for (let turn = 1; turn <= turns; turn += 1) {
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `${text} user ${turn}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn, step: 1 })
    if (turn === 1) {
      session.append('request/header', {
        header: { config: { provider: MODEL, model: MODEL } },
        reason: 'initial',
      })
    }
    session.append('assistant/message', {
      stream: [],
      turn,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: `answer ${turn} ${text}` }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  session.append('turn/start', { turn: turns + 1 })
  return session
}

function agent(session: Session): Agent {
  return { session, options: {} } as Agent
}

function preStep(ctx: Context, owner: Agent, signal = SIGNAL) {
  return agentEvents(ctx, owner).waterfall(
    'agent/pre-step',
    { modelSelection: { provider: 'mock', model: 'mock' }, messages: [], turn: 1, step: 1, signal },
    () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
  )
}

describe('compaction settings reads', () => {
  it('reads and validates parameters.compaction field by field', () => {
    const ctx = createContext()
    withDocument(ctx, {
      parameters: {
        compaction: {
          thresholdRatio: 0.5,
          retainRatio: 0.1,
          headroomTokens: 1024,
          retainTokens: 64,
          pruneThresholdChars: 4096,
          pruneHeadChars: 2048,
          pruneTailChars: 512,
        },
      },
    })
    expect(readCompactionSettings(ctx)).toEqual({
      thresholdRatio: 0.5,
      retainRatio: 0.1,
      headroomTokens: 1024,
      retainTokens: 64,
      pruneThresholdChars: 4096,
      pruneHeadChars: 2048,
      pruneTailChars: 512,
    })
  })

  it('omits invalid values, the unset zero retention, and missing documents', () => {
    const ctx = createContext()
    expect(readCompactionSettings(ctx)).toEqual({})
    withDocument(ctx, {
      parameters: {
        compaction: {
          thresholdRatio: 0,
          retainRatio: 2,
          headroomTokens: 1.5,
          retainTokens: 0,
          pruneThresholdChars: -1,
          pruneHeadChars: 'many',
          pruneTailChars: -3,
        },
      },
    })
    expect(readCompactionSettings(ctx)).toEqual({})
    withDocument(ctx, { parameters: { compaction: 'nonsense' } })
    expect(readCompactionSettings(ctx)).toEqual({})
  })

  it('fails open when the settings service throws', () => {
    const ctx = createContext()
    ctx.reflect.provide('settings', {
      describe: () => { throw new Error('settings offline') },
    })
    expect(readCompactionSettings(ctx)).toEqual({})
    expect(resolveCompactionSeat(ctx)).toBeUndefined()
  })

  it('reads parameters.compaction.mode live and treats unknown values as llm', () => {
    const ctx = createContext()
    expect(readCompactionMode(ctx)).toBe('llm')
    withDocument(ctx, { parameters: { compaction: { mode: 'mechanical' } } })
    expect(readCompactionMode(ctx)).toBe('mechanical')
    withDocument(ctx, { parameters: { compaction: { mode: 'anything-else' } } })
    expect(readCompactionMode(ctx)).toBe('llm')
    withDocument(ctx, { parameters: { compaction: { mode: 42 } } })
    expect(readCompactionMode(ctx)).toBe('llm')
    withDocument(ctx, { parameters: { compaction: 'mechanical' } })
    expect(readCompactionMode(ctx)).toBe('llm')
  })

  it('passes a group-only seat and its chosen effort through unchanged', () => {
    const ctx = createContext()
    provideModelChains(ctx, {
      auto: { id: 'auto', links: [
        { provider: 'p', model: 'm', effort: 'link-low' },
        { provider: 'q', model: 'n' },
      ] },
    })
    withDocument(ctx, { personas: { compaction: { chain: 'auto', effort: 'high' } } })
    expect(resolveCompactionSeat(ctx)).toEqual({ provider: 'p', model: 'm', chain: 'auto', effort: 'high' })
    withDocument(ctx, { personas: { compaction: { chain: 'auto' } } })
    // A link's own effort belongs to that link, never to the whole group.
    expect(resolveCompactionSeat(ctx)).toEqual({ provider: 'p', model: 'm', chain: 'auto' })
  })

  it('resolves an explicit seat route and inherits without a model-chains service', () => {
    const ctx = createContext()
    expect(resolveCompactionSeat(ctx)).toBeUndefined()

    withDocument(ctx, { personas: { compaction: { provider: 'p', model: 'm' } } })
    expect(resolveCompactionSeat(ctx)).toEqual({ provider: 'p', model: 'm' })

    // A group needs the service: the document's raw chains are not read here.
    withDocument(ctx, {
      personas: { compaction: { chain: 'fast' } },
      chains: { fast: { links: [{ provider: 'p', model: 'm' }, { provider: 'q', model: 'n' }] } },
    })
    expect(resolveCompactionSeat(ctx)).toBeUndefined()

    // An explicit pair stays the seat's own route; the group id is still carried.
    withDocument(ctx, { personas: { compaction: { chain: 'fast', provider: 'p', model: 'm' } } })
    expect(resolveCompactionSeat(ctx)).toEqual({ provider: 'p', model: 'm', chain: 'fast' })

    withDocument(ctx, { personas: { compaction: { provider: 'p' } } })
    expect(resolveCompactionSeat(ctx)).toBeUndefined()
    withDocument(ctx, { personas: { compaction: 'keeper' } })
    expect(resolveCompactionSeat(ctx)).toBeUndefined()
  })

  it('overlays settings on the resolved config and rejects conflicting retention', () => {
    const config = resolveConfig({ headroomTokens: 1000, thresholdRatio: 0.8, retainRatio: 0.16 })
    expect(applySettingsOverrides(config, {})).toEqual(config)

    const overridden = applySettingsOverrides(config, {
      thresholdRatio: 0.5,
      retainRatio: 0.1,
      headroomTokens: 2048,
    })
    expect(overridden).toMatchObject({ thresholdRatio: 0.5, retainRatio: 0.1, headroomTokens: 2048 })

    // An absolute retention wins over the ratio, and an over-threshold ratio
    // falls back to the resolved config instead of failing the turn.
    expect(applySettingsOverrides(config, { retainRatio: 0.9, retainTokens: 128, thresholdRatio: 0.5 }))
      .toMatchObject({ retainTokens: 128 })
    expect(applySettingsOverrides(config, { thresholdRatio: 0.05 }))
      .toMatchObject({ thresholdRatio: 0.05, retainRatio: 0.16 })
  })

  it('resolves the shipped 0.6 trigger default and lets a live settings edit win over it', () => {
    const defaults = resolveConfig({})
    expect(defaults.thresholdRatio).toBe(0.6)

    // Operator settings (e.g. 0.9) still override the shipped default.
    expect(applySettingsOverrides(defaults, { thresholdRatio: 0.9 }))
      .toMatchObject({ thresholdRatio: 0.9, retainRatio: 0.16 })
    expect(applySettingsOverrides(defaults, { thresholdRatio: 0.4 }))
      .toMatchObject({ thresholdRatio: 0.4 })
  })
})

describe('compaction mode mechanical', () => {
  it('bypasses the summarizer model for pressure, overflow and model switch', async () => {
    const ctx = createContext()
    const adapter = new RecordingAdapter(100_000)
    ctx.llm.registerAdapter([MODEL], adapter)
    withDocument(ctx, {
      parameters: { compaction: { mode: 'mechanical', thresholdRatio: 0.005, retainTokens: 1 } },
    })
    const compact = new BasicCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 1000,
      thresholdRatio: 1,
      retainTokens: 900,
      mechanicalFallbackFreeShare: 0.99,
    })
    const pressure = await compact.compactIfNeeded(agent(conversation(6, 'mechanical fixture '.repeat(60).trim())), 'pressure', SIGNAL)
    expect(pressure).not.toBeNull()
    expect(adapter.lastOptions).toBeUndefined()
    const overflow = await compact.compactIfNeeded(agent(conversation(6, 'mechanical fixture '.repeat(60).trim())), 'context-overflow', SIGNAL)
    expect(overflow).not.toBeNull()
    expect(adapter.lastOptions).toBeUndefined()
    const switchSession = conversation(6, 'mechanical fixture '.repeat(60).trim())
    const header = switchSession.requestHeader()
    if (header === undefined) throw new Error('missing header')
    const switched = await (compact as unknown as {
      compactPressure(owner: Agent, h: typeof header, signal: AbortSignal, requireBelow: boolean): Promise<unknown>
    }).compactPressure(agent(switchSession), header, SIGNAL, true)
    expect(switched).not.toBeNull()
    expect(adapter.lastOptions).toBeUndefined()
  })
})

describe('settings-driven engine policy', () => {
  it('uses the live threshold ratio and the seat route for the summary call', async () => {
    const ctx = createContext()
    const conversationAdapter = new RecordingAdapter(100_000)
    const seatAdapter = new RecordingAdapter(100_000)
    ctx.llm.registerAdapter([MODEL], conversationAdapter)
    ctx.llm.registerAdapter([SEAT_PROVIDER], seatAdapter)
    withDocument(ctx, {
      parameters: { compaction: { thresholdRatio: 0.005, retainTokens: 1 } },
      personas: { compaction: { provider: SEAT_PROVIDER, model: SEAT } },
    })
    const compact = new BasicCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 1000,
      thresholdRatio: 1,
      retainTokens: 900,
    })
    const session = conversation(6, 'settings fixture '.repeat(60).trim())
    const result = await compact.compactIfNeeded(agent(session), 'pressure', SIGNAL)
    expect(result).not.toBeNull()
    // The seat route, not the conversation route, wrote the checkpoint.
    expect(seatAdapter.lastOptions?.provider).toBe(SEAT_PROVIDER)
    expect(seatAdapter.lastOptions?.model).toBe(SEAT)
    expect(conversationAdapter.lastOptions).toBeUndefined()
  })
})

describe('summariser seat model groups', () => {
  /** Engine whose only summariser trigger is the explicit `pressure` reason. */
  function compactable(ctx: Context): BasicCompactionEngine {
    return new BasicCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 1000,
      thresholdRatio: 1,
      retainTokens: 900,
    })
  }

  it('carries an explicit seat pair as the group first member and fails over through the group', async () => {
    const ctx = createContext()
    const conversationAdapter = new RecordingAdapter(100_000)
    const failingSeat = new FailingAdapter(new LlmError('seat is rate limited', 'RATE_LIMIT'))
    const backupAdapter = new RecordingAdapter(100_000)
    ctx.llm.registerAdapter([MODEL], conversationAdapter)
    ctx.llm.registerAdapter([SEAT_PROVIDER], failingSeat)
    ctx.llm.registerAdapter(['backup'], backupAdapter)
    provideModelChains(ctx, {
      fast: {
        id: 'fast',
        links: [{ provider: SEAT_PROVIDER, model: SEAT }, { provider: 'backup', model: 'backup-model' }],
      },
    })
    withDocument(ctx, {
      parameters: { compaction: { thresholdRatio: 0.005, retainTokens: 1 } },
      personas: { compaction: { chain: 'fast', provider: SEAT_PROVIDER, model: SEAT } },
    })
    expect(resolveCompactionSeat(ctx)).toEqual({ provider: SEAT_PROVIDER, model: SEAT, chain: 'fast' })

    const result = await compactable(ctx).compactIfNeeded(
      agent(conversation(6, 'group fixture '.repeat(60).trim())),
      'pressure',
      SIGNAL,
    )
    expect(result).not.toBeNull()
    // The explicit pair is the first attempt, and the carried group id lets the
    // request fail over to the next member instead of dying on one link.
    expect(failingSeat.calls).toHaveLength(1)
    expect(failingSeat.calls[0]).toMatchObject({ provider: SEAT_PROVIDER, model: SEAT, chain: 'fast' })
    expect(backupAdapter.lastOptions).toMatchObject({ provider: 'backup', model: 'backup-model', chain: 'fast' })
    expect(conversationAdapter.lastOptions).toBeUndefined()
  })

  it('resolves a selector-only group through the model-chains service instead of the conversation route', async () => {
    const ctx = createContext()
    const conversationAdapter = new RecordingAdapter(100_000)
    const seatAdapter = new RecordingAdapter(100_000)
    ctx.llm.registerAdapter([MODEL], conversationAdapter)
    ctx.llm.registerAdapter([SEAT_PROVIDER], seatAdapter)
    // A selector-only group carries no explicit links in the document; only the
    // service's expansion knows its members.
    provideModelChains(ctx, {
      auto: { id: 'auto', links: [{ provider: SEAT_PROVIDER, model: SEAT }] },
    })
    withDocument(ctx, {
      parameters: { compaction: { thresholdRatio: 0.005, retainTokens: 1 } },
      personas: { compaction: { chain: 'auto' } },
      chains: { auto: { selectors: [{ when: { zeroPrice: true }, adopt: true }] } },
    })
    expect(resolveCompactionSeat(ctx)).toEqual({ provider: SEAT_PROVIDER, model: SEAT, chain: 'auto' })

    const result = await compactable(ctx).compactIfNeeded(
      agent(conversation(6, 'selector fixture '.repeat(60).trim())),
      'pressure',
      SIGNAL,
    )
    expect(result).not.toBeNull()
    expect(seatAdapter.lastOptions).toMatchObject({ provider: SEAT_PROVIDER, model: SEAT, chain: 'auto' })
    expect(conversationAdapter.lastOptions).toBeUndefined()
  })

  it('sends a group member its own link effort on the summary call', async () => {
    const ctx = createContext()
    const conversationAdapter = new RecordingAdapter(100_000)
    const seatAdapter = new RecordingAdapter(100_000)
    ctx.llm.registerAdapter([MODEL], conversationAdapter)
    ctx.llm.registerAdapter([SEAT_PROVIDER], seatAdapter)
    provideModelChains(ctx, {
      auto: { id: 'auto', links: [{ provider: SEAT_PROVIDER, model: SEAT, effort: 'member-low' } as never] },
    })
    withDocument(ctx, {
      parameters: { compaction: { thresholdRatio: 0.005, retainTokens: 1 } },
      personas: { compaction: { chain: 'auto' } },
    })
    expect(resolveCompactionSeat(ctx)).toEqual({ provider: SEAT_PROVIDER, model: SEAT, chain: 'auto' })
    const result = await compactable(ctx).compactIfNeeded(
      agent(conversation(6, 'effort fixture '.repeat(60).trim())),
      'pressure',
      SIGNAL,
    )
    expect(result).not.toBeNull()
    expect(seatAdapter.lastOptions).toMatchObject({
      provider: SEAT_PROVIDER, model: SEAT, chain: 'auto', reasoningEffort: 'member-low',
    })
  })

  it('inherits the conversation route with a stated reason when the group has no members', async () => {
    const ctx = createContext()
    const conversationAdapter = new RecordingAdapter(100_000)
    const seatAdapter = new RecordingAdapter(100_000)
    ctx.llm.registerAdapter([MODEL], conversationAdapter)
    ctx.llm.registerAdapter([SEAT_PROVIDER], seatAdapter)
    const warnings: string[] = []
    ctx.logger.warn = ((message: string) => void warnings.push(message)) as typeof ctx.logger.warn
    provideModelChains(ctx, { empty: { id: 'empty', links: [] } })
    withDocument(ctx, {
      parameters: { compaction: { thresholdRatio: 0.005, retainTokens: 1 } },
      personas: { compaction: { chain: 'empty' } },
    })
    expect(resolveCompactionSeat(ctx)).toBeUndefined()
    expect(warnings).toEqual([expect.stringContaining('resolves to zero usable members')])

    const result = await compactable(ctx).compactIfNeeded(
      agent(conversation(6, 'empty fixture '.repeat(60).trim())),
      'pressure',
      SIGNAL,
    )
    expect(result).not.toBeNull()
    expect(conversationAdapter.lastOptions).toMatchObject({ provider: MODEL, model: MODEL })
    expect(conversationAdapter.lastOptions?.chain).toBeUndefined()
    expect(seatAdapter.lastOptions).toBeUndefined()
  })

  it('inherits the conversation group when the compaction persona is cleared', async () => {
    const ctx = createContext()
    const conversationAdapter = new RecordingAdapter(100_000)
    ctx.llm.registerAdapter([MODEL], conversationAdapter)
    provideModelChains(ctx, {
      'conv-free': {
        id: 'conv-free',
        links: [{ provider: MODEL, model: MODEL }, { provider: 'backup', model: 'backup-model' }],
      },
    })
    withDocument(ctx, {
      parameters: { compaction: { thresholdRatio: 0.005, retainTokens: 1 } },
      // No personas.compaction seat: the summariser inherits the conversation.
    })
    const session = conversation(6, 'conversation group '.repeat(20).trim())
    const owner = { session, options: { provider: MODEL, model: MODEL, chain: 'conv-free' } } as Agent

    const result = await compactable(ctx).compactIfNeeded(owner, 'pressure', SIGNAL)

    expect(result).not.toBeNull()
    // The inherited route keeps the conversation's group, so a shared-pool 429
    // can still fail over instead of losing the compaction.
    expect(conversationAdapter.lastOptions).toMatchObject({
      provider: MODEL,
      model: MODEL,
      chain: 'conv-free',
    })
  })

  it('ignores legacy attempts/onCut keys on the document and on the resolved group', async () => {
    const ctx = createContext()
    const conversationAdapter = new RecordingAdapter(100_000)
    const seatAdapter = new RecordingAdapter(100_000)
    ctx.llm.registerAdapter([MODEL], conversationAdapter)
    ctx.llm.registerAdapter([SEAT_PROVIDER], seatAdapter)
    provideModelChains(ctx, {
      fast: {
        id: 'fast',
        links: [{ provider: SEAT_PROVIDER, model: SEAT }],
        attempts: 2,
        onCut: 'continue',
      },
    })
    withDocument(ctx, {
      parameters: { compaction: { thresholdRatio: 0.005, retainTokens: 1 } },
      personas: { compaction: { chain: 'fast', provider: SEAT_PROVIDER, model: SEAT } },
      chains: {
        fast: {
          links: [{ provider: SEAT_PROVIDER, model: SEAT }],
          attempts: 2,
          onCut: 'continue',
        },
      },
    })
    expect(resolveCompactionSeat(ctx)).toEqual({ provider: SEAT_PROVIDER, model: SEAT, chain: 'fast' })

    const result = await compactable(ctx).compactIfNeeded(
      agent(conversation(6, 'legacy fixture '.repeat(60).trim())),
      'pressure',
      SIGNAL,
    )
    expect(result).not.toBeNull()
    // Neither key selects a link, adds an attempt, or reroutes the call.
    expect(seatAdapter.lastOptions).toMatchObject({ provider: SEAT_PROVIDER, model: SEAT, chain: 'fast' })
    expect(conversationAdapter.lastOptions).toBeUndefined()
  })
})

describe('window-aware summariser framing', () => {
  it('caps the replay to a small summariser window and documents the gap', async () => {
    const ctx = createContext()
    const adapter = new RecordingAdapter(4_000)
    ctx.llm.registerAdapter([SEAT_PROVIDER], adapter)
    const session = conversation(6, 'region text '.repeat(80).trim())
    const compact = new BasicCompactionEngine(ctx, {
      auto: false,
      summarizationProvider: 'seat-provider',
      summarizationModel: SEAT,
      maxTokens: 1_000,
      headroomTokens: 0,
    })
    const nodes = [...session.surface.nodes]
    const nodeCount = nodes.length
    const result = await compact.compactRegion(
      nodes[0]!,
      nodes[nodeCount - 2]!,
      agent(session),
      SIGNAL,
    )
    const sent = adapter.lastOptions?.messages ?? []
    // Clipped: a suffix of the region + the instruction, fewer than replayed.
    expect(sent.length).toBeLessThan(nodeCount)
    expect(sent.at(-1)?.role).toBe('user')
    const sentText = JSON.stringify(sent)
    expect(sentText).toContain(`answer ${nodeCount / 2 - 1} `)
    expect(sentText).not.toContain('user 1 ')
    // The durable checkpoint documents which seqs were not condensed.
    const checkpoint = session.snapshotEvents().findLast(event => event.type === 'user/message'
      && event.data.source?.kind === 'compact-checkpoint')
    expect(JSON.stringify(checkpoint)).toContain('[compaction coverage]')
    expect(JSON.stringify(checkpoint)).toContain('session_event_search')
    expect(result.shadowedSeqs.length).toBeGreaterThan(0)
  })

  it('keeps the raw replay without a framing budget and still clips without a meter', async () => {
    const ctx = createContext()
    const adapter = new RecordingAdapter(10_000)
    ctx.llm.registerAdapter([MODEL], adapter)
    const session = conversation(2)
    const input = { messages: session.deriveMessages() }
    await summarizeWithLlm(ctx, {
      summarizationProvider: MODEL,
      summarizationModel: MODEL,
      maxTokens: 100,
    }, input, agent(session), SIGNAL)
    expect(adapter.lastOptions?.messages).toHaveLength(input.messages.length + 1)

    // A budget with no meter at all still frames deterministically.
    const meterless = new Context()
    void new LlmRuntime(meterless)
    const sparse = new RecordingAdapter(1_000)
    meterless.llm.registerAdapter([MODEL], sparse)
    // The budget keeps at most the newest region message: a clip must leave at
    // least one shadowed-span message or no call is made at all.
    await summarizeWithLlm(meterless, {
      summarizationProvider: MODEL,
      summarizationModel: MODEL,
      maxTokens: 100,
    }, input, agent(session), SIGNAL, { inputBudgetTokens: 800 })
    expect(sparse.lastOptions?.messages.length).toBeLessThan(input.messages.length + 1)
    expect(sparse.lastOptions?.messages.length).toBeGreaterThan(1)
  })
})

describe('deterministic mechanical fallback', () => {
  it('frees space, keeps the turn alive, and never masks the transcript', async () => {
    const ctx = createContext()
    ctx.llm.registerAdapter([MODEL], new RecordingAdapter(10_000))
    const warnings: string[] = []
    ctx.logger.warn = ((message: string) => void warnings.push(message)) as typeof ctx.logger.warn
    new FailingSummaryEngine(ctx, {
      auto: true,
      headroomTokens: 0,
      maxTokens: 8192,
      thresholdRatio: 0.05,
      retainTokens: 90,
    })
    const session = conversation(4)
    const before = [...session.surface.nodes]
    const beforeTokens = ctx.tokenMeter.measure(session).totalTokens

    await expect(preStep(ctx, agent(session))).resolves.toEqual({ kind: 'enter', messages: [] })

    // The turn survives (the pre-step decision is unchanged) and space is freed.
    expect(ctx.tokenMeter.measure(session).totalTokens).toBeLessThan(beforeTokens)
    const events = session.snapshotEvents()
    // Transcript intact: every pre-existing event is still logged.
    for (const seq of before) expect(events.some(event => event.seq === seq)).toBe(true)
    // UI rule: the replacement is a compact-checkpoint, never a user/compaction
    // span, so the chat fold renders every row (doc 66 §3h).
    const replacement = events.findLast(event => event.type === 'user/message'
      && event.data.source?.kind === 'compact-checkpoint')
    expect(replacement).toBeDefined()
    expect(JSON.stringify(replacement)).toContain('session_event_search')
    expect(events.some(event => event.type === 'revert/state')).toBe(false)
    expect(events.findLast(event => event.type === 'compaction/end')?.data)
      .not.toHaveProperty('error')
    // The fallback records its own cause once, and the summary event carries it.
    expect(warnings
      .filter(message => message.includes('replaced with the mechanical omission stub')))
      .toEqual([expect.stringContaining('(Error: summarizer offline)')])
    expect(events.findLast(event => event.type === 'compaction/summary')?.data)
      .toMatchObject({ summarizationFailure: { code: 'Error', message: 'summarizer offline' } })
    // The turn survives every warning: nothing aborts the step. The pressure
    // guard's informational "cannot relieve pressure" warning is a refusal to
    // retry, not an aborted step, and the fallback warning names the surviving path.
    expect(warnings
      .filter(message => !message.includes('cannot relieve pressure')
        && !message.includes('replaced with the mechanical omission stub'))
      .every(message => message.includes('continuing the turn'))).toBe(true)
  })

  it('never manufactures a stub larger than the freed span', async () => {
    const ctx = createContext()
    ctx.llm.registerAdapter([MODEL], new RecordingAdapter(10_000))
    const compact = new FailingSummaryEngine(ctx, { auto: false, headroomTokens: 0, maxTokens: 8192 })
    const session = Session.create(SessionId('tiny-span'))
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'tiny' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      stream: [],
      turn: 1,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    const nodes = session.surface.nodes

    // No balanced prefix of the tiny span beats the stub: the original error
    // surfaces instead of a useless replacement.
    await expect(compact.compactRegion(nodes[0]!, nodes[1]!, agent(session), SIGNAL))
      .rejects.toThrow('summarizer offline')
    expect(session.snapshotEvents().some(event => event.type === 'compaction/end'
      && event.data.error !== undefined)).toBe(true)
  })
})
