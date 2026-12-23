/**
 * One parser for the provider reset hints the ecosystem actually sends.
 *
 * A reset hint arrives in several shapes whose unit differs:
 *
 * | Source | Field / header | Unit |
 * | --- | --- | --- |
 * | HTTP response header | `Retry-After` | seconds, or an HTTP-date |
 * | HTTP response header | `retry-after-ms` | milliseconds |
 * | HTTP response header | `x-ratelimit-reset-*` | epoch/duration |
 * | HTTP response header | `anthropic-ratelimit-*-reset` | RFC3339/duration |
 * | OpenAI-compatible body | `retry_after_ms` | milliseconds |
 * | Anthropic Messages body | `retry_after` | seconds |
 * | Gemini / Antigravity body | `retryDelay` / `RetryInfo` | duration string |
 * | Quota bodies | `reset_time` / `reset_at` / `resets_in*` | epoch / ms / seconds |
 * | Quota error text | `Resets in 46min`, `resets in 3h 25m` | duration phrase |
 *
 * The unit rule is not a guess: live `meridian` (Claude Max) attempts carried
 * `retry_after` values that fell exactly one unit per second of wall time
 * (17 360 → 17 337 over 34 s), and 17 337 units is the ≈4 h 49 m Claude Max
 * window. Reading `retry_after` as milliseconds would have retried in 17 s.
 *
 * @module @deepseek-ai/dsh-llm/provider-retry
 */

/** Longest provider reset accepted from any source: seven days. */
const PROVIDER_RESET_MAX_MS = 7 * 24 * 60 * 60 * 1_000

/** Raw headers accepted by the parser: a Fetch `Headers` or a plain record. */
export type ProviderRetryHeaders = Headers | Readonly<Record<string, string | readonly string[] | undefined>> | undefined

/** The header/body/message shapes one provider failure may carry its reset hint in. */
export interface ProviderRetryAfterSources {
  /** Raw `Retry-After` header value: numeric seconds or an HTTP-date. */
  readonly retryAfterHeader?: string | null | undefined
  /** Raw response headers carrying rate-limit reset fields. */
  readonly headers?: ProviderRetryHeaders
  /** Decoded response body or in-band error event; `error` may wrap the fields. */
  readonly body?: unknown
  /** Flattened error text that may contain a JSON envelope (`<status>: <json>`). */
  readonly message?: string | undefined
  /** Clock used to resolve an HTTP-date or absolute reset; defaults to `Date.now`. */
  readonly now?: number
}

/** One parsed reset hint: delay until the reset and the field it came from. */
export interface ProviderRetryAfterHint {
  /** Delay in milliseconds (positive, clamped to seven days). */
  readonly delayMs: number
  /** Stable source label: header name, body field, or `message:resets-in`. */
  readonly source: string
}

/** One parsed JSON envelope: the outer object and its optional nested `error`. */
interface Envelope {
  readonly outer: Record<string, unknown>
  readonly inner?: Record<string, unknown>
}

/**
 * Recover a provider reset hint and its source field from every shape the
 * ecosystem uses.
 * @param sources - the headers, body, and/or flattened message one failure carries.
 * @returns the delay and source label, or undefined when no usable hint exists.
 */
export function parseProviderRetryAfterHint(sources: ProviderRetryAfterSources): ProviderRetryAfterHint | undefined {
  const now = sources.now ?? Date.now()
  const header = headerDelayMs(sources.retryAfterHeader, now)
  if (header !== undefined) return header
  const headerFacts = retryHeadersHint(sources.headers, now)
  if (headerFacts !== undefined) return headerFacts
  for (const candidate of [sources.body, sources.message]) {
    const envelope = asEnvelope(candidate)
    if (envelope === undefined) continue
    const delay = envelopeDelayMs(envelope, now)
    if (delay !== undefined) return delay
  }
  if (typeof sources.message === 'string') {
    const relative = resetsInTextMs(sources.message)
    if (relative !== undefined) {
      const delayMs = clampMs(relative)
      if (delayMs !== undefined) return { delayMs, source: 'message:resets-in' }
    }
    const absolute = resetTimeTextMs(sources.message, now)
    if (absolute !== undefined) {
      const delayMs = clampMs(absolute)
      if (delayMs !== undefined) return { delayMs, source: 'message:reset-time' }
    }
  }
  return undefined
}

/**
 * Recover a provider reset delay from every shape the ecosystem uses.
 * @param sources - the headers, body, and/or flattened message one failure carries.
 * @returns the reset delay in milliseconds, or undefined when no usable hint exists.
 */
export function parseProviderRetryAfterMs(sources: ProviderRetryAfterSources): number | undefined {
  return parseProviderRetryAfterHint(sources)?.delayMs
}

/** Parse the transport `Retry-After` header: numeric seconds, or an HTTP-date. */
function headerDelayMs(raw: string | null | undefined, now: number): ProviderRetryAfterHint | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  if (value.length === 0) return undefined
  if (/^\d+(?:\.\d+)?$/u.test(value)) {
    const delay = scaleMs(Number(value), 1_000)
    return delay === undefined ? undefined : { delayMs: delay, source: 'retry-after' }
  }
  const date = Date.parse(value)
  if (Number.isNaN(date)) return undefined
  const delay = clampMs(date - now)
  return delay === undefined ? undefined : { delayMs: delay, source: 'retry-after' }
}

/** Read one header from either a Fetch Headers instance or a plain record. */
function headerOf(headers: ProviderRetryHeaders, name: string): string | undefined {
  if (headers === undefined) return undefined
  if (typeof (headers as Headers).get === 'function') {
    const value = (headers as Headers).get(name)
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
  }
  const record = headers as Record<string, string | readonly string[] | undefined>
  const wanted = name.toLowerCase()
  for (const [key, raw] of Object.entries(record)) {
    if (key.toLowerCase() !== wanted) continue
    const value = Array.isArray(raw) ? raw[0] : raw
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/** Parse reset headers shared by OpenAI-compatible, Anthropic, OpenRouter and gateway routes. */
function retryHeadersHint(headers: ProviderRetryHeaders, now: number): ProviderRetryAfterHint | undefined {
  if (headers === undefined) return undefined
  const msHeader = headerOf(headers, 'retry-after-ms')
  if (msHeader !== undefined) {
    const delay = parseResetValue(msHeader, 'ms', now)
    if (delay !== undefined) return { delayMs: delay, source: 'retry-after-ms' }
  }
  const fields: readonly string[] = [
    'x-ratelimit-reset-requests',
    'x-ratelimit-reset-tokens',
    'x-ratelimit-reset',
    'anthropic-ratelimit-requests-reset',
    'anthropic-ratelimit-tokens-reset',
    'anthropic-ratelimit-unified-reset',
  ]
  for (const field of fields) {
    const raw = headerOf(headers, field)
    if (raw === undefined) continue
    const delay = parseResetValue(raw, 'auto', now)
    if (delay !== undefined) return { delayMs: delay, source: field }
  }
  return undefined
}

/**
 * Parse one reset value: a duration string (`46min`, `6m0s`, `30s`, `250ms`),
 * an epoch timestamp (seconds or milliseconds), or an RFC3339/HTTP date.
 * @param raw - the field value.
 * @param mode - explicit `ms`/`s`, or `auto` for epoch/duration/date forms.
 * @param now - clock for absolute timestamps.
 * @returns the positive delay in milliseconds, clamped to seven days.
 */
export function parseResetValue(raw: string | number, mode: 'ms' | 's' | 'auto', now = Date.now()): number | undefined {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return undefined
    if (mode === 'ms') return clampMs(raw)
    if (mode === 's') return scaleMs(raw, 1_000)
    // Auto numeric: large values are epoch (seconds or milliseconds).
    if (raw >= 1e14) return clampMs(raw - now)
    if (raw >= 1e11) return clampMs(raw - now)
    if (raw >= 1e9) return clampMs(raw * 1_000 - now)
    return scaleMs(raw, 1_000)
  }
  const value = raw.trim()
  if (value.length === 0) return undefined
  if (mode === 'ms' || mode === 's') {
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return numeric > 0 ? (mode === 'ms' ? clampMs(numeric) : scaleMs(numeric, 1_000)) : undefined
  }
  // Pure numeric auto: epoch seconds/milliseconds or a relative value.
  if (/^\d+(?:\.\d+)?$/u.test(value)) {
    const numeric = Number(value)
    if (!Number.isFinite(numeric) || numeric <= 0) return undefined
    if (numeric >= 1e11) return clampMs(numeric - now)
    if (numeric >= 1e9) return clampMs(numeric * 1_000 - now)
    return clampMs(numeric * 1_000)
  }
  // Composite duration strings: 1h2m3s, 6m0s, 46min, 30 seconds, 250ms.
  const duration = durationTextMs(value)
  if (duration !== undefined) return clampMs(duration)
  // Absolute date (RFC3339, ISO, HTTP-date).
  const parsed = Date.parse(value)
  if (!Number.isNaN(parsed)) return clampMs(parsed - now)
  return undefined
}

/** Parse a duration phrase with full and short unit names into milliseconds. */
export function durationTextMs(text: string): number | undefined {
  const UNIT: Record<string, number> = {
    days: 86_400_000, day: 86_400_000, d: 86_400_000,
    hours: 3_600_000, hour: 3_600_000, hr: 3_600_000, hrs: 3_600_000, h: 3_600_000,
    minutes: 60_000, minute: 60_000, mins: 60_000, min: 60_000, m: 60_000,
    weeks: 604_800_000, week: 604_800_000, w: 604_800_000,
    months: 2_592_000_000, month: 2_592_000_000,
    milliseconds: 1, millisecond: 1, ms: 1,
    seconds: 1_000, second: 1_000, secs: 1_000, sec: 1_000, s: 1_000,
  }
  // oxlint-disable-next-line @stylistic/max-len -- the duration unit alternation must stay one auditable literal.
  const re = /(\d+(?:\.\d+)?)\s*(milliseconds|millisecond|ms|months|month|weeks|week|days|day|hours|hour|hrs|hr|minutes|minute|mins|min|seconds|second|secs|sec|d|h|m|w|s)(?![a-z])/gi
  let total = 0
  let count = 0
  let pos = 0
  const trimmed = text.trim()
  while (pos < trimmed.length) {
    re.lastIndex = pos
    const match = re.exec(trimmed)
    if (match === null) break
    const gap = trimmed.slice(pos, match.index)
    if (gap.length > 0 && !/^\s*$/u.test(gap)) break
    const unit = UNIT[(match[2] ?? '').toLowerCase()]
    const amount = Number.parseFloat(match[1] ?? '0')
    if (unit !== undefined && Number.isFinite(amount) && amount > 0) {
      total += amount * unit
      count += 1
    }
    pos = match.index + match[0].length
  }
  return count > 0 && total > 0 ? total : undefined
}

/** Parse the first duration phrase directly after `resets in` / `reset in`. */
export function resetsInTextMs(message: string): number | undefined {
  const anchor = /resets?\s+in\s+/i.exec(message)
  if (anchor === null) return undefined
  const tail = message.slice(anchor.index + anchor[0].length)
  // oxlint-disable-next-line @stylistic/max-len -- the duration unit alternation must stay one auditable literal.
  const first = /^(\d+(?:\.\d+)?\s*(?:milliseconds|millisecond|ms|months|month|weeks|week|days|day|hours|hour|hrs|hr|minutes|minute|mins|min|seconds|second|secs|sec|d|h|m|w|s)\b(?:\s+\d+(?:\.\d+)?\s*(?:days|day|hours|hour|hrs|hr|minutes|minute|mins|min|seconds|second|secs|sec|d|h|m|s)\b)*)/i.exec(tail.trimStart())
  if (first === null) return undefined
  return durationTextMs(first[1] ?? '')
}

/** Text immediately introducing a reset instant (`resets at`, `until`, `reset time:`). */
// oxlint-disable-next-line @stylistic/max-len -- one readable reset anchor literal.
const RESET_TIME_ANCHOR = /(?:(?<!cooldown\s)until|resets?|reset(?:ting)?(?:\s+time)?|available(?:\s+again)?|try\s+again)\s*(?:at|on|is|:)?\s*/i

/** Month names used by RFC 2822 / HTTP-date reset instants. */
// oxlint-disable-next-line @stylistic/max-len -- one readable RFC 2822 date literal.
const RFC_DATE = /(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\s*,?\s*\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{4}[^\n]{0,20}/i

/** ISO-8601 date-time with an explicit UTC marker or numeric offset. */
const ISO_DATE = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?\s*(?:Z|[+-]\d{2}:?\d{2}|(?:UTC|GMT))?/i

/** A bare clock time with an explicit UTC/GMT marker (`14:00`, `14:00:30`, `2:00 PM`). */
const UTC_CLOCK = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(?:(am|pm)\s*)?(?:\(\s*)?(?:UTC|GMT)(?:\s*\))?/i

/**
 * Recover a reset delay from an absolute time phrase in provider error text.
 * The exact wording is not standardized: providers write ISO-8601 (`2026-10-31T14:00:00Z`),
 * RFC 2822 / HTTP-date (`Sat, 31 Oct 2026 14:00:00 GMT`), and human UTC clocks
 * (`resets at 14:00 UTC`, `until 14:00:30 UTC`). Only times introduced by a
 * reset/until/availability phrase count, so unrelated dates in an error are
 * never mistaken for a reset. A bare clock time already past rolls to the next
 * UTC day, matching the next daily occurrence.
 * @param message - flattened provider error text.
 * @param now - clock in epoch milliseconds; defaults to `Date.now`.
 * @returns positive delay in milliseconds until the reset, or undefined when no reset time is stated.
 */
export function resetTimeTextMs(message: string, now = Date.now()): number | undefined {
  const anchor = RESET_TIME_ANCHOR.exec(message)
  if (anchor === null) return undefined
  const tail = message.slice(anchor.index + anchor[0].length).trimStart()
  const rfc = RFC_DATE.exec(tail)
  if (rfc !== null) {
    const parsed = Date.parse(rfc[0].trim())
    if (!Number.isNaN(parsed)) return positiveDelay(parsed - now)
  }
  const iso = ISO_DATE.exec(tail)
  if (iso !== null) {
    let isoText = iso[0].trim()
    if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(isoText)) {
      // Explicit UTC/GMT suffix or a zone-less date-time stated as a reset is UTC.
      isoText = isoText.replace(/\s+(?:UTC|GMT)$/i, '') + 'Z'
    }
    const parsed = Date.parse(isoText.replace(/\s+UTC$/i, 'Z'))
    if (!Number.isNaN(parsed)) return positiveDelay(parsed - now)
  }
  const clock = UTC_CLOCK.exec(tail)
  if (clock !== null) {
    const hourRaw = Number.parseInt(clock[1] ?? '', 10)
    const minute = Number.parseInt(clock[2] ?? '', 10)
    const second = clock[3] === undefined ? 0 : Number.parseInt(clock[3], 10)
    const meridiem = clock[4]?.toLowerCase()
    let hour = hourRaw
    if (meridiem !== undefined) {
      if (hour < 1 || hour > 12) return undefined
      hour = meridiem === 'pm' ? (hour % 12) + 12 : hour % 12
    }
    if (!Number.isFinite(hour) || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return undefined
    const base = new Date(now)
    const target = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), hour, minute, second)
    let delay = target - now
    if (delay <= 0) delay += 86_400_000
    return positiveDelay(delay)
  }
  return undefined
}

/** Keep only a positive delay. */
function positiveDelay(delayMs: number): number | undefined {
  return Number.isFinite(delayMs) && delayMs > 0 ? delayMs : undefined
}

/** Read one envelope's reset fields in precedence order. */
function envelopeDelayMs(envelope: Envelope, now: number): ProviderRetryAfterHint | undefined {
  const records = [envelope.inner, envelope.outer]
  for (const [field, mode, numericOnly] of [
    ['retry_after_ms', 'ms', true],
    ['retry_after', 's', true],
    ['retryDelay', 'auto', false],
    ['reset_after_ms', 'ms', true],
    ['reset_after', 's', true],
    ['resets_in_ms', 'ms', true],
    ['resets_in_seconds', 's', true],
    ['resets_in', 'auto', false],
    ['reset_time', 'auto', false],
    ['reset_at', 'auto', false],
    ['resetTime', 'auto', false],
    ['quota_reset', 'auto', false],
  ] as const) {
    for (const record of records) {
      const value = record?.[field]
      if (typeof value !== 'number' && (numericOnly || typeof value !== 'string')) continue
      const delay = parseResetValue(value, mode, now)
      if (delay !== undefined) return { delayMs: delay, source: `body:${field}` }
    }
  }
  // Gemini / Antigravity: error.details[] carries google.rpc.RetryInfo.retryDelay.
  for (const record of records) {
    const details = record?.['details']
    if (!Array.isArray(details)) continue
    for (const detail of details) {
      if (typeof detail !== 'object' || detail === null) continue
      const value = (detail as Record<string, unknown>)['retryDelay']
      if (typeof value !== 'string') continue
      const delay = parseResetValue(value, 'auto', now)
      if (delay !== undefined) return { delayMs: delay, source: 'body:details.retryDelay' }
    }
  }
  return undefined
}

/** Accept a JSON object or a string carrying one; a string is parsed from its first `{`. */
function asEnvelope(value: unknown): Envelope | undefined {
  if (typeof value === 'string') return jsonEnvelope(value)
  if (typeof value !== 'object' || value === null) return undefined
  const outer = value as Record<string, unknown>
  return {
    outer,
    ...typeof outer.error === 'object' && outer.error !== null
      ? { inner: outer.error as Record<string, unknown> }
      : {},
  }
}

/** Extract the outermost JSON object from flattened error text. */
function jsonEnvelope(text: string): Envelope | undefined {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch (_nonJsonErrorText) {
    return undefined
  }
  return asEnvelope(parsed)
}

/** Scale one finite positive value, rejecting everything else, and clamp to seven days. */
function scaleMs(value: unknown, scale: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  const milliseconds = value * scale
  return Number.isFinite(milliseconds) ? clampMs(milliseconds) : undefined
}

/** Clamp one already-positive delay to the accepted window. */
function clampMs(milliseconds: number): number | undefined {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return undefined
  return Math.min(milliseconds, PROVIDER_RESET_MAX_MS)
}

/** A deterministic provider reset recovered from a thrown error or failure object. */
export interface DeterministicResetHint {
  /** Delay until the provider resets, in milliseconds. */
  readonly delayMs: number
  /** Header or body field that supplied the reset time. */
  readonly source: string
}

/**
 * Recover a deterministic provider reset time from a thrown error, a failure
 * record, or a cause chain. Background seats use this to skip silently when
 * their auxiliary call hits a known quota window.
 * @param value - thrown error or a failure-shaped object.
 * @returns the reset hint, or undefined when none is carried.
 */
export function deterministicResetHintOf(value: unknown): DeterministicResetHint | undefined {
  const seen = new Set<unknown>()
  let current: unknown = value
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (typeof current !== 'object' || seen.has(current)) break
    seen.add(current)
    const record = current as {
      readonly providerRetryAfterMs?: unknown
      readonly providerRetryAfterSource?: unknown
      readonly failure?: unknown
      readonly cause?: unknown
    }
    const delayMs = record.providerRetryAfterMs
    if (typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs > 0) {
      return {
        delayMs,
        source: typeof record.providerRetryAfterSource === 'string' && record.providerRetryAfterSource.length > 0
          ? record.providerRetryAfterSource
          : 'provider-reset',
      }
    }
    current = record.failure ?? record.cause
  }
  return undefined
}
