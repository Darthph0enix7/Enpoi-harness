import { describe, expect, it } from 'vitest'
import { deterministicResetHintOf, parseProviderRetryAfterHint, parseProviderRetryAfterMs } from '../src/provider-retry.ts'

const NOW = Date.parse('2026-10-31T12:00:00Z')
const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1_000

describe('parseProviderRetryAfterMs', () => {
  it.each([
    // Header: numeric seconds.
    ['header seconds', { retryAfterHeader: '120' }, 120_000],
    ['header decimal seconds', { retryAfterHeader: '1.5' }, 1_500],
    ['header whitespace', { retryAfterHeader: ' 7 ' }, 7_000],
    // Header: HTTP-date relative to the injected clock.
    ['header HTTP-date', { retryAfterHeader: new Date(NOW + 3_000).toUTCString(), now: NOW }, 3_000],
    // Body: retry_after_ms is milliseconds, nested or top level.
    ['nested retry_after_ms', { body: { error: { retry_after_ms: 2_500 } } }, 2_500],
    ['top-level retry_after_ms', { body: { retry_after_ms: 120_000 } }, 120_000],
    // Body: Anthropic retry_after is seconds, nested or top level.
    ['nested retry_after seconds', { body: { error: { retry_after: 60 } } }, 60_000],
    ['top-level retry_after seconds', { body: { retry_after: 17_337 } }, 17_337_000],
    // A flattened message carrying a JSON envelope is parsed like the body.
    ['flattened nested seconds', { message: '429: {"type":"error","error":{"retry_after":90}}', now: NOW }, 90_000],
    ['flattened top-level ms', { message: '{"message":"slow","retry_after_ms":120000}' }, 120_000],
    ['raw JSON string body', { body: '{"error":{"retry_after_ms":2500}}' }, 2_500],
  ] as const)('%s', (_name, sources, expected) => {
    expect(parseProviderRetryAfterMs(sources)).toBe(expected)
  })

  it('prefers the header, then the body, then the flattened message', () => {
    expect(parseProviderRetryAfterMs({
      retryAfterHeader: '2',
      body: { retry_after_ms: 5_000 },
      message: '{"retry_after":9}',
    })).toBe(2_000)
    expect(parseProviderRetryAfterMs({
      body: { retry_after_ms: 5_000 },
      message: '{"retry_after":9}',
    })).toBe(5_000)
  })

  it('prefers retry_after_ms over retry_after at any nesting level', () => {
    expect(parseProviderRetryAfterMs({
      body: { error: { retry_after: 60 }, retry_after_ms: 2_500 },
    })).toBe(2_500)
    expect(parseProviderRetryAfterMs({
      body: { error: { retry_after_ms: 2_500, retry_after: 60 } },
    })).toBe(2_500)
  })

  it('reads the nested error record before its top-level sibling', () => {
    expect(parseProviderRetryAfterMs({
      body: { error: { retry_after: 30 }, retry_after: 90 },
    })).toBe(30_000)
  })

  it('clamps every source to seven days', () => {
    expect(parseProviderRetryAfterMs({ retryAfterHeader: '999999999' })).toBe(SEVEN_DAYS)
    expect(parseProviderRetryAfterMs({ body: { retry_after_ms: 999_999_999_999 } })).toBe(SEVEN_DAYS)
    expect(parseProviderRetryAfterMs({ body: { retry_after: 999_999_999 } })).toBe(SEVEN_DAYS)
    expect(parseProviderRetryAfterMs({
      retryAfterHeader: new Date(NOW + 30 * 24 * 60 * 60 * 1_000).toUTCString(),
      now: NOW,
    })).toBe(SEVEN_DAYS)
  })

  it.each([
    ['missing header', { retryAfterHeader: null }],
    ['empty header', { retryAfterHeader: ' ' }],
    ['invalid header', { retryAfterHeader: 'soon' }],
    ['zero header', { retryAfterHeader: '0' }],
    ['negative header', { retryAfterHeader: '-5' }],
    ['past HTTP-date', { retryAfterHeader: new Date(NOW - 1_000).toUTCString(), now: NOW }],
    ['zero body', { body: { retry_after_ms: 0, retry_after: 0 } }],
    ['negative body', { body: { retry_after: -5 } }],
    ['non-finite body', { body: { retry_after: 1e999 } }],
    ['non-number body', { body: { retry_after_ms: '2500' } }],
    ['no envelope in text', { message: 'HTTP 429: too many requests' }],
    ['non-JSON envelope', { message: '{not json}' }],
    ['nothing at all', {}],
  ] as const)('ignores %s', (_name, sources) => {
    expect(parseProviderRetryAfterMs(sources)).toBeUndefined()
  })

  it('accepts an Array or primitive body only through its flattened message', () => {
    expect(parseProviderRetryAfterMs({ body: [1, 2] })).toBeUndefined()
    expect(parseProviderRetryAfterMs({ body: 'not json' })).toBeUndefined()
    expect(parseProviderRetryAfterMs({ body: undefined, message: '{"retry_after_ms":7}' })).toBe(7)
  })
})

describe('provider reset shapes', () => {
  it.each([
    ['openai retry-after seconds', { retryAfterHeader: '45' }, 45_000, 'retry-after'],
    ['retry-after HTTP date', { retryAfterHeader: new Date(NOW + 90_000).toUTCString(), now: NOW }, 90_000, 'retry-after'],
    ['openai retry-after-ms header', { headers: { 'retry-after-ms': '2500' } }, 2_500, 'retry-after-ms'],
    ['openai x-ratelimit-reset-requests duration', { headers: { 'x-ratelimit-reset-requests': '6m0s' } }, 360_000, 'x-ratelimit-reset-requests'],
    ['openai x-ratelimit-reset-tokens duration', { headers: { 'x-ratelimit-reset-tokens': '1m30s' } }, 90_000, 'x-ratelimit-reset-tokens'],
    ['openrouter x-ratelimit-reset epoch seconds', { headers: { 'x-ratelimit-reset': String(Math.floor(NOW / 1000) + 120) }, now: NOW }, 120_000, 'x-ratelimit-reset'],
    ['anthropic requests reset RFC3339', { headers: { 'anthropic-ratelimit-requests-reset': new Date(NOW + 300_000).toISOString() }, now: NOW }, 300_000, 'anthropic-ratelimit-requests-reset'],
    ['anthropic tokens reset duration', { headers: { 'anthropic-ratelimit-tokens-reset': '2m' } }, 120_000, 'anthropic-ratelimit-tokens-reset'],
    ['anthropic unified reset epoch', { headers: { 'anthropic-ratelimit-unified-reset': String(Math.floor(NOW / 1000) + 60) }, now: NOW }, 60_000, 'anthropic-ratelimit-unified-reset'],
    ['gemini retryDelay in details', { body: { error: { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '42s' }] } } }, 42_000, 'body:details.retryDelay'],
    ['antigravity error.retryDelay', { body: { error: { retryDelay: '1.5s' } } }, 1_500, 'body:retryDelay'],
    ['provider reset_time epoch ms', { body: { error: { reset_time: NOW + 120_000 } }, now: NOW }, 120_000, 'body:reset_time'],
    ['provider reset_at ISO', { body: { reset_at: new Date(NOW + 180_000).toISOString() }, now: NOW }, 180_000, 'body:reset_at'],
    ['quota resets_in_seconds', { body: { error: { resets_in_seconds: 30 } } }, 30_000, 'body:resets_in_seconds'],
    ['message Resets in 46min', { message: 'insufficient_quota: Resets in 46min' }, 46 * 60_000, 'message:resets-in'],
    ['message Resets in 3h 25m', { message: 'rate limited. Resets in 3h 25m' }, (3 * 60 + 25) * 60_000, 'message:resets-in'],
    ['cliproxyapi quota field', { body: { quota_reset: NOW + 600_000 }, now: NOW }, 600_000, 'body:quota_reset'],
  ] as const)('%s', (_name, sources, delayMs, source) => {
    expect(parseProviderRetryAfterHint(sources)).toEqual({ delayMs, source })
    expect(parseProviderRetryAfterMs(sources)).toBe(delayMs)
  })

  it('recovers deterministic reset hints from thrown errors and causes', () => {
    expect(deterministicResetHintOf(Object.assign(new Error('x'), {
      providerRetryAfterMs: 5000,
      providerRetryAfterSource: 'retry-after',
    }))).toEqual({ delayMs: 5000, source: 'retry-after' })
    expect(deterministicResetHintOf({ cause: { failure: { providerRetryAfterMs: 7000, providerRetryAfterSource: 'body:retry_after' } } }))
      .toEqual({ delayMs: 7000, source: 'body:retry_after' })
    expect(deterministicResetHintOf(new Error('plain'))).toBeUndefined()
  })
})

describe('absolute reset times in provider error text', () => {
  it.each([
    // ISO-8601 with Z and explicit offset, as documented by Vercel Token Pass UTC reset wording.
    ['ISO-8601 Z', 'limit is used up. Resets at 2026-10-31T14:00:00Z.', 2 * 60 * 60_000],
    ['ISO-8601 offset', 'limit is used up. Resets at 2026-10-31T16:00:00+02:00.', 2 * 60 * 60_000],
    ['ISO-8601 milliseconds', 'Resets at 2026-10-31T14:00:00.000Z', 2 * 60 * 60_000],
    ['RFC 2822 GMT', 'Resets at Sat, 31 Oct 2026 14:00:00 GMT', 2 * 60 * 60_000],
    ['RFC 2822 UTC', 'Resets at Sat, 31 Oct 2026 14:00:00 UTC', 2 * 60 * 60_000],
    ['HTTP date', 'Resets at Sat, 31 Oct 2026 14:00:00 GMT', 2 * 60 * 60_000],
    ['at HH:MM UTC', 'Your Vercel Token Pass 5-hour limit is used up. Your limit resets at 14:00 UTC.', 2 * 60 * 60_000],
    ['until HH:MM UTC', 'used up until 14:00 UTC', 2 * 60 * 60_000],
    ['at HH:MM:SS UTC', 'Your limit resets at 14:00:30 UTC.', 2 * 60 * 60_000 + 30_000],
    ['HH:MM UTC with parenthesized zone', 'Resets at 14:00 (UTC).', 2 * 60 * 60_000],
    ['same-day time is in the future', 'Resets at 14:00 UTC', 2 * 60 * 60_000],
    ['earlier UTC time rolls to the next day', 'Resets at 10:00 UTC', 22 * 60 * 60_000],
  ] as const)('%s', (_name, message, expected) => {
    expect(parseProviderRetryAfterHint({
      message,
      now: NOW,
      retryAfterHeader: undefined,
      headers: undefined,
    })).toEqual({ delayMs: expected, source: 'message:reset-time' })
    expect(parseProviderRetryAfterMs({ message, now: NOW })).toBe(expected)
  })

  it('prefers a Retry-After header over the UTC reset time in the same message', () => {
    expect(parseProviderRetryAfterHint({
      retryAfterHeader: '120',
      message: 'Your Vercel Token Pass 5-hour limit is used up. Resets at 2026-10-31T14:00:00Z.',
      now: NOW,
    })).toEqual({ delayMs: 120_000, source: 'retry-after' })
  })

  it('never mistakes unrelated prose or times without a UTC marker for a reset', () => {
    for (const message of [
      'rate limit exceeded; retry after 5 minutes',
      'quota exhausted at 14:00 without a zone',
      'model released 2026-10-31T14:00:00Z',
      'error at 14:00 PST',
      'context window 14:00 UTC',
      // The harness's own pool-exhaustion diagnostic says `cooldown until <ISO>`;
      // it is a local cooldown, not a provider reset instant.
      'llm-pi-ai: provider "p" exhausted its credential pool after 1 attempt(s): 429 Too many requests'
        + ' (soonest cooldown 30s, prio-1 k1 cooldown until 2026-10-31T12:00:30.000Z; k1 cooldown until 2026-10-31T12:00:30.000Z)',
    ]) {
      expect(parseProviderRetryAfterMs({ message, now: NOW })).toBeUndefined()
    }
  })
})
