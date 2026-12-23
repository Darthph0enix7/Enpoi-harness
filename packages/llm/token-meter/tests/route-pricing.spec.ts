import { imageOffloadProjection } from '@deepseek-ai/dsh-compaction-image-offload/projection'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  LlmRuntime, LlmAdapter, createMessage, createToolResultMessage, createUserMessage, projectFilesToText, ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmImageRequestPricing, LlmNativeFileInputs, Message, StreamChunk, TokenUsage, UserMessage } from '@deepseek-ai/dsh-llm'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { Session, type SessionId, canonicalHeader } from '@deepseek-ai/dsh-session'
import type { EpochHeader } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { estimateContent, estimateMessage } from '../src/estimate.ts'

/** Adapter double declaring fixed per-occurrence image prices for one route. */
class PricingAdapter extends LlmAdapter {
  constructor(
    private readonly pricing: (model: string) => LlmImageRequestPricing | undefined,
    private readonly native?: (model: string) => LlmNativeFileInputs | undefined,
  ) {
    super()
  }

  override imageRequestPricing(_provider: string, model: string): LlmImageRequestPricing | undefined {
    return this.pricing(model)
  }

  override nativeFileRequestPricing(_provider: string, model: string): LlmNativeFileInputs | undefined {
    return this.native?.(model)
  }

  async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new Error('the pricing adapter double does not stream')
  }
}

const VISUAL_TOKENS = 100
const HANDLE_TEXT = 'Image handle text'

const fixedPricing: LlmImageRequestPricing = {
  priceImages: images => images.map(() => ({ visualTokens: VISUAL_TOKENS, text: HANDLE_TEXT })),
}

function imageRef(name: string): ImageAttachmentRef {
  return {
    attachmentId: brandString<AttachmentId>(`sha256:${name.padEnd(8, '0')}`),
    mediaType: 'image/png',
    bytes: 2048,
    width: 800,
    height: 800,
    name,
  }
}

function imageMessage(name: string, text = 'look at this'): UserMessage {
  return createUserMessage({
    content: [
      { type: 'text', text },
      { type: 'image', attachment: imageRef(name) },
    ],
    source: { kind: 'user' },
  })
}

function fileRef(name: string): FileAttachmentRef {
  return {
    attachmentId: brandString<AttachmentId>(`sha256:${'ab'.repeat(32)}`),
    name,
    bytes: 2_447_000_000,
  }
}

function header(model: string): EpochHeader {
  return canonicalHeader({ config: { provider: 'mock', model } })
}

interface Harness {
  ctx: Context
  meter: TokenMeter
  session: Session
}

async function harness(
  pricing: (model: string) => LlmImageRequestPricing | undefined,
  native?: (model: string) => LlmNativeFileInputs | undefined,
): Promise<Harness> {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  new SessionProjectionRegistry(ctx)
  ctx.provide('attachments', {
    fileHostPath: (ref: FileAttachmentRef) => `/host/${ref.name}`,
  } as never)
  ctx.provide('fs', {
    processPathFromHostPath: (path: string) => path.replace('/host/', '/sandbox/'),
  } as never)
  const llm = new LlmRuntime(ctx)
  llm.registerAdapter(['mock'], new PricingAdapter(pricing, native))
  await ctx.plugin(TokenMeter)
  const meter = ctx.tokenMeter
  return { ctx, meter, session: Session.create(brandString<SessionId>('route-priced'), undefined, undefined, undefined, [imageOffloadProjection]) }
}

/** Route price of one image-bearing message under the fixed pricing double. */
function routedMessageTokens(message: Message): number {
  const imageFree = estimateMessage({
    ...message,
    content: message.content.filter(block => block.type !== 'image'),
  })
  return imageFree + VISUAL_TOKENS + estimateContent([{ type: 'text', text: HANDLE_TEXT }])
}

function appendSuccessfulCall(session: Session, value: EpochHeader, usage?: TokenUsage): void {
  session.append('step/start', { turn: 1, step: 1 })
  session.append('request/header', { header: value, reason: 'initial' })
  session.append('assistant/message', {
    stream: [],
    turn: 1,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'answer' }],
      source: { kind: 'model', provider: value.config.provider, model: value.config.model },
    }),
    ...usage === undefined ? {} : { usage },
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
}

describe('request projection pricing', () => {
  it('prices file blocks as the exact handle text dispatched to the provider', async () => {
    const { meter, session } = await harness(() => undefined)
    const ref = fileRef('archive.zip')
    const message = createUserMessage({
      content: [{ type: 'file', attachment: ref }],
      source: { kind: 'user' },
    })
    session.append('user/message', message, { surfaceOp: 'append' })

    const measurement = meter.measure(session)
    const projected = projectFilesToText([message], file => `/sandbox/${file.name}`)[0]
    if (projected === undefined) throw new Error('missing projected file message')
    expect(measurement.nodes[0]?.tokens).toBe(estimateMessage(projected))
    expect(measurement.nodes[0]?.tokens).toBeGreaterThan(estimateMessage(message))
  })

  it('prices a first multimodal request estimate with the routed visual tokens', async () => {
    const { ctx, meter, session } = await harness(() => fixedPricing)
    const message = imageMessage('photo')
    session.append('user/message', message, { surfaceOp: 'append' })
    session.append('request/header', { header: header('vision'), reason: 'initial' })

    const measurement = meter.measure(session)
    const expectedNode = routedMessageTokens(message)
    expect(measurement.nodes).toHaveLength(1)
    const node = measurement.nodes[0]!
    expect(node.tokens).toBe(expectedNode)
    expect(node.heuristicTokens).toBe(estimateMessage(message))
    expect(node.tokens).toBeGreaterThan(node.heuristicTokens)
    expect(measurement.baseline.kind).toBe('estimated')
    expect(measurement.surfaceTokens).toBe(expectedNode)
    expect(measurement.totalTokens).toBe(expectedNode)
    const breakdown = ctx.sessionProjections.snapshot(session).values.contextBreakdown
    expect(breakdown).toEqual({ systemTokens: 0, toolsTokens: 0, messageTokens: estimateMessage(message) })
    expect(breakdown?.messageTokens).not.toBe(measurement.surfaceTokens)
  })

  it('adds a post-anchor image at its routed price on top of provider usage', async () => {
    const { meter, session } = await harness(() => fixedPricing)
    const usage: TokenUsage = { inputTokens: 5000, outputTokens: 50 }
    appendSuccessfulCall(session, header('vision'), usage)
    const before = meter.measure(session)
    expect(before.baseline).toMatchObject({ kind: 'usage', tokens: 5050 })

    const message = imageMessage('fresh')
    session.append('user/message', message, { surfaceOp: 'append' })
    const after = meter.measure(session)
    expect(after.baseline).toMatchObject({ kind: 'usage', tokens: 5050 })
    expect(after.surfaceDeltaTokens - before.surfaceDeltaTokens).toBe(routedMessageTokens(message))
    expect(after.totalTokens).toBe(5050 + after.surfaceDeltaTokens)
  })

  it('scales a post-anchor routed image price by the provider usage ratio', async () => {
    const { meter, session } = await harness(() => fixedPricing)
    const context = createUserMessage({
      content: [{ type: 'text', text: 'routed context '.repeat(500) }],
      source: { kind: 'user' },
    })
    session.append('user/message', context, { surfaceOp: 'append' })
    const probe = meter.measure(session).totalTokens
    appendSuccessfulCall(session, header('vision'), { inputTokens: probe * 2, outputTokens: 0 })
    const before = meter.measure(session)
    expect(before.tokenScale).toBeGreaterThan(1.5)
    const message = imageMessage('fresh')
    session.append('user/message', message, { surfaceOp: 'append' })
    const after = meter.measure(session)
    const node = after.nodes.at(-1)!
    const routed = routedMessageTokens(message)
    expect(node.heuristicTokens).toBe(estimateMessage(message))
    expect(node.tokens).toBe(Math.round(routed * before.tokenScale))
    expect(after.surfaceDeltaTokens - before.surfaceDeltaTokens).toBe(node.tokens)
  })

  it('reprices the surface under the substitution pricing of a text-only route', async () => {
    const placeholder = '[image omitted for the text-only route]'
    const substitution: LlmImageRequestPricing = {
      priceImages: images => images.map(() => ({ visualTokens: 0, text: placeholder })),
    }
    const { meter, session } = await harness(model => (model === 'vision' ? fixedPricing : substitution))
    const message = imageMessage('photo')
    session.append('user/message', message, { surfaceOp: 'append' })
    session.append('request/header', { header: header('vision'), reason: 'initial' })

    const textOnly = meter.measure(session, header('text-only'))
    const imageFree = estimateMessage({
      ...message,
      content: message.content.filter(block => block.type !== 'image'),
    })
    expect(textOnly.nodes[0]!.tokens)
      .toBe(imageFree + estimateContent([{ type: 'text', text: placeholder }]))
    expect(textOnly.totalTokens).toBeLessThan(meter.measure(session).totalTokens)
  })

  it('keeps the fixed heuristic for routes and services that declare no pricing', async () => {
    const { meter, session } = await harness(() => undefined)
    const message = imageMessage('photo')
    session.append('user/message', message, { surfaceOp: 'append' })
    session.append('request/header', { header: header('vision'), reason: 'initial' })
    const declared = meter.measure(session)
    expect(declared.nodes[0]!.tokens).toBe(estimateMessage(message))

    const unknownRoute = meter.measure(
      session,
      canonicalHeader({ config: { provider: 'unregistered', model: 'any' } }),
    )
    expect(unknownRoute.nodes[0]!.tokens).toBe(estimateMessage(message))
  })

  it('reprices logged offloads without changing surface node identities or heuristic totals', async () => {
    const placeholder = '[offloaded]'
    const markedPricing: LlmImageRequestPricing = {
      priceImages: images => images.map(block => (block.offloaded === true
        ? { visualTokens: 0, text: placeholder }
        : { visualTokens: VISUAL_TOKENS, text: HANDLE_TEXT })),
    }
    const { ctx, meter, session } = await harness(() => markedPricing)
    session.append('turn/start', { turn: 1 })
    const older = imageMessage('older')
    const newer = imageMessage('newer')
    const olderSeq = session.append('user/message', older, { surfaceOp: 'append' }).seq
    session.append('user/message', newer, { surfaceOp: 'append' })
    session.append('request/header', { header: header('vision'), reason: 'initial' })
    const before = meter.measure(session)
    expect(before.nodes.map(node => node.tokens)).toEqual([routedMessageTokens(older), routedMessageTokens(newer)])

    session.append('image/offload', { targets: [{ seq: olderSeq, imageIndexes: [0] }] })
    const after = meter.measure(session)
    const imageFree = estimateMessage({ ...older, content: older.content.filter(block => block.type !== 'image') })
    expect(after.nodes[0]!.tokens).toBe(imageFree + estimateContent([{ type: 'text', text: placeholder }]))
    expect(after.nodes[1]!.tokens).toBe(routedMessageTokens(newer))
    expect(after.totalTokens).toBeLessThan(before.totalTokens)
    expect(after.nodes.map(node => node.seq)).toEqual(before.nodes.map(node => node.seq))
    expect(after.nodes.map(node => node.heuristicTokens)).toEqual(before.nodes.map(node => node.heuristicTokens))
    const breakdown = ctx.sessionProjections.snapshot(session).values.contextBreakdown
    expect(breakdown?.messageTokens).toBe(after.nodes.reduce((total, node) => total + node.heuristicTokens, 0))
    const restored = Session.create(brandString<SessionId>('offloaded-restored'), session.snapshotEvents(), undefined, undefined, [imageOffloadProjection])
    expect(meter.measure(restored).surfaceTokens).toBe(after.surfaceTokens)
  })

  it('fails loud when a route answers a mismatched occurrence count', async () => {
    const broken: LlmImageRequestPricing = { priceImages: () => [] }
    const { meter, session } = await harness(() => broken)
    session.append('user/message', imageMessage('photo'), { surfaceOp: 'append' })
    session.append('request/header', { header: header('vision'), reason: 'initial' })
    expect(() => meter.measure(session))
      .toThrow('route image pricing answered 0 prices for 1 occurrences')
  })

  it('offloads one of two equal attachments without rewriting the prior usage anchor', async () => {
    const placeholder = '[offloaded]'
    const { ctx, meter, session } = await harness(() => ({
      priceImages: images => images.map(block => block.offloaded === true
        ? { visualTokens: 0, text: placeholder }
        : { visualTokens: VISUAL_TOKENS, text: HANDLE_TEXT }),
    }))
    try {
      const ref = imageRef('same')
      const source = session.append('user/message', createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'image', attachment: ref }, { type: 'image', attachment: ref }],
      }), { surfaceOp: 'append' })
      appendSuccessfulCall(session, header('vision'), { inputTokens: 5000, outputTokens: 10 })
      const before = meter.measure(session)
      session.append('image/offload', { targets: [{ seq: source.seq, imageIndexes: [0] }] })
      const after = meter.measure(session)
      const saving = VISUAL_TOKENS + estimateContent([{ type: 'text', text: HANDLE_TEXT }])
        - estimateContent([{ type: 'text', text: placeholder }])
      expect(after.baseline).toEqual(before.baseline)
      expect(after.surfaceDeltaTokens - before.surfaceDeltaTokens).toBe(-saving)
      expect(after.totalTokens).toBe(before.totalTokens - saving)
      expect(after.nodes[0]?.heuristicTokens).toBe(before.nodes[0]?.heuristicTokens)
      const projection = session.deriveMessages()[0]!
      expect(projection.content).toEqual([{ type: 'image', attachment: ref, offloaded: true }, { type: 'image', attachment: ref }])
      expect(estimateMessage(projection)).toBe(after.nodes[0]?.heuristicTokens)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  const NATIVE_FILE_INPUTS: LlmNativeFileInputs = {
    version: 1,
    encoders: { 'application/pdf': 'anthropic-document' },
    perFileBytes: 1_000,
    totalBytes: 2_000,
    maxPayloadBytes: 4_000,
    tokenReserve: { perFile: 10, perByte: 0.5 },
  }
  const NATIVE_BYTES = 100
  const NATIVE_RESERVE = Math.ceil(NATIVE_FILE_INPUTS.tokenReserve.perFile
    + NATIVE_FILE_INPUTS.tokenReserve.perByte * NATIVE_BYTES)

  function nativeFileRef(name = 'notes.pdf'): FileAttachmentRef {
    return { attachmentId: AttachmentId(`sha256:${'ef'.repeat(32)}`), name, bytes: NATIVE_BYTES }
  }

  function fileMessage(name = 'notes.pdf'): UserMessage {
    return createUserMessage({
      content: [{ type: 'text', text: 'read this' }, { type: 'file', attachment: nativeFileRef(name) }],
      source: { kind: 'user' },
    })
  }

  function fileFreeTokens(message: UserMessage): number {
    return estimateMessage({ ...message, content: message.content.filter(block => block.type !== 'file') })
  }

  it('prices a native user file with the descriptor reserve instead of handle text', async () => {
    const { meter, session } = await harness(() => undefined, model => (model === 'native' ? NATIVE_FILE_INPUTS : undefined))
    const message = fileMessage()
    session.append('user/message', message, { surfaceOp: 'append' })
    session.append('request/header', { header: header('native'), reason: 'initial' })

    const measurement = meter.measure(session)
    expect(measurement.nodes[0]?.tokens).toBe(fileFreeTokens(message) + NATIVE_RESERVE)
    const projected = projectFilesToText([message], file => `/sandbox/${file.name}`)[0]
    expect(measurement.nodes[0]?.tokens).not.toBe(estimateMessage(projected as UserMessage))
    expect(measurement.nodes[0]?.heuristicTokens).toBe(estimateMessage(message))
  })

  it('keeps unsupported suffixes and non-user files as handle text under a native route', async () => {
    const { meter, session } = await harness(() => undefined, () => NATIVE_FILE_INPUTS)
    const unsupported = fileMessage('archive.zip')
    const tool = createToolResultMessage({
      callId: ToolCallId('call-file'),
      content: [{ type: 'file', attachment: nativeFileRef() }],
      isError: false,
    })
    session.append('user/message', unsupported, { surfaceOp: 'append' })
    session.append('tool/result', { turn: 1, step: 1, message: tool }, { surfaceOp: 'append' })
    session.append('request/header', { header: header('native'), reason: 'initial' })

    const measurement = meter.measure(session)
    const projectedUser = projectFilesToText([unsupported], file => `/sandbox/${file.name}`)[0]
    const projectedTool = projectFilesToText([tool], file => `/sandbox/${file.name}`)[0]
    expect(measurement.nodes[0]?.tokens).toBe(estimateMessage(projectedUser as UserMessage))
    expect(measurement.nodes[1]?.tokens).toBe(estimateMessage(projectedTool as Message))
  })

  it('reprices a logged native descriptor after the live route stops declaring one', async () => {
    const { meter, session } = await harness(() => undefined, () => undefined)
    session.append('turn/start', { turn: 1 })
    session.append('request/context', {
      provider: 'mock',
      model: 'replay',
      nativeFileInputs: NATIVE_FILE_INPUTS,
    })
    const message = fileMessage()
    session.append('user/message', message, { surfaceOp: 'append' })

    expect(session.requestContext()?.nativeFileInputs).toEqual(NATIVE_FILE_INPUTS)
    expect(meter.measure(session, header('replay')).nodes[0]?.tokens)
      .toBe(fileFreeTokens(message) + NATIVE_RESERVE)
  })

  it('prices handle text for a log without a native descriptor', async () => {
    const { meter, session } = await harness(() => undefined, () => undefined)
    session.append('turn/start', { turn: 1 })
    const message = fileMessage()
    session.append('user/message', message, { surfaceOp: 'append' })

    const projected = projectFilesToText([message], file => `/sandbox/${file.name}`)[0]
    expect(meter.measure(session, header('replay')).nodes[0]?.tokens)
      .toBe(estimateMessage(projected as UserMessage))
  })

  it('adds a post-anchor native file at its reserve on top of provider usage', async () => {
    const { meter, session } = await harness(() => undefined, () => NATIVE_FILE_INPUTS)
    const usage: TokenUsage = { inputTokens: 5000, outputTokens: 50 }
    appendSuccessfulCall(session, header('native'), usage)
    const before = meter.measure(session)
    expect(before.baseline).toMatchObject({ kind: 'usage', tokens: 5050 })

    const message = fileMessage()
    session.append('user/message', message, { surfaceOp: 'append' })
    const after = meter.measure(session)
    expect(after.baseline).toMatchObject({ kind: 'usage', tokens: 5050 })
    expect(after.surfaceDeltaTokens - before.surfaceDeltaTokens).toBe(fileFreeTokens(message) + NATIVE_RESERVE)
    expect(after.totalTokens).toBe(5050 + after.surfaceDeltaTokens)
  })

  it('prices tool-result images through the same route pricing', async () => {
    const { meter, session } = await harness(() => fixedPricing)
    const result = createToolResultMessage({
      callId: brandString<ToolCallId>('call-1'),
      content: [
        { type: 'text', text: 'screenshot below' },
        { type: 'image', attachment: imageRef('nested') },
      ],
      isError: false,
    })
    session.append('tool/result', { turn: 1, step: 1, message: result }, { surfaceOp: 'append' })
    session.append('request/header', { header: header('vision'), reason: 'initial' })
    const measurement = meter.measure(session)
    const imageFree = estimateMessage(createToolResultMessage({
      callId: brandString<ToolCallId>('call-1'),
      content: [{ type: 'text', text: 'screenshot below' }],
      isError: false,
    }))
    expect(measurement.nodes[0]!.tokens)
      .toBe(imageFree + VISUAL_TOKENS + estimateContent([{ type: 'text', text: HANDLE_TEXT }]))
  })
})
