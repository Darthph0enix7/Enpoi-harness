/**
 * One validation boundary for Host event data.
 *
 * The Remote journal carries `SessionWireEvent.data` as JSON. Presentation
 * narrows it here once into owned records, then reads only those records; no
 * renderer path touches raw JSON or casts an event to a feature shape.
 * @module @deepseek-ai/dsh-client-tui/events
 */

/** One committed event with object data and stable identity. */
export interface SessionEventView {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: Readonly<Record<string, unknown>>
}

/** A content block with only the fields the transcript renders. */
export interface ContentBlockView {
  readonly type: string
  readonly text?: string
}

/** Narrow a JSON value to a plain record. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Narrow a JSON value to a string. */
export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** Narrow a JSON value to a finite number. */
export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Narrow a JSON value to an array. */
export function asArray(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? value : undefined
}

/** Validate one Remote journal event once. */
export function parseSessionEvent(value: unknown): SessionEventView | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const type = asString(record.type)
  const seq = asNumber(record.seq)
  const time = asNumber(record.time)
  if (type === undefined || seq === undefined || time === undefined) return undefined
  const data = asRecord(record.data) ?? {}
  return { type, seq, time, data }
}

/** Validate content blocks without retaining arbitrary JSON. */
export function contentBlocks(value: unknown): readonly ContentBlockView[] {
  const blocks = asArray(value)
  if (blocks === undefined) return []
  const out: ContentBlockView[] = []
  for (const block of blocks) {
    const record = asRecord(block)
    if (record === undefined) continue
    const type = asString(record.type)
    if (type === undefined) continue
    const text = asString(record.text)
    out.push(text === undefined ? { type } : { type, text })
  }
  return out
}

/** Concatenated text blocks from a model message. */
export function textOf(content: unknown): string {
  return contentBlocks(content)
    .filter(block => block.type === 'text' && block.text !== undefined)
    .map(block => block.text ?? '')
    .join('')
}

/** Concatenated reasoning blocks from a model message. */
export function reasoningOf(content: unknown): string {
  return contentBlocks(content)
    .filter(block => block.type === 'reasoning' && block.text !== undefined)
    .map(block => block.text ?? '')
    .join('')
}

/** Local `HH:MM` stamp for one durable event time. */
export function formatTime(time: unknown): string {
  if (typeof time !== 'number' || !Number.isFinite(time)) return ''
  const date = new Date(time)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** Compact one-line tool arguments preview. */
export function shortArgs(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const compact = raw.replace(/\s+/gu, ' ')
  if (compact.length <= 120) return compact
  try {
    const parsed: unknown = JSON.parse(raw)
    const encoded = JSON.stringify(parsed)
    return typeof encoded === 'string' ? encoded.slice(0, 120) : compact.slice(0, 120)
  } catch {
    return `${compact.slice(0, 120)}…`
  }
}

/** Error message without imposing an Error shape on unknown throws. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
