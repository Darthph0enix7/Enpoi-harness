import { describe, expect, it } from 'vitest'
import {
  encodeModelRequestMessage,
  encodeModelWireMessage,
  MAX_MODEL_REQUEST_BYTES,
  ModelProtocolError,
  parseModelHeader,
  parseModelRequest,
  parseModelRequestMessage,
  parseModelWireMessage,
  sanitizeChunk,
  sanitizeFailure,
  sanitizeSharedText,
  WireLineReader,
} from '../src/protocol.ts'

async function* chunksOf(bytes: Uint8Array, size: number): AsyncIterable<Uint8Array> {
  for (let offset = 0; offset < bytes.byteLength; offset += size) {
    yield bytes.subarray(offset, Math.min(bytes.byteLength, offset + size))
  }
}

describe('model protocol', () => {
  it('accepts only the allowed request fields', () => {
    const request = parseModelRequest({
      model: 'model-a',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      tools: [{ name: 'tool', description: 'desc', parameters: { type: 'object' } }],
      reasoningEffort: 'high',
      temperature: 0.2,
      maxTokens: 100,
      stop: ['END'],
    })
    expect(request.model).toBe('model-a')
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
      { system: 'prompt' },
    ]) {
      expect(() => parseModelRequest({
        model: 'model-a',
        messages: [],
        ...extra,
      })).toThrow(ModelProtocolError)
    }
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

  it('round-trips wire messages and refuses a request message from the owner', () => {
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
  })

  it('validates the stream header', () => {
    expect(parseModelHeader({ v: 1, requestId: 'req-1', op: 'list' })).toEqual({ v: 1, requestId: 'req-1', op: 'list' })
    expect(() => parseModelHeader({ v: 1, requestId: 'req-1', op: 'other' })).toThrow(ModelProtocolError)
    expect(() => parseModelHeader({ v: 1, requestId: 'req-1', op: 'list', extra: true })).toThrow(ModelProtocolError)
  })

  it('cleans keys, URLs, hosts, and paths from text', () => {
    const cleaned = sanitizeSharedText(
      'failed at https://api.provider.example/v1 with key sk-test-secret-1234567890 and host api.provider.example and /home/adam/.dsh/key',
    )
    expect(cleaned).not.toContain('api.provider.example')
    expect(cleaned).not.toContain('sk-test-secret')
    expect(cleaned).not.toContain('/home/adam')
    expect(cleaned).toContain('[url]')
    expect(cleaned).toContain('[key]')
    expect(cleaned).toContain('[host]')
  })

  it('strips provider metadata and replay state from terminal chunks', () => {
    const chunk = sanitizeChunk({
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
    expect(chunk.reason.failure.message).not.toContain('api.provider.example')
    expect(chunk.reason.failure.message).not.toContain('sk-test-secret')
  })

  it('keeps only safe failure fields', () => {
    const failure = sanitizeFailure({
      message: 'bad key sk-test-secret-1234567890 at https://api.provider.example/v1',
      code: 'AUTH',
      provider: 'secret-provider',
      model: 'secret-model',
      pool: { category: 'auth', scope: 'key', attempts: [{ identity: 'secret-identity', category: 'auth', detail: 'secret' }] },
    })
    expect(failure.code).toBe('AUTH')
    expect('provider' in failure).toBe(false)
    expect('model' in failure).toBe(false)
    expect('pool' in failure).toBe(false)
    expect(failure.message).not.toContain('sk-test-secret')
    expect(failure.message).not.toContain('api.provider.example')
  })
})
