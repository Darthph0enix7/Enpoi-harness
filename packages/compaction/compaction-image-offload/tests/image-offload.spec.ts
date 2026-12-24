/**
 * Image offload recovery: an adapter's `IMAGE_OFFLOAD_REQUIRED` failure
 * records exact image occurrences and retries without replacing messages.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import type { Agent } from '@deepseek-ai/dsh-agent'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { ImageVariantId } from '@deepseek-ai/dsh-attachment/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import { resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek'
import { inlineImages } from '@deepseek-ai/dsh-llm-deepseek/src/images.ts'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createAssistantMessage, createToolResultMessage, createUserMessage, projectOffloadedImages, offloadedImageText, IMAGE_OFFLOAD_REQUIRED_CODE, LlmAdapter, LlmError, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { isReplacementSurfaceEvent, Session, SessionId } from '@deepseek-ai/dsh-session'
import * as offload from '../src/index.ts'

type ScriptEntry = StreamChunk[] | (() => never)

/** Replies one scripted stream per request and declares no retry policy. */
class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  serializeSummary = false

  constructor(readonly script: ScriptEntry[]) {
    super()
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    if (this.serializeSummary && options.purpose === 'compaction') {
      inlineImages(
        projectOffloadedImages(options.messages, ref => offloadedImageText(ref)),
        new Map([image('first').attachment].map(ref => [ref.attachmentId, {
          variantId: brandString<ImageVariantId>(`sha256:${'b'.repeat(64)}`), attachment: ref,
          data: new Uint8Array(ref.bytes), mediaType: ref.mediaType, bytes: ref.bytes,
          width: ref.width, height: ref.height, depth: 'uchar', space: 'srgb', hasAlpha: false,
        }])),
        resolveAdapterOptions({ maxInlineRequestImageBytes: 1, inlineImageOffloadByteQuantum: 1 }),
      )
    }
    const entry = this.script.shift()
    if (entry === undefined) throw new Error('script exhausted')
    if (typeof entry === 'function') entry()
    else yield * entry
  }
}

function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function offloadRequired(offloadImages: number): () => never {
  return () => {
    throw new LlmError('request images exceed the route budget', IMAGE_OFFLOAD_REQUIRED_CODE, { offloadImages })
  }
}

/**
 * Adapter that derives the offload count from the request's own occurrence
 * order, exactly as the pi-ai context builder counts retained images, so the
 * retry loop proves the surface walk maps onto the request occurrence list.
 */
class ImageCountingAdapter extends ScriptedAdapter {
  constructor(private readonly maxRequestImageBytes: number) {
    super([])
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const offloadImages = oldestOverflowCount(options, this.maxRequestImageBytes)
    if (offloadImages > 0) {
      throw new LlmError('request images exceed the route budget', IMAGE_OFFLOAD_REQUIRED_CODE, { offloadImages })
    }
    yield * textResponse('sent')
  }
}

/** Oldest-first occurrences the route budget must remove, at each occurrence's base64 length. */
function oldestOverflowCount(options: GenerateOptions, maxRequestImageBytes: number): number {
  const lengths: number[] = []
  for (const message of options.messages) {
    for (const block of message.content) {
      if (block.type === 'image' && block.offloaded !== true) {
        lengths.push(Math.ceil(block.attachment.bytes / 3) * 4)
      }
    }
  }
  const total = lengths.reduce((sum, length) => sum + length, 0)
  let removed = 0
  let count = 0
  for (const length of lengths) {
    if (total - removed <= maxRequestImageBytes) break
    removed += length
    count += 1
  }
  return count
}

async function harness(adapter: ScriptedAdapter): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(offload)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

function image(name: string): Extract<ContentBlock, { type: 'image' }> {
  return {
    type: 'image',
    attachment: { attachmentId: `sha256:${'a'.repeat(64)}` as never, name, mediaType: 'image/png', bytes: 1, width: 1, height: 1 },
  }
}

function offloadedNames(options: GenerateOptions): string[] {
  const names: string[] = []
  for (const message of options.messages) {
    for (const block of message.content) {
      if (block.type === 'image' && block.offloaded === true) names.push(block.attachment.name ?? '')
    }
  }
  return names
}

/** Surface replacements appended by the recovery, as `[original seq, replacement seq]` pairs. */
function replacements(session: Session): [number, number][] {
  return session.snapshotEvents()
    .filter(isReplacementSurfaceEvent)
    .map(event => [Number(event.sourceEventSeqs?.[0]), Number(event.seq)])
}

function decisions(session: Session) {
  return session.snapshotEvents().filter(event => event.type === 'image/offload')
}

async function summaryHarness(script: ScriptEntry[]) {
  const adapter = new ScriptedAdapter(script)
  const ctx = await harness(adapter)
  await ctx.plugin(TokenMeter)
  const compact = new BasicCompactionEngine(ctx, { auto: false, summarizationProvider: 'mock', summarizationModel: 'summary' })
  const agent = await ctx.agentLoop.create(brandString<SessionId>('summary-offload'), { provider: 'mock', model: 'mock' })
  return { ctx, compact, agent, adapter }
}

async function seedImages(agent: Agent, names: string[]) {
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'conversation details '.repeat(400) }, ...names.map(image)],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()
  const nodes = agent.session.surface.nodes
  return { start: nodes.at(-2)!, end: nodes.at(-1)! }
}

describe('summary image offload', () => {
  it.each([new Error('summary failed'), new LlmError('no count', IMAGE_OFFLOAD_REQUIRED_CODE)])('delegates unhandled summary errors: %s', async (error) => {
    const { ctx, agent } = await summaryHarness([])
    expect(ctx.waterfall('compaction/summary-error', { session: agent.session, sourceEventSeqs: [], error }, () => false)).toBe(false)
    expect(decisions(agent.session)).toEqual([])
  })

  it('recovers real summary image preparation with a tighter budget and fresh pricing', async () => {
    const { compact, agent, adapter } = await summaryHarness([textResponse('answer'), textResponse('checkpoint')])
    const span = await seedImages(agent, ['first', 'second'])
    adapter.serializeSummary = true
    const result = await compact.compactNow(agent, new AbortController().signal)
    expect(result).not.toBeNull()
    expect(adapter.requests.map(offloadedNames)).toEqual([[], [], ['first', 'second']])
    expect(adapter.requests.slice(1).map(request => request.model)).toEqual(['summary', 'summary'])
    const events = agent.session.snapshotEvents()
    const types = events.map(event => event.type)
    expect(types.filter(type => type === 'compaction/start')).toHaveLength(1)
    expect(types.filter(type => type === 'compaction/end')).toHaveLength(1)
    const [decision] = decisions(agent.session)
    expect(decision?.data.targets).toEqual([{ seq: span.start, imageIndexes: [0, 1] }])
    expect(decision!.seq).toBeLessThan(types.indexOf('compaction/summary'))
    expect(events[span.start]).not.toHaveProperty('data.content.1.offloaded')
    expect(types).not.toContain('compaction/prune')
    expect(types).not.toContain('llm/retry')
  })

  it('offloads only the selected summary span and stops after exhausting its images', async () => {
    const { compact, agent, adapter } = await summaryHarness([
      textResponse('before'), textResponse('selected'), textResponse('after'),
      offloadRequired(1), offloadRequired(1), offloadRequired(1),
    ])
    await seedImages(agent, ['outside-before'])
    const selected = await seedImages(agent, ['first', 'second'])
    await seedImages(agent, ['outside-after'])
    agent.session.append('turn/start', { turn: 4 })
    // The offload retries stop once the selected span has no more images to
    // offload; the automatic transaction then lands the deterministic
    // mechanical omission instead of failing the turn.
    const result = await compact.compactRegion(selected.start, selected.end, agent)
    expect(result.shadowedSeqs).toContain(selected.start)
    expect(adapter.requests.slice(3).map(offloadedNames)).toEqual([[], ['first'], ['first', 'second']])
    expect(decisions(agent.session).map(event => event.data.targets)).toEqual([
      [{ seq: selected.start, imageIndexes: [0] }], [{ seq: selected.start, imageIndexes: [1] }],
    ])
    expect(agent.session.surface.replaceGeneration).toBe(1)
    const end = agent.session.snapshotEvents().findLast(event => event.type === 'compaction/end')
    expect(end?.type === 'compaction/end' && end.data.error).toBeUndefined()
    expect(agent.session.snapshotEvents().findLast(event => event.type === 'compaction/summary')?.data)
      .toMatchObject({ provider: '', model: '' })
  })

  it('preserves omission when a subsequent summary failure is terminal', async () => {
    const { compact, agent, adapter } = await summaryHarness([
      textResponse('answer'), offloadRequired(1), () => { throw new LlmError('provider outage', 'SERVER') },
    ])
    await seedImages(agent, ['first'])
    await expect(compact.compactNow(agent, new AbortController().signal)).rejects.toMatchObject({ code: 'summary', cause: { code: 'SERVER' } })
    expect(adapter.requests).toHaveLength(3)
    expect(decisions(agent.session)).toHaveLength(1)
    expect(agent.session.surface.replaceGeneration).toBe(0)
  })

  it('does not record a decision after cancellation during a failed summary', async () => {
    const controller = new AbortController()
    const reason = new Error('cancel summary')
    const { compact, agent, adapter } = await summaryHarness([
      textResponse('answer'), () => { controller.abort(reason); return offloadRequired(1)() },
    ])
    await seedImages(agent, ['first'])
    await expect(compact.compactNow(agent, controller.signal)).rejects.toBe(reason)
    expect(adapter.requests).toHaveLength(2)
    expect(decisions(agent.session)).toEqual([])
  })

  it('does not retry when cancellation follows a durable omission', async () => {
    const { ctx, compact, agent, adapter } = await summaryHarness([textResponse('answer'), offloadRequired(1)])
    await seedImages(agent, ['first'])
    const controller = new AbortController()
    const reason = new Error('cancel after offload')
    ctx.on('session/event', (_session, event) => { if (event.type === 'image/offload') controller.abort(reason) })
    await expect(compact.compactNow(agent, controller.signal)).rejects.toBe(reason)
    expect(adapter.requests).toHaveLength(2)
    expect(decisions(agent.session)).toHaveLength(1)
  })

  it('rejects a concurrently changed selection before recording omission', async () => {
    const { compact, agent, adapter } = await summaryHarness([textResponse('answer')])
    const selected = await seedImages(agent, ['first'])
    adapter.script.push(() => {
      agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'replacement' }], source: { kind: 'user' } }), {
        surfaceOp: { op: 'replace', startSeq: selected.start, endSeq: selected.end },
        sourceEventSeqs: [selected.start, selected.end],
      })
      return offloadRequired(1)()
    })
    await expect(compact.compactNow(agent, new AbortController().signal)).rejects.toMatchObject({ code: 'changed' })
    expect(decisions(agent.session)).toEqual([])
  })
})

describe('compaction-image-offload', () => {
  it('cancelling at failed-attempt settlement preserves images for later turns', async () => {
    const adapter = new ScriptedAdapter([offloadRequired(1), textResponse('continued')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('offload-cancel-before-record'), { provider: 'mock', model: 'mock' })
    ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'assistant/attempt') agent.cancel({ kind: 'user' })
    })
    agent.followup(createUserMessage({ content: [image('original')], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end'))
      .toMatchObject({ data: { reason: { kind: 'aborted' } } })
    expect(adapter.requests).toHaveLength(1)
    expect(decisions(agent.session)).toEqual([])

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(2)
    expect(offloadedNames(adapter.requests[1]!)).toEqual([])
    expect(agent.session.deriveMessages().flatMap(message => message.content)).toContainEqual(image('original'))
  })

  it('cancelling after an image omission stops retry and retains the committed selection', async () => {
    const adapter = new ScriptedAdapter([offloadRequired(1), textResponse('continued')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('offload-cancel-after-record'), { provider: 'mock', model: 'mock' })
    ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'image/offload') agent.cancel({ kind: 'user' })
    })
    agent.followup(createUserMessage({ content: [image('original')], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end'))
      .toMatchObject({ data: { reason: { kind: 'aborted' } } })
    expect(adapter.requests).toHaveLength(1)
    expect(decisions(agent.session)).toHaveLength(1)

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(2)
    expect(offloadedNames(adapter.requests[1]!)).toEqual(['original'])
    expect(decisions(agent.session)).toHaveLength(1)
  })

  it('logs one exact image selection and retries without replacing the message', async () => {
    const adapter = new ScriptedAdapter([offloadRequired(2), textResponse('sent')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('offload-required'), { provider: 'mock', model: 'mock' })
    const delegated: string[] = []
    ctx.on('agent/request-error', ({ failure }, next) => {
      delegated.push(failure.code)
      return next()
    })

    agent.followup(createUserMessage({
      content: [image('a'), image('b'), image('c')],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)
    expect(offloadedNames(adapter.requests[0]!)).toEqual([])
    expect(offloadedNames(adapter.requests[1]!)).toEqual(['a', 'b'])
    expect(delegated).toEqual([])
    const events = agent.session.snapshotEvents()
    const types = events.map(event => event.type)
    expect(types.filter(type => type === 'llm/retry')).toHaveLength(0)
    expect(types.filter(type => type === 'assistant/attempt')).toHaveLength(1)
    expect(replacements(agent.session)).toHaveLength(0)
    expect(types).not.toContain('compaction/prune')
    expect(decisions(agent.session)).toHaveLength(1)
    const decision = decisions(agent.session)[0]!
    const original = events.find(event => event.type === 'user/message')!.seq
    expect(decision.data).toEqual({ targets: [{ seq: original, imageIndexes: [0, 1] }] })
    expect(events[original]).toMatchObject({ type: 'user/message', surfaceOp: 'append' })
    expect(types.indexOf('assistant/attempt')).toBeLessThan(decision.seq)
    expect(decision.seq).toBeLessThan(types.indexOf('assistant/message'))
    expect(events[decision.seq + 1]).toMatchObject({ type: 'request/header', data: { reason: 'series' } })
    const durable = events[original]!
    expect(durable.type === 'user/message' ? durable.data.content[0] : undefined).not.toHaveProperty('offloaded')
  })

  it('counts the adapter prefix in request order after a surface replacement', async () => {
    const adapter = new ScriptedAdapter([offloadRequired(2), textResponse('sent')])
    const ctx = await harness(adapter)
    const seed = Session.create(brandString<SessionId>('offload-reordered-seed'))
    // An empty-content assistant node derives no message and carries no occurrence.
    seed.append('turn/start', { turn: 1 })
    seed.append('step/start', { turn: 1, step: 1 })
    seed.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [], source: { provider: 'mock', model: 'mock' } }),
      stream: [],
    }, { surfaceOp: 'append' })
    const first = seed.append('user/message', createUserMessage({
      content: [image('first')], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    seed.append('user/message', createUserMessage({
      content: [image('second')], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    seed.append('user/message', createUserMessage({
      content: [image('replacement')], source: { kind: 'user' },
    }), {
      surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: first.seq },
      sourceEventSeqs: [first.seq],
    })
    seed.append('step/end', { turn: 1, step: 1 })
    seed.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const { agent } = await ctx.agentLoop.createAgent(ctx, {
      sessionId: brandString<SessionId>('offload-reordered'),
      seed: seed.snapshotEvents(),
      agentOptions: { provider: 'mock', model: 'mock' },
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'send' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)
    expect(offloadedNames(adapter.requests[1]!)).toEqual(['replacement', 'second'])
    expect(replacements(agent.session)).toHaveLength(1)
    expect(decisions(agent.session).map(event => event.data.targets)).toEqual([[
      { seq: 5, imageIndexes: [0] }, { seq: 4, imageIndexes: [0] },
    ]])
  })

  it('converges with duplicate attachments across a compacted history', async () => {
    const adapter = new ImageCountingAdapter(8)
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(offload)
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('offload-compacted'), { provider: 'mock', model: 'mock' })

    agent.followup(createUserMessage({ content: [image('old-a'), image('old-b')], source: { kind: 'user' } }))
    await agent.whenIdle()
    const source = agent.session.snapshotEvents().filter(event => event.type === 'user/message')[0]!
    // Compaction replaces the image-bearing span with a text-only checkpoint.
    const checkpoint = agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'compacted checkpoint' }], source: { kind: 'user' },
    }), {
      surfaceOp: { op: 'replace', startSeq: source.seq, endSeq: source.seq },
      sourceEventSeqs: [source.seq],
    })

    // The retained tail repeats one attachment: these are occurrences, not
    // unique attachments, so the oldest occurrence alone must be offloaded.
    agent.followup(createUserMessage({
      content: [image('dup'), image('dup'), image('other')], source: { kind: 'user' },
    }))
    await agent.whenIdle()

    const tail = agent.session.snapshotEvents().filter(event => event.type === 'user/message').at(-1)!
    expect(adapter.requests).toHaveLength(3)
    expect(offloadedNames(adapter.requests[1]!)).toEqual([])
    expect(offloadedNames(adapter.requests[2]!)).toEqual(['dup'])
    const retained = adapter.requests[2]!.messages.at(-1)?.content
      .filter(block => block.type === 'image' && block.offloaded !== true)
    expect(retained).toHaveLength(2)
    expect(decisions(agent.session).map(event => event.data.targets)).toEqual([
      [{ seq: tail.seq, imageIndexes: [0] }],
    ])
    expect(agent.session.surface.nodes).not.toContain(source.seq)
    expect(agent.session.surface.nodes).toContain(checkpoint.seq)
    expect(replacements(agent.session)).toHaveLength(1)
  })

  it('offloads a tool-result image and leaves later images untouched', async () => {
    const adapter = new ScriptedAdapter([offloadRequired(1), textResponse('sent')])
    const ctx = await harness(adapter)
    const emptyCallId = brandString<ToolCallId>('empty')
    const callId = brandString<ToolCallId>('shot')
    const innerCallId = brandString<ToolCallId>('inner')
    const seed = Session.create(brandString<SessionId>('offload-tool-result-seed'))
    seed.append('turn/start', { turn: 1 })
    seed.append('step/start', { turn: 1, step: 1 })
    seed.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [
          { type: 'tool-call', id: emptyCallId, name: 'read_image', arguments: '{}' },
          { type: 'tool-call', id: callId, name: 'read_image', arguments: '{}' },
          { type: 'tool-call', id: innerCallId, name: 'read_image', arguments: '{}' },
        ],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    seed.append('tool/call', { turn: 1, step: 1, callId: emptyCallId, name: 'read_image', arguments: '{}' })
    seed.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: emptyCallId,
        content: [{ type: 'text', text: 'no image' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    seed.append('tool/call', { turn: 1, step: 1, callId, name: 'read_image', arguments: '{}' })
    const result = seed.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId,
        content: [image('first')],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    seed.append('tool/call', { turn: 1, step: 1, callId: innerCallId, name: 'read_image', arguments: '{}' })
    seed.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: innerCallId,
        content: [image('second')],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    seed.append('step/end', { turn: 1, step: 1 })
    seed.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const { agent } = await ctx.agentLoop.createAgent(ctx, {
      sessionId: brandString<SessionId>('offload-tool-result'),
      seed: seed.snapshotEvents(),
      agentOptions: { provider: 'mock', model: 'mock' },
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'send' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(offloadedNames(adapter.requests[1]!)).toEqual(['first'])
    expect(replacements(agent.session)).toHaveLength(0)
    expect(decisions(agent.session)[0]?.data).toEqual({ targets: [{ seq: result.seq, imageIndexes: [0] }] })
    const agentResult = agent.session.eventAt(result.seq)
    expect(agentResult?.type === 'tool/result' && agent.session.deriveEventMessage(agentResult)?.source)
      .toEqual(result.data.message.source)
  })

  it('advances across consecutive failures and preserves the first request snapshot', async () => {
    const adapter = new ScriptedAdapter([offloadRequired(1), offloadRequired(1), textResponse('sent')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('offload-repeat'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({
      content: [image('first'), image('second'), image('third')], source: { kind: 'user' },
    }))
    await agent.whenIdle()
    expect(adapter.requests.map(offloadedNames)).toEqual([[], ['first'], ['first', 'second']])
    expect(decisions(agent.session).map(event => event.data.targets[0]?.imageIndexes)).toEqual([[0], [1]])
    expect(agent.session.surface.replaceGeneration).toBe(0)
    expect(agent.session.surface.contentGeneration).toBe(2)
  })

  it('removes the recovery listener when its plugin is disposed', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    const fiber = ctx.plugin(offload)
    await fiber
    await fiber.dispose()
    const adapter = new ScriptedAdapter([offloadRequired(1)])
    ctx.llm.registerAdapter(['mock'], adapter)
    await ctx.plugin(AgentLoop, { agents: [] })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('offload-unloaded'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [image('a')], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(1)
    expect(decisions(agent.session)).toEqual([])
    expect(ctx.waterfall('compaction/summary-error', {
      session: agent.session,
      sourceEventSeqs: agent.session.surface.nodes,
      error: new LlmError('summary budget exceeded', IMAGE_OFFLOAD_REQUIRED_CODE, { offloadImages: 1 }),
    }, () => false)).toBe(false)
    expect(decisions(agent.session)).toEqual([])
  })

  it('leaves every other failure to downstream recovery', async () => {
    const adapter = new ScriptedAdapter([() => {
      throw new LlmError('provider outage', 'SERVER')
    }])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('offload-other-failure'), { provider: 'mock', model: 'mock' })
    const delegated: string[] = []
    ctx.on('agent/request-error', ({ failure }, next) => {
      delegated.push(failure.code)
      return next()
    })
    agent.followup(createUserMessage({ content: [image('a')], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(delegated).toEqual(['SERVER'])
    expect(replacements(agent.session)).toHaveLength(0)
  })

  it('delegates IMAGE_OFFLOAD_REQUIRED once nothing remains to offload', async () => {
    const adapter = new ScriptedAdapter([offloadRequired(1)])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('offload-exhausted'), { provider: 'mock', model: 'mock' })
    const delegated: string[] = []
    ctx.on('agent/request-error', ({ failure }, next) => {
      delegated.push(failure.code)
      return next()
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'no images' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(delegated).toEqual([IMAGE_OFFLOAD_REQUIRED_CODE])
    expect(replacements(agent.session)).toHaveLength(0)
    expect(agent.session.snapshotEvents().at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error' } } })
  })
})
