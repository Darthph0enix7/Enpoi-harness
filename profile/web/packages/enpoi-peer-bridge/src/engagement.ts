/**
 * Engagement windows and settlement classification for peer work.
 *
 * A caller+session engagement opens when `peer_ask`/`peer_dispatch` starts a
 * turn against a target and closes when that turn settles (or the caller
 * cancels/detaches). While it is open every terminal/interruption notice is
 * forwarded into the caller session; once it is closed no notice is produced,
 * so the human continuing to use the target session cannot ping the caller.
 * A later `peer_ask` opens a new window.
 *
 * The classification is pure so each failure class can be tested without a
 * live socket: the follow loop already turns transport, timeout, restart, and
 * turn terminals into ordinary result fields.
 *
 * @module dsh-enpoi-peer-bridge/engagement
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** Closed settlement vocabulary a caller can act on. */
export type PeerSettlementKind =
  | 'completed'
  | 'cancelled'
  | 'interrupted'
  | 'failed'
  | 'budget'
  | 'max-tokens'
  | 'blocked'
  | 'target-unreachable'
  | 'remote-off'
  | 'timeout'
  | 'ask-timeout'
  | 'detached'
  | 'waiting-approval'
  | 'indeterminate'

/** One structured settlement derived from a `runAsk` result. */
export interface PeerSettlement {
  readonly kind: PeerSettlementKind
  readonly summary: string
  readonly turn?: number
  readonly code?: string
  readonly message?: string
}

/** One interim notice delivered while an engagement is open. */
export interface PeerEngagementNotice {
  readonly kind: 'steered' | 'interrupted' | 'ask-answered' | 'ask-pending'
  readonly turn?: number
  readonly askId?: string
  readonly detail?: string
}

/** Caller-side engagement identity. */
export interface EngagementIdentity {
  readonly callerSessionId?: string
  readonly alias: string
  readonly sessionId?: string
  readonly requestId: string
  readonly handle?: string
}

/** One durable engagement row. */
export interface EngagementRecord extends EngagementIdentity {
  readonly kind: 'ask' | 'dispatch'
  readonly openedAt: number
  closedAt?: number
  status: 'open' | 'settled'
  settlement?: PeerSettlement
  notices?: PeerEngagementNotice[]
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Key names the engagement for one caller + target session. */
export function engagementKey(identity: EngagementIdentity): string {
  return [identity.callerSessionId ?? '-', identity.alias, identity.sessionId ?? '-'].join('|')
}

/**
 * Classify one `runAsk` result. Exactly one kind is returned for every shape;
 * `waiting-approval` is the only non-terminal result and keeps the window open.
 */
export function classifyPeerSettlement(result: unknown): PeerSettlement {
  const row = record(result) ?? {}
  const error = record(row.error)
  const code = text(error?.code)
  const message = text(error?.message)
  const status = text(row.status)
  const terminal = text(row.terminal)
  const turn = number(row.turn)
  const pending = row.pending === true
  const settled = row.settled === true
  const detail = (kind: PeerSettlementKind, summary: string, extra?: { code?: string; message?: string; turn?: number }): PeerSettlement => ({
    kind,
    summary,
    ...(extra?.turn === undefined && turn === undefined ? {} : { turn: extra?.turn ?? turn }),
    ...(extra?.code === undefined && code === undefined ? {} : { code: extra?.code ?? code }),
    ...(extra?.message === undefined && message === undefined ? {} : { message: extra?.message ?? message }),
  })

  if (status === 'waiting_approval') {
    return detail('waiting-approval', 'the remote turn is waiting for an approval or question answer')
  }
  if (status === 'host_unreachable' || code === 'peer/target-unreachable') {
    return detail('target-unreachable', 'the remote target became unreachable; its turn was not cancelled')
  }
  if (code === 'peer/remote-off') {
    return detail('remote-off', 'remote connection is off on the target')
  }
  if (terminal === 'completed') return detail('completed', 'the remote turn completed')
  if (terminal === 'interrupted') return detail('interrupted', 'the remote turn was interrupted (target restart or operator)')
  if (terminal === 'aborted') return detail('cancelled', 'the remote turn was cancelled')
  if (terminal === 'budget') return detail('budget', 'the remote turn stopped at its token ceiling')
  if (terminal === 'max-tokens') return detail('max-tokens', 'the remote turn stopped at the model output limit')
  if (terminal === 'blocked') return detail('blocked', 'the remote turn was blocked')
  if (terminal === 'error') return detail('failed', message ?? 'the remote turn failed')
  if (record(row.remoteError) !== undefined || code !== undefined) {
    return detail('failed', message ?? 'the remote call failed')
  }
  if (pending && terminal === undefined) {
    return detail(status === 'waiting_approval' ? 'ask-timeout' : 'timeout', 'no settlement arrived before the deadline')
  }
  if (settled) return detail('completed', 'the remote turn settled')
  return detail('indeterminate', 'the remote call returned no provable settlement')
}

/**
 * Open a fresh window, closing any still-open window for the same caller and
 * target first (a later `peer_ask` reopens; it never inherits the old one).
 */
export function openEngagement(
  records: Map<string, EngagementRecord>,
  identity: EngagementIdentity,
  kind: 'ask' | 'dispatch',
  now = Date.now(),
): EngagementRecord {
  const key = engagementKey(identity)
  const previous = records.get(key)
  if (previous !== undefined && previous.status === 'open') {
    previous.status = 'settled'
    previous.closedAt = now
    previous.settlement = { kind: 'cancelled', summary: 'superseded by a newer engagement' }
  }
  const entry: EngagementRecord = {
    ...identity,
    kind,
    openedAt: now,
    status: 'open',
  }
  records.set(key, entry)
  return entry
}

/** True only while the window is open. */
export function engagementOpen(entry: EngagementRecord | undefined): boolean {
  return entry !== undefined && entry.status === 'open' && entry.closedAt === undefined
}

/**
 * Append one interim notice. Returns false when the window already closed, so
 * a post-settlement continuation never queues a caller notification.
 */
export function appendEngagementNotice(entry: EngagementRecord, notice: PeerEngagementNotice): boolean {
  if (!engagementOpen(entry)) return false
  entry.notices = [...entry.notices ?? [], notice]
  return true
}

/** Close one window with its settlement. A second close is a no-op. */
export function closeEngagement(entry: EngagementRecord, settlement: PeerSettlement, now = Date.now()): boolean {
  if (!engagementOpen(entry)) return false
  entry.status = 'settled'
  entry.closedAt = now
  entry.settlement = settlement
  return true
}

/** Human text for one settlement notice delivered into the caller session. */
export function settlementNoticeText(alias: string, sessionId: string | undefined, settlement: PeerSettlement): string {
  const where = sessionId === undefined ? alias : `${alias} session ${sessionId}`
  const detail = settlement.message === undefined ? '' : ` — ${settlement.message}`
  const code = settlement.code === undefined ? '' : ` [${settlement.code}]`
  return `[peer engagement] ${where} settled: ${settlement.kind}${code}${detail}`
}

/** Human text for one interim notice. */
export function interimNoticeText(alias: string, sessionId: string | undefined, notice: PeerEngagementNotice): string {
  const where = sessionId === undefined ? alias : `${alias} session ${sessionId}`
  const turn = notice.turn === undefined ? '' : ` on turn ${String(notice.turn)}`
  return `[peer engagement] ${where}${turn}: ${notice.detail ?? `the target operator ${notice.kind} the turn`}`
}

interface StoredEngagement extends EngagementRecord {}

/** Load a bounded engagement journal; malformed rows are dropped. */
export function loadEngagements(path: string): Map<string, EngagementRecord> {
  const out = new Map<string, EngagementRecord>()
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { readonly version?: unknown; readonly records?: unknown }
    if (raw.version !== 1 || !Array.isArray(raw.records)) return out
    for (const value of raw.records) {
      const row = record(value)
      if (row === undefined) continue
      if (typeof row.key !== 'string' || typeof row.alias !== 'string' || typeof row.requestId !== 'string') continue
      if (typeof row.openedAt !== 'number' || typeof row.kind !== 'string') continue
      const status = row.status === 'settled' ? 'settled' : 'open'
      out.set(row.key, {
        ...(typeof row.callerSessionId === 'string' ? { callerSessionId: row.callerSessionId } : {}),
        alias: row.alias,
        ...(typeof row.sessionId === 'string' ? { sessionId: row.sessionId } : {}),
        requestId: row.requestId,
        ...(typeof row.handle === 'string' ? { handle: row.handle } : {}),
        kind: row.kind === 'dispatch' ? 'dispatch' : 'ask',
        openedAt: row.openedAt,
        ...(typeof row.closedAt === 'number' ? { closedAt: row.closedAt } : {}),
        status,
        ...(record(row.settlement) === undefined ? {} : { settlement: row.settlement as PeerSettlement }),
        notices: Array.isArray(row.notices) ? row.notices as PeerEngagementNotice[] : undefined,
      })
    }
  } catch {
    // A corrupt journal only loses history; live windows still work.
  }
  return out
}

/** Persist the bounded journal. Settled rows are kept for the outbox audit. */
export function saveEngagements(path: string, records: ReadonlyMap<string, EngagementRecord>): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const rows: Array<StoredEngagement & { key: string }> = []
    for (const [key, entry] of records) rows.push({ key, ...entry })
    let body = JSON.stringify({ version: 1, records: rows })
    if (body.length > 500_000) {
      const recent = rows.filter(row => row.status === 'open').concat(rows.filter(row => row.status !== 'open').slice(-20))
      body = JSON.stringify({ version: 1, records: recent })
    }
    writeFileSync(path, body, { mode: 0o600 })
  } catch {
    // Best effort; the in-memory map still serves this process.
  }
}
