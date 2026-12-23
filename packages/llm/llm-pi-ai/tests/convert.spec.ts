import { describe, expect, it, vi } from 'vitest'
import { AttachmentId, ImageVariantId } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore, ImageAttachmentRef, ImageRequestTarget, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { createToolResultMessage, createUserMessage, ToolCallId, CONTEXT_WINDOW_EXCEEDED_CODE, EMPTY_RESPONSE_CODE, ENTITLEMENT_GATED_CODE, ENTITLEMENT_GATED_EXPLANATION, FREE_TIER_GATED_CODE, FREE_TIER_GATED_EXPLANATION, createMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { AssistantMessage, AssistantMessageEvent, Context as PiContext, Usage } from '@earendil-works/pi-ai'
import { transformMessages } from '@earendil-works/pi-ai/api/transform-messages'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { toPiContext as convertContext } from '../src/context.ts'
import type { PiImageRequestContext } from '../src/context.ts'
import { toPiReplayState } from '../src/replay.ts'
import type { PiReplayTarget } from '../src/replay.ts'
import { mapStopReason, mapUsage, providerErrorDetail, POLICY_REFUSAL_CODE, toStreamChunks } from '../src/stream.ts'

function usage(input = 0, output = 0, cacheRead = 0, cacheWrite = 0): Usage {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'openai-completions',
    provider: 'deepseek',
    model: 'deepseek-v4-flash',
    usage: usage(),
    stopReason: 'stop',
    timestamp: 0,
    ...overrides,
  }
}

async function* feed(...events: AssistantMessageEvent[]): AsyncGenerator<AssistantMessageEvent> {
  for (const event of events) yield event
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

/** Test-only concrete target for the conversion cases in this spec. */
function targetOf(options: GenerateOptions): PiReplayTarget {
  return {
    provider: options.provider,
    api: options.provider === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
    model: options.model,
  }
}

function toPiContext(
  options: GenerateOptions,
  images?: undefined,
  onReplayDegrade?: (reason: string) => void,
): PiContext
function toPiContext(
  options: GenerateOptions,
  images: PiImageRequestContext,
  onReplayDegrade?: (reason: string) => void,
): Promise<PiContext>
function toPiContext(
  options: GenerateOptions,
  images?: PiImageRequestContext,
  onReplayDegrade?: (reason: string) => void,
): PiContext | Promise<PiContext> {
  return images === undefined
    ? convertContext(options, targetOf(options), undefined, onReplayDegrade)
    : convertContext(options, targetOf(options), images, onReplayDegrade)
}

function requestVersion(ref: ImageAttachmentRef): RequestImageAttachment {
  return {
    variantId: ImageVariantId(`sha256:${'e'.repeat(64)}`),
    attachment: ref,
    data: Uint8Array.of(1, 2, 3),
    mediaType: ref.mediaType,
    bytes: 3,
    width: ref.width,
    height: ref.height,
    depth: 'uchar',
    space: 'srgb',
    hasAlpha: true,
  }
}

function attachmentStore(readImageRequest: (
  ref: ImageAttachmentRef,
  policy: ImageRequestTarget,
  signal?: AbortSignal,
) => Promise<RequestImageAttachment>): AttachmentStore {
  return { readImageRequest, imageHostPath: () => undefined } as unknown as AttachmentStore
}

function imageContext(attachments: AttachmentStore) {
  return { attachments, resolveImageAccess: () => undefined }
}

describe('toPiContext', () => {
  it('maps system prompt, user text, and tools', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      system: 'be helpful',
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'hi' }],
        source: { kind: 'test' },
      })],
      tools: [{ name: 'f', description: 'F', parameters: { type: 'object', properties: {} } }],
    })
    expect(context.systemPrompt).toBe('be helpful')
    expect(context.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 0 }])
    expect(context.tools).toEqual([
      { name: 'f', description: 'F', parameters: { type: 'object', properties: {} } },
    ])
  })

  it('omits empty tools and absent system prompt', () => {
    const context = toPiContext({ provider: 'deepseek', model: 'm', messages: [], tools: [] })
    expect(context.systemPrompt).toBeUndefined()
    expect(context.tools).toBeUndefined()
  })

  it('resolves durable image references into native pi-ai image content', async () => {
    const attachment = {
      attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`),
      mediaType: 'image/png' as const,
      bytes: 3,
      width: 1,
      height: 1,
    }
    const readImageRequest = vi.fn((value: ImageAttachmentRef, _target: ImageRequestTarget) => (
      Promise.resolve(requestVersion(value))
    ))
    const context = await toPiContext({
      provider: 'openai',
      model: 'gpt-4.1',
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'describe' }, { type: 'image', attachment }],
        source: { kind: 'test' },
      })],
    }, imageContext(attachmentStore(readImageRequest)))

    expect(readImageRequest).toHaveBeenCalledWith(
      attachment,
      { width: 1, height: 1, maxImageBytes: 1024 * 1024, imageTargetBytes: 1024 * 1024 },
      undefined,
    )
    expect(context.messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'describe' },
        { type: 'text', text: expect.stringContaining(`Image ${attachment.attachmentId}`) as string },
        { type: 'image', data: 'AQID', mimeType: 'image/png' },
      ],
      timestamp: 0,
    })
  })

  it('converts a tool message with text and images on the image path', async () => {
    const attachment = {
      attachmentId: AttachmentId(`sha256:${'c'.repeat(64)}`),
      mediaType: 'image/png' as const,
      bytes: 3,
      width: 1,
      height: 1,
    }
    const readImageRequest = vi.fn((value: ImageAttachmentRef, _target: ImageRequestTarget) => (
      Promise.resolve(requestVersion(value))
    ))
    const context = await toPiContext({
      provider: 'openai',
      model: 'gpt-4.1',
      messages: [createToolResultMessage({
        callId: ToolCallId('outer'),
        content: [
          { type: 'text', text: 'before' },
          { type: 'text', text: 'middle' },
          { type: 'image', attachment },
          { type: 'text', text: 'after' },
        ],
        isError: false,
      })],
    }, imageContext(attachmentStore(readImageRequest)))

    expect(context.messages).toEqual([{
      role: 'toolResult',
      toolCallId: 'outer',
      toolName: 'unknown',
      content: [
        { type: 'text', text: 'before' },
        { type: 'text', text: 'middle' },
        { type: 'text', text: expect.stringContaining(`Image ${attachment.attachmentId}`) as string },
        { type: 'image', data: 'AQID', mimeType: 'image/png' },
        { type: 'text', text: 'after' },
      ],
      isError: false,
      timestamp: 0,
    }])
  })

  it('rejects structured image history when no durable resolver is supplied', () => {
    expect(() => toPiContext({
      provider: 'openai', model: 'gpt-4.1',
      messages: [createUserMessage({
        content: [{
          type: 'image',
          attachment: {
            attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`),
            mediaType: 'image/png', bytes: 1, width: 1, height: 1,
          },
        }],
        source: { kind: 'test' },
      })],
    })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CONTENT' }))
  })

  it('maps assistant text/reasoning/tool-call blocks', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'hmm' },
          { type: 'text', text: 'calling' },
          { type: 'tool-call', id: ToolCallId('c1'), name: 'f', arguments: '{"a":1}' },
        ],
        source: { kind: 'model', provider: 'deepseek', model: 'm' },
      })],
    })
    const message = context.messages[0] as AssistantMessage
    expect(message.role).toBe('assistant')
    expect(message.stopReason).toBe('toolUse')
    // No replay state proves a signature scope, so reasoning stays out of the
    // request projection instead of becoming ordinary assistant text.
    expect(message.content).toEqual([
      { type: 'text', text: 'calling' },
      { type: 'toolCall', id: 'c1', name: 'f', arguments: { a: 1 } },
    ])
  })

  it('marks tool-call-free assistant messages with stopReason stop', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant', content: [{ type: 'text', text: 'done' }],
        source: { kind: 'model', provider: 'deepseek', model: 'm' },
      })],
    })
    expect((context.messages[0] as AssistantMessage).stopReason).toBe('stop')
  })

  it('preserves provider and model for foreign assistant messages without replay state', () => {
    const context = toPiContext({
      provider: 'openai',
      model: 'new-model',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: { kind: 'model', provider: 'deepseek', model: 'old-model' },
      })],
    })
    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      api: 'dsh-foreign',
      provider: 'deepseek',
      model: 'old-model',
    })
  })

  it('parses malformed tool-call arguments to {}', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'f', arguments: '{broken' }],
        source: { kind: 'model', provider: 'deepseek', model: 'm' },
      })],
    })
    const message = context.messages[0] as AssistantMessage
    expect(message.content[0]).toEqual({ type: 'toolCall', id: 'c1', name: 'f', arguments: {} })
  })

  it('parses non-object argument JSON (arrays, scalars) to {}', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'f', arguments: '[1,2]' }],
        source: { kind: 'model', provider: 'deepseek', model: 'm' },
      })],
    })
    expect((context.messages[0] as AssistantMessage).content[0]).toMatchObject({ arguments: {} })
  })

  it('recovers toolName for tool results from the preceding assistant call', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [
        createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'get_weather', arguments: '{}' }],
          source: { kind: 'model', provider: 'deepseek', model: 'm' },
        }),
        createToolResultMessage({
          callId: ToolCallId('c1'),
          content: [
            { type: 'text', text: 'Sunny' },
            { type: 'text', text: '!' },
            { type: 'chart', data: 'ignored' } as unknown as ContentBlock,
          ],
          isError: false,
        }),
      ],
    })
    expect(context.messages[1]).toEqual({
      role: 'toolResult',
      toolCallId: 'c1',
      toolName: 'get_weather',
      content: [{ type: 'text', text: 'Sunny!' }],
      isError: false,
      timestamp: 0,
    })
  })

  it('labels unmatched tool results with toolName unknown and keeps isError', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createToolResultMessage({ callId: ToolCallId('zz'), content: [], isError: true })],
    })
    expect(context.messages[0]).toMatchObject({
      role: 'toolResult',
      toolName: 'unknown',
      isError: true,
      content: [{ type: 'text', text: '(no output)' }],
    })
  })

  it('splits mixed user text + tool results and lifts a leading system message into systemPrompt', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [
        createMessage({
          role: 'system', content: [{ type: 'text', text: 'rule' }],
          source: { kind: 'system-prompt' },
        }),
        createUserMessage({
          content: [{ type: 'text', text: 'note' }],
          source: { kind: 'model', provider: 'deepseek', model: 'm' },
        }),
        createToolResultMessage({
          callId: ToolCallId('c1'),
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
        }),
      ],
    })
    expect(context.systemPrompt).toBe('rule')
    expect(context.messages.map(message => message.role)).toEqual(['user', 'toolResult'])
  })

  it('skips plugin-added (unknown) blocks in assistant content', () => {
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [
          { type: 'chart', data: 'x' } as unknown as ContentBlock,
          { type: 'text', text: 'visible' },
        ],
        source: { kind: 'model', provider: 'deepseek', model: 'm' },
      })],
    })
    expect((context.messages[0] as AssistantMessage).content).toEqual([{ type: 'text', text: 'visible' }])
  })

  it('projects replay metadata across target providers and models as provider-neutral history', () => {
    const state = toPiReplayState(assistant({
      api: 'openai-responses',
      provider: 'openai',
      model: 'gpt-5',
      responseModel: 'gpt-5-2026-01-01',
      responseId: 'resp_123',
      stopReason: 'toolUse',
      content: [
        { type: 'thinking', thinking: 'private reasoning', thinkingSignature: 'think-sig', redacted: true },
        { type: 'text', text: 'calling', textSignature: 'text-sig' },
        { type: 'toolCall', id: 'c1', name: 'f', arguments: { a: 1 }, thoughtSignature: 'tool-sig' },
      ],
    }))
    const context = toPiContext({
      provider: 'anthropic',
      model: 'claude-next',
      messages: [createMessage({
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'private reasoning' },
          { type: 'text', text: 'calling' },
          { type: 'tool-call', id: ToolCallId('c1'), name: 'f', arguments: '{"a":1}' },
        ],
        source: {
          kind: 'model',
          ...{ provider: 'openai', model: 'gpt-5', replayState: state },
        },
      })],
    })

    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      api: 'dsh-foreign',
      provider: 'openai',
      model: 'gpt-5',
      stopReason: 'toolUse',
      content: [
        { type: 'text', text: 'calling' },
        { type: 'toolCall', id: 'c1', name: 'f', arguments: { a: 1 } },
      ],
    })
    expect(context.messages[0]).not.toHaveProperty('responseModel')
    expect(context.messages[0]).not.toHaveProperty('responseId')
  })

  it.each(['high', ''])('preserves provider thinking level %j through durable projection and replay', (providerThinkingLevel) => {
    const state = toPiReplayState(assistant({
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-opus-5',
      providerThinkingLevel,
      content: [{ type: 'text', text: 'done' }],
    }))
    expect(state).toEqual({
      response: {
        kind: 'pi-ai',
        version: 2,
        api: 'anthropic-messages',
        provider: 'anthropic',
        model: 'claude-opus-5',
        providerThinkingLevel,
        stopReason: 'stop',
      },
      blocks: [{ type: 'text' }],
    })
    const replayState: unknown = JSON.parse(JSON.stringify(state))
    const onDegrade = vi.fn()
    const context = toPiContext({
      provider: 'anthropic',
      model: 'claude-opus-5',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: { kind: 'model', provider: 'anthropic', model: 'claude-opus-5', replayState },
      })],
    }, undefined, onDegrade)
    expect(context.messages[0]).toMatchObject({
      api: 'anthropic-messages',
      providerThinkingLevel,
      content: [{ type: 'text', text: 'done' }],
    })
    expect(onDegrade).not.toHaveBeenCalled()
  })

  it('replays all native block kinds when optional metadata is absent', () => {
    const state = toPiReplayState(assistant({
      content: [
        { type: 'thinking', thinking: 'private reasoning' },
        { type: 'text', text: 'calling' },
        { type: 'toolCall', id: 'c1', name: 'f', arguments: { a: 1 } },
      ],
    }))
    const context = toPiContext({
      provider: 'deepseek',
      model: 'new-model',
      messages: [createMessage({
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'private reasoning' },
          { type: 'text', text: 'calling' },
          { type: 'tool-call', id: ToolCallId('c1'), name: 'f', arguments: '{"a":1}' },
        ],
        source: {
          kind: 'model',
          ...{ provider: 'deepseek', model: 'deepseek-v4-flash', replayState: state },
        },
      })],
    })

    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      api: 'dsh-foreign',
      content: [
        { type: 'text', text: 'calling' },
        { type: 'toolCall', id: 'c1', name: 'f', arguments: { a: 1 } },
      ],
    })
    expect(context.messages[0]).not.toHaveProperty('responseModel')
    expect(context.messages[0]).not.toHaveProperty('responseId')
    expect(state.response).not.toHaveProperty('providerThinkingLevel')
    expect(context.messages[0]).not.toHaveProperty('providerThinkingLevel')
  })

  it('degrades unsupported replay-state versions to provider-neutral history', () => {
    const onDegrade = vi.fn()
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: {
          kind: 'model',
          ...{
            provider: 'deepseek',
            model: 'old',
            replayState: { response: { kind: 'pi-ai', version: 3 }, blocks: [] },
          },
        },
      })],
    }, undefined, onDegrade)
    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      api: 'dsh-foreign',
      provider: 'deepseek',
      model: 'old',
      content: [{ type: 'text', text: 'done' }],
    })
    expect(onDegrade).toHaveBeenCalledWith(expect.stringContaining('unsupported version 3'))
  })

  it('degrades the flat pre-envelope replay state a legacy session log carries', () => {
    const onDegrade = vi.fn()
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: {
          kind: 'model',
          ...{
            provider: 'deepseek',
            model: 'deepseek-v4-flash',
            replayState: {
              kind: 'pi-ai',
              version: 1,
              api: 'openai-completions',
              provider: 'deepseek',
              model: 'deepseek-v4-flash',
              stopReason: 'stop',
              blocks: [{ type: 'text' }],
            },
          },
        },
      })],
    }, undefined, onDegrade)
    expect(context.messages[0]).toMatchObject({ role: 'assistant', api: 'dsh-foreign' })
    expect(onDegrade).toHaveBeenCalledWith(expect.stringContaining('expected a response object'))
  })

  it('degrades replay metadata whose blocks do not match the durable content', () => {
    const onDegrade = vi.fn()
    const state = toPiReplayState(assistant({ content: [{ type: 'text', text: 'done' }] }))
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'reasoning', text: 'done' }],
        source: {
          kind: 'model',
          ...{ provider: 'deepseek', model: 'deepseek-v4-flash', replayState: state },
        },
      })],
    }, undefined, onDegrade)
    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      api: 'dsh-foreign',
      content: [],
    })
    expect(onDegrade).toHaveBeenCalledWith(expect.stringContaining('block 0 does not match assistant content'))
  })

  it('degrades replay metadata whose block count differs from durable content', () => {
    const onDegrade = vi.fn()
    const state = toPiReplayState(assistant())
    const context = toPiContext({
      provider: 'deepseek',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: {
          kind: 'model',
          ...{ provider: 'deepseek', model: 'deepseek-v4-flash', replayState: state },
        },
      })],
    }, undefined, onDegrade)
    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      api: 'dsh-foreign',
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      content: [{ type: 'text', text: 'done' }],
      stopReason: 'stop',
    })
    expect(onDegrade).toHaveBeenCalledWith(expect.stringContaining('block count does not match assistant content'))
  })

  const validResponse = {
    kind: 'pi-ai',
    version: 2,
    api: 'openai-completions',
    provider: 'deepseek',
    model: 'deepseek-v4-flash',
    stopReason: 'stop',
  }
  const validReplay = { response: validResponse, blocks: [{ type: 'text' }] }

  /** Convert with the given state and assert the message degraded to foreign with the given reason. */
  function expectDegraded(replayState: unknown, message: string): void {
    const onDegrade = vi.fn()
    const context = toPiContext({
      provider: 'deepseek',
      model: 'next-model',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: {
          kind: 'model',
          ...{ provider: 'deepseek', model: 'deepseek-v4-flash', replayState },
        },
      })],
    }, undefined, onDegrade)
    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      api: 'dsh-foreign',
      content: [{ type: 'text', text: 'done' }],
    })
    expect(onDegrade).toHaveBeenCalledWith(expect.stringContaining(message))
  }

  it.each([
    ['provider', { ...validReplay, response: { ...validResponse, provider: 'openai' } }],
    ['model', { ...validReplay, response: { ...validResponse, model: 'deepseek-v4-pro' } }],
  ])('degrades replay metadata whose %s differs from assistant source', (field, replayState) => {
    expectDegraded(replayState, `${field} does not match assistant source`)
  })

  it.each([
    ['number state', 1, 'expected a replay envelope'],
    ['null state', null, 'expected a replay envelope'],
    ['array state', [], 'expected a replay envelope'],
    ['missing response', { blocks: [] }, 'expected a response object'],
    ['array response', { ...validReplay, response: [] }, 'expected a response object'],
    ['unknown kind', { ...validReplay, response: { ...validResponse, kind: 'other' } }, 'unknown state kind'],
    ['non-string api', { ...validReplay, response: { ...validResponse, api: 1 } }, 'api must be a non-empty string'],
    ['empty provider', { ...validReplay, response: { ...validResponse, provider: '' } }, 'provider must be a non-empty string'],
    ['missing model', { ...validReplay, response: { ...validResponse, model: undefined } }, 'model must be a non-empty string'],
    ['unknown stop reason', { ...validReplay, response: { ...validResponse, stopReason: 'pause' } }, 'unknown stopReason'],
    ['non-string response model', { ...validReplay, response: { ...validResponse, responseModel: 1 } }, 'responseModel must be a string'],
    ['non-string response id', { ...validReplay, response: { ...validResponse, responseId: 1 } }, 'responseId must be a string'],
    ['non-string provider thinking level', { ...validReplay, response: { ...validResponse, providerThinkingLevel: 1 } }, 'providerThinkingLevel must be a string'],
    ['null provider thinking level', { ...validReplay, response: { ...validResponse, providerThinkingLevel: null } }, 'providerThinkingLevel must be a string'],
    ['missing blocks', { response: validResponse }, 'blocks must be an array'],
    ['non-array blocks', { ...validReplay, blocks: 'text' }, 'blocks must be an array'],
    ['number block', { ...validReplay, blocks: [1] }, 'block 0 must be an object'],
    ['null block', { ...validReplay, blocks: [null] }, 'block 0 must be an object'],
    ['array block', { ...validReplay, blocks: [[]] }, 'block 0 must be an object'],
    ['unknown block type', { ...validReplay, blocks: [{ type: 'audio' }] }, 'block 0 has an unknown type'],
    ['non-string signature', { ...validReplay, blocks: [{ type: 'text', textSignature: 1 }] }, 'textSignature must be a string'],
    ['non-boolean redaction', { ...validReplay, blocks: [{ type: 'reasoning', redacted: 'yes' }] }, 'redacted must be boolean'],
  ])('degrades malformed replay state: %s', (_name, replayState, message) => {
    expectDegraded(replayState, message)
  })
})

describe('toStreamChunks', () => {
  it.each([
    ['claude-haiku-4-5', 'claude-haiku-4-5-20251001'],
    ['claude-fable-5', 'claude-opus-5'],
    ['claude-opus-5', 'claude-opus-5'],
  ])('replays Anthropic request %s with native response model %s', async (requestedModel, returnedModel) => {
    const native = assistant({
      api: 'anthropic-messages', provider: 'anthropic', model: returnedModel,
      providerThinkingLevel: 'high',
      content: [{ type: 'thinking', thinking: 'reason', thinkingSignature: 'signed' }],
    })
    const chunks = await collect(toStreamChunks(feed(
      { type: 'done', reason: 'stop', message: native },
    ), undefined, undefined, requestedModel))
    const finish = chunks.find(chunk => chunk.type === 'finish')
    const replayState: unknown = JSON.parse(JSON.stringify(finish?.replayState))
    expect(replayState).toMatchObject({ response: { model: requestedModel } })
    if (requestedModel !== returnedModel) {
      expect(replayState).toMatchObject({ response: { responseModel: returnedModel } })
    }
    const onDegrade = vi.fn()
    const context = toPiContext({
      provider: 'anthropic', model: requestedModel,
      messages: [createMessage({
        role: 'assistant', content: [{ type: 'reasoning', text: 'reason' }],
        source: { kind: 'model', provider: 'anthropic', model: requestedModel, replayState },
      })],
    }, undefined, onDegrade)
    expect(onDegrade).not.toHaveBeenCalled()
    expect(context.messages[0]).toMatchObject({
      api: 'anthropic-messages', model: requestedModel, providerThinkingLevel: 'high',
      content: native.content,
    })
    const catalog = getBuiltinModels('anthropic')
    const requested = catalog.find(model => model.id === requestedModel)
    const returned = catalog.find(model => model.id === returnedModel)
    if (requested === undefined || returned === undefined) throw new Error('missing Anthropic catalog model')
    // The request targets the requested id; the native response model remains
    // metadata. A request against the actual target keeps the signatures,
    // while pi-ai still applies cross-model conversion for the native id.
    expect(transformMessages(context.messages, requested)[0]).toMatchObject({ content: native.content })
    expect(transformMessages(context.messages, returned)[0]).toMatchObject({
      // pi-ai 1.3.0 drops a foreign signed thinking block instead of rendering
      // it as public text; the same-model target above keeps it.
      content: requestedModel === returnedModel ? native.content : [],
    })
  })

  const partialWithToolCall = assistant({
    content: [{ type: 'toolCall', id: 'call-1', name: 'f', arguments: {} }],
  })

  it('maps text events to text blocks', async () => {
    const done = assistant({ content: [{ type: 'text', text: 'hi' }], usage: usage(3, 2) })
    const chunks = await collect(toStreamChunks(feed(
      { type: 'start', partial: assistant() },
      { type: 'text_start', contentIndex: 0, partial: assistant() },
      { type: 'text_delta', contentIndex: 0, delta: 'hi', partial: assistant() },
      { type: 'text_end', contentIndex: 0, content: 'hi', partial: assistant() },
      { type: 'done', reason: 'stop', message: done },
    )))
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'hi' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'hi' } },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
      {
        type: 'finish',
        reason: { kind: 'stop' },
        replayState: {
          response: {
            kind: 'pi-ai',
            version: 2,
            api: 'openai-completions',
            provider: 'deepseek',
            model: 'deepseek-v4-flash',
            stopReason: 'stop',
          },
          blocks: [{ type: 'text' }],
        },
      },
    ])
  })

  it('maps thinking events to reasoning blocks', async () => {
    const chunks = await collect(toStreamChunks(feed(
      { type: 'thinking_start', contentIndex: 0, partial: assistant() },
      { type: 'thinking_delta', contentIndex: 0, delta: 'mull', partial: assistant() },
      { type: 'thinking_end', contentIndex: 0, content: 'mull', partial: assistant() },
      { type: 'done', reason: 'stop', message: assistant() },
    )))
    expect(chunks.slice(0, 3)).toEqual([
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'mull' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'mull' } },
    ])
  })

  it('maps tool-call events, re-stringifying parsed arguments', async () => {
    const chunks = await collect(toStreamChunks(feed(
      { type: 'toolcall_start', contentIndex: 0, partial: partialWithToolCall },
      { type: 'toolcall_delta', contentIndex: 0, delta: '{"a"', partial: partialWithToolCall },
      { type: 'toolcall_delta', contentIndex: 0, delta: ':1}', partial: partialWithToolCall },
      {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { type: 'toolCall', id: 'call-1', name: 'f', arguments: { a: 1 } },
        partial: partialWithToolCall,
      },
      { type: 'done', reason: 'toolUse', message: assistant({ content: partialWithToolCall.content, stopReason: 'toolUse' }) },
    )))
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'f', argumentsDelta: '{"a"' },
      { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'f', argumentsDelta: ':1}' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: 'f', arguments: '{"a":1}' } },
      { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
      {
        type: 'finish',
        reason: { kind: 'tool-calls' },
        replayState: {
          response: {
            kind: 'pi-ai',
            version: 2,
            api: 'openai-completions',
            provider: 'deepseek',
            model: 'deepseek-v4-flash',
            stopReason: 'toolUse',
          },
          blocks: [{ type: 'tool-call' }],
        },
      },
    ])
  })

  it('tolerates toolcall_start with a missing partial entry', async () => {
    const chunks = await collect(toStreamChunks(feed(
      { type: 'toolcall_start', contentIndex: 0, partial: assistant() },
      { type: 'toolcall_delta', contentIndex: 0, delta: '{}', partial: assistant() },
      { type: 'done', reason: 'stop', message: assistant() },
    )))
    expect(chunks[1]).toEqual({ type: 'tool-call-delta', index: 0, id: '', argumentsDelta: '{}' })
  })

  it('maps error events to error finish chunks (in-stream error style)', async () => {
    const error = assistant({ stopReason: 'error', errorMessage: 'boom', usage: usage(1, 0) })
    const chunks = await collect(toStreamChunks(feed(
      { type: 'error', reason: 'error', error },
    )))
    expect(chunks).toEqual([
      { type: 'usage', usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } },
      { type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'PI_AI_ERROR' } } },
    ])
  })

  it('maps aborted error events to aborted finish', async () => {
    const error = assistant({ stopReason: 'aborted' })
    const chunks = await collect(toStreamChunks(feed({ type: 'error', reason: 'aborted', error })))
    expect(chunks.at(-1)).toEqual({
      type: 'finish',
      reason: { kind: 'aborted', failure: { message: 'pi-ai stream aborted', code: 'ABORTED' } },
    })
  })

  it('reads the attempt response facts at the terminal error event', async () => {
    const error = assistant({ stopReason: 'error', errorMessage: '429: {"error":{"message":"slow down"}}' })
    const chunks = await collect(toStreamChunks(
      feed({ type: 'error', reason: 'error', error }),
      undefined,
      undefined,
      undefined,
      () => ({ status: 429, retryAfterHeader: '120' }),
    ))
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 120_000 },
      },
    })
  })

  it('rejects a stream that ends without done or error', async () => {
    await expect(collect(toStreamChunks(feed({ type: 'start', partial: assistant() }))))
      .rejects.toThrow(/without done\/error/)
  })

  it('preserves an unknown SDK iterator Error exactly', async () => {
    const original = Object.assign(new Error('SDK transport exploded'), { code: 'ECONNRESET' })
    async function* failedSdkStream(): AsyncGenerator<AssistantMessageEvent> {
      throw original
    }

    await expect(collect(toStreamChunks(failedSdkStream()))).rejects.toBe(original)
  })
})

describe('mapStopReason / mapUsage', () => {
  it.each([
    ['stop', { kind: 'stop' }],
    ['length', { kind: 'max-tokens' }],
    ['toolUse', { kind: 'tool-calls' }],
    ['pending', {
      kind: 'error',
      failure: { message: 'pi-ai stream for model "deepseek-v4-flash" ended pending', code: 'PI_AI_ERROR' },
    }],
    ['deferred', {
      kind: 'error',
      failure: { message: 'pi-ai deferred response for model "deepseek-v4-flash" is not supported', code: 'PI_AI_ERROR' },
    }],
    ['aborted', { kind: 'aborted', failure: { message: 'pi-ai stream aborted', code: 'ABORTED' } }],
  ] as const)('maps %s', (stopReason, expected) => {
    expect(mapStopReason(assistant({ stopReason, content: [{ type: 'text', text: 'ok' }] }))).toEqual(expected)
  })

  it('classifies a completed stop with no content as an EMPTY_RESPONSE error', () => {
    expect(mapStopReason(assistant({ stopReason: 'stop' }))).toEqual({
      kind: 'error',
      failure: {
        message: 'model "deepseek-v4-flash" returned a completed response with no content',
        code: EMPTY_RESPONSE_CODE,
      },
    })
  })

  it('classifies an empty text block on a completed stop as EMPTY_RESPONSE', () => {
    expect(mapStopReason(assistant({
      stopReason: 'stop',
      content: [{ type: 'text', text: '' }],
    }))).toEqual({
      kind: 'error',
      failure: {
        message: 'model "deepseek-v4-flash" returned a completed response with no content',
        code: EMPTY_RESPONSE_CODE,
      },
    })
  })

  it('classifies a gateway-reported empty completion as retryable EMPTY_RESPONSE', () => {
    // Kilo's gateway relays a degenerate upstream completion with this exact
    // wording; the turn must retry it, not die as a catch-all PI_AI_ERROR.
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'Provider returned an empty response' })))
      .toEqual({ kind: 'error', failure: { message: 'Provider returned an empty response', code: EMPTY_RESPONSE_CODE } })
  })

  it('classifies an upstream capacity overload as the retryable SERVER family', () => {
    // The Nvidia relay's exact wording, as ~20 live attempts on the Mac/PC
    // routes received it: previously the catch-all PI_AI_ERROR, which no retry
    // policy accepts, so the turn died with the prompt lost.
    const overload = 'Upstream error from Nvidia: Service temporarily overloaded'
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: overload })))
      .toEqual({ kind: 'error', failure: { message: overload, code: 'SERVER' } })
    // The same transient capacity family in sibling provider wordings.
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'Service temporarily unavailable' })))
      .toMatchObject({ kind: 'error', failure: { code: 'SERVER' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'model_capacity: server is busy' })))
      .toMatchObject({ kind: 'error', failure: { code: 'SERVER' } })
  })

  it('classifies a reasoning-only stop as EMPTY_RESPONSE', () => {
    expect(mapStopReason(assistant({ stopReason: 'stop', content: [{ type: 'thinking', thinking: 'mull' }] })))
      .toEqual({
        kind: 'error',
        failure: {
          message: 'model "deepseek-v4-flash" returned a completed response with no content',
          code: EMPTY_RESPONSE_CODE,
        },
      })
  })

  it('keeps tool-call-only and text-only completed steps successful', () => {
    expect(mapStopReason(assistant({
      stopReason: 'stop',
      content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: {} }],
    }))).toEqual({ kind: 'stop' })
    expect(mapStopReason(assistant({
      stopReason: 'stop',
      content: [{ type: 'text', text: 'answer' }],
    }))).toEqual({ kind: 'stop' })
  })

  it('defaults the error message when pi-ai omits it', () => {
    expect(mapStopReason(assistant({ stopReason: 'error' })))
      .toEqual({ kind: 'error', failure: { message: 'pi-ai stream error', code: 'PI_AI_ERROR' } })
  })

  it("carries the provider's own code and message on AUTH failures", () => {
    // Kilo's paid-model wall, as the live probe returned it (2026-09-27):
    // 401 {"error":{"code":"PAID_MODEL_AUTH_REQUIRED","message":"You need to sign in to use this model."}}
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: '401: {"error":{"code":"PAID_MODEL_AUTH_REQUIRED","message":"You need to sign in to use this model."}}',
    }))).toEqual({
      kind: 'error',
      failure: { code: 'AUTH', message: 'PAID_MODEL_AUTH_REQUIRED: You need to sign in to use this model.' },
    })
    // Anthropic Messages spells the code `type`.
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: '401: {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
    }))).toEqual({ kind: 'error', failure: { code: 'AUTH', message: 'authentication_error: invalid x-api-key' } })
    // No readable envelope: the raw diagnostic is kept rather than dropped.
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 401: bad key' })))
      .toEqual({ kind: 'error', failure: { code: 'AUTH', message: 'HTTP 401: bad key' } })
  })

  it('recovers a provider reset hint from the flattened error body', () => {
    // meridian's live in-stream rate-limit body: pi-ai throws the SSE `error`
    // payload as text, so the retry policy never sees the HTTP header path.
    const body = '{"type":"error","error":{"type":"rate_limit_error","message":"Claude Max rate limit reached. Wait a moment and try again.","retry_after":17337}}'
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: body }))).toEqual({
      kind: 'error',
      failure: {
        message: body,
        code: 'RATE_LIMIT',
        providerRetryAfterMs: 17_337_000,
        providerRetryAfterSource: 'body:retry_after',
      },
    })
  })

  it('prefers retry_after_ms over retry_after', () => {
    const body = '{"type":"error","error":{"type":"rate_limit_error","message":"slow down","retry_after":60,"retry_after_ms":2500}}'
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: body })))
      .toMatchObject({ kind: 'error', failure: { code: 'RATE_LIMIT', providerRetryAfterMs: 2_500 } })
  })

  it('accepts top-level reset hints', () => {
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: '429: {"type":"error","message":"rate limit exceeded","retry_after":90}',
    }))).toMatchObject({ kind: 'error', failure: { code: 'RATE_LIMIT', providerRetryAfterMs: 90_000 } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: '{"message":"rate limit exceeded","retry_after_ms":120000}',
    }))).toMatchObject({ kind: 'error', failure: { code: 'RATE_LIMIT', providerRetryAfterMs: 120_000 } })
  })

  it('uses a captured Retry-After header when the flattened body carries no hint', () => {
    expect(mapStopReason(
      assistant({ stopReason: 'error', errorMessage: '429: {"error":{"message":"slow down"}}' }),
      undefined,
      { status: 429, retryAfterHeader: '120' },
    )).toEqual({
      kind: 'error',
      failure: {
        message: '429: {"error":{"message":"slow down"}}',
        code: 'RATE_LIMIT',
        status: 429,
        providerRetryAfterMs: 120_000,
        providerRetryAfterSource: 'retry-after',
      },
    })
  })

  it('prefers the body hint over the captured header when both exist', () => {
    // The body is the attempt's own instruction; a gateway header may be
    // stamped by an intermediary rather than the limit's owner.
    expect(mapStopReason(
      assistant({
        stopReason: 'error',
        errorMessage: '429: {"error":{"message":"slow down","retry_after_ms":2500}}',
      }),
      undefined,
      { status: 429, retryAfterHeader: '120' },
    )).toMatchObject({ kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 2_500 } })
  })

  it('keeps the captured status alongside the AUTH classification', () => {
    expect(mapStopReason(
      assistant({
        stopReason: 'error',
        errorMessage: '401: {"error":{"code":"INVALID_TOKEN","message":"bad key"}}',
      }),
      undefined,
      { status: 401 },
    )).toEqual({
      kind: 'error',
      failure: { message: 'INVALID_TOKEN: bad key', code: 'AUTH', status: 401 },
    })
  })

  it('leaves the body-only envelope path unchanged without captured facts', () => {
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: '{"error":{"type":"rate_limit_error","message":"slow down","retry_after":90}}',
    }))).toEqual({
      kind: 'error',
      failure: { message: '{"error":{"type":"rate_limit_error","message":"slow down","retry_after":90}}', code: 'RATE_LIMIT', providerRetryAfterMs: 90_000, providerRetryAfterSource: 'body:retry_after' },
    })
  })

  it('merges a top-level message into the nested error detail', () => {
    expect(providerErrorDetail(
      '401: {"error":{"code":"PAID_MODEL_AUTH_REQUIRED"},"message":"You need to sign in."}',
    )).toBe('PAID_MODEL_AUTH_REQUIRED: You need to sign in.')
    expect(providerErrorDetail(
      '401: {"error":{"code":"PAID_MODEL_AUTH_REQUIRED","message":"Nested wins."},"message":"Top level."}',
    )).toBe('PAID_MODEL_AUTH_REQUIRED: Nested wins.')
    expect(providerErrorDetail('401: {"message":"Top level only."}')).toBe('Top level only.')
    // The nested record answers the code concept before the outer envelope,
    // but the outer code still fills a gap the nested record leaves.
    expect(providerErrorDetail(
      '401: {"type":"outer_type","error":{"type":"authentication_error","message":"bad key"}}',
    )).toBe('authentication_error: bad key')
    expect(providerErrorDetail('401: {"code":"OUTER_CODE","error":{"message":"nested message"}}'))
      .toBe('OUTER_CODE: nested message')
    expect(providerErrorDetail('429: {"type":"rate_limit_error","message":"slow"}'))
      .toBe('rate_limit_error: slow')
    // Empty and non-string fields are gaps, not detail.
    expect(providerErrorDetail('401: {"code":"","message":""}')).toBeUndefined()
    expect(providerErrorDetail('401: {"code":401,"message":"numeric code"}')).toBe('numeric code')
  })

  it('ignores missing, zero, negative, and non-finite reset hints', () => {
    const bodies = [
      '{"error":{"type":"rate_limit_error","message":"rate limit reached"}}',
      '{"error":{"type":"rate_limit_error","message":"rate limit reached","retry_after":0}}',
      '{"error":{"type":"rate_limit_error","message":"rate limit reached","retry_after":-5}}',
      '{"error":{"type":"rate_limit_error","message":"rate limit reached","retry_after_ms":0}}',
      '{"error":{"type":"rate_limit_error","message":"rate limit reached","retry_after":1e999}}',
    ]
    for (const body of bodies) {
      const mapped = mapStopReason(assistant({ stopReason: 'error', errorMessage: body }))
      expect(mapped).toEqual({ kind: 'error', failure: { message: body, code: 'RATE_LIMIT' } })
    }
  })

  it('clamps an absurd reset hint to seven days', () => {
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: '{"error":{"type":"rate_limit_error","message":"rate limit reached","retry_after":999999999}}',
    }))).toMatchObject({ kind: 'error', failure: { providerRetryAfterMs: 7 * 24 * 60 * 60 * 1_000 } })
  })

  it('leaves error text without a reset hint byte-for-byte unchanged', () => {
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 429: rate limit' })))
      .toEqual({ kind: 'error', failure: { message: 'HTTP 429: rate limit', code: 'RATE_LIMIT' } })
    expect(mapStopReason(assistant({ stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] })))
      .toEqual({ kind: 'stop' })
  })

  it('classifies a 400 sign-in wall as AUTH rather than INVALID_REQUEST', () => {
    // Kilo answers the paid-model wall with 400, not 401/403. It is a
    // route-level sign-in rejection, so a group must be able to fail over.
    const detail = '400: {"error":{"code":"PAID_MODEL_AUTH_REQUIRED","message":"You need to sign in to use this model."}}'
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: detail }))).toEqual({
      kind: 'error',
      failure: {
        code: 'AUTH',
        message: 'PAID_MODEL_AUTH_REQUIRED: You need to sign in to use this model.',
      },
    })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: '400: {"code":"AUTH_REQUIRED","message":"sign in required"}',
    }))).toMatchObject({ kind: 'error', failure: { code: 'AUTH' } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: '400: {"code":"SUBSCRIPTION_REQUIRED","message":"An active subscription is required"}',
    }))).toMatchObject({ kind: 'error', failure: { code: 'AUTH' } })
  })

  it('maps routable HTTP-ish error messages to stable codes', () => {
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 401: bad key' })))
      .toMatchObject({ kind: 'error', failure: { code: 'AUTH' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 429: rate limit' })))
      .toMatchObject({ kind: 'error', failure: { code: 'RATE_LIMIT' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 429: insufficient_quota' })))
      .toMatchObject({ kind: 'error', failure: { code: 'QUOTA' } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'OpenAI API error (429): You exceeded your current quota, please check your plan and billing details.',
    }))).toMatchObject({ kind: 'error', failure: { code: 'QUOTA' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 500: backend down' })))
      .toMatchObject({ kind: 'error', failure: { code: 'SERVER' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'provider timed out' })))
      .toMatchObject({ kind: 'error', failure: { code: 'TIMEOUT' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'ECONNRESET socket closed' })))
      .toMatchObject({ kind: 'error', failure: { code: 'TRANSPORT' } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'HTTP 400: input exceeds the model context window limit',
    }))).toMatchObject({ kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'HTTP 400: request too large for model context',
    }))).toMatchObject({ kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'HTTP 400: invalid input: temperature exceeds maximum allowed value',
    }))).toMatchObject({ kind: 'error', failure: { code: 'INVALID_REQUEST' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 413: Payload Too Large' })))
      .toMatchObject({ kind: 'error', failure: { code: 'INVALID_REQUEST' } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'Failed to buffer the request body: length limit exceeded',
    }))).toMatchObject({ kind: 'error', failure: { code: 'INVALID_REQUEST' } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'vector length limit exceeded',
    }))).toMatchObject({ kind: 'error', failure: { code: 'PI_AI_ERROR' } })
  })

  it('classifies the OpenCode free-tier client gate as terminal and explains it', () => {
    const body = '403 {"type":"FreeTierError","message":"OpenCode\'s free tier can only be used from within OpenCode"}'
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: body }))).toEqual({
      kind: 'error',
      failure: {
        message: `${body} — ${FREE_TIER_GATED_EXPLANATION}`,
        code: FREE_TIER_GATED_CODE,
      },
    })
    // The policy phrase alone decides even where no 403 is spelled out.
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'free tier can only be used from within OpenCode',
    }))).toMatchObject({ kind: 'error', failure: { code: FREE_TIER_GATED_CODE } })
    // A generic free-tier mention never hijacks a real auth failure.
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'HTTP 401: bad key on the free tier route',
    }))).toMatchObject({ kind: 'error', failure: { code: 'AUTH' } })
  })

  it('classifies the identity entitlement gate and carries its explanation', () => {
    const body = '403 {"error":{"message":"An active OpenCode Go subscription is required to use Go models."}}'
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: body }))).toEqual({
      kind: 'error',
      failure: {
        message: `${body} — ${ENTITLEMENT_GATED_EXPLANATION}`,
        code: ENTITLEMENT_GATED_CODE,
      },
    })
    // The entitlement check runs before the 403→AUTH vocabulary, so the gate is
    // never mislabelled as a broken credential.
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: '403 Forbidden',
    }))).toMatchObject({ kind: 'error', failure: { code: 'AUTH' } })
  })

  it('reads a spent plan allowance as quota even when the gateway answers 403', () => {
    for (const errorMessage of [
      '403 {"error":{"message":"Your Vercel Token Pass credits are used up until your next billing cycle.","type":"no_providers_available"}}',
      '429 {"error":{"message":"Your Vercel Token Pass 5-hour limit is used up.","type":"rate_limit_exceeded"}}',
    ]) {
      expect(mapStopReason(assistant({ stopReason: 'error', errorMessage })))
        .toMatchObject({ kind: 'error', failure: { code: 'QUOTA' } })
    }
  })

  it('explains a monthly plan allowance failure in the user-facing message', () => {
    const errorMessage = '403 {"error":{"message":"Your Vercel Token Pass credits are used up until your next billing cycle.","type":"no_providers_available"}}'
    const mapped = mapStopReason(assistant({ stopReason: 'error', errorMessage }))
    expect(mapped).toMatchObject({ kind: 'error', failure: { code: 'QUOTA' } })
    if (mapped.kind !== 'error') throw new Error('expected error')
    expect(mapped.failure.message).toContain('Your Vercel Token Pass credits are used up until your next billing cycle.')
    expect(mapped.failure.message).toContain('usage allowance for this billing period is used up')
  })

  it('prefers the Retry-After header over a UTC reset phrase in the same error text', () => {
    expect(mapStopReason(
      assistant({
        stopReason: 'error',
        errorMessage: '429: {"error":{"message":"Your Vercel Token Pass 5-hour limit is used up. Resets at 2026-12-23T17:00:00Z.","type":"rate_limit_exceeded"}}',
      }),
      undefined,
      { status: 429, retryAfterHeader: '18000' },
    )).toMatchObject({
      kind: 'error',
      failure: { code: 'QUOTA', status: 429, providerRetryAfterMs: 18_000_000, providerRetryAfterSource: 'retry-after' },
    })
  })

  it('uses the UTC reset phrase when no Retry-After header is captured', () => {
    const resetAt = new Date(Date.now() + 2 * 60 * 60_000)
    const stamp = resetAt.toISOString()
    const mapped = mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: `429: {"error":{"message":"Your Vercel Token Pass 5-hour limit is used up. Resets at ${stamp}.","type":"rate_limit_exceeded"}}`,
    }))
    expect(mapped).toMatchObject({
      kind: 'error',
      failure: { code: 'QUOTA', providerRetryAfterMs: expect.any(Number), providerRetryAfterSource: 'message:reset-time' },
    })
    if (mapped.kind === 'error') {
      expect(mapped.failure.providerRetryAfterMs).toBeGreaterThan(60 * 60_000)
      expect(mapped.failure.providerRetryAfterMs).toBeLessThan(3 * 60 * 60_000)
    }
  })

  it('maps live subscription-ended, expired-key, and retired-model wordings to their own classes', () => {
    const subscription = "permission_error: The OpenCode Go subscription for this API key's workspace has ended."
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: subscription })))
      .toMatchObject({ kind: 'error', failure: { code: ENTITLEMENT_GATED_CODE } })
    for (const expired of [
      'api_key_expired: This API key has expired. Please create a new API key.',
      'This API key has expired',
      'invalid_grant: refresh token revoked',
    ]) {
      expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: expired })))
        .toMatchObject({ kind: 'error', failure: { code: 'AUTH' } })
    }
    for (const retired of [
      '410: {"type":"ModelDeprecated","message":"Model muse-ember-1.1-free has been deprecated. Use muse-ember-1.1 instead."}',
      'This model is not available in your region.',
      'unknown model definitely-not-real',
    ]) {
      expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: retired })))
        .toMatchObject({ kind: 'error', failure: { code: 'UNKNOWN_MODEL' } })
    }
  })

  it.each([
    'other side closed',
    'HTTP2 request did not get a response',
    'WebSocket closed unexpectedly',
    // undici flattens a mid-stream socket drop to this bare word (its SocketError
    // cause is discarded upstream before it reaches us).
    'terminated',
    'Premature close',
    // pi-ai's per-provider throws when the wire closes before the terminal event.
    'Anthropic stream ended before message_stop',
    'OpenAI Responses stream ended before a terminal response event',
    'openrouter stream ended without a terminal event',
    'Stream ended without finish_reason',
  ])('maps pi-ai transport wording %j', (errorMessage) => {
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage })))
      .toMatchObject({ kind: 'error', failure: { code: 'TRANSPORT' } })
  })

  it('uses pi-ai provider-specific overflow classification without losing rate-limit exclusions', () => {
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'prompt is too long: 213462 tokens > 200000 maximum',
    }))).toMatchObject({ kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'ThrottlingException: Too many tokens, rate limit reached',
    }))).toMatchObject({ kind: 'error', failure: { code: 'RATE_LIMIT' } })
  })

  it('uses the resolved context window for silent and length-stop overflows', () => {
    // Non-empty content keeps the no-window branch on the successful stop path
    // (an empty stop is EMPTY_RESPONSE, covered above); overflow wins over both.
    const silent = assistant({ stopReason: 'stop', usage: usage(101, 0), content: [{ type: 'text', text: 'x' }] })
    expect(mapStopReason(silent)).toEqual({ kind: 'stop' })
    expect(mapStopReason(silent, 100)).toEqual({
      kind: 'error',
      failure: {
        message: 'pi-ai detected context overflow for model "deepseek-v4-flash"',
        code: CONTEXT_WINDOW_EXCEEDED_CODE,
      },
    })

    const truncated = assistant({ stopReason: 'length', usage: usage(80, 0, 19) })
    expect(mapStopReason(truncated)).toEqual({ kind: 'max-tokens' })
    expect(mapStopReason(truncated, 100)).toMatchObject({
      kind: 'error',
      failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE },
    })
  })

  it('maps cache fields only when nonzero', () => {
    expect(mapUsage(usage(10, 5, 8, 2))).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 25,
      cacheReadTokens: 8,
      cacheWriteTokens: 2,
    })
    expect(mapUsage(usage(10, 5))).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 })
  })
})

describe('policy refusal classification', () => {
  // The live gateway refusal recorded by the incident: the provider blocked
  // the request for a terms violation, and the turn retried it as PI_AI_ERROR.
  const incident = 'claude refusal (reasoning_extraction): This request was blocked as it seems to violate'
    + " Anthropic's Terms of Service restrictions on reverse engineering or duplicating model outputs."
    + ' To learn more, visit https://www.anthropic.com/legal/commercial-terms.'

  it('maps the live gateway refusal through a fake stream and preserves message and usage', async () => {
    const error = assistant({
      stopReason: 'error',
      errorMessage: incident,
      usage: usage(4, 957, 0, 361209),
    })
    const chunks = await collect(toStreamChunks(feed({ type: 'error', reason: 'error', error })))
    expect(chunks).toEqual([
      { type: 'usage', usage: { inputTokens: 4, outputTokens: 957, totalTokens: 362170, cacheWriteTokens: 361209 } },
      { type: 'finish', reason: { kind: 'error', failure: { message: incident, code: POLICY_REFUSAL_CODE } } },
    ])
  })

  it('classifies a no-text structured refusal and keeps its usage', async () => {
    const error = assistant({
      stopReason: 'error',
      content: [],
      rawStopReason: 'refusal',
      errorMessage: 'The model refused to complete the request',
      usage: usage(12, 3),
    })
    const chunks = await collect(toStreamChunks(feed({ type: 'error', reason: 'error', error })))
    expect(chunks).toEqual([
      { type: 'usage', usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } },
      {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: 'The model refused to complete the request', code: POLICY_REFUSAL_CODE },
        },
      },
    ])
  })

  it('uses the provider stop reasons pi-ai preserves, including the Responses form', () => {
    for (const rawStopReason of [
      'content_filter',
      'sensitive',
      'SAFETY',
      'incomplete.content_filter',
      'guardrail_intervened',
      'content_filtered',
    ]) {
      expect(mapStopReason(assistant({ stopReason: 'error', rawStopReason, errorMessage: 'refused' })))
        .toMatchObject({ kind: 'error', failure: { message: 'refused', code: POLICY_REFUSAL_CODE } })
    }
  })

  it('names the preserved stop reason when the provider left no message', () => {
    expect(mapStopReason(assistant({ stopReason: 'error', rawStopReason: 'content_filter' }))).toEqual({
      kind: 'error',
      failure: {
        message: 'model "deepseek-v4-flash" was refused by the provider\'s content policy (content_filter)',
        code: POLICY_REFUSAL_CODE,
      },
    })
  })

  it('classifies refusal evidence even when the message mentions a timeout or a 500', () => {
    const prose = 'This request was blocked by our content policy after a timeout in the safety service'
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: prose })))
      .toEqual({ kind: 'error', failure: { message: prose, code: POLICY_REFUSAL_CODE } })
    const marked = 'claude refusal (reasoning_extraction): This request was blocked by a 500 in the safety classifier'
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: marked })))
      .toEqual({ kind: 'error', failure: { message: marked, code: POLICY_REFUSAL_CODE } })
  })

  it('keeps a normal empty completion as EMPTY_RESPONSE, not a refusal', () => {
    expect(mapStopReason(assistant({ stopReason: 'stop', rawStopReason: 'end_turn' }))).toEqual({
      kind: 'error',
      failure: {
        message: 'model "deepseek-v4-flash" returned a completed response with no content',
        code: EMPTY_RESPONSE_CODE,
      },
    })
    expect(mapStopReason(assistant({
      stopReason: 'stop',
      content: [{ type: 'text', text: 'answer' }],
      rawStopReason: 'STOP',
    }))).toEqual({ kind: 'stop' })
  })

  it('does not read a refusal word in ordinary error prose as a policy refusal', () => {
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'upstream connection refused while reading the response',
    }))).toMatchObject({ kind: 'error', failure: { code: 'TRANSPORT' } })
    // Quoted prose inside a validation error stays a validation error.
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: '400: {"error":{"message":"invalid request: the user prompt quotes a refusal policy fragment"}}',
    }))).toMatchObject({ kind: 'error', failure: { code: 'INVALID_REQUEST' } })
  })

  it('only accepts known raw stop reasons and the documented incomplete form', () => {
    for (const rawStopReason of ['foo.safety', 'incomplete.other', 'error.refusal']) {
      expect(mapStopReason(assistant({ stopReason: 'error', rawStopReason, errorMessage: 'provider failed' })))
        .toMatchObject({ kind: 'error', failure: { code: 'PI_AI_ERROR' } })
    }
  })

  it('keeps a successful stop with an answer when a stale error message reads as refusal prose', () => {
    expect(mapStopReason(assistant({
      stopReason: 'stop',
      content: [{ type: 'text', text: 'answer' }],
      errorMessage: 'This request was blocked by our content policy',
    }))).toEqual({ kind: 'stop' })
    // A structured policy stop is the provider's authoritative terminal reason
    // even when the message also carries content.
    expect(mapStopReason(assistant({
      stopReason: 'stop',
      content: [{ type: 'text', text: 'answer' }],
      rawStopReason: 'refusal',
      errorMessage: 'The model refused to complete the request',
    }))).toMatchObject({ kind: 'error', failure: { code: POLICY_REFUSAL_CODE } })
  })

  it('does not let a captured transient status mask a policy refusal', () => {
    const prose = 'This request was blocked by our content policy'
    for (const status of [400, 408, 429, 500, 503]) {
      expect(mapStopReason(
        assistant({ stopReason: 'error', errorMessage: prose }),
        undefined,
        { status },
      )).toEqual({ kind: 'error', failure: { message: prose, code: POLICY_REFUSAL_CODE, status } })
    }
  })

  it('keeps a refusal when its explanation contains overflow wording', () => {
    const errorMessage = 'This request was blocked by our content policy: context length exceeded'
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage }), 100))
      .toEqual({ kind: 'error', failure: { message: errorMessage, code: POLICY_REFUSAL_CODE } })
    expect(mapStopReason(
      assistant({ stopReason: 'error', errorMessage: 'prompt is too long: 213462 tokens > 200000 maximum' }),
      100,
    )).toMatchObject({ kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } })
  })

  it('keeps caller cancellation when the in-flight error text names a refusal', () => {
    expect(mapStopReason(assistant({
      stopReason: 'aborted',
      errorMessage: incident,
      rawStopReason: 'refusal',
    }))).toEqual({ kind: 'aborted', failure: { message: incident, code: 'ABORTED' } })
  })

  it('keeps the structured refusal diagnosis when the response status is transient', () => {
    expect(mapStopReason(
      assistant({ stopReason: 'error', errorMessage: incident }),
      undefined,
      { status: 500 },
    )).toEqual({
      kind: 'error',
      failure: { message: incident, code: POLICY_REFUSAL_CODE, status: 500 },
    })
  })

  it('reads a structured content_filter machine code from an error envelope', () => {
    const body = '400: {"error":{"code":"content_filter","message":"The request was rejected by the safety system."}}'
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: body }))).toEqual({
      kind: 'error',
      failure: { message: body, code: POLICY_REFUSAL_CODE },
    })
  })

  it.each([
    '400: {"type":"error","error":{"type":"invalid_request_error","message":"Output blocked by content filtering policy"}}',
    '403: {"error":{"type":"invalid_request_error","message":"Input blocked by content filtering policy"}}',
    'Input blocked by content filtering policy',
    'Output blocked by content filtering policy',
  ])('treats an input/output content-filter block as terminal: %s', (errorMessage) => {
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage }))).toEqual({
      kind: 'error',
      failure: { message: errorMessage, code: POLICY_REFUSAL_CODE },
    })
  })
})

describe('toStreamChunks edge branches', () => {
  it('omits the name field for tool calls whose partial carried an empty name', async () => {
    const blank = assistant({ content: [{ type: 'toolCall', id: 'x', name: '', arguments: {} }] })
    const chunks = await collect(toStreamChunks(feed(
      { type: 'toolcall_start', contentIndex: 0, partial: blank },
      { type: 'toolcall_delta', contentIndex: 0, delta: '{}', partial: blank },
      { type: 'done', reason: 'stop', message: assistant() },
    )))
    expect(chunks[1]).toEqual({ type: 'tool-call-delta', index: 0, id: 'x', argumentsDelta: '{}' })
  })
})

describe('toStreamChunks defensive branches', () => {
  it('tolerates a toolcall_delta with no preceding toolcall_start', async () => {
    const chunks = await collect(toStreamChunks(feed(
      { type: 'toolcall_delta', contentIndex: 0, delta: '{}', partial: assistant() },
      { type: 'done', reason: 'stop', message: assistant() },
    )))
    expect(chunks[0]).toEqual({ type: 'tool-call-delta', index: 0, id: '', argumentsDelta: '{}' })
  })
})
