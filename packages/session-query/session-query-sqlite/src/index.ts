/**
 * Concrete session-query service with SQLite FTS5 over the live-preferred corpus.
 *
 * @module @deepseek-ai/dsh-session-query-sqlite
 */

import { createHash, randomUUID } from 'node:crypto'
import { SESSION_FORMAT_VERSION, SessionSeq } from '@deepseek-ai/dsh-session'
import type { DatabaseSync } from 'node:sqlite'
import { Context, Service, type Fiber } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import z from '@deepseek-ai/schemastery'
import type { Session, SessionEvent, SessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import { SessionFormatUnsupportedError, SessionPersistenceCorruptionError } from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionPersistenceRevision,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import SessionQueryEngine, {
  SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY,
  SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE,
  SESSION_QUERY_READ_WINDOW_MAX,
  SessionQueryError,
  assertSessionHeadersCompatible,
  buildSessionEventSearchDocumentState,
  readColdSessionLog,
} from '@deepseek-ai/dsh-session-query'
import type {
  Config as SessionQueryConfig,
  SessionEventSearchDocument,
  SessionEventSearchHit,
  SessionEventSearchPage,
  SessionEventSearchRequest,
  SessionSearchExecContext,
  SessionSearchHit,
  SessionSearchCursor as SessionSearchCursorValue,
  SessionSearchPage,
  SessionSearchRequest,
} from '@deepseek-ai/dsh-session-query'
import {
  type JournalMode,
  openSearchDatabase,
} from './schema.ts'
import {
  LiveDocumentIndex,
  type LiveDocumentBaseline,
  type LiveDocumentDelta,
} from './live-documents.ts'
import {
  type NormalizedEventRequest,
  type NormalizedSessionRequest,
  FTS_HIGHLIGHT_END,
  FTS_HIGHLIGHT_START,
  assertFts5OuterPredicateCount,
  assertPortableBindingCount,
  buildEventWhere,
  buildSessionWhere,
  makeSnippet,
  normalizeEventRequest,
  normalizeSessionRequest,
  quoteFtsData,
  requestFingerprint,
  sanitizeFtsText,
  SQLITE_MAX_PAGE_LIMIT,
} from './query.ts'

export {
  SESSION_QUERY_SQLITE_APPLICATION_ID,
  SESSION_QUERY_SQLITE_SCHEMA_VERSION,
  type JournalMode,
} from './schema.ts'

/** Boot-context slot for a launcher-owned absolute path to this process's derived query index. */
export const SESSION_QUERY_SQLITE_PATH_KEY = 'launcherSessionQueryPath'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Launcher-owned absolute path to this process's disposable derived query index. */
    launcherSessionQueryPath?: string
  }
}

/** Default result page size. */
export const SESSION_QUERY_SQLITE_DEFAULT_LIMIT = 20
/** Maximum accepted result page size. */
export const SESSION_QUERY_SQLITE_MAX_LIMIT = 100
/** Default maximum snippet length in Unicode code points. */
export const SESSION_QUERY_SQLITE_SNIPPET_CHARS = 240
/**
 * Default bounded wait for the background index pass on a cross-session
 * search. Kept below the tool's 30 s deadline so an unready index reports the
 * coded indexing state instead of the tool aborting the call.
 */
export const SESSION_QUERY_SQLITE_FIRST_SEARCH_WAIT_MS = 20_000

// One transient source change gets a retry; repeated churn fails rather than monopolizing the queue.
const STABLE_OBSERVATION_ATTEMPTS = 2

/** Bound on per-reconciliation `index repaired` log lines; the remainder is summarized. */
const REPAIR_LOG_LIMIT = 32

/** SQLite module/handle opening phase; `never` disables full-text search entirely. */
export type OpenAt = 'startup' | 'first-search' | 'never'

/** Progress of the background index pass that populates cross-session search. */
export interface SessionQueryIndexState {
  /** `idle` before the first search, `running` while the pass walks sessions, then a terminal state. */
  readonly status: 'idle' | 'running' | 'ready' | 'failed'
  /** Sessions indexed (or already current) by the pass. */
  readonly indexedSessions: number
  /** Sessions the pass could not read; they are skipped, never fatal. */
  readonly skippedSessions: number
  /** Sessions the pass intends to index. */
  readonly totalSessions: number
  readonly startedAt?: number
  readonly finishedAt?: number
  /** One-line failure reason when the pass itself failed. */
  readonly error?: string
}

/** Combined session-query configuration backed by SQLite full-text search. */
export interface Config extends SessionQueryConfig {
  /**
   * Dedicated derived-index path; `:memory:` is supported for ephemeral
   * indexes. Missing directories and database files are created owner-only on
   * POSIX filesystems; existing modes are preserved.
   */
  path: string
  /**
   * Open the SQLite module and handle at service activation or the first
   * search, or `never` to disable full-text search: the inherited exact
   * reads, filters, and traces stay available, while `searchSessions` and
   * `searchEvents` fail with `SESSION_QUERY_SEARCH_DISABLED` and SQLite is
   * never imported or opened. Defaults to `startup`.
   */
  openAt?: OpenAt
  /** SQLite journal mode. Defaults to `wal`. */
  journalMode?: JournalMode
  /** Page size when a request omits `limit`. At most `Number.MAX_SAFE_INTEGER - 1`; defaults to 20. */
  defaultLimit?: number
  /** Largest accepted page size. At most `Number.MAX_SAFE_INTEGER - 1`; defaults to 100. */
  maxLimit?: number
  /** Maximum snippet length in Unicode code points. Defaults to 240. */
  snippetChars?: number
  /** Maximum concurrent persisted-log reads in one inherited batch read. Defaults to 4. */
  persistedReadConcurrency?: number
  /** Maximum cold prepared-Session observations the inherited reader retains for reuse. Defaults to 5. */
  preparedSessionCacheSize?: number
  /**
   * Bounded wait (ms) for the background index pass on a cross-session search.
   * When the pass is still running after the wait, the search rejects with
   * `SESSION_QUERY_INDEXING` instead of blocking; per-session event search
   * never waits. Defaults to 20000 and is capped below the 30 s tool deadline.
   */
  firstSearchWaitMs?: number
}

interface ResolvedConfig {
  path: string
  openAt: OpenAt
  journalMode: JournalMode
  defaultLimit: number
  maxLimit: number
  snippetChars: number
  readWindowMax: number
  persistedReadConcurrency: number
  preparedSessionCacheSize: number
  firstSearchWaitMs: number
}

interface ObservedSession {
  header: SessionHeader
  inheritedEventCount: SessionLogOffset
  documents: SessionEventSearchDocument[]
  /** Complete-fold surface baseline; empty for an incremental live observation. */
  baseline: LiveDocumentBaseline
  fingerprint: string
}

/** One live session observation; `delta` marks rows written without a full rewrite. */
interface ObservedLiveSession extends ObservedSession {
  /** Appended-row changes relative to the cached baseline, or undefined for a full rewrite. */
  readonly delta: LiveDocumentDelta | undefined
  /**
   * True when the stored rows already match this observation. Callers must
   * never write an unchanged observation: its empty `documents` would replace
   * a stored index with nothing.
   */
  readonly unchanged: boolean
}

/** One live session's retained incremental projection. */
interface LiveIndexEntry {
  readonly session: Session
  readonly index: LiveDocumentIndex
  readonly headerKey: string
  fingerprint: string
  /**
   * Whether the database already holds this projection. An uncommitted entry
   * (a retried observation whose write never landed) must return complete
   * documents, because a delta needs the stored rows it extends.
   */
  committed: boolean
}

/** Empty complete-fold baseline carried by incremental observations. */
const EMPTY_BASELINE: LiveDocumentBaseline = { documents: [], nodes: [], shadowed: [] }

interface ObservedPersistedSession {
  header: SessionHeader
  revision: SessionPersistenceRevision
  loaded?: ObservedSession
}

interface PersistenceBinding {
  readonly identity: symbol
  readonly service?: SessionPersistence
}

interface Observation {
  persistenceBinding: PersistenceBinding
  persisted: Map<SessionId, ObservedPersistedSession>
  live: Map<SessionId, ObservedLiveSession>
}

interface IndexedPersistedRow {
  id: string
  revision: string
  generation: number
}

interface IndexedLiveRow {
  id: string
  fingerprint: string
  persisted: number
  generation: number
}

interface SessionHeaderRow {
  session_id: string
  version: number
  created_at: number
  cwd: string | null
  parent_session: string | null
  seed_length: number | null
  delegation_depth: number | null
  agent_preset: string | null
}

interface SearchRow extends SessionHeaderRow {
  live: number
  persisted: number
  seq: number
  type: string
  time: number
  surface: string
  marked_text: string
  match_count: number
  document_length: number
}

interface CursorPayload {
  version: 1
  instance: string
  scope: 'sessions' | 'events'
  fingerprint: string
  generation: string
  offset: number
}

/** Concrete SQLite owner of the combined `ctx.sessionQuery` service. */
export class SqliteSessionQueryEngine extends SessionQueryEngine {
  static override inject = ['sessions', 'sessionProjections']

  static Config: z<Config> = z.object({
    path: z.string().required(),
    openAt: z.union(['startup', 'first-search', 'never'] as const).default('startup'),
    journalMode: z.union(['wal', 'delete', 'truncate', 'persist'] as const).default('wal'),
    defaultLimit: z.number().step(1).min(1).max(SQLITE_MAX_PAGE_LIMIT).default(SESSION_QUERY_SQLITE_DEFAULT_LIMIT),
    maxLimit: z.number().step(1).min(1).max(SQLITE_MAX_PAGE_LIMIT).default(SESSION_QUERY_SQLITE_MAX_LIMIT),
    snippetChars: z.number().step(1).min(1).default(SESSION_QUERY_SQLITE_SNIPPET_CHARS),
    readWindowMax: z.number().step(1).min(0).default(SESSION_QUERY_READ_WINDOW_MAX),
    persistedReadConcurrency: z.number()
      .step(1)
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY),
    preparedSessionCacheSize: z.number()
      .step(1)
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE),
    firstSearchWaitMs: z.number()
      .step(1)
      .min(0)
      .max(25_000)
      .default(SESSION_QUERY_SQLITE_FIRST_SEARCH_WAIT_MS),
  })

  /** Validated and defaulted backend configuration. */
  readonly config: ResolvedConfig

  private readonly _instance = randomUUID()
  private _ready: Promise<void> | undefined
  private _db: DatabaseSync | undefined
  private _persistenceBinding: PersistenceBinding = { identity: Symbol() }
  private _lastPersistenceIdentity: symbol | undefined
  private _persistenceEpoch = 0
  private _globalGeneration = 0
  private _localGeneration = 0
  private _tail: Promise<void> = Promise.resolve()
  private _closed = false
  private _closePromise: Promise<void> | undefined
  private readonly _optionalPersistenceFiber: Fiber
  private _indexPass: Promise<void> | undefined
  /** Stored logs their backend refused, by the revision that was refused. */
  private readonly _unreadable = new Map<SessionId, SessionPersistenceRevision>()
  private _indexState: SessionQueryIndexState = { status: 'idle', indexedSessions: 0, skippedSessions: 0, totalSessions: 0 }
  private _indexFailure: SessionQueryError | undefined
  private _indexWaited = false
  private _indexWait: Promise<void> | undefined
  private readonly _liveIndexes = new Map<SessionId, LiveIndexEntry>()
  private readonly _liveRowIds = new Map<SessionId, Map<SessionSeq, number | bigint>>()

  constructor(ctx: Context, config: Config) {
    // The assignment expression resolves before the base constructor can
    // register `ctx.sessionQuery`; keep that same validated value afterward.
    super(ctx, config = resolveConfig(config))
    this.config = config as ResolvedConfig
    this._optionalPersistenceFiber = ctx.inject(['sessionPersistence'], (childCtx: Context) => {
      const service = childCtx.sessionPersistence
      const binding = { identity: Symbol(), service }
      this._persistenceBinding = binding
      childCtx.effect(() => () => {
        /* v8 ignore next -- a stale optional-service disposer cannot clear a replacement */
        if (this._persistenceBinding !== binding) return
        this._persistenceBinding = { identity: Symbol() }
      }, 'sessionQuerySqlite.persistenceBinding')
    })
    ctx.effect(() => {
      return () => this._optionalPersistenceFiber.dispose()
    }, 'sessionQuerySqlite.optionalPersistence')
    ctx.effect(() => async () => this.close(), 'sessionQuerySqlite.close')
  }

  /** Current background index progress; read-only diagnostic surface. */
  get indexState(): SessionQueryIndexState {
    return { ...this._indexState }
  }

  /** Open eagerly only when activation owns the configured readiness boundary. */
  protected override async [Service.init](): Promise<void> {
    await super[Service.init]()
    if (this.config.openAt === 'startup') {
      await this._ensureReady(undefined)
      this._ensureBackgroundIndex()
    }
  }

  override async searchSessions(
    request: SessionSearchRequest,
    exec?: SessionSearchExecContext,
  ): Promise<SessionSearchPage<SessionSearchHit>> {
    this._assertSearchEnabled()
    const normalized = normalizeSessionRequest(request, this.config)
    const signal = exec?.signal
    await this._ensureReady(signal)
    // Cross-session search spans the whole workspace corpus, so it waits a
    // bounded time for the background pass instead of blocking on an unbounded
    // reconcile. The coded state lets the tool report "indexing, retry"
    // honestly when the pass is still running.
    const state = await this._awaitIndexReady(signal)
    if (state.status !== 'ready') {
      throw this._indexingError(state)
    }
    await this._catchUp(signal)
    return this._serialized(signal, async () => {
      const persistenceBinding = await this._reconcile(signal)
      assertNotAborted(signal)
      const generation = String(this._globalGeneration)
      const fingerprint = requestFingerprint(normalized)
      const offset = normalized.cursor === undefined
        ? 0
        : decodeCursor(normalized.cursor, this._instance, 'sessions', fingerprint, generation)
      const rows = this._querySessions(normalized, offset, persistenceBinding)
      return page(rows, normalized.limit, row => this._sessionHit(row), cursorOffset => encodeCursor({
        version: 1,
        instance: this._instance,
        scope: 'sessions',
        fingerprint,
        generation,
        offset: cursorOffset,
      }), offset)
    })
  }

  override async searchEvents(
    request: SessionEventSearchRequest,
    exec?: SessionSearchExecContext,
  ): Promise<SessionEventSearchPage> {
    this._assertSearchEnabled()
    const normalized = normalizeEventRequest(request, this.config)
    const signal = exec?.signal
    await this._ensureReady(signal)
    // One session's events never require the whole corpus: index just the
    // target, answer immediately, and let the background pass fill the rest.
    await this._ensureTargetIndexed(normalized.sessionId, signal)
    this._ensureBackgroundIndex()
    return this._serialized(signal, async () => {
      assertNotAborted(signal)
      const persistenceBinding = this._persistenceBinding
      const target = this._targetObservation(normalized.sessionId, persistenceBinding)
      const fingerprint = requestFingerprint(normalized)
      const offset = normalized.cursor === undefined
        ? 0
        : decodeCursor(normalized.cursor, this._instance, 'events', fingerprint, target.generation)
      const rows = this._queryEvents(normalized, offset, persistenceBinding)
      return {
        session: target.header,
        ...page(rows, normalized.limit, row => this._eventHit(row), cursorOffset => encodeCursor({
          version: 1,
          instance: this._instance,
          scope: 'events',
          fingerprint,
          generation: target.generation,
          offset: cursorOffset,
        }), offset),
      }
    })
  }

  /**
   * Give the background pass a bounded head start on a cross-session search,
   * then report its state. The wait stays below the tool's 30 s deadline so an
   * unready index surfaces the coded indexing state instead of a tool abort.
   * @param signal - caller cancellation observed before and after the wait.
   * @returns the index state after the wait.
   */
  private async _awaitIndexReady(signal: AbortSignal | undefined): Promise<SessionQueryIndexState> {
    const state = this._ensureBackgroundIndex()
    const pass = this._indexPass
    if (pass === undefined || state.status !== 'running' || this.config.firstSearchWaitMs === 0) return state
    // Concurrent searches share one wait; a search arriving after a completed
    // wait reports the same state immediately instead of re-waiting per call.
    if (this._indexWait !== undefined) {
      await this._indexWait
      assertNotAborted(signal)
      return this._indexState
    }
    if (this._indexWaited) return state
    this._indexWaited = true
    const timeout = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.config.firstSearchWaitMs)
      ;(timer as { unref?: () => void }).unref?.()
    })
    const wait = Promise.race([pass, timeout])
    this._indexWait = wait
    try {
      await wait
    } finally {
      if (this._indexWait === wait) this._indexWait = undefined
    }
    assertNotAborted(signal)
    return this._indexState
  }

  /**
   * Remember a stored log its own backend refuses, so an unchanged file is
   * neither read again nor able to fail a cross-session search. I/O failures
   * are not remembered: they may pass.
   * @returns whether the failure is a property of the stored log itself.
   */
  private _rememberUnreadable(id: SessionId, revision: SessionPersistenceRevision, error: unknown): boolean {
    if (!(error instanceof SessionPersistenceCorruptionError || error instanceof SessionFormatUnsupportedError)) return false
    if (this._unreadable.get(id) !== revision) {
      this._unreadable.set(id, revision)
      this.ctx.logger.warn(`session-search skips unreadable session "${id}": ${errorMessage(error)}`)
    }
    return true
  }

  /**
   * Index chats that changed since the last search one at a time. The
   * reconciliation that follows keeps everything it loads in memory until it
   * commits, so it must only ever find the few that change meanwhile.
   * @param signal - caller cancellation for reads and writes.
   */
  private async _catchUp(signal: AbortSignal | undefined): Promise<void> {
    const { service, identity } = this._persistenceBinding
    // After a store swap equal revisions prove nothing; reconciliation decides.
    if (service === undefined || this._lastPersistenceIdentity !== identity) return
    let snapshots: Map<SessionId, ObservedPersistedSession>
    try {
      snapshots = materializePersistenceSnapshots(await service.list(signal === undefined ? undefined : { signal }))
    } catch {
      assertNotAborted(signal)
      return // Reconciliation reports the listing failure with its own code.
    }
    const indexed = new Map((this._requireDb().prepare('SELECT id, revision FROM persisted_sessions').all() as unknown as
      Array<{ id: string; revision: string }>).map(row => [row.id, row.revision]))
    for (const [id, entry] of snapshots) {
      assertNotAborted(signal)
      if (indexed.get(id) === entry.revision || this._unreadable.get(id) === entry.revision) continue
      try {
        await this._indexPersistedSession(id, entry, signal)
      } catch {
        assertNotAborted(signal)
        // Reconciliation retries this chat and owns the reported failure.
      }
    }
  }

  /** Build the coded indexing rejection with bounded progress in its cause. */
  private _indexingError(state: SessionQueryIndexState): SessionQueryError {
    if (state.status === 'failed') {
      return this._indexFailure ?? new SessionQueryError(
        'session search index is unavailable',
        'SESSION_QUERY_INDEX_FAILED',
        state.error === undefined ? undefined : { cause: new Error(state.error) },
      )
    }
    return new SessionQueryError(
      'session search index is building; retry shortly',
      'SESSION_QUERY_INDEXING',
      { cause: new Error(`${state.indexedSessions}/${state.totalSessions} sessions indexed`) },
    )
  }

  /**
   * Start the background index pass once (idempotent). The pass never blocks a
   * search: `searchEvents` indexes its own target synchronously and answers,
   * while `searchSessions` reports the coded indexing state until the pass
   * reaches `ready`. A failed pass stays failed — targeted event search and
   * exact reads keep working — until the process restarts.
   * @returns the current index state after the start attempt.
   */
  private _ensureBackgroundIndex(): SessionQueryIndexState {
    if (this.config.openAt === 'never') return this._indexState
    if (this._indexPass !== undefined) {
      // A failed pass is retried only on explicit demand (a new search), never
      // in a loop; a running pass is never restarted.
      if (this._indexState.status !== 'failed') return this._indexState
      this._indexPass = undefined
      this._indexFailure = undefined
      this._indexWaited = false
      this._indexWait = undefined
    }
    const state: {
      status: SessionQueryIndexState['status']
      indexedSessions: number
      skippedSessions: number
      totalSessions: number
      startedAt?: number
      finishedAt?: number
      error?: string
    } = { status: 'running', indexedSessions: 0, skippedSessions: 0, totalSessions: 0, startedAt: Date.now() }
    this._indexState = state
    this._indexPass = this._runBackgroundIndex(state).catch((error: unknown) => {
      const failure = error instanceof SessionQueryError
        ? error
        : new SessionQueryError(
          `session-search indexing failed: ${errorMessage(error)}`,
          'SESSION_QUERY_INDEX_FAILED',
          { cause: error },
        )
      this._indexFailure = failure
      state.status = 'failed'
      state.error = failure.message.split('\n', 1)[0]?.slice(0, 300) ?? 'indexing failed'
      state.finishedAt = Date.now()
    })
    return this._indexState
  }

  /**
   * Walk every known session once, committing one session at a time and
   * yielding between them so searches interleave. Individual unreadable
   * sessions are skipped with a count; only a pass-level failure is terminal.
   */
  private async _runBackgroundIndex(state: {
    status: SessionQueryIndexState['status']
    indexedSessions: number
    skippedSessions: number
    totalSessions: number
    startedAt?: number
    finishedAt?: number
    error?: string
  }): Promise<void> {
    await this._ensureReady(undefined)
    const live = this.ctx.sessions.list()
    const persistence = this._persistenceBinding.service
    let snapshots = new Map<SessionId, ObservedPersistedSession>()
    if (persistence !== undefined) {
      try {
        snapshots = materializePersistenceSnapshots(await persistence.list())
      } catch (error: unknown) {
        throw new SessionQueryError(
          `session-search persistence listing failed: ${errorMessage(error)}`,
          'SESSION_QUERY_PERSISTENCE_FAILED',
          { cause: error },
        )
      }
    }
    const liveIds = new Set(live.map(session => session.id))
    const targets: Array<{ kind: 'live'; session: Session } | { kind: 'persisted'; id: SessionId }> = [
      ...live.map(session => ({ kind: 'live' as const, session })),
      ...[...snapshots.keys()].filter(id => !liveIds.has(id)).map(id => ({ kind: 'persisted' as const, id })),
    ]
    state.totalSessions = targets.length
    for (const target of targets) {
      if (this._closed) return
      try {
        if (target.kind === 'live') await this._indexLiveSession(target.session, undefined)
        else await this._indexPersistedSession(target.id, snapshots.get(target.id), undefined)
        state.indexedSessions += 1
      } catch {
        // One unreadable or rejected session is skipped; the pass continues.
        if (this._closed) return
        state.skippedSessions += 1
      }
      // Hand the serialized gate back to any queued search between sessions.
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    state.status = 'ready'
    state.finishedAt = Date.now()
  }

  /**
   * Index exactly one session so an event search can answer without the full
   * corpus pass. Live sessions are snapshotted in memory; persisted sessions
   * are read from the store once and upserted in one transaction.
   * @param sessionId - target session identity.
   * @param signal - caller cancellation for the read and the write.
   */
  private async _ensureTargetIndexed(sessionId: SessionId, signal: AbortSignal | undefined): Promise<void> {
    const live = this.ctx.sessions.get(sessionId)
    if (live !== undefined) {
      await this._indexLiveSession(live, signal)
      return
    }
    if (this._persistenceBinding.service === undefined) throw sessionNotFound(sessionId)
    await this._indexPersistedSession(sessionId, undefined, signal)
  }

  /**
   * Observe one live session, advancing its retained projection by appended
   * events only. A cache miss, a replaced Session, a header change, or a log
   * that is not a strict continuation rebuilds from the complete fold.
   * @param session - live session to observe.
   * @returns the observation and, when only appended rows changed, its delta.
   */
  private _observeLive(session: Session): ObservedLiveSession {
    const header = session.header
    const inheritedEventCount = session.inheritedEventCount
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const events = session.snapshotEvents()
    const cached = this._liveIndexes.get(header.id)
    const headerKey = JSON.stringify({ header, inheritedEventCount })
    if (cached !== undefined && cached.session === session && cached.headerKey === headerKey && cached.committed) {
      const previousCount = cached.index.foldedEvents
      if (previousCount === events.length && cached.index.tailEvent === events.at(-1)) {
        // The stored rows already match this projection; the caller's
        // fingerprint check keeps this empty observation from being written.
        return {
          header, inheritedEventCount, documents: [], baseline: EMPTY_BASELINE,
          fingerprint: cached.fingerprint, delta: undefined, unchanged: true,
        }
      }
      let delta: LiveDocumentDelta | undefined
      try {
        delta = cached.index.foldAppend(events)
      } catch (error: unknown) {
        // A partial fold leaves the retained projection unusable; rebuild.
        this._forgetLive(header.id)
        throw error
      }
      if (delta !== undefined) {
        // The fingerprint advances with every appended event, even a log-only
        // one, so cursors invalidate exactly as the whole-session rewrite did.
        cached.fingerprint = createHash('sha256')
          .update(cached.fingerprint)
          .update(JSON.stringify(events.slice(previousCount)))
          .digest('base64url')
        return {
          header, inheritedEventCount, documents: [], baseline: EMPTY_BASELINE,
          fingerprint: cached.fingerprint, delta, unchanged: false,
        }
      }
    }
    const observed = observeSession(header, inheritedEventCount, events)
    this._liveIndexes.set(header.id, {
      session,
      headerKey,
      fingerprint: observed.fingerprint,
      index: new LiveDocumentIndex(header.id, observed.baseline, events.length, events.at(-1)),
      committed: false,
    })
    return { ...observed, delta: undefined, unchanged: false }
  }

  /** Drop one session's retained projection and row identity map. */
  private _forgetLive(id: SessionId): void {
    this._liveIndexes.delete(id)
    this._liveRowIds.delete(id)
  }

  /** Upsert one live session's documents when its fingerprint changed. */
  private async _indexLiveSession(session: Session, signal: AbortSignal | undefined): Promise<void> {
    await this._serialized(signal, async () => {
      const db = this._requireDb()
      const observed = this._observeLive(session)
      const row = db.prepare('SELECT fingerprint FROM temp.live_sessions WHERE id = ?').get(session.id) as { fingerprint?: string } | undefined
      if (row?.fingerprint === observed.fingerprint) {
        this._markLiveCommitted(session.id)
        return
      }
      const persisted = db.prepare('SELECT 1 AS present FROM persisted_sessions WHERE id = ?').get(session.id) !== undefined
      this._localGeneration += 1
      let began = false
      try {
        db.exec('BEGIN IMMEDIATE')
        began = true
        this._writeLiveSession(observed, this._localGeneration, persisted)
        db.exec('COMMIT')
      } catch (error: unknown) {
        /* v8 ignore next -- a BEGIN failure has no transaction to roll back; the common wrapper still reports it. */
        if (began) {
          /* v8 ignore next 5 -- ROLLBACK failure requires a SQLite double fault; the original failure remains actionable. */
          try {
            db.exec('ROLLBACK')
          } catch {
            // The original SQLite failure remains the actionable cause.
          }
        }
        // The rolled-back write leaves the retained projection ahead of the
        // database; the next observation rebuilds from the complete fold.
        this._forgetLive(session.id)
        throw error
      }
    }).catch((error: unknown) => {
      if (error instanceof SessionQueryError) throw error
      throw new SessionQueryError(
        `session-search index update failed: ${errorMessage(error)}`,
        'SESSION_QUERY_INDEX_FAILED',
        { cause: error },
      )
    })
  }

  /**
   * Upsert one persisted session's documents when its revision changed. The
   * cold read happens outside the serialized gate; only the upsert holds it.
   * @param sessionId - persisted session identity.
   * @param snapshot - pre-listed snapshot when the caller already has one.
   * @param signal - caller cancellation for the read and the write.
   */
  private async _indexPersistedSession(
    sessionId: SessionId,
    snapshot: ObservedPersistedSession | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (this.ctx.sessions.get(sessionId) !== undefined) return
    const persistence = this._persistenceBinding.service
    if (persistence === undefined) throw sessionNotFound(sessionId)
    let entry = snapshot
    if (entry === undefined) {
      try {
        entry = materializePersistenceSnapshots(
          await persistence.list(signal === undefined ? undefined : { signal }),
        ).get(sessionId)
      } catch (error: unknown) {
        if (isAbort(error)) throw error
        throw new SessionQueryError(
          `session-search persistence listing failed: ${errorMessage(error)}`,
          'SESSION_QUERY_PERSISTENCE_FAILED',
          { cause: error },
        )
      }
    }
    if (entry === undefined) throw sessionNotFound(sessionId)
    const revision = entry.revision
    const status = await this._serialized(signal, async () => {
      const row = this._requireDb().prepare('SELECT revision FROM persisted_sessions WHERE id = ?').get(sessionId) as { revision?: string } | undefined
      if (row === undefined) return 'missing' as const
      return row.revision === revision ? 'current' as const : 'stale' as const
    })
    if (status === 'current') return
    let loaded
    try {
      loaded = await readColdSessionLog(persistence, sessionId, signal)
    } catch (error: unknown) {
      if (isAbort(error)) throw error
      this._rememberUnreadable(sessionId, revision, error)
      throw new SessionQueryError(
        `session-search persisted read failed: ${errorMessage(error)}`,
        'SESSION_QUERY_PERSISTENCE_FAILED',
        { cause: error },
      )
    }
    assertSessionHeadersCompatible(entry.header, loaded.header)
    const observed = observeSession(loaded.header, loaded.inheritedEventCount, loaded.events)
    const wrote = await this._writeIndexedSession(signal, sessionId, revision, () => {
      const db = this._requireDb()
      const generation = this._mainGeneration() + 1
      this._replacePersistedSession(observed, revision, generation)
      db.prepare('UPDATE search_state SET global_generation = ? WHERE singleton = 1').run(generation)
      this._globalGeneration = generation
    })
    if (wrote && status === 'missing') {
      this.ctx.logger.info(
        `session-search index repaired session "${sessionId}" (${observed.documents.length} documents)`,
      )
    }
  }

  /**
   * Run one indexed-session upsert under the serialized gate with a durable
   * transaction. A write failure is an index failure, never a persistence one.
   * @returns whether the upsert actually wrote (false when the revision landed meanwhile).
   */
  private async _writeIndexedSession(
    signal: AbortSignal | undefined,
    sessionId: SessionId,
    revision: SessionPersistenceRevision,
    write: () => void,
  ): Promise<boolean> {
    let wrote = false
    await this._serialized(signal, async () => {
      const db = this._requireDb()
      const row = db.prepare('SELECT revision FROM persisted_sessions WHERE id = ?').get(sessionId) as { revision?: string } | undefined
      if (row?.revision === revision) return
      db.exec('BEGIN IMMEDIATE')
      try {
        write()
        wrote = true
        db.exec('COMMIT')
      } catch (error: unknown) {
        /* v8 ignore next 5 -- ROLLBACK failure requires a SQLite double fault; the original failure remains actionable. */
        try {
          db.exec('ROLLBACK')
        } catch {
          // The original SQLite failure remains the actionable cause.
        }
        throw error
      }
    }).catch((error: unknown) => {
      if (error instanceof SessionQueryError) throw error
      throw new SessionQueryError(
        `session-search index update failed: ${errorMessage(error)}`,
        'SESSION_QUERY_INDEX_FAILED',
        { cause: error },
      )
    })
    return wrote
  }

  /** Close the database after every accepted operation reaches quiescence. */
  close(): Promise<void> {
    this._closePromise ??= this._close()
    return this._closePromise
  }

  /**
   * Refuse full-text calls under `openAt: 'never'` before any request
   * normalization or SQLite work, so a disabled deployment never imports
   * node:sqlite, opens the index, or observes sources.
   */
  private _assertSearchEnabled(): void {
    if (this.config.openAt !== 'never') return
    throw new SessionQueryError(
      'session search is disabled: this deployment configures the session-query index with openAt "never"',
      'SESSION_QUERY_SEARCH_DISABLED',
    )
  }

  private async _close(): Promise<void> {
    this._closed = true
    await this._tail
    if (this._ready !== undefined) {
      try {
        await this._ready
      } catch (_openFailed) {
        // Opening already closed a partially-created handle; disposal only waits.
      }
    }
    this._db?.close()
    this._db = undefined
  }

  private async _open(): Promise<void> {
    this._db = await openSearchDatabase(this.config.path, this.config.journalMode)
    const state = this._db.prepare(
      'SELECT global_generation FROM search_state WHERE singleton = 1',
    ).get() as { global_generation: number }
    this._globalGeneration = state.global_generation
    this._localGeneration = state.global_generation
  }

  private async _ensureReady(signal: AbortSignal | undefined): Promise<void> {
    this._ready ??= this._open()
    try {
      await waitWithAbort(this._ready, signal)
    } catch (error: unknown) {
      if (isAbort(error)) throw error
      throw new SessionQueryError(
        `session-search SQLite index failed to open: ${errorMessage(error)}`,
        'SESSION_QUERY_INDEX_FAILED',
        { cause: error },
      )
    }
  }

  private async _serialized<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    if (this._isClosed()) throw indexClosed()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const prior = this._tail
    this._tail = prior.then(() => gate)
    try {
      await waitWithAbort(prior, signal)
    } catch (error: unknown) {
      release()
      throw error
    }
    if (this._isClosed()) {
      release()
      throw indexClosed()
    }
    try {
      assertNotAborted(signal)
      return await operation()
    } finally {
      release()
    }
  }

  private async _reconcile(signal: AbortSignal | undefined): Promise<PersistenceBinding> {
    assertNotAborted(signal)
    const db = this._requireDb()
    const persistedRows = db.prepare(
      'SELECT id, revision, generation FROM persisted_sessions',
    ).all() as unknown as IndexedPersistedRow[]
    const liveRows = db.prepare(
      'SELECT id, fingerprint, persisted, generation FROM temp.live_sessions',
    ).all() as unknown as IndexedLiveRow[]
    const persistedById = new Map(persistedRows.map(row => [row.id as SessionId, row]))
    const liveById = new Map(liveRows.map(row => [row.id as SessionId, row]))
    const observation = await this._observeStable(persistedById, signal)
    assertNotAborted(signal)
    const persistentChanges = observation.persistenceBinding.service === undefined
      ? []
      : [...observation.persisted.values()].filter(entry => entry.loaded !== undefined)
    const persistentDeletes = observation.persistenceBinding.service === undefined
      ? []
      : persistedRows.filter(row => !observation.persisted.has(row.id as SessionId))
    const liveChanges = [...observation.live.values()].filter((entry) => {
      const indexed = liveById.get(entry.header.id)
      const persisted = observation.persisted.has(entry.header.id) ? 1 : 0
      return indexed?.fingerprint !== entry.fingerprint || indexed.persisted !== persisted
    })
    const liveDeletes = liveRows.filter(row => !observation.live.has(row.id as SessionId))
    const pointerChanged = this._lastPersistenceIdentity !== undefined
      && this._lastPersistenceIdentity !== observation.persistenceBinding.identity
    const hasWrites = persistentChanges.length > 0
      || persistentDeletes.length > 0
      || liveChanges.length > 0
      || liveDeletes.length > 0

    let nextMainGeneration = this._mainGeneration()
    let nextLocalGeneration = this._localGeneration
    if (persistentChanges.length > 0 || persistentDeletes.length > 0) nextMainGeneration += 1
    const liveReplacements = liveChanges.map((entry) => {
      nextLocalGeneration = Math.max(nextLocalGeneration, nextMainGeneration) + 1
      return {
        entry,
        generation: nextLocalGeneration,
        persisted: observation.persisted.has(entry.header.id),
      }
    })

    if (hasWrites) {
      let began = false
      try {
        db.exec('BEGIN IMMEDIATE')
        began = true
        for (const row of persistentDeletes) this._deleteSession('persisted', row.id as SessionId)
        for (const entry of persistentChanges) {
          /* v8 ignore next -- observation loads every entry whose revision differs */
          if (entry.loaded === undefined) throw new Error(`missing loaded revision for session "${entry.header.id}"`)
          this._replacePersistedSession(entry.loaded, entry.revision, nextMainGeneration)
        }
        if (persistentChanges.length > 0 || persistentDeletes.length > 0) {
          db.prepare('UPDATE search_state SET global_generation = ? WHERE singleton = 1').run(nextMainGeneration)
        }
        for (const row of liveDeletes) {
          this._deleteSession('live', row.id as SessionId)
          this._forgetLive(row.id as SessionId)
        }
        for (const { entry, generation, persisted } of liveReplacements) {
          this._writeLiveSession(entry, generation, persisted)
        }
        db.exec('COMMIT')
      } catch (error: unknown) {
        /* v8 ignore next -- a BEGIN failure has no transaction to roll back; the common wrapper still reports it. */
        if (began) {
          /* v8 ignore next 5 -- ROLLBACK failure requires a SQLite double fault; the original failure remains actionable. */
          try {
            db.exec('ROLLBACK')
          } catch (_rollbackFailed) {
            // The original SQLite failure remains the actionable cause.
          }
        }
        // Rolled-back rows leave every retained projection ahead of the
        // database; the next observation rebuilds each from the complete fold.
        this._liveIndexes.clear()
        this._liveRowIds.clear()
        throw new SessionQueryError(
          `session-search reconciliation failed: ${errorMessage(error)}`,
          'SESSION_QUERY_INDEX_FAILED',
          { cause: error },
        )
      }
    }

    if (hasWrites) this._logRepairs(persistentChanges, persistedById)

    if (hasWrites || pointerChanged) this._globalGeneration += 1
    if (pointerChanged) this._persistenceEpoch += 1
    this._localGeneration = nextLocalGeneration
    this._lastPersistenceIdentity = observation.persistenceBinding.identity
    return observation.persistenceBinding
  }

  private async _observeStable(
    indexed: ReadonlyMap<SessionId, IndexedPersistedRow>,
    signal: AbortSignal | undefined,
  ): Promise<Observation> {
    for (let attempt = 0; attempt < STABLE_OBSERVATION_ATTEMPTS; attempt += 1) {
      assertNotAborted(signal)
      const persistenceBinding = this._persistenceBinding
      const persistence = persistenceBinding.service
      const initiallyLive = new Set(this.ctx.sessions.list().map(session => session.id))
      let persisted = new Map<SessionId, ObservedPersistedSession>()
      if (persistence !== undefined) {
        try {
          const canReuseIndexed = this._lastPersistenceIdentity === undefined
            || this._lastPersistenceIdentity === persistenceBinding.identity
          const listOptions = signal === undefined ? undefined : { signal }
          const before = await persistence.list(listOptions)
          assertNotAborted(signal)
          persisted = materializePersistenceSnapshots(before)
          for (const entry of persisted.values()) {
            if (canReuseIndexed && indexed.get(entry.header.id)?.revision === entry.revision) continue
            // Skip work already shadowed by a live owner. The cold read is
            // non-mutating (interrupted turns are balanced in memory only), so
            // an owner attaching after this check cannot cause side effects;
            // the live-membership retry below makes the returned observation
            // live-preferred.
            if (initiallyLive.has(entry.header.id) || this.ctx.sessions.get(entry.header.id) !== undefined) continue
            if (this._unreadable.get(entry.header.id) === entry.revision) continue
            assertNotAborted(signal)
            let loaded
            try {
              loaded = await readColdSessionLog(persistence, entry.header.id, signal)
            } catch (error: unknown) {
              // One damaged chat must not take search over every other chat down.
              if (!this._rememberUnreadable(entry.header.id, entry.revision, error)) throw error
              continue
            }
            assertNotAborted(signal)
            assertSessionHeadersCompatible(entry.header, loaded.header)
            entry.loaded = observeSession(loaded.header, loaded.inheritedEventCount, loaded.events)
          }
          assertNotAborted(signal)
          const afterSnapshots = await persistence.list(listOptions)
          assertNotAborted(signal)
          const after = materializePersistenceSnapshots(afterSnapshots)
          if (!samePersistenceSnapshots(persisted, after)) continue
          if (this._persistenceBinding !== persistenceBinding) continue
        } catch (error: unknown) {
          if (isAbort(error) || signal?.aborted) {
            throw new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED', {
              cause: error,
            })
          }
          if (this._persistenceBinding !== persistenceBinding) continue
          if (error instanceof SessionQueryError) throw error
          throw new SessionQueryError(
            `session-search persistence observation failed: ${errorMessage(error)}`,
            'SESSION_QUERY_PERSISTENCE_FAILED',
            { cause: error },
          )
        }
      }
      const live = new Map<SessionId, ObservedLiveSession>()
      for (const session of this.ctx.sessions.list()) {
        const observed = this._observeLive(session)
        const durable = persisted.get(session.id)
        if (durable !== undefined) assertSessionHeadersCompatible(observed.header, durable.header)
        live.set(session.id, observed)
      }
      if (!sameSessionIds(initiallyLive, live)) continue
      return { persistenceBinding, persisted, live }
    }
    throw new SessionQueryError(
      'session-search persistence observation did not stabilize after one retry',
      'SESSION_QUERY_PERSISTENCE_FAILED',
    )
  }

  /**
   * Report stored sessions whose durable index row this reconciliation created,
   * including a rebuilt index that previously only failed to reconcile. One line
   * per repaired session up to {@link REPAIR_LOG_LIMIT}, then one summary line.
   * @param changed - persisted sessions written by this reconciliation.
   * @param indexed - `persisted_sessions` rows that existed before this reconciliation.
   */
  private _logRepairs(
    changed: readonly ObservedPersistedSession[],
    indexed: ReadonlyMap<SessionId, IndexedPersistedRow>,
  ): void {
    const repaired = changed.filter(entry => indexed.get(entry.header.id) === undefined)
    for (const [position, entry] of repaired.entries()) {
      if (position === REPAIR_LOG_LIMIT) {
        this.ctx.logger.info(
          `session-search index repaired ${repaired.length - position} more sessions`,
        )
        break
      }
      this.ctx.logger.info(
        `session-search index repaired session "${entry.header.id}" (${entry.loaded?.documents.length ?? 0} documents)`,
      )
    }
  }

  private _mainGeneration(): number {
    const row = this._requireDb().prepare(
      'SELECT global_generation FROM search_state WHERE singleton = 1',
    ).get() as { global_generation: number }
    return row.global_generation
  }

  private _deleteSession(source: 'persisted' | 'live', id: SessionId): void {
    const db = this._requireDb()
    if (source === 'persisted') {
      db.prepare('DELETE FROM persisted_docs WHERE session_id = ?').run(id)
      db.prepare('DELETE FROM persisted_sessions WHERE id = ?').run(id)
    } else {
      db.prepare('DELETE FROM temp.live_docs WHERE session_id = ?').run(id)
      db.prepare('DELETE FROM temp.live_sessions WHERE id = ?').run(id)
    }
  }

  /**
   * Write one observed live session's rows. A complete observation replaces
   * every row; a delta updates the header row and only the appended documents
   * plus the documents whose surface classification moved.
   */
  private _writeLiveSession(entry: ObservedLiveSession, generation: number, persisted: boolean): void {
    if (entry.unchanged) {
      // Only the stored copy appeared or disappeared. Record it, or every later
      // search sees the same difference again and invalidates its own cursors.
      this._requireDb().prepare('UPDATE temp.live_sessions SET persisted = ?, generation = ? WHERE id = ?')
        .run(persisted ? 1 : 0, generation, entry.header.id)
      return
    }
    if (entry.delta === undefined) {
      this._replaceLiveSession(entry, generation, persisted)
      this._markLiveCommitted(entry.header.id)
      return
    }
    const db = this._requireDb()
    db.prepare('UPDATE temp.live_sessions SET fingerprint = ?, persisted = ?, generation = ? WHERE id = ?')
      .run(entry.fingerprint, persisted ? 1 : 0, generation, entry.header.id)
    const rowIds = this._liveRowIds.get(entry.header.id) ?? new Map<SessionSeq, number | bigint>()
    this._liveRowIds.set(entry.header.id, rowIds)
    if (entry.delta.inserts.length > 0) {
      const insert = db.prepare(`
        INSERT INTO temp.live_docs (text, session_id, seq, type, time, surface, codepoint_length)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      for (const document of entry.delta.inserts) {
        const text = sanitizeFtsText(document.text)
        const result = insert.run(
          text,
          document.sessionId,
          document.seq,
          document.type,
          document.time,
          document.surface,
          Array.from(text).length,
        )
        rowIds.set(document.seq, result.lastInsertRowid)
      }
    }
    if (entry.delta.surfaceChanges.length > 0) {
      const update = db.prepare('UPDATE temp.live_docs SET surface = ? WHERE rowid = ?')
      for (const change of entry.delta.surfaceChanges) {
        const rowId = rowIds.get(change.seq)
        /* v8 ignore next -- one indexed document keeps its rowid until the session is deleted */
        if (rowId === undefined) continue
        update.run(change.surface, rowId)
      }
    }
    this._markLiveCommitted(entry.header.id)
  }

  /** Mark one retained projection as matching the committed database rows. */
  private _markLiveCommitted(id: SessionId): void {
    const entry = this._liveIndexes.get(id)
    if (entry !== undefined) entry.committed = true
  }

  private _replacePersistedSession(
    entry: ObservedSession,
    revision: SessionPersistenceRevision,
    generation: number,
  ): void {
    this._deleteSession('persisted', entry.header.id)
    const db = this._requireDb()
    db.prepare(`
      INSERT INTO persisted_sessions
        (id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset, revision, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      ...headerBindings(entry.header, entry.inheritedEventCount),
      revision,
      generation,
    )
    const insert = db.prepare(`
      INSERT INTO persisted_docs (text, session_id, seq, type, time, surface, codepoint_length)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    for (const document of entry.documents) {
      const text = sanitizeFtsText(document.text)
      insert.run(
        text,
        document.sessionId,
        document.seq,
        document.type,
        document.time,
        document.surface,
        Array.from(text).length,
      )
    }
  }

  private _replaceLiveSession(entry: ObservedSession, generation: number, persisted: boolean): void {
    this._deleteSession('live', entry.header.id)
    const db = this._requireDb()
    db.prepare(`
      INSERT INTO temp.live_sessions
        (id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset, fingerprint, persisted, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      ...headerBindings(entry.header, entry.inheritedEventCount),
      entry.fingerprint,
      persisted ? 1 : 0,
      generation,
    )
    const insert = db.prepare(`
      INSERT INTO temp.live_docs (text, session_id, seq, type, time, surface, codepoint_length)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    const rowIds = new Map<SessionSeq, number | bigint>()
    for (const document of entry.documents) {
      const text = sanitizeFtsText(document.text)
      const result = insert.run(
        text,
        document.sessionId,
        document.seq,
        document.type,
        document.time,
        document.surface,
        Array.from(text).length,
      )
      rowIds.set(document.seq, result.lastInsertRowid)
    }
    this._liveRowIds.set(entry.header.id, rowIds)
  }

  private _querySessions(
    request: NormalizedSessionRequest,
    offset: number,
    persistenceBinding: PersistenceBinding,
  ): SearchRow[] {
    const selected = selectedDocumentsSql()
    const sessionWhere = buildSessionWhere(request.sessionFilters)
    const eventWhere = buildEventWhere(request.eventFilters)
    assertFts5OuterPredicateCount(sessionWhere.predicateCount + eventWhere.predicateCount)
    const where = [sessionWhere.sql, eventWhere.sql].filter(Boolean).join(' AND ')
    const bindings = [
      ...selectedDocumentsParams(request.query, persistenceBinding.service !== undefined),
      ...sessionWhere.params,
      ...eventWhere.params,
      request.limit + 1,
      offset,
    ]
    assertPortableBindingCount(bindings.length)
    return this._requireDb().prepare(`
      ${selected.sql},
      filtered AS (
        SELECT * FROM matched ${where.length === 0 ? '' : `WHERE ${where}`}
      ),
      ranked AS (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY session_id
          ORDER BY match_count DESC, document_length ASC, time DESC, seq DESC
        ) AS event_rank
        FROM filtered
      )
      SELECT * FROM ranked
      WHERE event_rank = 1
      ORDER BY match_count DESC, document_length ASC, time DESC, session_id ASC, seq DESC
      LIMIT ? OFFSET ?
    `).all(...bindings) as unknown as SearchRow[]
  }

  private _queryEvents(
    request: NormalizedEventRequest,
    offset: number,
    persistenceBinding: PersistenceBinding,
  ): SearchRow[] {
    const selected = selectedDocumentsSql()
    const eventWhere = buildEventWhere(request.filters)
    assertFts5OuterPredicateCount(1 + eventWhere.predicateCount)
    const where = ['session_id = ?', eventWhere.sql].filter(Boolean).join(' AND ')
    const bindings = [
      ...selectedDocumentsParams(request.query, persistenceBinding.service !== undefined),
      request.sessionId,
      ...eventWhere.params,
      request.limit + 1,
      offset,
    ]
    assertPortableBindingCount(bindings.length)
    return this._requireDb().prepare(`
      ${selected.sql}
      SELECT * FROM matched
      WHERE ${where}
      ORDER BY match_count DESC, document_length ASC, time DESC, seq DESC
      LIMIT ? OFFSET ?
    `).all(...bindings) as unknown as SearchRow[]
  }

  private _targetObservation(
    sessionId: SessionId,
    persistenceBinding: PersistenceBinding,
  ): { header: SessionHeader; generation: string } {
    const db = this._requireDb()
    const live = db.prepare(
      `SELECT
        id AS session_id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset, generation
      FROM temp.live_sessions
      WHERE id = ?`,
    ).get(sessionId) as (SessionHeaderRow & { generation: number }) | undefined
    if (live !== undefined) {
      return { header: rowHeader(live), generation: `live:${live.generation}` }
    }
    if (persistenceBinding.service !== undefined) {
      const persisted = db.prepare(
        `SELECT
          id AS session_id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset, generation
        FROM persisted_sessions
        WHERE id = ?`,
      ).get(sessionId) as (SessionHeaderRow & { generation: number }) | undefined
      if (persisted !== undefined) {
        return {
          header: rowHeader(persisted),
          generation: `persisted:${this._persistenceEpoch}:${persisted.generation}`,
        }
      }
    }
    throw new SessionQueryError(
      `session "${sessionId}" not found`,
      'SESSION_QUERY_SESSION_NOT_FOUND',
    )
  }

  private _sessionHit(row: SearchRow): SessionSearchHit {
    return {
      header: rowHeader(row),
      live: row.live === 1,
      persisted: row.persisted === 1,
      bestMatch: this._eventHit(row),
    }
  }

  private _eventHit(row: SearchRow): SessionEventSearchHit {
    return {
      sessionId: row.session_id as SessionId,
      seq: SessionSeq(row.seq),
      type: row.type as SessionEventSearchHit['type'],
      time: row.time,
      surface: row.surface as SessionEventSearchHit['surface'],
      snippet: makeSnippet(row.marked_text, this.config.snippetChars),
    }
  }

  private _requireDb(): DatabaseSync {
    /* v8 ignore next -- callers await `_ready`; this guards lifecycle misuse */
    if (this._db === undefined) throw indexClosed()
    return this._db
  }

  private _isClosed(): boolean {
    return this._closed
  }
}

/**
 * The header columns both session upserts bind, in the order their INSERT
 * lists them. The two statements differ only in what they append after these.
 * @param header - the session header being written.
 * @returns one bound value per header column.
 */
function headerBindings(
  header: SessionHeader,
  inheritedEventCount: SessionLogOffset,
): (string | number | null)[] {
  return [
    header.id,
    header.version,
    header.createdAt,
    header.cwd ?? null,
    header.parentSession ?? null,
    header.isSeeded ? inheritedEventCount : null,
    header.delegationDepth ?? null,
    header.agentPreset ?? null,
  ]
}

function selectedDocumentsSql(): { sql: string } {
  return {
    sql: `WITH candidates AS (
      SELECT
        pd.session_id AS session_id,
        ps.version AS version,
        ps.created_at AS created_at,
        ps.cwd AS cwd,
        ps.parent_session AS parent_session,
        ps.seed_length AS seed_length,
        ps.delegation_depth AS delegation_depth,
        ps.agent_preset AS agent_preset,
        0 AS live,
        1 AS persisted,
        CAST(pd.seq AS INTEGER) AS seq,
        pd.type AS type,
        CAST(pd.time AS INTEGER) AS time,
        pd.surface AS surface,
        highlight(persisted_docs, 0, ?, ?) AS marked_text,
        CAST(pd.codepoint_length AS INTEGER) AS document_length
      FROM persisted_docs AS pd
      JOIN persisted_sessions AS ps ON ps.id = pd.session_id
      WHERE persisted_docs MATCH ?
        AND ? = 1
        AND NOT EXISTS (SELECT 1 FROM temp.live_sessions AS ls WHERE ls.id = pd.session_id)
      UNION ALL
      SELECT
        ld.session_id AS session_id,
        ls.version AS version,
        ls.created_at AS created_at,
        ls.cwd AS cwd,
        ls.parent_session AS parent_session,
        ls.seed_length AS seed_length,
        ls.delegation_depth AS delegation_depth,
        ls.agent_preset AS agent_preset,
        1 AS live,
        CASE WHEN ? = 1 THEN ls.persisted ELSE 0 END AS persisted,
        CAST(ld.seq AS INTEGER) AS seq,
        ld.type AS type,
        CAST(ld.time AS INTEGER) AS time,
        ld.surface AS surface,
        highlight(live_docs, 0, ?, ?) AS marked_text,
        CAST(ld.codepoint_length AS INTEGER) AS document_length
      FROM temp.live_docs AS ld
      JOIN temp.live_sessions AS ls ON ls.id = ld.session_id
      WHERE live_docs MATCH ?
    ), matched AS (
      SELECT *,
        (
          length(CAST(marked_text AS BLOB))
          - length(CAST(replace(marked_text, ?, '') AS BLOB))
        ) / ? AS match_count
      FROM candidates
    )`,
  }
}

function selectedDocumentsParams(query: string, persistenceVisible: boolean): Array<string | number> {
  const expression = quoteFtsData(query)
  const visible = persistenceVisible ? 1 : 0
  return [
    FTS_HIGHLIGHT_START,
    FTS_HIGHLIGHT_END,
    expression,
    visible,
    visible,
    FTS_HIGHLIGHT_START,
    FTS_HIGHLIGHT_END,
    expression,
    FTS_HIGHLIGHT_START,
    Buffer.byteLength(FTS_HIGHLIGHT_START, 'utf8'),
  ]
}

function observeSession(
  header: SessionHeader,
  inheritedEventCount: SessionLogOffset,
  events: readonly SessionEvent[],
): ObservedSession {
  const detachedHeader = structuredClone(header)
  const detachedEvents = events.map(event => structuredClone(event))
  const state = buildSessionEventSearchDocumentState(detachedHeader.id, detachedEvents)
  return {
    header: detachedHeader,
    inheritedEventCount,
    documents: state.documents,
    baseline: { documents: state.documents, nodes: state.nodes, shadowed: state.shadowed },
    fingerprint: createHash('sha256')
      .update(JSON.stringify({ header: detachedHeader, inheritedEventCount, events: detachedEvents }))
      .digest('base64url'),
  }
}

function materializePersistenceSnapshots(
  snapshots: readonly SessionPersistenceSnapshot[],
): Map<SessionId, ObservedPersistedSession> {
  if (!isRuntimeArray(snapshots)) throw new Error('persistence snapshots must be an array')
  const result = new Map<SessionId, ObservedPersistedSession>()
  for (const snapshot of snapshots) {
    if (typeof snapshot.revision !== 'string') {
      throw new Error('persistence snapshot revision must be a string')
    }
    const header = structuredClone(snapshot.header)
    if (result.has(header.id)) {
      throw new Error(`persistence listed duplicate session "${header.id}"`)
    }
    result.set(header.id, { header, revision: snapshot.revision })
  }
  return result
}

function samePersistenceSnapshots(
  before: ReadonlyMap<SessionId, ObservedPersistedSession>,
  after: ReadonlyMap<SessionId, ObservedPersistedSession>,
): boolean {
  if (before.size !== after.size) return false
  for (const [id, first] of before) {
    const second = after.get(id)
    if (
      second === undefined
      || first.revision !== second.revision
      || !sameHeader(first.header, second.header)
    ) return false
  }
  return true
}

function sameSessionIds(
  before: ReadonlySet<SessionId>,
  after: ReadonlyMap<SessionId, ObservedSession>,
): boolean {
  if (before.size !== after.size) return false
  for (const id of before) {
    if (!after.has(id)) return false
  }
  return true
}

function sameHeader(a: SessionHeader, b: SessionHeader): boolean {
  return a.id === b.id
    && a.createdAt === b.createdAt
    && a.cwd === b.cwd
    && a.parentSession === b.parentSession
    && a.isSeeded === b.isSeeded
    && (a.delegationDepth ?? 0) === (b.delegationDepth ?? 0)
    && a.agentPreset === b.agentPreset
}

function rowHeader(row: SessionHeaderRow): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: row.session_id as SessionId,
    createdAt: row.created_at,
    ...row.cwd === null ? {} : { cwd: row.cwd },
    ...row.parent_session === null ? {} : { parentSession: row.parent_session as SessionId },
    isSeeded: row.seed_length !== null,
    ...row.delegation_depth === null ? {} : { delegationDepth: row.delegation_depth },
    ...row.agent_preset === null ? {} : { agentPreset: row.agent_preset },
  }
}

function page<Row, Item>(
  rows: readonly Row[],
  limit: number,
  convert: (row: Row) => Item,
  nextCursor: (offset: number) => SessionSearchCursorValue,
  offset: number,
): SessionSearchPage<Item> {
  const hasMore = rows.length > limit
  return {
    items: rows.slice(0, limit).map(convert),
    ...hasMore ? { nextCursor: nextCursor(offset + limit) } : {},
  }
}

function encodeCursor(payload: CursorPayload): SessionSearchCursorValue {
  return brandString<SessionSearchCursorValue>(Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url'))
}

function decodeCursor(
  cursor: SessionSearchCursorValue,
  instance: string,
  scope: CursorPayload['scope'],
  fingerprint: string,
  generation: string,
): number {
  let decoded: Partial<CursorPayload>
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<CursorPayload>
  } catch (error: unknown) {
    throw invalidCursor(error)
  }
  if (
    decoded.version !== 1
    || decoded.instance !== instance
    || decoded.scope !== scope
    || decoded.fingerprint !== fingerprint
    || !Number.isSafeInteger(decoded.offset)
    || decoded.offset === undefined
    || decoded.offset < 0
  ) {
    throw invalidCursor(new Error('cursor does not belong to this normalized request'))
  }
  if (decoded.generation !== generation) {
    throw new SessionQueryError(
      'session-search cursor is stale because its relevant corpus changed',
      'SESSION_QUERY_STALE_CURSOR',
    )
  }
  return decoded.offset
}

function invalidCursor(cause: unknown): SessionQueryError {
  return new SessionQueryError(
    'session-search cursor is invalid',
    'SESSION_QUERY_INVALID_CURSOR',
    { cause },
  )
}

function resolveConfig(config: Config): ResolvedConfig {
  const resolved: ResolvedConfig = {
    path: config.path,
    openAt: config.openAt ?? 'startup',
    journalMode: config.journalMode ?? 'wal',
    defaultLimit: config.defaultLimit ?? SESSION_QUERY_SQLITE_DEFAULT_LIMIT,
    maxLimit: config.maxLimit ?? SESSION_QUERY_SQLITE_MAX_LIMIT,
    snippetChars: config.snippetChars ?? SESSION_QUERY_SQLITE_SNIPPET_CHARS,
    readWindowMax: config.readWindowMax ?? SESSION_QUERY_READ_WINDOW_MAX,
    persistedReadConcurrency: config.persistedReadConcurrency
      ?? SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY,
    preparedSessionCacheSize: config.preparedSessionCacheSize
      ?? SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE,
    firstSearchWaitMs: config.firstSearchWaitMs ?? SESSION_QUERY_SQLITE_FIRST_SEARCH_WAIT_MS,
  }
  if (typeof resolved.path !== 'string' || resolved.path.trim().length === 0) {
    throw invalidConfig('path must not be blank')
  }
  const openPhases: readonly string[] = ['startup', 'first-search', 'never']
  if (!openPhases.includes(resolved.openAt)) throw invalidConfig('openAt is not supported')
  assertPageLimit('defaultLimit', resolved.defaultLimit)
  assertPageLimit('maxLimit', resolved.maxLimit)
  assertPositiveInteger('snippetChars', resolved.snippetChars)
  if (!Number.isInteger(resolved.readWindowMax) || resolved.readWindowMax < 0) {
    throw invalidConfig('readWindowMax must be a non-negative integer')
  }
  if (
    !Number.isSafeInteger(resolved.persistedReadConcurrency)
    || resolved.persistedReadConcurrency < 1
  ) {
    throw invalidConfig('persistedReadConcurrency must be a positive safe integer')
  }
  if (
    !Number.isSafeInteger(resolved.preparedSessionCacheSize)
    || resolved.preparedSessionCacheSize < 1
  ) {
    throw invalidConfig('preparedSessionCacheSize must be a positive safe integer')
  }
  if (
    !Number.isInteger(resolved.firstSearchWaitMs)
    || resolved.firstSearchWaitMs < 0
    || resolved.firstSearchWaitMs > 25_000
  ) {
    throw invalidConfig('firstSearchWaitMs must be an integer between 0 and 25000')
  }
  if (resolved.defaultLimit > resolved.maxLimit) {
    throw invalidConfig('defaultLimit must be less than or equal to maxLimit')
  }
  const journalModes: readonly string[] = ['wal', 'delete', 'truncate', 'persist']
  if (!journalModes.includes(resolved.journalMode)) throw invalidConfig('journalMode is not supported')
  return resolved
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) throw invalidConfig(`${name} must be a positive integer`)
}

function assertPageLimit(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > SQLITE_MAX_PAGE_LIMIT) {
    throw invalidConfig(`${name} must be an integer between 1 and ${SQLITE_MAX_PAGE_LIMIT}`)
  }
}

function invalidConfig(detail: string): SessionQueryError {
  return new SessionQueryError(
    `session-search SQLite config: ${detail}`,
    'SESSION_QUERY_INVALID_CONFIG',
  )
}

function indexClosed(): SessionQueryError {
  return new SessionQueryError('session-search SQLite index is closed', 'SESSION_QUERY_INDEX_FAILED')
}

function sessionNotFound(sessionId: SessionId): SessionQueryError {
  return new SessionQueryError(`session "${sessionId}" not found`, 'SESSION_QUERY_SESSION_NOT_FOUND')
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED')
  }
}

function waitWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(asError(error))
      },
    )
  })
}

function isAbort(error: unknown): boolean {
  return error instanceof SessionQueryError && error.code === 'SESSION_QUERY_ABORTED'
}

function asError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error('session-search dependency rejected with a non-Error value', { cause: error })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error'
}

function isRuntimeArray(value: unknown): boolean {
  return Array.isArray(value)
}

export default SqliteSessionQueryEngine
