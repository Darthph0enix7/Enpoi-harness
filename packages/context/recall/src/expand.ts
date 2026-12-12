/**
 * `ctx_expand` exact-event reading (D3 §7.4). The session log is authoritative,
 * so expansion returns the original user/assistant/tool events for a
 * compartment, ledger entry or seq range — tool bodies included — bounded by a
 * heuristic token budget with a "continue from seq N" pointer.
 *
 * @module @deepseek-ai/dsh-context-recall/expand
 */

import type { DatabaseSync } from 'node:sqlite'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { contentText } from './text.ts'

/** Default expansion token budget. */
export const DEFAULT_EXPAND_TOKENS = 4000

/** One expansion request. */
export interface ExpandRequest {
  readonly compartment?: string
  readonly ledgerId?: string
  readonly seqFrom?: number
  readonly seqTo?: number
  /** Session to read for a bare seq range; inferred for a compartment/ledger. */
  readonly sessionId?: string
  readonly maxTokens?: number
}

/** Result of one expansion. */
export interface ExpandResult {
  readonly text: string
  readonly sessionId?: string | undefined
  readonly seqFrom?: number | undefined
  readonly seqTo?: number | undefined
  /** First seq not included; absent when the range completed. */
  readonly continueSeq?: number | undefined
  readonly totalEvents: number
  readonly includedEvents: number
}

/** Look up the session and seq range a compartment covers. */
function compartmentRange(db: DatabaseSync, id: string): { sessionId: string; from: number; to: number } | undefined {
  const row = db.prepare(
    'SELECT session_id, seq_from, seq_to FROM compartments WHERE id = ?',
  ).get(id) as { session_id: string; seq_from: number; seq_to: number } | undefined
  return row === undefined ? undefined : { sessionId: row.session_id, from: row.seq_from, to: row.seq_to }
}

/** Look up the session and seq range a ledger entry cites. */
function ledgerRange(db: DatabaseSync, id: string): { sessionId: string; from: number; to: number } | undefined {
  const row = db.prepare('SELECT session_id, seqs FROM ledger_entries WHERE id = ?').get(id) as
    | { session_id: string; seqs: string }
    | undefined
  if (row === undefined) return undefined
  let seqs: number[] = []
  try {
    const parsed = JSON.parse(row.seqs) as unknown
    if (Array.isArray(parsed)) seqs = parsed.filter((value): value is number => typeof value === 'number')
  } catch {
    seqs = []
  }
  if (seqs.length === 0) return undefined
  return { sessionId: row.session_id, from: Math.min(...seqs), to: Math.max(...seqs) }
}

/** Session that owns one indexed durable document (live rows may not be materialized). */
function documentSession(db: DatabaseSync, source: string, sourceId: string): string | undefined {
  const row = db.prepare(
    'SELECT session_id FROM fts_unicode WHERE source = ? AND source_id = ? LIMIT 1',
  ).get(source, sourceId) as { session_id: string } | undefined
  return row?.session_id
}

/** Render one event's exact, model-visible text. */
export function renderEvent(event: SessionEvent): string {
  switch (event.type) {
    case 'user/message':
      return `[seq ${event.seq} · user/message]\n${contentText(event.data.content, '\n')}`
    case 'assistant/message':
      return `[seq ${event.seq} · assistant/message turn ${event.data.turn}]\n${contentText(event.data.message.content, '\n')}`
    case 'tool/call':
      return `[seq ${event.seq} · tool/call ${event.data.name}]\n${event.data.arguments}`
    case 'tool/result':
      return `[seq ${event.seq} · tool/result${event.data.message.isError === true ? ' (error)' : ''}]\n${contentText(event.data.message.content, '\n')}`
    default:
      return ''
  }
}

/**
 * Expand one request into bounded original events.
 * @param db - open project database (for compartment/ledger ranges).
 * @param readEvents - reads one session's full event log.
 * @param request - expansion target and budget.
 * @returns the formatted events plus a continue pointer when truncated.
 */
export async function expandContext(
  db: DatabaseSync,
  readEvents: (sessionId: string) => Promise<readonly SessionEvent[]>,
  request: ExpandRequest,
): Promise<ExpandResult> {
  let sessionId = request.sessionId
  let from = request.seqFrom
  let to = request.seqTo
  if (request.compartment !== undefined) {
    const range = compartmentRange(db, request.compartment)
    if (range !== undefined) {
      sessionId = range.sessionId
      from ??= range.from
      to ??= range.to
    }
  }
  if (request.ledgerId !== undefined) {
    const range = ledgerRange(db, request.ledgerId)
    if (range !== undefined) {
      sessionId = range.sessionId
      from ??= range.from
      to ??= range.to
    }
  }
  if (sessionId === undefined && request.compartment !== undefined) {
    sessionId = documentSession(db, 'compartment', request.compartment)
  }
  if (sessionId === undefined && request.ledgerId !== undefined) {
    sessionId = documentSession(db, 'ledger', request.ledgerId)
  }
  if (sessionId === undefined) return { text: 'ctx_expand: no expansion target found (give compartment, ledgerId, or sessionId + seqFrom/seqTo)', totalEvents: 0, includedEvents: 0 }
  const events = await readEvents(sessionId)
  // Live durable rows are session events first; the store tables are a rebuild
  // projection. Resolve a compartment/ledger range from the log when the row
  // is not materialized yet (or is a pseudo-project row).
  if (request.compartment !== undefined && from === undefined) {
    for (const event of events) {
      if (event.type !== 'context/compartment' || event.data.compartment.id !== request.compartment) continue
      from = event.data.compartment.seqFrom
      to = event.data.compartment.seqTo
      break
    }
  }
  if (request.ledgerId !== undefined && from === undefined) {
    for (const event of events) {
      if (event.type !== 'context/ledger' || event.data.entry.id !== request.ledgerId) continue
      const seqs = event.data.entry.seqs
      if (seqs.length === 0) continue
      from = Math.min(...seqs)
      to = Math.max(...seqs)
      break
    }
  }
  const selected = events.filter((event) => {
    if (from !== undefined && event.seq < from) return false
    if (to !== undefined && event.seq > to) return false
    return true
  })
  const budget = Math.max(200, request.maxTokens ?? DEFAULT_EXPAND_TOKENS)
  const parts: string[] = []
  let tokens = 0
  let included = 0
  let continueSeq: number | undefined
  for (const event of selected) {
    const rendered = renderEvent(event)
    if (rendered.length === 0) {
      included += 1
      continue
    }
    const cost = Math.ceil(rendered.length / 4)
    if (tokens + cost > budget && included > 0) {
      continueSeq = event.seq
      break
    }
    parts.push(rendered)
    tokens += cost
    included += 1
  }
  const footer = continueSeq === undefined ? '' : `\n\n(truncated at ~${budget} tokens; continue from seq ${continueSeq})`
  return {
    text: `${parts.join('\n\n')}${footer}`,
    sessionId,
    seqFrom: from,
    seqTo: to,
    continueSeq,
    totalEvents: selected.length,
    includedEvents: included,
  }
}
