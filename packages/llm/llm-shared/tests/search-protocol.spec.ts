import { describe, expect, it } from 'vitest'
import {
  encodeModelSearchMessage,
  encodeModelWireMessage,
  failureTextForCode,
  MAX_SEARCH_CONTENT_LENGTH,
  MAX_SEARCH_MESSAGE_BYTES,
  MAX_SEARCH_QUERY_LENGTH,
  MAX_SEARCH_SOURCES,
  MAX_SEARCH_TITLE_LENGTH,
  ModelProtocolError,
  parseLeaseClientMessage,
  parseLeaseServerMessage,
  parseModelHeader,
  parseModelSearchMessage,
  parseModelWireMessage,
} from '../src/protocol.ts'

const RUN_ID = 'run-1'

function searchLine(search: Record<string, unknown>): string {
  return JSON.stringify({ type: 'search', search })
}

describe('search protocol', () => {
  it('accepts the search op and rejects unknown ops', () => {
    expect(parseModelHeader({ v: 1, requestId: 'r1', op: 'search' })).toEqual({ v: 1, requestId: 'r1', op: 'search' })
    expect(() => parseModelHeader({ v: 1, requestId: 'r1', op: 'other' })).toThrow(ModelProtocolError)
  })

  it('accepts a valid search request and refuses unknown fields including llmProvider', () => {
    expect(parseModelSearchMessage(searchLine({ query: 'hello', maxResults: 5, runId: RUN_ID }))).toEqual({
      query: 'hello',
      maxResults: 5,
      runId: RUN_ID,
    })
    for (const extra of [
      { llmProvider: 'deepseek-official' },
      { provider: 'other' },
      { apiKey: 'sk-secret' },
      { baseURL: 'https://api.example.com' },
    ]) {
      expect(() => parseModelSearchMessage(searchLine({ query: 'hello', runId: RUN_ID, ...extra }))).toThrow(ModelProtocolError)
    }
  })

  it('bounds query length, maxResults, runId, and total size', () => {
    expect(() => parseModelSearchMessage(searchLine({ query: 'x'.repeat(MAX_SEARCH_QUERY_LENGTH + 1), runId: RUN_ID }))).toThrow(ModelProtocolError)
    expect(() => parseModelSearchMessage(searchLine({ query: 'hello', maxResults: 0, runId: RUN_ID }))).toThrow(ModelProtocolError)
    expect(() => parseModelSearchMessage(searchLine({ query: 'hello', maxResults: 51, runId: RUN_ID }))).toThrow(ModelProtocolError)
    expect(() => parseModelSearchMessage(searchLine({ query: 'hello', runId: 'bad run' }))).toThrow(ModelProtocolError)
    expect(() => parseModelSearchMessage(searchLine({ query: 'hello' }))).toThrow(ModelProtocolError)
    const huge = searchLine({ query: 'x'.repeat(MAX_SEARCH_MESSAGE_BYTES), runId: RUN_ID })
    expect(() => parseModelSearchMessage(huge)).toThrow(ModelProtocolError)
    expect(() => encodeModelSearchMessage({ query: 'x'.repeat(MAX_SEARCH_MESSAGE_BYTES), runId: RUN_ID })).toThrow(ModelProtocolError)
  })

  it('validates search results strictly in both directions', () => {
    const valid = {
      type: 'search-result',
      result: {
        content: 'answer',
        sources: [{ url: 'https://example.com/a', title: 'A', snippet: 's', summary: 'm', publishedAt: '2026-01-01' }],
        truncated: false,
      },
    }
    expect(parseModelWireMessage(JSON.stringify(valid))).toEqual(valid)
    expect(() => parseModelWireMessage(JSON.stringify({ type: 'search', search: { query: 'q', runId: RUN_ID } }))).toThrow(ModelProtocolError)
    for (const url of ['javascript:alert(1)', 'ftp://example.com/a', 'file:///etc/passwd', 'not a url']) {
      expect(() => parseModelWireMessage(JSON.stringify({
        type: 'search-result',
        result: { sources: [{ url }], truncated: false },
      }))).toThrow(ModelProtocolError)
    }
    expect(() => parseModelWireMessage(JSON.stringify({
      type: 'search-result',
      result: { sources: Array.from({ length: MAX_SEARCH_SOURCES + 1 }, (_, i) => ({ url: `https://example.com/${String(i)}` })), truncated: false },
    }))).toThrow(ModelProtocolError)
    expect(() => parseModelWireMessage(JSON.stringify({
      type: 'search-result',
      result: { sources: [{ url: 'https://example.com/a', title: 'x'.repeat(MAX_SEARCH_TITLE_LENGTH + 1) }], truncated: false },
    }))).toThrow(ModelProtocolError)
    expect(() => parseModelWireMessage(JSON.stringify({
      type: 'search-result',
      result: { content: 'x'.repeat(MAX_SEARCH_CONTENT_LENGTH + 1), sources: [], truncated: false },
    }))).toThrow(ModelProtocolError)
    expect(() => parseModelWireMessage(JSON.stringify({
      type: 'search-result',
      result: { sources: [], truncated: false, extra: true },
    }))).toThrow(ModelProtocolError)
    expect(() => encodeModelWireMessage({
      type: 'search-result',
      result: { content: 'x'.repeat(MAX_SEARCH_MESSAGE_BYTES), sources: [], truncated: false },
    })).toThrow(ModelProtocolError)
  })

  it('accepts the optional search field in lease state and grant, and omits it for older peers', () => {
    const state = {
      configured: true,
      locked: false,
      triesLeft: 5,
      active: true,
      models: [],
    }
    expect(parseLeaseServerMessage(JSON.stringify({ type: 'lease-state', state }))).toEqual({ type: 'lease-state', state })
    expect(parseLeaseServerMessage(JSON.stringify({ type: 'lease-state', state: { ...state, search: true } }))).toEqual({
      type: 'lease-state',
      state: { ...state, search: true },
    })
    expect(() => parseLeaseServerMessage(JSON.stringify({ type: 'lease-state', state: { ...state, search: 'yes' } }))).toThrow(ModelProtocolError)
    const granted = { type: 'lease-granted', leaseId: 'l1', resumeKey: 'key', runId: RUN_ID, models: [] }
    expect(parseLeaseServerMessage(JSON.stringify(granted))).toEqual(granted)
    expect(parseLeaseServerMessage(JSON.stringify({ ...granted, search: false }))).toEqual({ ...granted, search: false })
    expect(() => parseLeaseServerMessage(JSON.stringify({ ...granted, search: 1 }))).toThrow(ModelProtocolError)
  })

  it('parses the lease capabilities message and exposes safe search failure texts', () => {
    expect(parseLeaseClientMessage(JSON.stringify({ type: 'lease-capabilities', search: true }))).toEqual({ type: 'lease-capabilities', search: true })
    expect(() => parseLeaseClientMessage(JSON.stringify({ type: 'lease-capabilities', search: 'yes' }))).toThrow(ModelProtocolError)
    expect(failureTextForCode('SEARCH_FAILED')).toBe('web search failed')
    expect(failureTextForCode('SEARCH_UNAVAILABLE')).toBe('web search is not available')
  })
})
