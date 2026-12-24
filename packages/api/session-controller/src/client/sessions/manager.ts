/** Host catalog, durable projection caches, and explicitly retained Client instances. */

import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import { SessionSeq, type SessionId, type SessionSeqCursor } from '@deepseek-ai/dsh-session/types'
import type { SessionProjectionMap, SessionProjectionViewValues } from '@deepseek-ai/dsh-session-projection/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {
  SessionControlBaseline,
  SessionControlFrame,
  SessionIterationGroup,
  SessionProjectionHints,
  SessionGroupWindowOptions,
  SessionListArchivedFilter,
  SessionRenameValue,
  SessionRequestId,
  SessionSearchScope,
  SessionSummary,
  SessionRequestSnapshotRequest,
  SessionRequestSnapshotValue,
  SessionRevertValue,
} from '../../types.ts'
import { mergeOrderedBaseline } from '../ordered-baseline.ts'
import { isRemoteFailure } from '@deepseek-ai/dsh-api-gateway/client'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { RemoteError, type RemoteFailure, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionListEntry, TitledSessionSummary } from './lineage.ts'
import { flattenLineage } from './lineage.ts'
// Type-only merge edge: the title domain's client-namespace outlet declares
// the 'title' projection key this manager projects into list rows (and any
// useProjection('title') consumer reads). Zero value imports by construction.
import type {} from '@deepseek-ai/dsh-session-title/client'
import { Notifier } from './notifier.ts'
import { ProjectionValueStore } from './projection-store.ts'
import { Session } from './session.ts'
import type { SessionRemotes } from './remotes.ts'
import type { SessionTarget } from '../contract/sessions.ts'

/**
 * Upper bound on one explicit projection read. A transport that never settles
 * must still land the row in `error` so the UI can retry instead of spinning.
 */
const PROJECTION_READ_TIMEOUT_MS = 15_000

/** First automatic retry delay after a transient list or projection failure. */
const RETRY_BASE_DELAY_MS = 500
/** Longest automatic retry delay between attempts while a Host is unreachable. */
const RETRY_MAX_DELAY_MS = 30_000

/**
 * Remote failures that prove a Session is missing or corrupt rather than
 * temporarily unreadable. Everything else — disconnects, carrier throws, 5xx,
 * boot/maintenance refusals, timeouts, cancellations — is transient and never
 * terminal: the row keeps its loading skeleton and retries with backoff.
 */
const TERMINAL_REMOTE_CODES: ReadonlySet<string> = new Set([
  'session/not-found',
  'session-not-found',
  'session/corrupt',
  'subagent/not-found',
  'subagent/catalog-diagnostic',
  'gateway/bad-request',
  'gateway/arguments-invalid',
  'gateway/input-invalid',
  'gateway/interactions-forbidden',
  'gateway/protocol',
  'gateway/signature-invalid',
  'gateway/provider-mismatch',
  'gateway/result-invalid',
  'gateway/ambiguous-endpoint',
  'gateway/binding-invalid',
])

/** Whether a failed Remote call should be retried instead of surfaced as a terminal row error. */
export function isTransientRemoteFailure(failure: RemoteFailure): boolean {
  return !TERMINAL_REMOTE_CODES.has(failure.code)
}

/** Exponential retry delay for one-based attempt number, capped at the shared maximum. */
function retryDelay(attempt: number): number {
  return Math.min(RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1), RETRY_MAX_DELAY_MS)
}

/** Prevent Node from keeping a process alive for a detached retry timer. */
function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const candidate: unknown = timer
  if (typeof candidate === 'object' && candidate !== null && 'unref' in candidate
    && typeof (candidate as { unref?: unknown }).unref === 'function') {
    (candidate as { unref: () => void }).unref()
  }
}

function sessionSeqCursor(value: number): SessionSeqCursor {
  return value === -1 ? -1 : SessionSeq(value)
}

/** Describe one explicit projection read that exceeded its deadline. */
function projectionTimeout(sessionId: SessionId): RemoteFailure {
  return new RemoteError(
    'session/projections-unavailable',
    `session projections for "${sessionId}" timed out`,
    {},
  )
}

/** Fold an unexpected projection rejection into a retryable failure. */
function projectionFailure(error: unknown): RemoteFailure {
  return new RemoteError(
    'session/projections-unavailable',
    error instanceof Error ? error.message : String(error),
    {},
  )
}

/**
 * List arrival lifecycle, orthogonal to the pull-activity `state` axis:
 * `pending` (no successful pull yet — an empty items array means "nothing
 * arrived", not "nothing exists") → `ready` (at least one pull landed).
 * Monotone: `ready` never steps back — later pull failures and reconnect
 * re-pulls ride the `state`/`error` axis, which is where failure is modeled
 * (no `error` phase here; that would duplicate `state`).
 */
export type SessionListPhase = 'pending' | 'ready'

/** Request-local Search hit returned to sidebar search consumers. */
export interface SessionSearchResultItem {
  sessionId: SessionId
  snippet: string
  /** What matched this hit; absent reads as message content. */
  match?: 'metadata' | 'content'
  /** Host row summary carried for an unloaded hit so the result renders and opens. */
  summary?: SessionSearchResultSummary
}

/** List-row facts carried on an unloaded Search hit. */
export interface SessionSearchResultSummary {
  sessionId: SessionId
  title?: string
  updatedAt: number
  running: boolean
  blank: boolean
  parentSessionId?: SessionId
  origin?: 'subagent'
  cwd?: string
  workspaceTitle?: string
  projectionValues?: Readonly<Partial<SessionProjectionViewValues>>
}

/** Lifecycle of one Workspace-scoped list window requested by the browser. */
export type SessionWorkspaceWindowPhase = 'idle' | 'loading' | 'ready' | 'error'

/** Immutable state of one scoped group window (a Workspace or the Other group). */
export interface SessionWorkspaceWindow {
  readonly phase: SessionWorkspaceWindowPhase
  /** Whether the Host reported older rows in this scope beyond its loaded page. */
  readonly hasMore: boolean
  /** Failure from the latest scoped page pull, kept until a retry succeeds. */
  readonly error: RemoteFailure | null
  /** Archive-set filter requested for this window. */
  readonly archived: SessionListArchivedFilter
  /** Whether blank placeholder rows were excluded before pagination. */
  readonly nonBlank: boolean
  /** Exact Host total for the requested scope and filters, when reported. */
  readonly total?: number
}

/** Window state of one scoped group list request. */
interface WorkspaceWindowRecord {
  readonly key: string
  readonly queryKey: string
  archived: SessionListArchivedFilter
  nonBlank: boolean
  phase: SessionWorkspaceWindowPhase
  nextCursor: string | undefined
  hasMore: boolean
  error: RemoteFailure | null
  total: number | undefined
  inflight: Promise<void> | null
  mutations: SessionListMutation[] | null
  retryTimer: ReturnType<typeof setTimeout> | undefined
  retryAttempt: number
}

/** Immutable session-list snapshot for useSessionList. */
export interface SessionListSnapshot {
  items: readonly SessionListEntry[]
  state: 'idle' | 'loading' | 'error'
  /** Arrival lifecycle (see {@link SessionListPhase}); `state` stays the pull-activity axis. */
  phase: SessionListPhase
  error: RemoteFailure | null
  /** Whether the loaded window ends before the oldest durable Session (`loadMore` reaches it). */
  hasMore: boolean
  /** Host aggregate root-Session counts per normalized cwd, independent of the loaded window. */
  cwdCounts: Readonly<Record<string, number>>
  /** Per-Workspace scoped windows requested by the browser, keyed by Workspace id. */
  workspaceWindows: Readonly<Record<string, SessionWorkspaceWindow>>
  projectionsBySession: Readonly<Record<SessionId, SessionProjectionSnapshot>>
}

/**
 * Every projection value the store currently holds, with the summary mark
 * stripped, and the lifecycle of its explicit baseline read. This is the full
 * attached-Session set, not a list row's summary contract (see
 * `SessionListEntry.projectionValues`).
 */
export interface SessionProjectionSnapshot {
  readonly values: Readonly<Partial<SessionProjectionViewValues>>
  readonly state: 'idle' | 'loading' | 'ready' | 'migration-required' | 'error'
  readonly error: RemoteFailure | null
}

interface ProjectionInflight {
  readonly promise: Promise<void>
  readonly controller: AbortController
}

type ProjectionLoad = Omit<SessionProjectionSnapshot, 'values'>

type SessionListMutation =
  | { kind: 'upsert' | 'placeholder'; summary: SessionSummary }
  | { kind: 'remove'; sessionId: SessionId }
  | { kind: 'status'; sessionId: SessionId; running: boolean; agentAvailable: boolean }
  | { kind: 'activity'; sessionId: SessionId; updatedAt: number }
  /** Local first-send flip: the sender clears blank without waiting for a host frame. */
  | { kind: 'engaged'; sessionId: SessionId }
  /** Rows a scoped window loaded; a full refresh landing later must not drop them. */
  | { kind: 'page'; summaries: readonly SessionSummary[] }

/** Instance cluster + frame entry + the session list. */
export class SessionManager {
  private readonly sessions = new Map<SessionId, Session>()
  /** In-flight Session disposals remain here after instances leave `sessions`, so manager disposal can await quiescence. */
  private readonly sessionDisposals = new Set<Promise<void>>()
  /**
   * Accepted/running presentation must survive a later empty-history list
   * response. Host-asserted running is recorded even before a row, instance, or
   * address holds the identity — the listing that would hold it may not have
   * landed yet — while the client-local acceptance callback requires a current
   * holder, because it can arrive from a replaced or already-dropped Session.
   */
  private readonly engagedSessions = new Set<SessionId>()
  private disposed = false
  /** Per-session projection value stores, retained independently of instance arrival (the
   *  title-snapshot precedent, generalized): push frames land here whether or not the Session
   *  is instantiated (list rows read the 'title' key), and an instantiated Session adopts the
   *  same store so history-baseline seeding and frames converge on one row set. */
  private readonly projectionStores = new Map<SessionId, ProjectionValueStore>()
  private summaries: SessionSummary[] = []
  private listState: 'idle' | 'loading' | 'error' = 'idle'
  /** Arrival phase; the pending → ready edge fires on the first successful pull (see SessionListPhase). */
  private listPhase: SessionListPhase = 'pending'
  private listError: RemoteFailure | null = null
  private listInflight: Promise<void> | null = null
  /** Cursor for the next older window; absent when the loaded window ends the list. */
  private listNextCursor: string | undefined
  /** Host aggregate root-Session counts per normalized cwd from the latest list pull. */
  private listCwdCounts: Readonly<Record<string, number>> = {}
  /** Window generation; a refresh or reconnect retires in-flight next-window pulls. */
  private listGeneration = 0
  /** Active list request's mutation log; its identity also fences completion after reconnect. */
  private listMutations: SessionListMutation[] | null = null
  /** Single-flight next-window pull; `null` between pulls. */
  private loadMoreInflight: Promise<void> | null = null
  /** Per-group scoped windows requested by the browser (Workspace id or `''`). */
  private readonly workspaceWindows = new Map<string, WorkspaceWindowRecord>()
  /** Row summaries returned by Search; adopted into the list when a hit opens. */
  private readonly searchSummaries = new Map<SessionId, SessionSummary>()
  /** Query whose hits {@link searchSummaries} currently holds. */
  private searchSummariesQuery: string | undefined
  /** Workspace pulls currently collecting live mutations for replay on arrival. */
  private readonly activeWorkspacePulls = new Set<WorkspaceWindowRecord>()
  private readonly addresses = new Map<SessionId, SubagentAddress>()
  private readonly projectionLoads = new Map<SessionId, ProjectionLoad>()
  private readonly projectionInflight = new Map<SessionId, ProjectionInflight>()
  /** Pending automatic projection retry timers by Session. */
  private readonly projectionRetryTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()
  /** Consecutive automatic retry attempts per Session (reset on success or explicit re-entry). */
  private readonly projectionRetryAttempts = new Map<SessionId, number>()
  /** Pending automatic list retry timer. */
  private listRetryTimer: ReturnType<typeof setTimeout> | undefined
  /** Consecutive automatic list retry attempts. */
  private listRetryAttempt = 0
  /** Parents whose previous-generation load must reconcile against the next control baseline. */
  private pendingProjectionReconcile = new Set<SessionId>()
  /** Stores retained across a reconnect; the first fresh row block replaces their cached keys. */
  private pendingProjectionReplacement = new Set<SessionId>()


  private listSnapshotCache: SessionListSnapshot
  /** Entry-identity cache (reference stability): list rebuilds reuse the previous entry
   *  object when every field matches — wire refreshes mint all-new summary objects, so identity
   *  must be recovered by value or every SessionListItem memo misses on every refresh. */
  private entryCache = new Map<SessionId, SessionListEntry>()
  private itemsCache: readonly SessionListEntry[] = []
  private readonly notifier = new Notifier(() => {
    this.listSnapshotCache = this.buildListSnapshot()
  })

  /** @param remote - generated Remote namespaces used by catalog and history readers. */
  constructor(private readonly remote: SessionRemotes) {
    this.listSnapshotCache = this.buildListSnapshot()
  }

  /**
   * Resolve an acquisition target without materializing a Session.
   * @param target - known identity or durable direct-parent address.
   * @returns the resolved identity with its explicit or catalog-derived history route installed.
   */
  resolveTarget(target: SessionTarget): SessionId {
    const id = typeof target === 'string' ? target : target.childSessionId
    const address = typeof target === 'string' ? this.subagentAddress(id) : target
    const listed = this.summaries.some(summary => summary.sessionId === id)
    const searched = typeof target === 'string' && !listed ? this.searchSummaries.get(id) : undefined
    if (typeof target === 'string' && !this.sessions.has(id) && !listed && searched === undefined
      && address === undefined) {
      throw new Error(`sessions.retain: unknown session ${id}`)
    }
    if (searched !== undefined) {
      this.searchSummaries.delete(id)
      this.handleSessionAdded(searched)
    }
    if (address !== undefined) this.addresses.set(id, address)
    this.sessions.get(id)?.configureSubagent(address)
    return id
  }

  /**
   * Resolve an address for breadcrumb navigation without retaining transport authority.
   * @param sessionId - possible child id in received Session metadata.
   * @returns A retained address, then a catalog address, then an unknown-mode address
   *   from a listed subagent header; undefined without that evidence.
   */
  subagentAddress(sessionId: SessionId): SubagentAddress | undefined {
    const retained = this.addresses.get(sessionId)
    if (retained !== undefined) return retained
    for (const parentSessionId of this.projectionStores.keys()) {
      const child = this.projectionStores.get(parentSessionId)?.values().subagentCatalog
        ?.find(entry => entry.id === sessionId)
      if (child !== undefined && child.mode !== 'external') {
        return {
          parentSessionId,
          childSessionId: sessionId,
          mode: child.mode,
        }
      }
    }
    const summary = this.summaries.find(summary => summary.sessionId === sessionId)
    if (summary?.origin !== 'subagent' || summary.parentSessionId === undefined) return undefined
    return {
      parentSessionId: summary.parentSessionId,
      childSessionId: sessionId,
      mode: 'unknown',
    }
  }

  // ---- Instance management ----

  /**
   * Withdraw an exact Client instance before running its teardown callbacks.
   * @param sessionId - identity to withdraw.
   * @param expected - instance being released; a replacement is left untouched.
   * @returns completion of the detached instance's stream teardown.
   */
  drop(sessionId: SessionId, expected: Session): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session !== expected) return Promise.resolve()
    this.sessions.delete(sessionId)
    this.addresses.delete(sessionId)
    this.pruneEngagement(sessionId, this.retainedIds(this.summaries))
    return this.startSessionDisposal(session)
  }

  /**
   * Stop catalog requests and dispose every resident Session.
   * @returns once catalog requests and every Session stream have stopped.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    this.listMutations = null
    this.listInflight = null
    this.engagedSessions.clear()
    const reads = [...this.projectionInflight.values()]
    for (const { controller } of reads) controller.abort()
    this.projectionInflight.clear()
    this.pendingProjectionReconcile.clear()
    this.pendingProjectionReplacement.clear()
    this.clearListRetry()
    for (const record of this.workspaceWindows.values()) this.clearWindowRetry(record)
    for (const timer of this.projectionRetryTimers.values()) clearTimeout(timer)
    this.projectionRetryTimers.clear()
    this.projectionRetryAttempts.clear()
    this.searchSummaries.clear()
    await Promise.all(reads.map(read => read.promise))
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    this.addresses.clear()
    for (const session of sessions) void this.startSessionDisposal(session)
    await this.drainSessionDisposals()
  }

  private startSessionDisposal(session: Session): Promise<void> {
    const disposal = session.dispose()
    this.sessionDisposals.add(disposal)
    void disposal.then(
      () => { this.sessionDisposals.delete(disposal) },
      () => { this.sessionDisposals.delete(disposal) },
    )
    return disposal
  }

  private async drainSessionDisposals(): Promise<void> {
    while (this.sessionDisposals.size > 0) {
      await Promise.allSettled([...this.sessionDisposals])
    }
  }

  /**
   * Lazy build: return the existing instance or construct one (no auto-open —
   * the reference allocator opens history after binding the scope).
   * New instances reconcile retained metadata before returning.
   * @param sessionId - the session to get.
   * @returns the resident instance.
   */
  get(sessionId: SessionId): Session {
    let session = this.sessions.get(sessionId)
    if (session === undefined) {
      session = this.createSession(sessionId)
      this.sessions.set(sessionId, session)
      // Sync the running and blank bits from the list snapshot into the new
      // instance (consistency when the list precedes open).
      const summary = this.summaries.find(s => s.sessionId === sessionId)
      if (summary !== undefined) {
        session.handleBlank(this.effectiveBlank(summary))
        session.handleRunning(summary.running)
      } else {
        const address = this.addresses.get(sessionId)
        const child = address === undefined ? undefined : this.projectionStores.get(address.parentSessionId)?.values().subagentCatalog
          ?.find(entry => entry.id === sessionId)
        if (child !== undefined && child.mode !== 'external') {
          // A catalogued child exists only after its delegated session has
          // durable history, even though child rows do not carry `blank`.
          session.handleBlank(false)
          session.handleRunning(false)
        } else {
          // Retained metadata may have notified before this Session existed.
          session.handleBlank(true)
        }
      }
    }
    return session
  }

  private createSession(sessionId: SessionId): Session {
    const address = this.addresses.get(sessionId)
    return new Session(sessionId, this.remote, {
      ...(address === undefined ? {} : { address }),
      // The sender's local first-send flip mirrors into the list row so the
      // session surfaces (lists filter on blank) before any host frame lands.
      onEngaged: (engaged) => {
        if (this.disposed || !this.retainedIds(this.summaries).has(engaged.sessionId)) return
        // An identity already on the ledger needs no second row mutation.
        if (!this.engagedSessions.has(engaged.sessionId)) {
          this.engagedSessions.add(engaged.sessionId)
          this.recordMutation({ kind: 'engaged', sessionId: engaged.sessionId })
        }
        this.sessions.get(engaged.sessionId)?.handleBlank(false)
      },
      projections: this.projectionStore(sessionId),
    })
  }

  private effectiveBlank(summary: SessionSummary): boolean {
    return summary.blank && !this.engagedSessions.has(summary.sessionId)
  }

  /**
   * Identities an engagement may still belong to: the given list rows, resident
   * Session instances, and retained child addresses.
   * @param summaries - list rows of the caller's snapshot.
   * @returns the retained identity set.
   */
  private retainedIds(summaries: readonly SessionSummary[]): Set<SessionId> {
    const retained = new Set(summaries.map(summary => summary.sessionId))
    for (const sessionId of this.sessions.keys()) retained.add(sessionId)
    for (const sessionId of this.addresses.keys()) retained.add(sessionId)
    return retained
  }

  /**
   * Forget one engagement that no retained identity holds.
   * @param sessionId - identity whose engagement may be dropped.
   * @param retained - identities from {@link retainedIds} for the caller's snapshot.
   */
  private pruneEngagement(sessionId: SessionId, retained: ReadonlySet<SessionId>): void {
    if (!retained.has(sessionId)) this.engagedSessions.delete(sessionId)
  }

  /** Resident per-session projection store (create-on-demand; outlives instantiation). */
  private projectionStore(sessionId: SessionId): ProjectionValueStore {
    let store = this.projectionStores.get(sessionId)
    if (store === undefined) {
      store = new ProjectionValueStore()
      const projections = store
      store.subscribeAny(() => {
        // Newer history or control metadata corrects a resident Session's stale list hint.
        if (projections.values().sessionListMetadata?.blank === false) {
          this.sessions.get(sessionId)?.handleBlank(false)
        }
        this.notifier.markDirty()
      })
      this.projectionStores.set(sessionId, store)
    }
    return store
  }

  /**
   * Read projections without starting migration; retry failed or migration-deferred reads.
   * @param sessionId - Session to inspect without opening its conversation.
   * @returns completion of the current or newly started read.
   */
  refreshProjections(sessionId: SessionId): Promise<void> {
    const existing = this.projectionInflight.get(sessionId)
    if (existing !== undefined) return existing.promise
    if (this.projectionLoads.get(sessionId)?.state === 'ready') return Promise.resolve()
    this.clearProjectionRetry(sessionId, false)
    const controller = new AbortController()
    const store = this.projectionStore(sessionId)
    this.projectionLoads.set(sessionId, { state: 'loading', error: null })
    this.notifier.markDirty()
    const deadline = setTimeout(() => {
      if (this.projectionLoads.get(sessionId)?.state !== 'loading') return
      this.projectionLoads.set(sessionId, { state: 'loading', error: projectionTimeout(sessionId) })
      this.projectionInflight.delete(sessionId)
      this.scheduleProjectionRetry(sessionId)
      this.notifier.markDirty()
      controller.abort()
    }, PROJECTION_READ_TIMEOUT_MS)
    const operation = (async () => {
      try {
        const result = await this.remote.session.projections({ sessionId }, controller.signal)
        if (controller.signal.aborted) return
        if (result.ok) {
          const value = result.value
          if (value !== null) {
            switch (value.kind) {
              case 'sequenced':
                store.seed({ values: value.values, asOfSeq: sessionSeqCursor(value.asOfSeq) })
                break
              case 'migration-required':
                store.applyCached(value.values)
                if (this.pendingProjectionReplacement.delete(sessionId)) {
                  store.dropCachedExcept(new Set(Object.keys(value.values)))
                }
                break
              default:
                assertNever(value, 'session projections result')
            }
          }
          // A null read says the Session is not live, not that its durable
          // facts vanished: cached checkpoint values keep the row's catalog
          // membership (and its expanded branch) instead of collapsing it.
          this.clearProjectionRetry(sessionId, true)
          this.projectionLoads.set(sessionId, {
            state: value?.kind === 'migration-required' ? 'migration-required' : 'ready',
            error: null,
          })
        } else {
          this.recordProjectionFailure(sessionId, result.error)
        }
      } catch (error: unknown) {
        if (controller.signal.aborted) return
        const failure = isRemoteFailure(error) ? error : projectionFailure(error)
        this.recordProjectionFailure(sessionId, failure)
        if (!isRemoteFailure(error)) throw error
      } finally {
        clearTimeout(deadline)
        if (this.projectionInflight.get(sessionId)?.controller === controller) {
          this.projectionInflight.delete(sessionId)
          this.notifier.markDirty()
        }
      }
    })()
    this.projectionInflight.set(sessionId, { promise: operation, controller })
    return operation
  }

  /**
   * Record a failed projection read: a transient failure stays a loading row
   * with an automatic retry, while only a missing/corrupt Session is terminal.
   * @param sessionId - Session whose read failed.
   * @param failure - folded Remote failure.
   */
  private recordProjectionFailure(sessionId: SessionId, failure: RemoteFailure): void {
    if (isTransientRemoteFailure(failure)) {
      this.projectionLoads.set(sessionId, { state: 'loading', error: failure })
      this.scheduleProjectionRetry(sessionId)
    } else {
      this.clearProjectionRetry(sessionId, true)
      this.projectionLoads.set(sessionId, { state: 'error', error: failure })
    }
    this.notifier.markDirty()
  }

  /** Schedule one exponential-backoff retry of a transiently failed projection read. */
  private scheduleProjectionRetry(sessionId: SessionId): void {
    this.clearProjectionRetry(sessionId, false)
    if (this.disposed) return
    const attempt = (this.projectionRetryAttempts.get(sessionId) ?? 0) + 1
    this.projectionRetryAttempts.set(sessionId, attempt)
    const timer = setTimeout(() => {
      this.projectionRetryTimers.delete(sessionId)
      if (this.disposed) return
      const load = this.projectionLoads.get(sessionId)
      if (load === undefined || load.state !== 'loading') return
      void this.refreshProjections(sessionId).catch((error: unknown) => {
        console.error('[sessions] projection retry failed:', error)
      })
    }, retryDelay(attempt))
    unrefTimer(timer)
    this.projectionRetryTimers.set(sessionId, timer)
  }

  /**
   * Clear one Session's pending retry timer and optionally its attempt ladder.
   * @param sessionId - Session whose retry to clear.
   * @param resetAttempts - whether to restart backoff from the first delay.
   */
  private clearProjectionRetry(sessionId: SessionId, resetAttempts: boolean): void {
    const timer = this.projectionRetryTimers.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.projectionRetryTimers.delete(sessionId)
    }
    if (resetAttempts) this.projectionRetryAttempts.delete(sessionId)
  }

  /** Clear the pending list retry timer and optionally restart its backoff ladder. */
  private clearListRetry(resetAttempts = true): void {
    if (this.listRetryTimer !== undefined) {
      clearTimeout(this.listRetryTimer)
      this.listRetryTimer = undefined
    }
    if (resetAttempts) this.listRetryAttempt = 0
  }

  /** Schedule one exponential-backoff retry after a transient list failure. */
  private scheduleListRetry(): void {
    this.clearListRetry(false)
    if (this.disposed) return
    this.listRetryAttempt += 1
    const timer = setTimeout(() => {
      this.listRetryTimer = undefined
      if (this.disposed || this.listState !== 'loading') return
      void this.refreshList().catch((error: unknown) => {
        console.error('[sessions] list retry failed:', error)
      })
    }, retryDelay(this.listRetryAttempt))
    unrefTimer(timer)
    this.listRetryTimer = timer
  }

  /**
   * Fold one failed list pull: transient failures stay loading and retry with
   * backoff; only a terminal failure remains visible as a list error.
   * @param failure - folded Remote failure.
   */
  private recordListFailure(failure: RemoteFailure): void {
    if (isTransientRemoteFailure(failure)) {
      this.listState = 'loading'
      this.listError = null
      this.scheduleListRetry()
    } else {
      this.clearListRetry()
      this.listState = 'error'
      this.listError = failure
    }
  }

  /**
   * Retry every transiently failed projection read now (visibility return or a
   * completed list refresh).
   */
  private retryTransientProjections(): void {
    for (const [sessionId, load] of [...this.projectionLoads]) {
      if (load.state !== 'loading') continue
      this.clearProjectionRetry(sessionId, true)
      void this.refreshProjections(sessionId).catch((error: unknown) => {
        console.error('[sessions] projection retry failed:', error)
      })
    }
  }

  /**
   * Retry transient list and projection failures when the page becomes visible
   * again (laptop wake or tab return) without waiting for the next backoff step.
   */
  handleVisibilityReturn(): void {
    if (this.disposed) return
    const retryList = this.listRetryTimer !== undefined || this.listState === 'loading'
    if (retryList) {
      this.clearListRetry()
      void this.refreshList().catch((error: unknown) => {
        console.error('[sessions] list retry failed:', error)
      })
    }
    for (const record of [...this.workspaceWindows.values()]) {
      if (record.phase !== 'error' || record.error === null
        || !isTransientRemoteFailure(record.error)) continue
      this.clearWindowRetry(record)
      void this.startWindowLoad(record).catch((error: unknown) => {
        console.error('[sessions] scoped-window retry failed:', error)
      })
    }
    for (const [sessionId, load] of [...this.projectionLoads]) {
      if (load.state !== 'loading' && !this.projectionRetryTimers.has(sessionId)) continue
      this.clearProjectionRetry(sessionId, true)
      void this.refreshProjections(sessionId).catch((error: unknown) => {
        console.error('[sessions] projection retry failed:', error)
      })
    }
  }

  // ---- List API ----

  /** First-window refresh via session.list (single-flight within one Host generation). */
  refreshList(): Promise<void> {
    if (this.listInflight !== null) return this.listInflight
    this.clearListRetry(false)
    this.listState = 'loading'
    this.listError = null
    const established = this.summaries
    const mutations: SessionListMutation[] = []
    this.listMutations = mutations
    this.notifier.markDirty()
    const inflight = (async () => {
      try {
        const result = await this.remote.session.list({})
        if (this.listMutations !== mutations) return
        if (result.ok) {
          // A page with a cursor is a window, not the full catalog: established
          // rows beyond it stay until their own page or a removal frame.
          const complete = result.value.nextCursor === undefined
          const baseline: SessionSummary[] = this.listPhase === 'pending'
            ? [...result.value.items]
            : mergeOrderedBaseline(established, result.value.items, summary => summary.sessionId, !complete)
          // A removal supersedes running observed in the pull, including after re-addition.
          const removedSincePull = new Set<SessionId>()
          for (const mutation of mutations) {
            if (mutation.kind === 'remove') removedSincePull.add(mutation.sessionId)
          }
          for (const s of baseline) {
            if (s.running && !removedSincePull.has(s.sessionId)) this.engagedSessions.add(s.sessionId)
          }
          const summaries = mutations.reduce(applyMutation, baseline)
          this.summaries = summaries
          // A full list can remove identities without a removal frame.
          const retained = this.retainedIds(summaries)
          for (const sessionId of this.engagedSessions) this.pruneEngagement(sessionId, retained)
          this.clearListRetry()
          this.listState = 'idle'
          this.listPhase = 'ready'
          this.listNextCursor = result.value.nextCursor
          this.listCwdCounts = result.value.cwdCounts ?? {}
          this.listGeneration++
          for (const s of this.summaries) {
            const session = this.sessions.get(s.sessionId)
            if (session === undefined) continue
            session.handleBlank(this.effectiveBlank(s))
            session.handleRunning(s.running)
          }
          // Land each row's projection block in the per-session value store
          // (cold titles surface without opening the session). A list block is
          // partial — only the keys its source holds — so an absent key never
          // clears; how the present keys merge depends on the block's kind.
          for (const s of result.value.items) {
            if (s.projections !== undefined) this.applyListBlock(s.sessionId, s.projections)
          }
          this.dropUnlistedEpochCaches(result.value.items, result.value.nextCursor === undefined)
          this.retryTransientProjections()
        } else {
          this.recordListFailure(result.error)
        }
      } catch (error) {
        if (!isRemoteFailure(error)) throw error
        if (this.listMutations !== mutations) return
        this.recordListFailure(error)
      } finally {
        if (this.listMutations === mutations) {
          this.listMutations = null
          this.listInflight = null
          this.notifier.markDirty()
        }
      }
    })()
    this.listInflight = inflight
    // The web boot gate holds the first reveal until this window lands.
    ;(globalThis as {
      __dshBootGate?: { register?: (name: string, promise: Promise<unknown>) => void }
    }).__dshBootGate?.register?.('sessions', inflight)
    return inflight
  }

  /**
   * Append the next older window of Host Session rows. In-flight rows keep
   * their local state: a row already known is never replaced by the page, and
   * rows appended for the first time carry no conflicting local mutations.
   * A failed pull leaves the loaded window untouched for a later retry.
   * @returns completion of the current or newly started next-window pull.
   */
  loadMore(): Promise<void> {
    if (this.loadMoreInflight !== null) return this.loadMoreInflight
    const cursor = this.listNextCursor
    if (cursor === undefined) return Promise.resolve()
    const generation = this.listGeneration
    const operation = (async () => {
      try {
        const result = await this.remote.session.list({ cursor })
        // A page the window no longer points at would append stale rows.
        if (this.listGeneration !== generation) return
        if (!result.ok) return
        const known = new Set(this.summaries.map(summary => summary.sessionId))
        const appended = result.value.items.filter(item => !known.has(item.sessionId))
        if (appended.length > 0) this.summaries = [...this.summaries, ...appended]
        this.listNextCursor = result.value.nextCursor
        this.listCwdCounts = result.value.cwdCounts ?? this.listCwdCounts
        for (const s of appended) {
          const session = this.sessions.get(s.sessionId)
          if (session !== undefined) {
            session.handleBlank(s.blank)
            session.handleRunning(s.running)
          }
          // Same per-key, higher-seq-wins seeding as the first window.
          const block = s.projections
          if (block === undefined) continue
          const store = this.projectionStore(s.sessionId)
          const values = block.values as Record<string, unknown>
          for (const key of Object.keys(values)) store.apply(key, values[key], sessionSeqCursor(block.asOfSeq))
        }
      } catch (error) {
        if (!isRemoteFailure(error)) throw error
      } finally {
        this.loadMoreInflight = null
        this.notifier.markDirty()
      }
    })()
    this.loadMoreInflight = operation
    return operation
  }

  /**
   * Pull one page of a Workspace-scoped list window. The first call requests
   * the Workspace's newest matching root Sessions; later calls continue its
   * own cursor until the Host ends the list. A changed archive/blank filter
   * starts a fresh window; transient failures retry with the shared backoff.
   * @param workspaceId - Workspace whose scoped rows are needed.
   * @param options - archive visibility and blank filtering for this window.
   * @returns completion of the current or newly started Workspace pull.
   */
  loadWorkspace(workspaceId: WorkspaceId, options: SessionGroupWindowOptions = {}): Promise<void> {
    return this.loadWindow(workspaceId, options)
  }

  /**
   * Pull one page of the Ungrouped ("Other sessions") scoped list window.
   * @param options - archive visibility and blank filtering for this window.
   * @returns completion of the current or newly started Ungrouped pull.
   */
  loadUngrouped(options: SessionGroupWindowOptions = {}): Promise<void> {
    return this.loadWindow('', options)
  }

  /** Start or continue the scoped window stored under one group key. */
  private loadWindow(key: string, options: SessionGroupWindowOptions): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const archived = options.archived ?? 'include'
    const nonBlank = options.nonBlank ?? false
    const queryKey = `${archived}|${nonBlank ? '1' : '0'}`
    let record = this.workspaceWindows.get(key)
    if (record !== undefined && record.queryKey !== queryKey) {
      this.clearWindowRetry(record)
      this.activeWorkspacePulls.delete(record)
      record.mutations = null
      this.workspaceWindows.delete(key)
      record = undefined
    }
    if (record === undefined) {
      record = {
        key,
        queryKey,
        archived,
        nonBlank,
        phase: 'idle',
        nextCursor: undefined,
        hasMore: false,
        error: null,
        total: undefined,
        inflight: null,
        mutations: null,
        retryTimer: undefined,
        retryAttempt: 0,
      }
      this.workspaceWindows.set(key, record)
      this.notifier.markDirty()
    }
    if (record.inflight !== null) return record.inflight
    if (record.phase === 'ready' && !record.hasMore) return Promise.resolve()
    return this.startWindowLoad(record)
  }

  /** Perform one scoped page request for a record, scheduling retry on transient failure. */
  private startWindowLoad(record: WorkspaceWindowRecord): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.workspaceWindows.get(record.key) !== record) return Promise.resolve()
    this.clearWindowRetry(record)
    const cursor = record.nextCursor
    const mutations: SessionListMutation[] = []
    record.phase = 'loading'
    record.error = null
    record.mutations = mutations
    this.activeWorkspacePulls.add(record)
    this.notifier.markDirty()
    const request = {
      ...(record.key === '' ? { ungrouped: true } : { workspaceId: record.key as WorkspaceId }),
      rootsOnly: true,
      ...(record.archived === 'include' ? {} : { archived: record.archived }),
      ...(record.nonBlank ? { nonBlank: true } : {}),
      ...(cursor === undefined ? {} : { cursor }),
    }
    const operation = (async () => {
      try {
        const result = await this.remote.session.list(request)
        if (this.disposed || this.workspaceWindows.get(record.key) !== record) return
        if (!result.ok) {
          record.phase = 'error'
          record.error = result.error
          if (isTransientRemoteFailure(result.error)) this.scheduleWindowRetry(record)
          return
        }
        const known = new Set(this.summaries.map(summary => summary.sessionId))
        const appended = result.value.items.filter(item => !known.has(item.sessionId))
        const baseline = appended.length > 0 ? [...this.summaries, ...appended] : this.summaries
        // Replay live updates and removals that arrived while this page was in flight.
        this.summaries = mutations.reduce(applyMutation, baseline)
        if (this.listMutations !== null && appended.length > 0) {
          const loaded = new Set(appended.map(summary => summary.sessionId))
          this.listMutations.push({
            kind: 'page',
            summaries: this.summaries.filter(summary => loaded.has(summary.sessionId)),
          })
        }
        record.nextCursor = result.value.nextCursor
        record.hasMore = result.value.nextCursor !== undefined
        record.total = result.value.total
        record.phase = 'ready'
        record.error = null
        record.retryAttempt = 0
        if (result.value.cwdCounts !== undefined) this.listCwdCounts = result.value.cwdCounts
        const present = new Set(this.summaries.map(summary => summary.sessionId))
        for (const s of appended) {
          if (!present.has(s.sessionId)) continue
          const session = this.sessions.get(s.sessionId)
          if (session !== undefined) {
            session.handleBlank(s.blank)
            session.handleRunning(s.running)
          }
          if (s.projections !== undefined) this.applyListBlock(s.sessionId, s.projections)
        }
      } catch (error) {
        if (this.disposed || this.workspaceWindows.get(record.key) !== record) {
          if (!isRemoteFailure(error)) throw error
          return
        }
        if (!isRemoteFailure(error)) {
          record.phase = 'error'
          record.error = new RemoteError(
            'gateway/internal',
            error instanceof Error ? error.message : String(error),
            {},
          )
          this.scheduleWindowRetry(record)
          throw error
        }
        record.phase = 'error'
        record.error = error
        if (isTransientRemoteFailure(error)) this.scheduleWindowRetry(record)
      } finally {
        this.activeWorkspacePulls.delete(record)
        if (record.mutations === mutations) {
          record.mutations = null
          record.inflight = null
          this.notifier.markDirty()
        }
      }
    })()
    record.inflight = operation
    return operation
  }

  /** Schedule one exponential-backoff retry for a transient scoped-window failure. */
  private scheduleWindowRetry(record: WorkspaceWindowRecord): void {
    this.clearWindowRetry(record)
    if (this.disposed || this.workspaceWindows.get(record.key) !== record) return
    const attempt = record.retryAttempt + 1
    record.retryAttempt = attempt
    const timer = setTimeout(() => {
      record.retryTimer = undefined
      if (this.disposed || this.workspaceWindows.get(record.key) !== record) return
      if (record.phase !== 'error') return
      void this.startWindowLoad(record).catch((error: unknown) => {
        console.error('[sessions] scoped-window retry failed:', error)
      })
    }, retryDelay(attempt))
    unrefTimer(timer)
    record.retryTimer = timer
  }

  /** Clear one scoped window's pending retry timer and optionally reset its backoff. */
  private clearWindowRetry(record: WorkspaceWindowRecord, resetAttempts = false): void {
    if (record.retryTimer !== undefined) {
      clearTimeout(record.retryTimer)
      record.retryTimer = undefined
    }
    if (resetAttempts) record.retryAttempt = 0
  }

  /**
   * Search visible Sessions by title/id metadata or message content without
   * pulling older list windows: every Host hit carries its own row summary.
   * @param query - non-blank literal phrase.
   * @param signal - cancellation for superseded UI queries.
   * @param scope - metadata, content, or both; omission sends the legacy combined request.
   * @returns the Host result with row summaries or a folded transport error.
   */
  async search(
    query: string,
    signal: AbortSignal,
    scope: SessionSearchScope = 'all',
  ): Promise<RemoteResult<{ items: SessionSearchResultItem[]; hasMore: boolean }>> {
    // The metadata and content halves of one query settle separately, so their
    // hits accumulate; only a different query replaces them.
    if (this.searchSummariesQuery !== query) {
      this.searchSummariesQuery = query
      this.searchSummaries.clear()
    }
    const result = await this.remote.session.search(
      scope === 'all' ? { query } : { query, scope },
      signal,
    )
    if (!result.ok) return result
    if (!this.disposed && this.searchSummariesQuery === query) {
      for (const item of result.value.items) {
        if (item.summary !== undefined) this.searchSummaries.set(item.sessionId, item.summary)
      }
    }
    return {
      ok: true,
      value: {
        items: result.value.items.map(item => ({
          sessionId: item.sessionId,
          snippet: item.snippet,
          ...(item.match === undefined ? {} : { match: item.match }),
          ...(item.summary === undefined ? {} : { summary: searchResultSummary(item.summary) }),
        })),
        hasMore: result.value.hasMore,
      },
    }
  }

  /**
   * Forward one read of a Session's most recent captured model request.
   * @param request - Session identity and whether secret-bearing bodies are requested.
   * @param signal - cancellation for the capture read.
   * @returns the Host capture view or a folded transport error.
   */
  async requestSnapshot(
    request: SessionRequestSnapshotRequest,
    signal: AbortSignal,
  ): Promise<RemoteResult<SessionRequestSnapshotValue>> {
    return await this.remote.session.requestSnapshot(request, signal)
  }

  /**
   * Contract session.create; on success merge into summaries immediately (no
   * wait for the next refresh). A created session is blank by definition
   * (entity birth precedes the first message).
   * @param opts - target workspace or working directory, an optional blank Session to reuse, and an optional Agent preset.
   * @returns the create result, naming the Session the Host created or reused.
  */
  async create(
    opts: {
      workspaceId?: WorkspaceId
      cwd?: string
      sessionId?: SessionId
      agentPreset?: string
    } = {},
  ): Promise<RemoteResult<{ sessionId: SessionId }>> {
    const shared = {
      ...(opts.sessionId === undefined ? {} : { sessionId: opts.sessionId }),
      ...(opts.agentPreset === undefined ? {} : { agentPreset: opts.agentPreset }),
    }
    const payload = opts.workspaceId !== undefined
      ? { workspaceId: opts.workspaceId, ...shared }
      : { ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }), ...shared }
    const result = await this.remote.session.create(payload)
    if (result.ok) {
      this.recordMutation({ kind: 'placeholder', summary: { agentAvailable: true,
        sessionId: result.value.sessionId, updatedAt: Date.now(), running: false, blank: true,
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      } })
    } else {
      const publishedSessionId = workspaceAttachSessionId(result.error)
      // Publication precedes attachment. The error's id is a real Session,
      // so expose it immediately as Ungrouped while the caller keeps the
      // prompt buffer and decides whether to retry attachment.
      if (publishedSessionId !== undefined) {
        this.recordMutation({ kind: 'placeholder', summary: { agentAvailable: true,
          sessionId: publishedSessionId,
          updatedAt: Date.now(),
          running: false,
          blank: true,
        } })
      }
    }
    return result
  }

  /**
   * Contract session.fork; on success merge the child into summaries
   * immediately (same synchronous-addressability guarantee as create).
   * Blankness starts provisionally true so the authoritative Host summary can
   * preserve it or lower it after an exact cut before the first `turn/start`;
   * the fork has no durable source relationship. A child published before Workspace
   * attachment fails is also reconciled into the list.
   * @param opts - source session, optional exact inclusive boundary seq, and permission to start migration.
   * @returns the fork result (the child session id).
   */
  async delete(sessionId: SessionId): Promise<RemoteResult<{ deleted: true }>> {
    return await this.remote.session.delete({ sessionId })
  }

  async fork(
    opts: { sessionId: SessionId; atSeq?: SessionSeq; allowMigration?: boolean },
  ): Promise<RemoteResult<{ sessionId: SessionId }>> {
    const source = this.summaries.find(s => s.sessionId === opts.sessionId)
    const result = await this.remote.session.fork({
      sessionId: opts.sessionId,
      ...opts.atSeq === undefined ? {} : { atSeq: opts.atSeq },
      ...opts.allowMigration === undefined ? {} : { allowMigration: opts.allowMigration },
    })
    const childId = result.ok
      ? result.value.sessionId
      : workspaceAttachSessionId(result.error)
    if (childId !== undefined) {
      this.recordMutation({ kind: 'placeholder', summary: { agentAvailable: true,
        sessionId: childId, updatedAt: Date.now(), running: false, blank: true,
        ...(source?.cwd !== undefined ? { cwd: source.cwd } : {}),
      } })
    }
    return result
  }

  /**
   * Select a model for one Session (durable model-selection fold).
   * @param opts - session and the provider/model/effort selection.
   * @returns the accepted selection after Host resolution.
   */
  async selectModel(
    opts: { sessionId: SessionId; provider: string; model: string; reasoningEffort?: string },
  ): Promise<RemoteResult<{ selected: { provider: string; model: string; reasoningEffort?: string } }>> {
    return await this.remote.session.selectModel({
      sessionId: opts.sessionId,
      provider: opts.provider,
      model: opts.model,
      ...opts.reasoningEffort === undefined ? {} : { reasoningEffort: opts.reasoningEffort },
    })
  }

  /**
   * Revert the conversation from a user message: everything from `atSeq`
   * becomes reverted (hidden from the transcript and the model surface on the
   * next commit). Returns the reverted query content (text and durable
   * attachment references) for the input card.
   * @param opts - session and the user-message seq anchoring the revert.
   * @returns the host revert receipt, or the transport failure.
   */
  async revert(
    opts: { sessionId: SessionId; atSeq: number },
  ): Promise<RemoteResult<SessionRevertValue>> {
    return await this.remote.session.revert({
      sessionId: opts.sessionId,
      atSeq: opts.atSeq,
    })
  }

  /**
   * Restore reverted messages: `restoreSeq` omitted restores everything;
   * `restoreSeq` set restores that message and everything after it.
   * @param opts - session and the optional restore boundary.
   */
  async revertRestore(
    opts: { sessionId: SessionId; restoreSeq?: number },
  ): Promise<RemoteResult<{ accepted: true }>> {
    return await this.remote.session.revertRestore({
      sessionId: opts.sessionId,
      ...opts.restoreSeq === undefined ? {} : { restoreSeq: opts.restoreSeq },
    })
  }

  /**
   * List the durable iteration groups of one Session.
   * @param opts - session, optional group anchor, and listing bounds.
   * @returns the Remote result carrying the bounded groups.
   */
  async revertIterations(
    opts: { sessionId: SessionId; anchorSeq?: number; limit?: number; beforeVariantSeq?: number },
  ): Promise<RemoteResult<{ groups: readonly SessionIterationGroup[] }>> {
    return await this.remote.session.revertIterations({
      sessionId: opts.sessionId,
      ...opts.anchorSeq === undefined ? {} : { anchorSeq: opts.anchorSeq },
      ...opts.limit === undefined ? {} : { limit: opts.limit },
      ...opts.beforeVariantSeq === undefined ? {} : { beforeVariantSeq: opts.beforeVariantSeq },
    })
  }

  /**
   * Restore one iteration variant as the active version.
   * @param opts - session, target variant seq, and the client-minted request id.
   * @returns the Remote result acknowledging the queued restore.
   */
  async revertIterationRestore(
    opts: { sessionId: SessionId; variantSeq: number; requestId: SessionRequestId },
  ): Promise<RemoteResult<{ accepted: true }>> {
    return await this.remote.session.revertIterationRestore(opts)
  }

  /**
   * Resolve an active file revert conflict.
   */
  async resolveFileConflict(
    opts: {
      sessionId: SessionId
      conflictId: string
      resolution: 'keep' | 'restore' | 'recreate' | 'trash'
    },
  ): Promise<RemoteResult<{ accepted: true }>> {
    return await this.remote.session.resolveFileConflict(opts)
  }

  /**
   * Rename a Session and update its title projection without opening its history.
   * @param sessionId - Session to rename.
   * @param title - raw title text for Host normalization.
   * @returns the accepted title and event position, or the Remote failure.
   */
  async rename(sessionId: SessionId, title: string): Promise<RemoteResult<SessionRenameValue>> {
    const result = await this.remote.session.rename({ sessionId, title })
    if (result.ok) {
      this.projectionStore(sessionId).apply('title', result.value.title, SessionSeq(result.value.seq))
    }
    return result
  }

  /**
   * Merge a Host summary, replacing live state and filling missing metadata.
   * Local create/fork placeholders only fill metadata on an existing row.
   */
  private mergeSummary(summary: SessionSummary): void {
    this.recordMutation({ kind: 'upsert', summary })
  }

  /**
   * Record a host-confirmed composition switch (see ISessions.noteAgentPreset).
   * @param sessionId - the switched session.
   * @param agentPreset - the preset id the host confirmed.
   */
  noteAgentPreset(sessionId: SessionId, agentPreset: string): void {
    // Enpoi Harness: mid-session switches are allowed — preserve the session's
    // existing blank state instead of forcing blank: true (a started session
    // that switches agents must not re-appear as a blank hero seat).
    const existing = this.summaries.find(summary => summary.sessionId === sessionId)
    this.recordMutation({ kind: 'upsert', summary: {
      // A host-confirmed switch runs on a live Agent, so availability is true.
      sessionId, updatedAt: Date.now(), running: false, agentAvailable: true,
      blank: existing?.blank ?? false, agentPreset,
    } })
  }
  /** Apply immediately and retain for replay when a list response is in flight. */
  private recordMutation(mutation: SessionListMutation): void {
    if (this.disposed) return
    this.listMutations?.push(mutation)
    for (const record of this.activeWorkspacePulls) record.mutations?.push(mutation)
    this.summaries = applyMutation(this.summaries, mutation)
    this.notifier.markDirty()
  }

  // ---- Subscription API (for useSessionList) ----

  /**
   * uSES subscription entry for useSessionList.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    return this.notifier.subscribe(listener)
  }

  /**
   * Cached list snapshot (rebuilt lazily when dirty with no listeners).
   * @returns the cached reference (stable until the next flush).
   */
  getListSnapshot(): SessionListSnapshot {
    this.notifier.ensureFresh()
    return this.listSnapshotCache
  }

  /**
   * Read cached projection values for a Session that may exist only in a loaded subagent catalog.
   * @param sessionId - Session whose control or history baseline supplied projections.
   * @returns current values, or undefined before any projection store exists.
   */
  projectionValues(sessionId: SessionId): Readonly<Partial<SessionProjectionMap>> | undefined {
    return this.projectionStores.get(sessionId)?.values()
  }

  // ---- Live control and Host-event sinks ----

  /**
   * Apply a complete control baseline or one later per-event projection frame.
   * @param frame - baseline or live per-event projection change from Session Controller.
   */
  handleControlFrame(frame: SessionControlFrame): void {
    if (frame.type === 'baseline') {
      this.replaceControlBaseline(frame.value)
      return
    }
    const store = this.projectionStore(frame.sessionId)
    const seq = SessionSeq(frame.seq)
    for (const change of frame.changes) store.apply(change.key, change.val, seq)
    this.notifier.markDirty()
  }

  private replaceControlBaseline(baseline: SessionControlBaseline): void {
    const pending = this.pendingProjectionReconcile
    this.pendingProjectionReconcile = new Set()
    for (const [entry, block] of Object.entries(baseline.projections)) {
      const sessionId = entry as SessionId
      const store = this.projectionStore(sessionId)
      const asOfSeq = sessionSeqCursor(block.asOfSeq)
      store.seed({ ...block, asOfSeq })
      this.pendingProjectionReplacement.delete(sessionId)
      if (pending.delete(sessionId)) this.projectionLoads.set(sessionId, { state: 'ready', error: null })
    }
    // A parent outside the control baseline is cold or not live: one
    // conditional projection read supplies what the baseline cannot.
    for (const sessionId of pending) void this.refreshProjections(sessionId)
    this.notifier.markDirty()
  }

  /**
   * Apply one Session-list addition forwarded through `ctx.remote.$on`.
   * @param summary - current Host summary for the added Session.
   */
  handleSessionAdded(summary: SessionSummary): void {
    this.mergeSummary(summary)
    if (!this.disposed && summary.running) this.engagedSessions.add(summary.sessionId)
    this.sessions.get(summary.sessionId)?.handleBlank(this.effectiveBlank(summary))
    if (summary.projections !== undefined) this.applyListBlock(summary.sessionId, summary.projections)
  }

  /**
   * Merge one list-surface projection block by the sequence space it declares.
   * A `sequenced` block came from the Host's live registry for an attached
   * Session, so each key lands under higher-seq-wins against that Session's
   * baselines and frames. A `cached` block was viewed from the persisted
   * checkpoint by a header-only listing: its watermark is not comparable with
   * this connection's seqs, so it only fills keys no sequenced row holds.
   */
  private applyListBlock(sessionId: SessionId, block: SessionProjectionHints): void {
    const store = this.projectionStore(sessionId)
    switch (block.kind) {
      case 'sequenced': {
        const seq = sessionSeqCursor(block.asOfSeq)
        for (const [key, value] of Object.entries(block.values)) store.apply(key, value, seq)
        if (this.pendingProjectionReplacement.delete(sessionId)) {
          store.dropCachedExcept(new Set(Object.keys(block.values)))
        }
        return
      }
      case 'cached':
        store.applyCached(block.values)
        if (this.pendingProjectionReplacement.delete(sessionId)) {
          store.dropCachedExcept(new Set(Object.keys(block.values)))
        }
        return
      default:
        assertNever(block.kind, 'session list projection block kind')
    }
  }

  /**
   * Apply one Session removal forwarded through `ctx.remote.$on`.
   * @param sessionId - removed Session identity.
   */
  handleSessionRemoved(sessionId: SessionId): void {
    const durableSubagent = this.subagentAddress(sessionId) !== undefined
      || this.summaries.some(summary => summary.sessionId === sessionId && summary.origin === 'subagent')
    this.recordMutation(durableSubagent
      ? { kind: 'status', sessionId, running: false, agentAvailable: false }
      : { kind: 'remove', sessionId })
    if (durableSubagent) this.sessions.get(sessionId)?.handleRunning(false)
    else this.sessions.get(sessionId)?.handleRemoved()
    const catalog = this.projectionStores.get(sessionId)?.values().subagentCatalog
    if (!durableSubagent && (catalog === undefined || catalog.length === 0)) {
      this.projectionStores.delete(sessionId)
    }
    this.pruneEngagement(sessionId, this.retainedIds(this.summaries))
    this.projectionInflight.get(sessionId)?.controller.abort()
    this.projectionInflight.delete(sessionId)
    this.clearProjectionRetry(sessionId, true)
    this.projectionLoads.delete(sessionId)
    this.pendingProjectionReconcile.delete(sessionId)
    this.pendingProjectionReplacement.delete(sessionId)
  }

  /**
   * Apply one live Agent running-state change.
   * @param sessionId - Session whose Agent state changed.
   * @param running - current Agent running state.
   */
  handleSessionStatus(sessionId: SessionId, running: boolean): void {
    if (!this.disposed && running) this.engagedSessions.add(sessionId)
    this.recordMutation({ kind: 'status', sessionId, running, agentAvailable: true })
    this.sessions.get(sessionId)?.handleRunning(running)
  }

  /**
   * Advance Session-list activity from one user-authored durable message.
   * @param sessionId - Session whose activity changed.
   * @param updatedAt - durable message timestamp.
   */
  handleSessionActivity(sessionId: SessionId, updatedAt: number): void {
    this.recordMutation({ kind: 'activity', sessionId, updatedAt })
  }

  /**
   * Surface one live Agent failure on an already-materialized Session.
   * @param sessionId - Session whose Agent failed.
   * @param message - caller-visible failure description.
   */
  handleSessionError(sessionId: SessionId, message: string): void {
    this.sessions.get(sessionId)?.handleAgentError(message)
  }

  /**
   * Repair one re-established Host-event generation with queryable baselines.
   * Retained projection values stay visible; the next control baseline
   * reconciles covered parents without a read and only parents outside it are
   * re-read, so a dead generation's values cannot outrank the new baseline.
   * Opened Session follow streams resume independently through API Gateway.
   */
  handleConnected(): void {
    this.listMutations = null
    this.listInflight = null
    this.loadMoreInflight = null
    for (const record of this.workspaceWindows.values()) {
      this.clearWindowRetry(record)
      record.mutations = null
      record.inflight = null
    }
    this.workspaceWindows.clear()
    this.activeWorkspacePulls.clear()
    this.listNextCursor = undefined
    this.listGeneration++
    this.clearListRetry()
    for (const timer of this.projectionRetryTimers.values()) clearTimeout(timer)
    this.projectionRetryTimers.clear()
    this.projectionRetryAttempts.clear()
    void this.refreshList()
    const parents = new Set(this.projectionLoads.keys())
    for (const id of this.sessions.keys()) {
      const address = this.addresses.get(id)
      if (address !== undefined) parents.add(address.parentSessionId)
    }
    for (const { controller } of this.projectionInflight.values()) controller.abort()
    this.projectionInflight.clear()
    // Retained values stay visible through the generation switch as cached
    // values, so the next generation's baseline, frame, history page, or list
    // block replaces them instead of a stale watermark winning.
    for (const [sessionId, store] of this.projectionStores) {
      store.demote()
      this.pendingProjectionReplacement.add(sessionId)
    }
    // The next control baseline marks covered parents ready again without a read.
    for (const sessionId of parents) {
      this.projectionLoads.set(sessionId, { state: 'idle', error: null })
      this.pendingProjectionReconcile.add(sessionId)
    }
    this.notifier.markDirty()
  }

  /**
   * Drop retained previous-generation projection values whose Session the new
   * Host generation no longer lists. Only a complete list proves absence; a
   * windowed page keeps buffers for rows whose page has not loaded yet.
   * @param items - fresh list rows for this generation.
   * @param complete - whether the response covers the whole catalog.
   */
  private dropUnlistedEpochCaches(items: readonly SessionSummary[], complete: boolean): void {
    if (this.pendingProjectionReplacement.size === 0) return
    if (!complete) return
    const listed = new Set(items.map(item => item.sessionId))
    const referenced = new Set<SessionId>()
    for (const item of items) {
      for (const entry of this.projectionStores.get(item.sessionId)?.values().subagentCatalog ?? []) {
        referenced.add(entry.id)
      }
    }
    for (const [sessionId, store] of [...this.projectionStores]) {
      if (!this.pendingProjectionReplacement.has(sessionId)) continue
      if (listed.has(sessionId) || referenced.has(sessionId)
        || this.sessions.has(sessionId) || this.addresses.has(sessionId)
        || this.projectionLoads.has(sessionId) || this.pendingProjectionReconcile.has(sessionId)) continue
      this.pendingProjectionReplacement.delete(sessionId)
      this.clearProjectionRetry(sessionId, true)
      this.projectionLoads.delete(sessionId)
      store.clear()
      this.projectionStores.delete(sessionId)
    }
  }

  private buildListSnapshot(): SessionListSnapshot {
    const merged: TitledSessionSummary[] = this.summaries.map((summary) => {
      // List rows read the generic 'title' projection key (host-computed unit
      // value; there is no dedicated title frame).
      const projectionStore = this.projectionStores.get(summary.sessionId)
      const title = projectionStore?.get('title')
      const projectionValues = projectionStore?.values()
      const metadata = projectionValues?.sessionListMetadata
      return {
        ...summary,
        // Cached list hints can precede a history opening or control update.
        blank: this.effectiveBlank(summary) && metadata?.blank !== false,
        updatedAt: Math.max(summary.updatedAt, metadata?.lastPromptAt ?? 0),
        ...(typeof title === 'string' && title !== '' ? { title } : {}),
        ...(projectionValues === undefined ? {} : { projectionValues }),
      }
    })
    const fresh = flattenLineage(merged)
    const items = fresh.map((entry) => {
      const prev = this.entryCache.get(entry.sessionId)
      if (
        prev !== undefined && prev.updatedAt === entry.updatedAt && prev.running === entry.running
        && prev.blank === entry.blank
        && prev.parentSessionId === entry.parentSessionId && prev.cwd === entry.cwd
        && prev.origin === entry.origin && prev.title === entry.title && prev.depth === entry.depth
        && prev.formatStatus === entry.formatStatus
        && prev.projectionValues === entry.projectionValues
      ) return prev
      this.entryCache.set(entry.sessionId, entry)
      return entry
    })
    const itemIds = new Set(items.map(entry => entry.sessionId))
    for (const id of this.entryCache.keys()) {
      if (!itemIds.has(id)) this.entryCache.delete(id)
    }
    const sameOrder = items.length === this.itemsCache.length && items.every((e, i) => e === this.itemsCache[i])
    if (!sameOrder) this.itemsCache = items
    return {
      items: this.itemsCache,
      state: this.listState,
      phase: this.listPhase,
      error: this.listError,
      hasMore: this.listNextCursor !== undefined,
      cwdCounts: this.listCwdCounts,
      workspaceWindows: Object.fromEntries([...this.workspaceWindows].map(([key, record]) => [
        key,
        {
          phase: record.phase,
          hasMore: record.hasMore,
          error: record.error,
          archived: record.archived,
          nonBlank: record.nonBlank,
          ...(record.total === undefined ? {} : { total: record.total }),
        },
      ])),
      projectionsBySession: Object.fromEntries([...this.projectionStores].map(([sessionId, store]) => [
        sessionId,
        { values: store.values(), state: 'idle', error: null, ...this.projectionLoads.get(sessionId) },
      ])),
    }
  }
}

/** Apply one list mutation without deriving display order. */
function applyMutation(summaries: readonly SessionSummary[], mutation: SessionListMutation): SessionSummary[] {
  switch (mutation.kind) {
    case 'upsert':
    case 'placeholder': {
      const existing = summaries.find(summary => summary.sessionId === mutation.summary.sessionId)
      if (existing === undefined) return [mutation.summary, ...summaries]
      const filled: SessionSummary = {
        ...existing,
        // Blank only lowers: a stale true (session-added racing the local
        // first send) never re-hides an already-surfaced session.
        blank: existing.blank && mutation.summary.blank,
        ...(mutation.kind === 'upsert' ? {
          agentAvailable: mutation.summary.agentAvailable,
          running: mutation.summary.running,
          ...(mutation.summary.formatStatus === undefined ? {} : { formatStatus: mutation.summary.formatStatus }),
        } : {}),
        ...(existing.cwd === undefined && mutation.summary.cwd !== undefined ? { cwd: mutation.summary.cwd } : {}),
        ...(existing.parentSessionId === undefined && mutation.summary.parentSessionId !== undefined
          ? { parentSessionId: mutation.summary.parentSessionId } : {}),
        ...(existing.origin === undefined && mutation.summary.origin !== undefined
          ? { origin: mutation.summary.origin } : {}),
        ...(mutation.summary.peerParticipants === undefined
          ? {}
          : { peerParticipants: mutation.summary.peerParticipants }),
      }
      if (filled.cwd === existing.cwd && filled.parentSessionId === existing.parentSessionId
        && filled.origin === existing.origin && filled.blank === existing.blank
        && filled.agentAvailable === existing.agentAvailable && filled.running === existing.running
        && filled.formatStatus === existing.formatStatus
        && filled.peerParticipants === existing.peerParticipants
      ) return [...summaries]
      return summaries.map(summary => summary.sessionId === mutation.summary.sessionId ? filled : summary)
    }
    case 'remove':
      return summaries.filter(summary => summary.sessionId !== mutation.sessionId)
    case 'status':
      // Running converts display state; it does not establish durable history.
      return summaries.map(summary => summary.sessionId === mutation.sessionId
        && (summary.running !== mutation.running
          || summary.agentAvailable !== mutation.agentAvailable || (mutation.running && summary.blank))
        ? { ...summary, running: mutation.running, agentAvailable: mutation.agentAvailable, blank: summary.blank && !mutation.running }
        : summary)
    case 'activity':
      return summaries.map(summary => summary.sessionId === mutation.sessionId
        && mutation.updatedAt > summary.updatedAt
        ? { ...summary, updatedAt: mutation.updatedAt }
        : summary)
    case 'engaged':
      return summaries.map(summary => summary.sessionId === mutation.sessionId && summary.blank
        ? { ...summary, blank: false }
        : summary)
    case 'page': {
      const known = new Set(summaries.map(summary => summary.sessionId))
      return [...summaries, ...mutation.summaries.filter(summary => !known.has(summary.sessionId))]
    }
  }
}

/** Convert one Host list-row summary into the unloaded Search hit row. */
function searchResultSummary(row: SessionSummary): SessionSearchResultSummary {
  const title = row.projections?.values.title
  return {
    sessionId: row.sessionId,
    ...(typeof title === 'string' && title !== '' ? { title } : {}),
    updatedAt: row.updatedAt,
    running: row.running,
    blank: row.blank,
    ...(row.parentSessionId === undefined ? {} : { parentSessionId: row.parentSessionId }),
    ...(row.origin === undefined ? {} : { origin: row.origin }),
    ...(row.cwd === undefined ? {} : { cwd: row.cwd }),
    ...(row.workspaceTitle === undefined ? {} : { workspaceTitle: row.workspaceTitle }),
    ...(row.projections === undefined ? {} : { projectionValues: row.projections.values }),
  }
}

/** Temporary source-plane bridge while the Host contract and client project build independently. */
function workspaceAttachSessionId(error: RemoteFailure): SessionId | undefined {
  return error.code === 'session/workspace-attach-failed' ? error.details.sessionId : undefined
}
