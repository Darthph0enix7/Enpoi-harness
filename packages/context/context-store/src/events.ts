/**
 * Additive `context/*` session events. Every member is log-only and always
 * written with the `ignorable` envelope marker: an older reader skips the
 * record, while the context store replays it to re-materialize its derived
 * rows. The session log remains authoritative (D3 §8).
 * @module @deepseek-ai/dsh-context-store/events
 */

import type { Session } from '@deepseek-ai/dsh-session'
import type {
  BoardVersion,
  CompartmentRecord,
  KeeperBlockVersion,
  LedgerEntry,
} from './types.ts'

/** Payload of one materialized ledger entry. */
export interface ContextLedgerEventData {
  /** Complete ledger entry, including its kind-specific `data`. */
  readonly entry: LedgerEntry
}

/** Payload of one materialized compartment. */
export interface ContextCompartmentEventData {
  /** Complete compartment row. */
  readonly compartment: CompartmentRecord
}

/** Payload of one keeper-block version. */
export interface ContextKeeperBlockEventData {
  /** Complete keeper-block version row. */
  readonly version: KeeperBlockVersion
}

/** Payload of one board version. */
export interface ContextBoardEventData {
  /** Complete board version row. */
  readonly version: BoardVersion
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * One durable ledger entry (directive, decision, change, fix, open item,
     * vision or mirrored fact). Log-only and ignorable; the store replays it
     * to re-materialize `ledger_entries` and its FTS row.
     */
    'context/ledger': ContextLedgerEventData
    /**
     * One compartment row covering a contiguous session seq range. Log-only
     * and ignorable; replayed by the store rebuild path.
     */
    'context/compartment': ContextCompartmentEventData
    /**
     * One rendered keeper-block version. Log-only and ignorable; the newest
     * version shadows older ones at fold boundaries.
     */
    'context/keeper-block': ContextKeeperBlockEventData
    /**
     * One board version written through `board_write`. Log-only and
     * ignorable; every version stays searchable and expandable.
     */
    'context/board': ContextBoardEventData
  }
}

/**
 * Append one ledger entry event with the ignorable marker, so an older reader
 * resumes the session unchanged.
 * @param session - session receiving the record.
 * @param entry - complete ledger entry.
 */
export function appendContextLedger(session: Session, entry: LedgerEntry): void {
  session.append('context/ledger', { entry }, { ignorable: true })
}

/** Append one compartment event with the ignorable marker. */
export function appendContextCompartment(session: Session, compartment: CompartmentRecord): void {
  session.append('context/compartment', { compartment }, { ignorable: true })
}

/** Append one keeper-block version event with the ignorable marker. */
export function appendContextKeeperBlock(session: Session, version: KeeperBlockVersion): void {
  session.append('context/keeper-block', { version }, { ignorable: true })
}

/** Append one board version event with the ignorable marker. */
export function appendContextBoard(session: Session, version: BoardVersion): void {
  session.append('context/board', { version }, { ignorable: true })
}
