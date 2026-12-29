/**
 * Durable session-persistence Service Definition (`ctx.sessionPersistence`). Backends store
 * {@link SessionEvent}s as the event-sourced log and carry non-replayable
 * {@link SessionHeader} metadata separately; callers address one stored
 * session through a {@link SessionHandle} obtained from `create`/`open`.
 * @module @deepseek-ai/dsh-session-persistence
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionHeader, SessionId, SessionLogOffset, SessionSeedEventState, SessionSeqCursor } from '@deepseek-ai/dsh-session'
import type { SessionHandle, SessionAccess } from './handle.ts'
import type { SessionLocation } from './errors.ts'
import type { SessionPersistenceRevision } from './revision.ts'

// Re-export the metadata vocabulary so Consumers import it from the Service Definition.
export type { SessionHeader } from '@deepseek-ai/dsh-session'
export { SessionPersistenceRevision } from './revision.ts'
export type {
  SessionAccess,
  SessionHandle,
  SessionHandleAppendOptions,
  SessionHandleFlushOptions,
  SessionHandleReadOptions,
  SessionHandleReadResult,
} from './handle.ts'
export {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionHandleClosedError,
  SessionOwnershipLostError,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
  SessionReadOnlyError,
  sessionFormatVersionRefusal,
} from './errors.ts'
export type { SessionLocation } from './errors.ts'
export {
  assertContiguous,
  assertStoredId,
  assertVersion,
  materializeAppendBatch,
  materializeCreateHeader,
  validateStoredEvents,
} from './storage-contract.ts'

/**
 * Lightweight stored-session observation returned by {@link SessionPersistence.stat}
 * and {@link SessionPersistence.list} without reading the full event log.
 */
/** One mechanical rewrite recorded by a load-time repair. */
export interface SessionRepairChangeView {
  readonly seq: number
  readonly type: string
  readonly action: string
  readonly from?: readonly number[]
  readonly to?: readonly number[]
}

/** Operator-facing receipt of one load-time repair or read-only prefix open. */
export interface SessionRepairNoticeView {
  /** Backup of the original bytes beside the log, or the original path when no rewrite happened. */
  readonly backupPath: string
  /** Mechanical rewrites that made the log loadable, when any. */
  readonly changes?: readonly SessionRepairChangeView[]
  /** Set when unknown damage forced a read-only valid-prefix open. */
  readonly truncatedAt?: { readonly seq: number; readonly reason?: string }
}

export interface SessionPersistenceSnapshot {
  /** Detached metadata for one stored session. */
  readonly header: SessionHeader
  /** Last load-time repair or read-only prefix notice for this Session, when seen. */
  readonly repairNotice?: SessionRepairNoticeView
  /** Header-only format classification; absent without versioned artifact metadata. */
  readonly formatStatus?: 'current' | 'migration-required'
  /** Opaque change token; see {@link SessionPersistence.stat}. */
  readonly revision: SessionPersistenceRevision
  /** Logical event count, when the backend can provide it cheaply from metadata; otherwise absent. */
  readonly eventCount?: number
  /** Physical artifact byte size, when the backend can provide it cheaply (JSONL); otherwise absent. */
  readonly sizeBytes?: number
  /**
   * Backend-resolved location of the selected materialized per-Session
   * artifact, for diagnostics and export. Absent when the backend has no
   * materialized per-Session file, including an unmaterialized pending Session.
   */
  readonly location?: SessionLocation
}

/** Options for {@link SessionPersistence.readTail}. */
export interface SessionPersistenceTailOptions {
  /** Maximum number of newest events to return. */
  readonly maxEvents: number
  /** Optional cancellation for the stat, read, and decode work. */
  readonly signal?: AbortSignal
}

/**
 * One trusted suffix of a stored session's valid contiguous log. The backend
 * returns it only when it can prove the stored prefix is unchanged and valid;
 * otherwise it returns `undefined` and the caller falls back to `open`/`read`.
 */
export interface SessionPersistenceTail {
  /** Immutable stored header. */
  readonly header: SessionHeader
  /** Newest events in log order, ending at {@link cursor}. */
  readonly events: readonly SessionEvent[]
  /** First logical seq of {@link events}; `cursor + 1` when the suffix is empty. */
  readonly eventsBaseSeq: SessionLogOffset
  /** Last logical seq of the valid contiguous log, or `-1` when empty. */
  readonly cursor: SessionSeqCursor
  /** Aliasing state of the returned events. */
  readonly eventState: SessionSeedEventState
  /** Durable source revision the suffix was read from. */
  readonly revision?: SessionPersistenceRevision
  /** Last load-time repair notice, when the backend reports one. */
  readonly repairNotice?: SessionRepairNoticeView
}

/** Options for {@link SessionPersistence.create}. */
export interface SessionPersistenceCreateOptions {
  /** Optional cancellation observed before backend work starts. */
  readonly signal?: AbortSignal
  /**
   * Exact fork-inherited prefix length. Required when `header.isSeeded` is
   * true and must be omitted (or `0`) otherwise; the backend refuses a
   * mismatch at create.
   */
  readonly inheritedEventCount?: SessionLogOffset
  /**
   * Fork history durably stored before creation resolves; omission creates an
   * empty stored session. A backend that shares the parent's stored prefix
   * requires the parent to exist with at least `endSeq` persisted events and
   * writes only the events from `endSeq`; a copying backend writes all of
   * them. When `header.isSeeded` is true, the events include an inherited
   * `session/end-seed` marker at `inheritedEventCount`.
   */
  readonly parentSource?: {
    /** Parent Session identity. */
    readonly sessionId: SessionId
    /** Exclusive end of the parent prefix within `events`. */
    readonly endSeq: SessionLogOffset
    /** Complete child history from seq 0: the parent's stored prefix through `endSeq`, then the child's events. */
    readonly events: readonly SessionEvent[]
  }
}

/**
 * Logical Session header paired with its exact inherited cut for body-bearing
 * storage operations. `isSeeded` marks fork lineage on the header; the
 * numeric cut travels beside it, never inside the replayable event log.
 */
export interface SessionStorageMetadata {
  /** Validated immutable Session header. */
  readonly meta: SessionHeader
  /** Number of leading events inherited from the Session's fork parent. */
  readonly inheritedEventCount: SessionLogOffset
}

/** Immutable logical session read: storage metadata plus the complete validated event log. */
export interface SessionInspection extends SessionStorageMetadata {
  /** Contiguous validated events from seq 0. */
  readonly events: readonly SessionEvent[]
}

/** Options for {@link SessionPersistence.open}. */
export interface SessionPersistenceOpenOptions {
  /** Optional cancellation observed before backend work starts. */
  readonly signal?: AbortSignal
}

/** Options for {@link SessionPersistence.stat}. */
export interface SessionPersistenceStatOptions {
  /** Optional cancellation for backend metadata reads. */
  readonly signal?: AbortSignal
}

/** Options for {@link SessionPersistence.list}. */
export interface SessionPersistenceListOptions {
  /** Optional cancellation for backend listing work. */
  readonly signal?: AbortSignal
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionPersistence: SessionPersistence
  }
}

/**
 * Durable append-only session storage addressed through per-session handles.
 *
 * Storage semantics shared by every backend: events are contiguous from seq 0
 * and never rewritten; a torn physical tail is never returned to a reader and
 * is truncated by the write path before its first append; reads validate
 * current-format records only and refuse unknown vocabulary fail-closed.
 * `append` persists best-effort; `flush` — per handle or service-wide — is
 * the durability barrier.
 *
 * Visibility: a created session is observable through `stat`/`list`/`open`
 * in this process from the moment `create` resolves, even while a backend
 * defers physical materialization (a pure optimization); other processes see
 * the session only once it materializes, and a session that never
 * materialized before a crash never existed. `SessionHandle.flush` forces
 * materialization.
 *
 * Freshness: once an `append` or `flush` resolves, reads started afterwards
 * on this backend instance observe at least that prefix.
 */
export abstract class SessionPersistence extends Service {
  /** Process-local instance identity, stable through Context proxies and distinct after service replacement. */
  readonly identity: symbol = Symbol('sessionPersistence')

  constructor(ctx: Context) {
    super(ctx, 'sessionPersistence')
  }

  /**
   * Create a new stored session and take its write ownership.
   * With `parentSource`, store the complete fork history before resolving; a
   * backend may share the parent's stored prefix or copy it. A failed creation
   * releases acquired write ownership; already committed history remains stored.
   * @param header - the immutable header (id, version, cwd, lineage) to store.
   * @param options - cancellation, inherited-prefix count, and optional fork source.
   * @returns a `write` handle owned by the caller; close it to release ownership.
   * @throws {SessionAlreadyExistsError} when the id already exists.
   * @throws {SessionPersistenceNotFoundError} when a sharing backend cannot find the fork parent.
   * @throws {HarnessError} with `SESSION_FORK_PREFIX_NOT_PERSISTED` when a sharing backend finds the parent prefix not durable.
   */
  abstract create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle>

  /**
   * Open an existing stored session.
   *
   * Returned `read` handles retain no write ownership and work while another
   * handle (or process) holds write ownership. A first legacy read open may
   * acquire ownership temporarily to import history into the selected backend.
   * `write` atomically claims single-writer ownership;
   * an existing active owner rejects.
   * @param id - the stored session to open.
   * @param access - `read` or `write`.
   * @param options - optional cancellation.
   * @returns the open handle.
   * @throws {SessionPersistenceNotFoundError} when the session does not exist.
   * @throws {SessionAlreadyOwnedError} for `write` when ownership is taken.
   */
  abstract open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle>

  /**
   * Read the newest events of a stored session without materializing the whole
   * log, when the backend can prove the stored prefix is unchanged and valid.
   * Optional: backends without a trusted suffix read omit it, and callers fall
   * back to `open`/`read`.
   * @param id - the stored session to read.
   * @param options - suffix bound and optional cancellation.
   * @returns the trusted suffix, or `undefined` when the caller must fall back.
   */
  readTail?(id: SessionId, options: SessionPersistenceTailOptions): Promise<SessionPersistenceTail | undefined>

  /**
   * Flush every active write handle owned by this service instance in one
   * durability barrier: each handle's routed live events drain durably and
   * its session materializes, exactly as that handle's own
   * `SessionHandle.flush` would. Read handles buffer nothing and are
   * untouched. A handle closed concurrently counts as flushed — close itself
   * drains durably.
   * @returns resolution once every write handle active at the call has flushed.
   * @throws {AggregateError} naming each session whose flush failed; the
   *   remaining handles still flush.
   */
  abstract flush(): Promise<void>

  /**
   * Observe one stored session without reading its event log or taking
   * ownership.
   *
   * The snapshot's `revision` is an opaque change token comparable only
   * against revisions from the same service instance and session id: equal
   * revisions may be treated as an unchanged log; unequal revisions promise
   * nothing. Write-ownership churn does not change a revision. It exists for
   * derived read-model caches keyed off `stat`/`list`; it plays no part in
   * open, read, or resume.
   * @param id - the stored session to observe.
   * @param options - optional cancellation.
   * @returns the snapshot, or `undefined` when the session does not exist.
   */
  abstract stat(id: SessionId, options?: SessionPersistenceStatOptions): Promise<SessionPersistenceSnapshot | undefined>

  /**
   * Last load-time repair or read-only prefix notice for one Session, when the
   * backend performs self-healing. Optional: backends that never rewrite logs
   * omit it.
   * @param id - stored Session identity.
   * @returns the receipt, or undefined when the log loaded unchanged.
   */
  repairNotice?(id: SessionId): SessionRepairNoticeView | undefined

  /**
   * List every stored session visible to this process, in no promised order.
   * @param options - optional cancellation.
   * @returns one snapshot per stored session.
   */
  abstract list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]>

  /**
   * Permanently delete a session's durable artifacts. An absent session is a
   * no-op success (blank sessions may be deleted before ever materializing —
   * backends create lazily). Implementations must not reject on a missing
   * artifact; storage faults propagate.
   * @param id - the persisted session to delete.
   * @param signal - optional cancellation for backend delete work.
   */
  abstract delete(id: SessionId, signal?: AbortSignal): Promise<void>
}

export default SessionPersistence
