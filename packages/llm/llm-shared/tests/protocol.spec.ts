import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ProviderRequestId } from '@deepseek-ai/dsh-llm'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment'
import {
  encodeModelImageMessage,
  encodeModelRequestMessage,
  encodeModelWireMessage,
  failureTextForCode,
  MAX_MODEL_IMAGE_BYTES,
  MAX_MODEL_REQUEST_BYTES,
  ModelProtocolError,
  parseModelHeader,
  parseModelImageMessage,
  parseModelRequest,
  parseModelRequestMessage,
  parseModelWireMessage,
  publicChunk,
  publicFailure,
  WireLineReader,
  type WireBufferBudget,
} from '../src/protocol.ts'

async function* chunksOf(bytes: Uint8Array, size: number): AsyncIterable<Uint8Array> {
  for (let offset = 0; offset < bytes.byteLength; offset += size) {
    yield bytes.subarray(offset, Math.min(bytes.byteLength, offset + size))
  }
}

const IMAGE_REF = {
  attachmentId: brandString<AttachmentId>('att-1'),
  mediaType: 'image/png' as const,
  bytes: 1234,
  width: 10,
  height: 10,
}

describe('model protocol', () => {
  it('accepts only the allowed request fields, including system', () => {
    const request = parseModelRequest({
      model: 'model-a',
      system: 'be brief',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      tools: [{ name: 'tool', description: 'desc', parameters: { type: 'object' } }],
      reasoningEffort: 'high',
      temperature: 0.2,
      maxTokens: 100,
      stop: ['END'],
    })
    expect(request.model).toBe('model-a')
    expect(request.system).toBe('be brief')
    expect(request.tools).toHaveLength(1)
    expect(request.stop).toEqual(['END'])
  })

  it('refuses unknown fields, provider settings, addresses, and keys', () => {
    for (const extra of [
      { provider: 'other' },
      { baseURL: 'https://api.example.com/v1' },
      { apiKey: 'sk-secret-123456' },
      { headers: { authorization: 'Bearer x' } },
      { chain: 'free' },
      { toolHistory: { tools: [], updates: [] } },
    ]) {
      expect(() => parseModelRequest({
        model: 'model-a',
        messages: [],
        ...extra,
      })).toThrow(ModelProtocolError)
    }
  })

  it('validates messages, sources, blocks, and tools field by field', () => {
    const valid = parseModelRequest({
      model: 'model-a',
      messages: [
        {
          role: 'system',
          id: 'm1',
          source: { kind: 'system-prompt' },
          content: [{ type: 'text', text: 'system' }],
        },
        {
          role: 'developer',
          id: 'm2',
          source: { kind: 'user' },
          content: [
            { type: 'tool-addition', toolName: 'lookup' },
            { type: 'tool-removal', toolName: 'old' },
          ],
        },
        {
          role: 'user',
          id: 'm3',
          source: { kind: 'user' },
          content: [
            { type: 'text', text: 'look' },
            { type: 'image', attachment: IMAGE_REF, offloaded: true },
          ],
        },
        {
          role: 'assistant',
          id: 'm4',
          source: { kind: 'model', provider: 'shared-x', model: 'model-a' },
          content: [
            { type: 'reasoning', text: 'think' },
            { type: 'tool-call', id: 'call-1', name: 'lookup', arguments: '{}' },
          ],
        },
        {
          role: 'tool',
          id: 'm5',
          source: { kind: 'tool', callId: 'call-1' },
          toolCallId: 'call-1',
          isError: false,
          content: [{ type: 'text', text: 'result' }],
        },
      ],
    })
    expect(valid.messages).toHaveLength(5)
    for (const source of [
      { kind: 'user', clientTimeZone: 'Europe/Berlin' },
      { kind: 'system-prompt', sections: [] },
      { kind: 'agent-instructions', path: '/home/x/AGENTS.md' },
      { kind: 'tool', callId: 'call-1', extra: true },
    ]) {
      expect(() => parseModelRequest({
        model: 'model-a',
        messages: [{ role: 'user', id: 'm1', source, content: [{ type: 'text', text: 'x' }] }],
      })).toThrow(/unknown field|kind is invalid/)
    }
    expect(() => parseModelRequest({
      model: 'model-a',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }], extra: true }],
    })).toThrow(/unknown field/)
    expect(() => parseModelRequest({
      model: 'model-a',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x', extra: true }] }],
    })).toThrow(/unknown field/)
    expect(() => parseModelRequest({
      model: 'model-a',
      messages: [{ role: 'user', content: [{ type: 'file', attachment: { attachmentId: 'a', name: 'x', bytes: 1 } }] }],
    })).toThrow(/file blocks/)
    expect(() => parseModelRequest({
      model: 'model-a',
      messages: [{
        role: 'assistant',
        id: 'm1',
        source: { kind: 'model', provider: 'p', model: 'm', replayState: { secret: true } },
        content: [],
      }],
    })).toThrow(/unknown field/)
    expect(() => parseModelRequest({
      model: 'model-a',
      messages: [{ role: 'user', content: [{ type: 'unknown' }] }],
    })).toThrow(/unknown block type/)
    expect(() => parseModelRequest({
      model: 'model-a',
      messages: [],
      tools: [{ name: 't', description: 'd', parameters: {}, extra: true }],
    })).toThrow(/unknown field/)
  })

  it('refuses a request over the maximum size with a clear error', () => {
    const big = 'x'.repeat(MAX_MODEL_REQUEST_BYTES + 1)
    expect(() => encodeModelRequestMessage({
      model: 'model-a',
      messages: [{ role: 'user', content: [{ type: 'text', text: big }] }],
    })).toThrow(/exceeds/)
  })

  it('reads a line larger than one chunk and enforces the line bound', async () => {
    const line = 'a'.repeat(200_000)
    const bytes = new Uint8Array(Buffer.from(`${line}\nnext\n`, 'utf8'))
    const reader = new WireLineReader(chunksOf(bytes, 64 * 1024), 300_000)
    expect(await reader.nextLine()).toBe(line)
    expect(await reader.nextLine()).toBe('next')
    expect(await reader.nextLine()).toBeUndefined()

    const tooLong = new Uint8Array(Buffer.from(`${'b'.repeat(100)}\n`, 'utf8'))
    const bounded = new WireLineReader(chunksOf(tooLong, 10), 50)
    await expect(bounded.nextLine()).rejects.toThrow(/exceeds/)
  })

  it('tracks a shared buffer budget and releases it', async () => {
    let used = 0
    const budget: WireBufferBudget = {
      add: (bytes) => { used += bytes },
      remove: (bytes) => { used -= bytes },
    }
    const bytes = new Uint8Array(Buffer.from('one\ntwo\n', 'utf8'))
    const reader = new WireLineReader(chunksOf(bytes, 2), 100, undefined, budget)
    expect(await reader.nextLine()).toBe('one')
    expect(await reader.nextLine()).toBe('two')
    expect(await reader.nextLine()).toBeUndefined()
    expect(used).toBe(0)
    const held = new WireLineReader(chunksOf(new Uint8Array(Buffer.from('partial', 'utf8')), 2), 100, undefined, budget)
    await expect(held.nextLine()).resolves.toBe('partial')
    expect(used).toBe(0)
  })

  it('round-trips wire messages and refuses client messages from the owner', () => {
    const list = parseModelWireMessage(new TextDecoder().decode(encodeModelWireMessage({
      type: 'list',
      models: [{ id: 'model-a', name: 'Model A', contextWindow: 1000, images: true }],
    })))
    expect(list.type).toBe('list')
    const request = parseModelRequestMessage(new TextDecoder().decode(encodeModelWireMessage({
      type: 'request',
      request: { model: 'model-a', messages: [] },
    })))
    expect(request.model).toBe('model-a')
    expect(() => parseModelWireMessage(JSON.stringify({ type: 'request', request: { model: 'model-a', messages: [] } }))).toThrow(ModelProtocolError)
    expect(() => parseModelWireMessage(JSON.stringify({ type: 'image', image: { mediaType: 'image/png', data: 'AA' } }))).toThrow(ModelProtocolError)
  })

  it('validates the stream header including the image operation', () => {
    expect(parseModelHeader({ v: 1, requestId: 'req-1', op: 'list' })).toEqual({ v: 1, requestId: 'req-1', op: 'list' })
    expect(parseModelHeader({ v: 1, requestId: 'req-1', op: 'image' })).toEqual({ v: 1, requestId: 'req-1', op: 'image' })
    expect(() => parseModelHeader({ v: 1, requestId: 'req-1', op: 'other' })).toThrow(ModelProtocolError)
    expect(() => parseModelHeader({ v: 1, requestId: 'req-1', op: 'list', extra: true })).toThrow(ModelProtocolError)
  })

  it('round-trips an image upload and enforces the image bound', () => {
    const data = Buffer.from('png-bytes').toString('base64url')
    const encoded = encodeModelImageMessage({ mediaType: 'image/png', name: 'pic.png', data })
    const parsed = parseModelImageMessage(new TextDecoder().decode(encoded))
    expect(parsed).toEqual({ mediaType: 'image/png', name: 'pic.png', data })
    const tooBig = Buffer.alloc(MAX_MODEL_IMAGE_BYTES + 1).toString('base64url')
    expect(() => parseModelImageMessage(JSON.stringify({ type: 'image', image: { mediaType: 'image/png', data: tooBig } }))).toThrow(/exceeds/)
  })

  it('sends fixed public failure text and keeps only safe facts', () => {
    const failure = publicFailure({
      message: 'provider failed at https://api.provider.example/v1 with key sk-test-secret-1234567890\nsecond line',
      code: 'RATE_LIMIT',
      status: 429,
      providerRetryAfterMs: 5000,
      providerRetryAfterSource: 'retry-after',
      requestId: brandString<ProviderRequestId>('req-secret'),
      provider: 'secret-provider',
      model: 'secret-model',
      offloadImages: 2,
      pool: {
        category: 'quota',
        scope: 'provider',
        resetAt: 123456,
        attempts: [{ identity: 'secret-identity', category: 'quota', detail: 'secret detail' }],
      },
    })
    expect(failure.message).toBe(failureTextForCode('RATE_LIMIT'))
    expect(failure.message).not.toContain('api.provider.example')
    expect(failure.message).not.toContain('sk-test-secret')
    expect(failure.code).toBe('RATE_LIMIT')
    expect(failure.status).toBe(429)
    expect(failure.providerRetryAfterMs).toBe(5000)
    expect(failure.offloadImages).toBe(2)
    expect('requestId' in failure).toBe(false)
    expect('provider' in failure).toBe(false)
    expect('model' in failure).toBe(false)
    expect('providerRetryAfterSource' in failure).toBe(false)
    expect(failure.pool).toEqual({ category: 'quota', scope: 'provider', resetAt: 123456, attempts: [] })
  })

  it('parses a failure with newline, long, or empty text without rejecting the code', () => {
    for (const message of ['line1\nline2', 'x'.repeat(5000), '']) {
      const parsed = parseModelWireMessage(JSON.stringify({
        type: 'error',
        failure: { message, code: 'QUOTA', providerRetryAfterMs: 60000 },
      }))
      expect(parsed.type).toBe('error')
      if (parsed.type !== 'error') continue
      expect(parsed.failure.code).toBe('QUOTA')
      expect(parsed.failure.providerRetryAfterMs).toBe(60000)
      expect(parsed.failure.message.length).toBeGreaterThan(0)
    }
  })

  it('strips provider metadata and replay state from terminal chunks', () => {
    const chunk = publicChunk({
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          message: 'failed at https://api.provider.example/v1 with sk-test-secret-1234567890',
          code: 'RATE_LIMIT',
          provider: 'secret-provider',
          model: 'secret-model',
          providerRetryAfterMs: 5000,
          status: 429,
        },
      },
      replayState: { response: { url: 'https://api.provider.example/v1', key: 'sk-test-secret-1234567890' } },
      answeringLink: { provider: 'secret-provider', model: 'secret-model' },
    })
    expect(chunk.type).toBe('finish')
    if (chunk.type !== 'finish') return
    expect('replayState' in chunk).toBe(false)
    expect('answeringLink' in chunk).toBe(false)
    if (chunk.reason.kind !== 'error') return
    expect(chunk.reason.failure.code).toBe('RATE_LIMIT')
    expect(chunk.reason.failure.providerRetryAfterMs).toBe(5000)
    expect(chunk.reason.failure.status).toBe(429)
    expect('provider' in chunk.reason.failure).toBe(false)
    expect('model' in chunk.reason.failure).toBe(false)
    expect(chunk.reason.failure.message).toBe(failureTextForCode('RATE_LIMIT'))
  })
})
