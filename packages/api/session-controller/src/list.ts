/** Cold-safe Session list and search projection. */

import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { ImageAttachmentLimits } from '@deepseek-ai/dsh-attachment'
import type { Session, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import {
  SessionQueryError,
  type SessionQueryEngine,
  type SessionRecord,
  type SessionSearchCursor,
  type SessionSearchHit,
} from '@deepseek-ai/dsh-session-query'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { z } from 'zod'
import {
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
} from './types.ts'
import type {
  SessionListMetadata, SessionListRequest, SessionListValue, SessionProjectionHints,
  SessionProjectionValues, SessionSearchItem, SessionSearchScope, SessionSearchValue, SessionSummary,
} from './types.ts'

const SEARCH_PROVIDER_CALL_LIMIT = 100
const SESSION_SEARCH_QUERY_MAX_CHARS = 500
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

/**
 * Per-Session projection keys excluded from list rows. A list page carries
 * every row's title and small routing facts; these values are per-Session
 * workspace payloads (context-lens and request-header bodies, generated-title
 * input) whose measured wire size dominated the cold list (tens of KB per
 * Session). They arrive with the Session's own history opening or control
 * frames instead.
 *
 * `contextTimeline` deliberately stays IN list rows: the dsh-context Context
 * Insights dashboard derives every per-session insight (billed tokens, turns,
 * composition, cost) from that value across the rows it holds, and a
 * cross-session surface has no on-demand path to it. Excluding it left that
 * dashboard empty until each session was opened once. The list is windowed
 * (deployment page size, 50 by default), so its cost is bounded to loaded
 * pages.
 *
 * `keeperBlock` and `livingBrief` are whole-Session documents read by the
 * Watchtower only after one Session is opened (through its own projection
 * face); no list row renders them, and one long Session's copies made a
 * 50-row page exceed 380 KB. They arrive with the Session's own history,
 * control frames, or explicit projection read.
 */
const LIST_EXCLUDED_PROJECTION_KEYS: ReadonlySet<string> = new Set([
  'contextLens',
  'contextHeaders',
  'titleInput',
  'keeperBlock',
  'livingBrief',
])

/** Largest accepted page size; a client may ask for any window up to the full catalog. */
const SESSION_LIST_PAGE_SIZE_MAX = 500

/** Opaque scoped-window cursor prefix; the token names an immutable page snapshot. */
const SCOPED_CURSOR_PREFIX = 'w:'
/** Scoped snapshot lifetime; a cursor older than this restarts its window. */
const SCOPED_WINDOW_TTL_MS = 10 * 60_000
/** Maximum remembered scoped snapshots in one Host process. */
const SCOPED_WINDOW_LIMIT = 64

/** One catalog row before the page's wire values are materialized. */
interface ListOrderRow {
  readonly header: SessionHeader
  /** Attached Session when live; absent for persisted rows. */
  readonly session: Session | undefined
  /** Persistence format status of a persisted row, when the catalog reported one. */
  readonly formatStatus?: SessionRecord['formatStatus']
  readonly updatedAt: number
}

interface WorkspaceContext {
  readonly identities: Map<SessionId, { readonly workspaceId: WorkspaceId; readonly workspaceTitle: string }>
  readonly workspaces: ReadonlyMap<WorkspaceId, { readonly path: string }>
  readonly workspacePaths: ReadonlySet<string>
  readonly archived: ReadonlySet<SessionId>
}

const imageLimitsSchema = z.object({
  maxImageBytes: z.number().int().positive(),
  maxImagesPerMessage: z.number().int().positive(),
  maxMessageImageBytes: z.number().int().positive(),
  maxImagePixels: z.number().int().positive(),
  maxImageDimension: z.number().int().positive(),
  mediaTypes: z.array(z.string()),
}) as unknown as z.ZodType<ImageAttachmentLimits>

/**
 * Return the longest prefix containing at most `maximum` Unicode code points.
 * @param value - source text.
 * @param maximum - maximum number of Unicode code points.
 * @returns the source text or its longest allowed prefix.
 */
export function truncateUnicodeCodePoints(value: string, maximum: number): string {
  let count = 0
  let end = 0
  for (const codePoint of value) {
    if (count === maximum) return value.slice(0, end)
    count++
    end += codePoint.length
  }
  return value
}

/** Owns list projection registration, bounded cold summaries, and authorized search. */
export class ApiSessionList {
  private cachedOrdered: { rows: ListOrderRow[]; expiresAt: number } | undefined
  private listInFlight: Promise<ListOrderRow[]> | undefined
  /** Peer devices already announced per attached Session. */
  private readonly peerParticipants = new WeakMap<Session, readonly string[]>()
  /** Immutable scoped-window id order keyed by the cursor token that carries it. */
  private readonly scopedWindows = new Map<string, { readonly ids: readonly SessionId[]; expiresAt: number }>()

  /**
   * @param ctx - Host context carrying Session, query, persistence, and projection services.
   * @param workSliceMs - resolved positive integral list-work budget in milliseconds.
   * @param pageSize - default rows per list page, from the deployment's `listPageSize`.
   */
  constructor(
    private readonly ctx: Context,
    private readonly workSliceMs = 16,
    private readonly pageSize = 50,
  ) {
    ctx.effect(() => {
      const offCreated = ctx.on('session/created', () => { this.invalidateCache() })
      const offDisposed = ctx.on('session/disposed', () => { this.invalidateCache() })
      const offEvent = ctx.on('session/event', () => { this.invalidateCache() })
      return () => {
        offCreated()
        offDisposed()
        offEvent()
      }
    })
    // Announce a newly seen peer participant from the registry's own change
    // feed: the value handed to this listener is the post-fold view, so the
    // refreshed summary can never be emitted before `sessionListMetadata`
    // reflects the peer prompt (the raw `session/event` listener could run
    // before the projection's own fold turn).
    ctx.effect(() => ctx.sessionProjections.onEventChanged((session, changes) => {
      const change = changes.find(entry => entry.key === 'sessionListMetadata')
      if (change === undefined) return
      const next = peerParticipantsOf(change.val)
      const previous = this.peerParticipants.get(session)
      if (previous !== undefined && sameParticipants(previous, next)) return
      this.peerParticipants.set(session, next)
      if (next.length === 0) return
      ctx.emit('api-session/added', this.summaryFor(session))
    }), 'api-session.list: peer participant announcements')
    ctx.inject(['attachments'], (attachmentCtx) => {
      ctx.sessionProjections.register<'imageLimits', null>({
        key: 'imageLimits',
        stateSchema: z.null(),
        init: () => null,
        apply: state => state,
        wire: {
          viewSchema: imageLimitsSchema,
          view: () => attachmentCtx.attachments.imageLimits,
          // The client needs the limits on an opened Session, but each list
          // row must not repeat them.
          summary: false,
        },
        stateVersion: 1,
      })
    })
  }

  /**
   * Acquire any projection reader this list depends on. Registrations happen in
   * the constructor, so this only makes the readiness step explicit for Hosts
   * that await controller initialization.
   * @returns when list reads are ready.
   */
  initialize(): Promise<void> {
    return Promise.resolve()
  }

  /**
   * Build one current attached-Session summary.
   * Blankness and recency come from `sessionQuery.getListMetadata`; projection
   * hints carry every summary key computed through `snapshot`. The first call
   * for a Session computes these projections over its whole in-memory log, and
   * later calls advance them incrementally. The metadata read and the hint with
   * the same key come from one cell; the metadata read does not depend on any
   * other unit's view.
   * @param session - attached Session to summarize.
   * @returns current list metadata and available projections.
   */
  summaryFor(session: Session): SessionSummary {
    const metadata = this.ctx.sessionQuery.getListMetadata(session)
    const projections = this.projectionsFor(session.header, session)
    return {
      sessionId: session.id,
      updatedAt: updatedAt(session.header, metadata),
      agentAvailable: this.ctx.agents.get(session.id)?.session === session,
      formatStatus: 'current',
      running: this.ctx.agents.get(session.id)?.status === 'running',
      blank: metadata.blank,
      ...(metadata.peerParticipants === undefined ? {} : { peerParticipants: metadata.peerParticipants }),
      ...listFields(session.header),
      ...(projections === undefined ? {} : { projections }),
    }
  }

  /** Invalidate the cached ordering on any session lifecycle mutation. */
  invalidateCache(): void {
    this.cachedOrdered = undefined
  }

  /**
   * Read one newest-first window of visible attached and persisted Sessions
   * without activating an Agent. Heavy per-Session projections are excluded
   * from rows (see {@link LIST_EXCLUDED_PROJECTION_KEYS}); the cursor offsets
   * into the ordered catalog.
   * @param request - optional continuation cursor and page size.
   * @param signal - optional cancellation for persistence reads.
   * @returns the page's Session summaries plus a cursor when older rows remain.
   */
  async list(request: SessionListRequest | AbortSignal = {}, signal?: AbortSignal): Promise<SessionListValue> {
    if (isAbortSignal(request)) {
      signal = request
      request = {}
    }
    const limit = listLimit(request.limit, this.pageSize)
    signal?.throwIfAborted()
    if (request.workspaceId !== undefined && request.ungrouped === true) {
      throw new RemoteError('gateway/bad-request', 'session list cannot combine workspaceId with ungrouped', {})
    }
    const archivedFilter = request.archived ?? 'include'
    const requestedArchived: string = archivedFilter
    if (requestedArchived !== 'include' && requestedArchived !== 'exclude' && requestedArchived !== 'only') {
      throw new RemoteError('gateway/bad-request', 'session list archived filter must be "include", "exclude", or "only"', {})
    }
    const workspaceId = request.workspaceId
    const context = this.workspaceContext()
    const workspace = workspaceId === undefined ? undefined : context.workspaces.get(workspaceId)
    if (workspaceId !== undefined && workspace === undefined) {
      return { items: [], total: 0 }
    }
    const workspacePath = workspace?.path
    const scoped = workspaceId !== undefined || request.ungrouped === true || request.rootsOnly === true
      || request.archived !== undefined || request.nonBlank === true
    const orderedRows = await this.getOrderedRows(signal)
    signal?.throwIfAborted()
    const filtered = orderedRows.filter((row) => {
      if (request.rootsOnly === true && row.header.origin === 'subagent') return false
      if (request.nonBlank === true && this.rowBlank(row)) return false
      if (archivedFilter === 'exclude' && context.archived.has(row.header.id)) return false
      if (archivedFilter === 'only' && !context.archived.has(row.header.id)) return false
      if (workspaceId !== undefined) {
        const identity = context.identities.get(row.header.id)
        if (identity !== undefined) return identity.workspaceId === workspaceId
        // The sidebar display-attaches an unaccounted Session whose exact cwd
        // is this Workspace's root; keep that row in the Workspace's window.
        return workspacePath !== undefined && row.header.cwd !== undefined
          && normalizeCwdKey(row.header.cwd) === normalizeCwdKey(workspacePath)
      }
      if (request.ungrouped === true) {
        if (context.identities.has(row.header.id)) return false
        const cwd = row.header.cwd
        // An exact Workspace-root cwd is display-attached to that Workspace in
        // the sidebar, so the Other window must not also carry it.
        return cwd === undefined || !context.workspacePaths.has(normalizeCwdKey(cwd))
      }
      return true
    })

    let yieldDeadline = performance.now() + this.workSliceMs
    const yieldBetweenRows = async (): Promise<void> => {
      if (performance.now() < yieldDeadline) return
      await scheduler.yield()
      signal?.throwIfAborted()
      yieldDeadline = performance.now() + this.workSliceMs
    }
    if (scoped) {
      return await this.scopedList(filtered, orderedRows, request, context, limit, signal, yieldBetweenRows)
    }
    const offset = listOffset(request.cursor)
    const window: SessionSummary[] = []
    for (const row of filtered.slice(offset, offset + limit)) {
      signal?.throwIfAborted()
      window.push(this.summaryForRow(row, context.identities))
      await yieldBetweenRows()
    }
    signal?.throwIfAborted()
    const nextOffset = offset + window.length
    return {
      items: window,
      ...(nextOffset < filtered.length ? { nextCursor: String(nextOffset) } : {}),
      cwdCounts: this.cwdCounts(orderedRows),
    }
  }

  /**
   * Page one scoped window over an immutable id snapshot so a Session that is
   * updated, archived, or removed between pages cannot shift another row out
   * of the window. Each page materializes rows from the current filtered
   * catalog; the snapshot only fixes order and membership.
   * @param filtered - currently matching scoped rows.
   * @param orderedRows - complete catalog for the unchanged cwd aggregate.
   * @param request - scoped list request.
   * @param context - Workspace identity and archive sets.
   * @param limit - page size.
   * @param signal - optional cancellation.
   * @param yieldBetweenRows - work-slice yield callback.
   * @returns the page, its snapshot cursor, exact total, and cwd aggregate.
   */
  private async scopedList(
    filtered: readonly ListOrderRow[],
    orderedRows: readonly ListOrderRow[],
    request: SessionListRequest,
    context: WorkspaceContext,
    limit: number,
    signal: AbortSignal | undefined,
    yieldBetweenRows: () => Promise<void>,
  ): Promise<SessionListValue> {
    const sorted = [...filtered].sort((left, right) =>
      right.updatedAt - left.updatedAt
      || String(left.header.id).localeCompare(String(right.header.id)))
    const parsed = parseScopedCursor(request.cursor)
    let token: string
    let ids: readonly SessionId[]
    let offset: number
    const existing = parsed?.token === undefined ? undefined : this.scopedWindow(parsed.token)
    if (existing !== undefined && parsed !== undefined) {
      token = parsed.token as string
      ids = existing.ids
      offset = parsed.offset
    } else {
      token = randomUUID()
      ids = sorted.map(row => row.header.id)
      offset = parsed?.offset ?? 0
      this.scopedWindows.set(token, { ids, expiresAt: Date.now() + SCOPED_WINDOW_TTL_MS })
      this.pruneScopedWindows()
    }
    if (offset > ids.length) offset = ids.length
    const byId = new Map(sorted.map(row => [row.header.id, row]))
    const positions = ids.slice(offset, offset + limit)
    const window: SessionSummary[] = []
    for (const id of positions) {
      signal?.throwIfAborted()
      const row = byId.get(id)
      if (row !== undefined) window.push(this.summaryForRow(row, context.identities))
      await yieldBetweenRows()
    }
    signal?.throwIfAborted()
    const nextOffset = offset + positions.length
    let total = 0
    for (const id of ids) if (byId.has(id)) total += 1
    return {
      items: window,
      ...(nextOffset < ids.length ? { nextCursor: `${SCOPED_CURSOR_PREFIX}${token}:${String(nextOffset)}` } : {}),
      cwdCounts: this.cwdCounts(orderedRows),
      total,
    }
  }

  /** Read one live scoped-window snapshot, discarding an expired entry. */
  private scopedWindow(token: string): { readonly ids: readonly SessionId[]; expiresAt: number } | undefined {
    const snapshot = this.scopedWindows.get(token)
    if (snapshot === undefined) return undefined
    if (snapshot.expiresAt <= Date.now()) {
      this.scopedWindows.delete(token)
      return undefined
    }
    return snapshot
  }

  /** Keep the scoped-window snapshot map bounded; oldest entries go first. */
  private pruneScopedWindows(): void {
    const now = Date.now()
    for (const [token, snapshot] of this.scopedWindows) {
      if (snapshot.expiresAt <= now) this.scopedWindows.delete(token)
    }
    while (this.scopedWindows.size > SCOPED_WINDOW_LIMIT) {
      const oldest = this.scopedWindows.keys().next().value
      if (oldest === undefined) break
      this.scopedWindows.delete(oldest)
    }
  }

  /**
   * Snapshot the Workspace registry into identity, root-path, and archive sets
   * for one list request. A missing registry yields empty sets rather than
   * failing embedded listings.
   * @returns detached Workspace lookup and archive facts.
   */
  private workspaceContext(): WorkspaceContext {
    const identities = new Map<SessionId, { readonly workspaceId: WorkspaceId; readonly workspaceTitle: string }>()
    const workspaces = new Map<WorkspaceId, { readonly path: string }>()
    const workspacePaths = new Set<string>()
    let archived: ReadonlySet<SessionId> = new Set()
    try {
      const registry = this.ctx.get('workspaceRegistry')
      if (registry === undefined) return { identities, workspaces, workspacePaths, archived }
      for (const workspace of registry.list()) {
        workspaces.set(workspace.id, { path: workspace.path })
        workspacePaths.add(normalizeCwdKey(workspace.path))
        for (const sessionId of workspace.sessionIds) {
          identities.set(sessionId, { workspaceId: workspace.id, workspaceTitle: workspace.title })
        }
      }
      archived = new Set(registry.archivedSessionIds)
    } catch (error) {
      this.ctx.logger.warn(`api-session.list: workspace identity failed; serving rows without it: ${String(error)}`)
    }
    return { identities, workspaces, workspacePaths, archived }
  }

  /**
   * Read the cached newest-first catalog order, sharing the bounded in-flight
   * pull and the short SWR cache with list windows.
   * @param signal - optional cancellation for persistence reads.
   * @returns complete ordered catalog rows without materialized page values.
   */
  private async getOrderedRows(signal: AbortSignal | undefined): Promise<ListOrderRow[]> {
    signal?.throwIfAborted()
    const fetchOrdered = async (): Promise<ListOrderRow[]> => {
      const records = await this.ctx.sessionQuery.listSessions(signal)
      signal?.throwIfAborted()
      // Ordering reads only the list-metadata cut; full wire values are
      // materialized for the page's rows alone (validating every cached value of
      // every Session made cold listing CPU-bound, not wire-bound).
      const ordered: ListOrderRow[] = []
      let yieldDeadline = performance.now() + this.workSliceMs
      for (const record of records) {
        signal?.throwIfAborted()
        const live = this.ctx.sessions.get(record.header.id)
        if (live !== undefined) {
          ordered.push({
            header: live.header,
            session: live,
            updatedAt: updatedAt(live.header, this.liveListMetadata(live)),
          })
        } else if (record.header.cwd !== undefined) {
          ordered.push({
            header: record.header,
            session: undefined,
            ...(record.formatStatus === undefined ? {} : { formatStatus: record.formatStatus }),
            updatedAt: updatedAt(record.header, this.coldListMetadata(record.header)),
          })
        }
        // Every record — including a skipped cwd-less cold row — spends its
        // classification work against the same budget.
        if (performance.now() >= yieldDeadline) {
          await scheduler.yield()
          signal?.throwIfAborted()
          yieldDeadline = performance.now() + this.workSliceMs
        }
      }
      ordered.sort((left, right) => right.updatedAt - left.updatedAt)
      return ordered
    }
    const now = Date.now()
    if (this.cachedOrdered !== undefined && now < this.cachedOrdered.expiresAt) {
      return this.cachedOrdered.rows
    }
    if (this.listInFlight !== undefined) {
      if (signal === undefined) return await this.listInFlight
      return await Promise.race([
        this.listInFlight,
        new Promise<never>((_, reject) => {
          if (signal.aborted) reject(signal.reason)
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        }),
      ])
    }
    const execution = fetchOrdered()
    this.listInFlight = execution
    try {
      const orderedRows = await execution
      this.cachedOrdered = { rows: orderedRows, expiresAt: Date.now() + 2000 }
      return orderedRows
    } finally {
      if (this.listInFlight === execution) this.listInFlight = undefined
    }
  }

  /**
   * Materialize one list row with its heavy values stripped and Workspace identity attached.
   * @param row - ordered catalog row.
   * @param workspaceOf - detached Session-to-Workspace identity map.
   * @returns the wire summary for a list or search hit.
   */
  private summaryForRow(
    row: ListOrderRow,
    workspaceOf: ReadonlyMap<SessionId, { readonly workspaceId: WorkspaceId; readonly workspaceTitle: string }>,
  ): SessionSummary {
    const summary = row.session === undefined ? this.summarizeCold(row) : this.summaryFor(row.session)
    const identity = workspaceOf.get(summary.sessionId)
    return identity === undefined ? listRow(summary) : { ...listRow(summary), ...identity }
  }

  /**
   * Aggregate visible root Sessions per cwd from the already-ordered catalog.
   * Cheap: reads only headers and the registry archive set, never histories.
   * Subagent-origin rows and archived rows are excluded so the counts match
   * the default sidebar grouping.
   * @param rows - the complete ordered catalog.
   * @returns counts keyed by normalized cwd.
   */
  private cwdCounts(rows: readonly ListOrderRow[]): Readonly<Record<string, number>> {
    let archived: ReadonlySet<SessionId> = new Set()
    try {
      archived = new Set(this.ctx.get('workspaceRegistry')?.archivedSessionIds ?? [])
    } catch (error) {
      this.ctx.logger.warn(`api-session.list: cwd counts could not read the archive set: ${String(error)}`)
    }
    const counts: Record<string, number> = {}
    for (const row of rows) {
      const cwd = row.header.cwd
      if (cwd === undefined || cwd === '') continue
      if (row.header.origin === 'subagent' || archived.has(row.header.id)) continue
      const key = normalizeCwdKey(cwd)
      counts[key] = (counts[key] ?? 0) + 1
    }
    return counts
  }

  /** List-metadata cut for one attached Session (ordering reads no other key). */
  private liveListMetadata(session: Session): SessionListMetadata | undefined {
    try {
      return this.ctx.sessionProjections
        .cachedSnapshot(session, ['sessionListMetadata'])
        ?.values.sessionListMetadata as SessionListMetadata | undefined
    } catch (error) {
      this.ctx.logger.warn(
        `api-session.list: list metadata for "${session.id}" failed; ordering by creation time: ${String(error)}`,
      )
      return undefined
    }
  }

  /** List-metadata cut for one persisted Session (ordering reads no other key). */
  private coldListMetadata(header: SessionHeader): SessionListMetadata | undefined {
    try {
      const cache = this.ctx.get('sessionProjectionCache')
      if (cache === undefined || header.isSeeded) return undefined
      const block = cache.cachedSnapshot(header, ['sessionListMetadata'])
        ?? cache.cachedPredecessorTitle(header)
      return block?.values.sessionListMetadata as SessionListMetadata | undefined
    } catch (error) {
      this.ctx.logger.warn(
        `api-session.list: list metadata for "${header.id}" failed; ordering by creation time: ${String(error)}`,
      )
      return undefined
    }
  }

  /**
   * Map each accounted Session id to the Workspace identity `workspace.list`
   * and `workspace.follow` report. Membership is the registry's canonical-cwd
   * accounting, the same ordered `sessionIds` the Web sidebar renders, so a
   * row's workspace id always matches the Workspace that lists it. A missing
   * registry (embedded deployments) yields no identity rather than failing the
   * list.
   * @returns detached Session-to-Workspace identity rows.
   */
  private workspaceIdentity(): Map<SessionId, {
    readonly workspaceId: WorkspaceId
    readonly workspaceTitle: string
  }> {
    return this.workspaceContext().identities
  }

  private summarizeCold({ header, formatStatus }: { readonly header: SessionHeader; readonly formatStatus?: SessionRecord['formatStatus'] }): SessionSummary {
    const projections = this.projectionsFor(header, undefined)
    const metadata = projections?.values.sessionListMetadata
    return {
      sessionId: header.id,
      updatedAt: updatedAt(header, metadata),
      agentAvailable: false,
      ...(formatStatus === undefined ? {} : { formatStatus }),
      running: false,
      // A large, metadata-less, or inaccessible cache miss remains unknown and visible.
      blank: metadata?.blank ?? false,
      ...(metadata?.peerParticipants === undefined ? {} : { peerParticipants: metadata.peerParticipants }),
      ...listFields(header),
      ...(projections === undefined ? {} : { projections }),
    }
  }

  /**
   * Search visible Sessions by title/id metadata, message content, or both
   * without activating an Agent. Metadata matches read the cached catalog and
   * return row summaries; content matches use the mounted query backend.
   * @param query - literal query; trimmed and bounded by the wire contract.
   * @param signal - cancellation for list and search reads.
   * @param scope - which sources to search; defaults to both for older callers.
   * @returns authorized bounded Session search results.
   */
  async search(
    query: string,
    signal: AbortSignal,
    scope: SessionSearchScope = 'all',
  ): Promise<SessionSearchValue> {
    const normalizedQuery = normalizeSearchQuery(query)
    const requestedScope: string = scope
    if (requestedScope !== 'all' && requestedScope !== 'metadata' && requestedScope !== 'content') {
      throw new RemoteError(
        'gateway/bad-request',
        'session search scope must be "all", "metadata", or "content"',
        {},
      )
    }
    signal.throwIfAborted()
    const provider = this.ctx.get('sessionQuery')
    if (provider === undefined) {
      throw new RemoteError(
        'gateway/internal',
        'session search is unavailable: this deployment does not mount @deepseek-ai/dsh-session-query',
        {},
      )
    }
    try {
      if (scope === 'metadata') return await this.searchMetadata(normalizedQuery, signal)
      if (scope === 'content') return await this.searchContent(provider, normalizedQuery, signal)
      const [metadata, content] = await Promise.all([
        this.searchMetadata(normalizedQuery, signal),
        this.searchContent(provider, normalizedQuery, signal),
      ])
      const seen = new Set<SessionId>()
      const items: SessionSearchItem[] = []
      for (const item of [...metadata.items, ...content.items]) {
        if (seen.has(item.sessionId)) continue
        seen.add(item.sessionId)
        items.push(item)
      }
      const hasMore = metadata.hasMore || content.hasMore || items.length > SESSION_SEARCH_RESULT_LIMIT
      return { items: items.slice(0, SESSION_SEARCH_RESULT_LIMIT), hasMore }
    } catch (error: unknown) {
      signal.throwIfAborted()
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_ABORTED') {
        throw new RemoteError('gateway/cancelled', 'session search was aborted', {})
      }
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_INDEXING') {
        throw new RemoteError('session/search-indexing', 'session search index is building; retry shortly', {})
      }
      if (error instanceof RemoteError) throw error
      throw new RemoteError('gateway/internal', `session search failed: ${String(error)}`, {})
    }
  }

  /**
   * Match visible title and Session-id query terms against the cached catalog.
   * @param query - normalized literal query terms.
   * @param signal - cancellation for the ordered catalog read.
   * @returns bounded metadata hits with row summaries.
   */
  private async searchMetadata(query: string, signal: AbortSignal): Promise<SessionSearchValue> {
    const rows = await this.getOrderedRows(signal)
    signal.throwIfAborted()
    const workspaceOf = this.workspaceIdentity()
    const matches: Array<{ readonly row: ListOrderRow; readonly score: number }> = []
    let yieldDeadline = performance.now() + this.workSliceMs
    for (const row of rows) {
      signal.throwIfAborted()
      if (row.header.origin !== 'subagent' && !this.rowBlank(row)) {
        const identity = workspaceOf.get(row.header.id)
        const score = metadataMatchScore(query, [
          this.rowTitle(row),
          String(row.header.id),
          identity?.workspaceTitle,
          cwdLabel(row.header.cwd),
        ])
        if (score !== undefined) matches.push({ row, score })
      }
      if (performance.now() >= yieldDeadline) {
        await scheduler.yield()
        signal.throwIfAborted()
        yieldDeadline = performance.now() + this.workSliceMs
      }
    }
    matches.sort((left, right) =>
      right.score - left.score
      || right.row.updatedAt - left.row.updatedAt
      || String(left.row.header.id).localeCompare(String(right.row.header.id)))
    return {
      items: matches.slice(0, SESSION_SEARCH_RESULT_LIMIT).map(({ row }) => ({
        sessionId: row.header.id,
        snippet: '',
        match: 'metadata' as const,
        summary: this.summaryForRow(row, workspaceOf),
      })),
      hasMore: matches.length > SESSION_SEARCH_RESULT_LIMIT,
    }
  }

  /**
   * Search visible message content without activating any matching Session.
   * @param provider - mounted session query backend.
   * @param normalizedQuery - validated literal query.
   * @param signal - cancellation for list and search reads.
   * @returns authorized bounded content hits with row summaries.
   */
  private async searchContent(
    provider: SessionQueryEngine,
    normalizedQuery: string,
    signal: AbortSignal,
  ): Promise<SessionSearchValue> {
    const visible = await provider.listSessions(signal)
    signal.throwIfAborted()
    const visibleIds = new Set(visible
      .filter(record => record.header.cwd !== undefined)
      .map(record => record.header.id))
    if (visibleIds.size === 0) return { items: [], hasMore: false }
    const workspaceOf = this.workspaceIdentity()
    const authorized: SessionSearchItem[] = []
    const acceptedIds = new Set<SessionId>()
    const seenCursors = new Set<SessionSearchCursor>()
    let cursor: SessionSearchCursor | undefined
    let providerCalls = 0
    let pageLimit = SESSION_SEARCH_RESULT_LIMIT
    while (authorized.length <= SESSION_SEARCH_RESULT_LIMIT) {
      signal.throwIfAborted()
      if (providerCalls >= SEARCH_PROVIDER_CALL_LIMIT) {
        throw new Error(`session search provider exceeded the ${SEARCH_PROVIDER_CALL_LIMIT}-call work budget`)
      }
      providerCalls++
      const requestedCursor = cursor
      const requestedLimit = pageLimit
      let page
      try {
        page = await provider.searchSessions({
          query: normalizedQuery,
          eventFilters: [
            { kind: 'type', values: ['user/message', 'assistant/message'] },
            { kind: 'surface', values: ['current'] },
          ],
          limit: requestedLimit,
          ...(requestedCursor === undefined ? {} : { cursor: requestedCursor }),
        }, { signal })
        signal.throwIfAborted()
      } catch (error: unknown) {
        signal.throwIfAborted()
        if (requestedCursor === undefined
          && error instanceof SessionQueryError
          && error.code === 'SESSION_QUERY_INVALID_LIMIT'
          && requestedLimit > 1) {
          pageLimit = Math.max(1, Math.floor(requestedLimit / 2))
          continue
        }
        if (requestedCursor !== undefined
          && error instanceof SessionQueryError
          && error.code === 'SESSION_QUERY_STALE_CURSOR') {
          authorized.length = 0
          acceptedIds.clear()
          seenCursors.clear()
          cursor = undefined
          continue
        }
        throw error
      }
      if (page.items.length > requestedLimit) {
        throw new Error(`session search provider returned ${String(page.items.length)} items; maximum is ${String(requestedLimit)}`)
      }
      for (const hit of page.items) {
        if (authorized.length > SESSION_SEARCH_RESULT_LIMIT) continue
        if (!visibleIds.has(hit.header.id)
          || hit.bestMatch.sessionId !== hit.header.id
          || hit.bestMatch.surface !== 'current'
          || !MESSAGE_TYPES.has(hit.bestMatch.type)
          || acceptedIds.has(hit.header.id)) continue
        acceptedIds.add(hit.header.id)
        authorized.push({
          sessionId: hit.header.id,
          snippet: truncateUnicodeCodePoints(hit.bestMatch.snippet, SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS),
          match: 'content',
          summary: this.searchSummaryForHit(hit, workspaceOf),
        })
      }
      if (page.nextCursor !== undefined) {
        if (seenCursors.has(page.nextCursor)) {
          throw new Error('session search provider repeated a continuation cursor')
        }
        seenCursors.add(page.nextCursor)
      }
      if (authorized.length > SESSION_SEARCH_RESULT_LIMIT || page.nextCursor === undefined) break
      cursor = page.nextCursor
    }
    return {
      items: authorized.slice(0, SESSION_SEARCH_RESULT_LIMIT),
      hasMore: authorized.length > SESSION_SEARCH_RESULT_LIMIT,
    }
  }

  /**
   * Materialize one search hit row from the live Session or its persisted cache.
   * @param hit - provider content hit.
   * @param workspaceOf - detached Session-to-Workspace identity map.
   * @returns the list-equivalent summary for the hit.
   */
  private searchSummaryForHit(
    hit: SessionSearchHit,
    workspaceOf: ReadonlyMap<SessionId, { readonly workspaceId: WorkspaceId; readonly workspaceTitle: string }>,
  ): SessionSummary {
    const live = this.ctx.sessions.get(hit.header.id)
    const summary = live !== undefined
      ? this.summaryFor(live)
      : this.summarizeCold({
        header: hit.header,
        ...(hit.formatStatus === undefined ? {} : { formatStatus: hit.formatStatus }),
      })
    const identity = workspaceOf.get(summary.sessionId)
    return identity === undefined ? listRow(summary) : { ...listRow(summary), ...identity }
  }

  /**
   * Read one catalog row's projected title without opening its cold log.
   * @param row - ordered catalog row.
   * @returns the current or cached title, or undefined when unavailable.
   */
  private rowTitle(row: ListOrderRow): string | undefined {
    try {
      if (row.session !== undefined) {
        const title = this.ctx.sessionProjections.snapshot(row.session, ['title']).values.title
        return typeof title === 'string' ? title : undefined
      }
      if (row.header.isSeeded) return undefined
      const cache = this.ctx.get('sessionProjectionCache')
      if (cache === undefined) return undefined
      const block = cache.cachedSnapshot(row.header, ['title']) ?? cache.cachedPredecessorTitle(row.header)
      const title = block?.values.title
      return typeof title === 'string' ? title : undefined
    } catch (error) {
      this.ctx.logger.warn(`api-session.list: title for "${row.header.id}" failed: ${String(error)}`)
      return undefined
    }
  }

  /**
   * Read one catalog row's blankness from live list metadata or its cache.
   * @param row - ordered catalog row.
   * @returns whether the row is a blank placeholder Session.
   */
  private rowBlank(row: ListOrderRow): boolean {
    if (row.session !== undefined) {
      try {
        return this.ctx.sessionQuery.getListMetadata(row.session).blank
      } catch (error) {
        this.ctx.logger.warn(`api-session.list: blankness for "${row.header.id}" failed: ${String(error)}`)
        return false
      }
    }
    return this.coldListMetadata(row.header)?.blank ?? false
  }

  private projectionsFor(
    header: SessionHeader,
    session: Session | undefined,
  ): SessionProjectionHints | undefined {
    try {
      // The registry derives the summary key set from its registrations and
      // hands back one stable set until the key table changes; both faces below
      // serve only those keys, so a list row cannot carry a unit that declares
      // itself summary-excluded.
      const keys = this.ctx.sessionProjections.summaryKeys()
      if (session !== undefined) {
        // The live registry computes the block for this Session: its watermark
        // shares the sequence space of the Session's baselines and frames.
        return hintsOf('sequenced', this.ctx.sessionProjections.snapshot(session, keys))
      }
      // A cold row reads the persisted cache by header alone; the cache serves
      // seeded and unseeded lifecycles alike because a listing never seeds a
      // fold. The watermark is the stored record's own.
      const cache = this.ctx.get('sessionProjectionCache')
      return hintsOf('cached', cache?.cachedSnapshot(header, keys) ?? cache?.cachedPredecessorTitle(header))
    } catch (error) {
      this.ctx.logger.warn(
        `api-session.list: projection column for "${header.id}" failed; serving the row without it: ${String(error)}`,
      )
      return undefined
    }
  }
}

/**
 * Wrap one summary projection block as Session-list hints of the named sequence space.
 * The block is the summary key set's values, not every value the source holds.
 * @param kind - which sequence space the block's watermark belongs to.
 * @param block - the block, or `undefined` when no source served one.
 * @returns the hints, or `undefined` when the block is absent or carries no value.
 */
function hintsOf(
  kind: SessionProjectionHints['kind'],
  block: ProjectionSnapshot | undefined,
): SessionProjectionHints | undefined {
  if (block === undefined || Object.keys(block.values).length === 0) return undefined
  // Listing hints contain every summary wire value the source holds; cached
  // hints remain partial because missing cache rows are never folded here.
  return { kind, asOfSeq: block.asOfSeq, values: block.values }
}

/** Case-, width-, and diacritic-insensitive form of one metadata search field or term. */
function foldSearchText(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value.toLowerCase()
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/gu, '').normalize('NFKC').toLowerCase()
}

/** Trailing path segment of a cwd used as its display label, without consulting the filesystem. */
function cwdLabel(cwd: string | undefined): string | undefined {
  if (cwd === undefined || cwd === '') return undefined
  const normalized = cwd.replaceAll('\\', '/').replace(/\/+$/u, '')
  const at = normalized.lastIndexOf('/')
  return at === -1 ? normalized : normalized.slice(at + 1)
}

/**
 * Score one Session against every whitespace-separated query term; a term
 * matches only as a case-insensitive contiguous substring of some field.
 * @param query - literal query text.
 * @param fields - title, Session id, Workspace title, and cwd label.
 * @returns summed match tier, or undefined when a term matches nothing.
 */
function metadataMatchScore(
  query: string,
  fields: readonly (string | undefined)[],
): number | undefined {
  const terms = query.trim().split(/\s+/u).map(foldSearchText).filter(term => term !== '')
  if (terms.length === 0) return 0
  let score = 0
  for (const term of terms) {
    let best = -1
    for (const [index, field] of fields.entries()) {
      if (field === undefined || field === '') continue
      const text = foldSearchText(field)
      const at = text.indexOf(term)
      if (at === -1) continue
      const base = index === 0 ? (at === 0 ? 60 : 50) : index === 1 ? (at === 0 ? 45 : 40) : 20
      if (base > best) best = base
    }
    if (best === -1) return undefined
    score += best
  }
  return score
}

function normalizeSearchQuery(query: string): string {
  const normalized = query.trim()
  if (normalized.length === 0) {
    throw new RemoteError('gateway/bad-request', 'session search query must not be empty', {})
  }
  if (normalized.length > SESSION_SEARCH_QUERY_MAX_CHARS) {
    throw new RemoteError(
      'gateway/bad-request',
      `session search query must contain at most ${SESSION_SEARCH_QUERY_MAX_CHARS} UTF-16 code units`,
      {},
    )
  }
  if (normalized.includes('\0')) {
    throw new RemoteError('gateway/bad-request', 'session search query must not contain NUL', {})
  }
  return normalized
}

/** Read the peer-device list from one folded `sessionListMetadata` wire value. */
function peerParticipantsOf(value: unknown): readonly string[] {
  if (value === null || typeof value !== 'object') return []
  const participants = (value as { readonly peerParticipants?: unknown }).peerParticipants
  return Array.isArray(participants)
    ? participants.filter((item): item is string => typeof item === 'string')
    : []
}

/** Compare two peer-device lists element by element. */
function sameParticipants(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((device, index) => device === right[index])
}

function updatedAt(header: SessionHeader, metadata: SessionListMetadata | undefined): number {
  return Math.max(header.createdAt, metadata?.lastPromptAt ?? 0)
}

/**
 * Strip heavy per-Session projection values from one page row while preserving
 * every other field and the row's asOfSeq watermark.
 * @param summary - Host summary built for the full catalog.
 * @returns the row with {@link LIST_EXCLUDED_PROJECTION_KEYS} removed.
 */
function listRow(summary: SessionSummary): SessionSummary {
  const { projections, ...rest } = summary
  if (projections === undefined) return summary
  const values = Object.fromEntries(
    Object.entries(projections.values).filter(([key]) => !LIST_EXCLUDED_PROJECTION_KEYS.has(key)),
  ) as SessionProjectionValues
  return Object.keys(values).length === 0
    ? rest
    : { ...rest, projections: { kind: projections.kind, asOfSeq: projections.asOfSeq, values } }
}

/**
 * Parse a list cursor into a catalog offset.
 * @param cursor - opaque cursor from a previous page; absent starts at zero.
 * @returns the non-negative offset.
 */
function isAbortSignal(value: SessionListRequest | AbortSignal): value is AbortSignal {
  return typeof (value as AbortSignal).aborted === 'boolean'
    && typeof (value as AbortSignal).addEventListener === 'function'
}

/**
 * Normalize a cwd into the aggregate-count key: Windows separators collapse
 * to `/` and trailing separators drop, matching the client's virtual group key.
 * @param path - Session working directory.
 * @returns the normalized key.
 */
function normalizeCwdKey(path: string): string {
  const windows = /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
  return (windows ? path.replaceAll('\\', '/') : path).replace(/\/+$/, '')
}

/**
 * Parse a scoped-window cursor: either the snapshot form `w:<token>:<offset>`
 * or a legacy numeric offset (which starts a fresh snapshot at that offset).
 * @param cursor - opaque cursor from a previous scoped page.
 * @returns token and offset, or undefined for the first page.
 */
function parseScopedCursor(cursor: string | undefined): { readonly token?: string; readonly offset: number } | undefined {
  if (cursor === undefined) return undefined
  const scoped = /^w:([0-9a-f-]+):(0|[1-9]\d*)$/.exec(cursor)
  if (scoped !== null && scoped[1] !== undefined) return { token: scoped[1], offset: Number(scoped[2]) }
  if (/^(0|[1-9]\d*)$/.test(cursor)) return { offset: Number(cursor) }
  throw new RemoteError('gateway/bad-request', 'session list cursor is not a recognized scoped-window cursor', {})
}

function listOffset(cursor: string | undefined): number {
  if (cursor === undefined) return 0
  if (!/^(0|[1-9]\d*)$/.test(cursor)) {
    throw new RemoteError('gateway/bad-request', 'session list cursor must be a non-negative integer offset', {})
  }
  return Number(cursor)
}

/**
 * Resolve one page size against the deployment default and the wire bound.
 * @param limit - requested page size; absent uses the deployment default.
 * @param pageSize - deployment default.
 * @returns the accepted page size.
 */
function listLimit(limit: number | undefined, pageSize: number): number {
  if (limit === undefined) return pageSize
  if (!Number.isInteger(limit) || limit < 1 || limit > SESSION_LIST_PAGE_SIZE_MAX) {
    throw new RemoteError(
      'gateway/bad-request',
      `session list limit must be an integer between 1 and ${String(SESSION_LIST_PAGE_SIZE_MAX)}`,
      {},
    )
  }
  return limit
}

function listFields(header: SessionHeader): {
  readonly parentSessionId?: SessionId
  readonly origin?: 'subagent'
  readonly cwd?: string
} {
  return {
    ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
    ...(header.origin === undefined ? {} : { origin: header.origin }),
    ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
  }
}
