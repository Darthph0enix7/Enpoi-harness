/** Cold-safe Session list and search projection. */

import { performance } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { ImageAttachmentLimits } from '@deepseek-ai/dsh-attachment'
import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import { SessionQueryError, type SessionRecord, type SessionSearchCursor } from '@deepseek-ai/dsh-session-query'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { z } from 'zod'
import {
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
} from './types.ts'
import type {
  SessionListMetadata, SessionListRequest, SessionListValue, SessionProjectionHints,
  SessionProjectionValues, SessionSearchItem, SessionSearchValue, SessionSummary,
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
 */
const LIST_EXCLUDED_PROJECTION_KEYS: ReadonlySet<string> = new Set([
  'contextLens',
  'contextHeaders',
  'titleInput',
])

/** Largest accepted page size; a client may ask for any window up to the full catalog. */
const SESSION_LIST_PAGE_SIZE_MAX = 500

/** One catalog row before the page's wire values are materialized. */
interface ListOrderRow {
  readonly header: SessionHeader
  /** Attached Session when live; absent for persisted rows. */
  readonly session: Session | undefined
  /** Persistence format status of a persisted row, when the catalog reported one. */
  readonly formatStatus?: SessionRecord['formatStatus']
  readonly updatedAt: number
}

const SESSION_LIST_PEER_PARTICIPANT_LIMIT = 8

const sessionListMetadataSchema: z.ZodType<SessionListMetadata> = z.object({
  blank: z.boolean(),
  lastPromptAt: z.number().nullable(),
  peerParticipants: z.array(z.string()).max(SESSION_LIST_PEER_PARTICIPANT_LIMIT).optional(),
})

/**
 * Advance the Session-list metadata projection by one committed event.
 * @param state - metadata before the event.
 * @param event - next committed Session event.
 * @returns the original or advanced metadata value.
 */
export function applySessionListMetadata(
  state: SessionListMetadata,
  event: SessionEvent,
): SessionListMetadata {
  const blank = state.blank && event.type !== 'turn/start'
  const lastPromptAt = event.type === 'user/message' && event.data.source.kind === 'user'
    ? event.time
    : state.lastPromptAt
  const peerParticipants = appendPeerParticipant(state.peerParticipants, event)
  return blank === state.blank && lastPromptAt === state.lastPromptAt
    && peerParticipants === state.peerParticipants
    ? state
    : { blank, lastPromptAt, ...(peerParticipants === undefined ? {} : { peerParticipants }) }
}

/** Record one peer device when an attributed prompt first names it. */
function appendPeerParticipant(
  current: readonly string[] | undefined,
  event: SessionEvent,
): readonly string[] | undefined {
  if (event.type !== 'user/message' || event.data.source.kind !== 'user') return current
  const participant = event.data.source.participant
  if (participant?.kind !== 'peer') return current
  const device = participant.device ?? participant.name
  if (current?.includes(device) === true) return current
  return [...current ?? [], device].slice(0, SESSION_LIST_PEER_PARTICIPANT_LIMIT)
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
    ctx.sessionProjections.register<'sessionListMetadata', SessionListMetadata>({
      key: 'sessionListMetadata',
      stateSchema: sessionListMetadataSchema,
      init: () => ({ blank: true, lastPromptAt: null }),
      apply: applySessionListMetadata,
      wire: { viewSchema: sessionListMetadataSchema, view: state => state },
      stateVersion: 1,
    })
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
    const offset = listOffset(request.cursor)
    const limit = listLimit(request.limit, this.pageSize)
    signal?.throwIfAborted()
    let yieldDeadline = performance.now() + this.workSliceMs
    const yieldBetweenRows = async (): Promise<void> => {
      if (performance.now() < yieldDeadline) return
      await scheduler.yield()
      signal?.throwIfAborted()
      yieldDeadline = performance.now() + this.workSliceMs
    }

    const fetchOrdered = async (): Promise<ListOrderRow[]> => {
      const records = await this.ctx.sessionQuery.listSessions(signal)
      signal?.throwIfAborted()
      // Ordering reads only the list-metadata cut; full wire values are
      // materialized for the page's rows alone (validating every cached value of
      // every Session made cold listing CPU-bound, not wire-bound).
      const ordered: ListOrderRow[] = []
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
        await yieldBetweenRows()
      }
      ordered.sort((left, right) => right.updatedAt - left.updatedAt)
      return ordered
    }

    signal?.throwIfAborted()
    let orderedRows: ListOrderRow[]
    const now = Date.now()
    if (this.cachedOrdered !== undefined && now < this.cachedOrdered.expiresAt) {
      orderedRows = this.cachedOrdered.rows
    } else if (this.listInFlight !== undefined) {
      if (signal !== undefined) {
        orderedRows = await Promise.race([
          this.listInFlight,
          new Promise<never>((_, reject) => {
            if (signal.aborted) {
              reject(signal.reason)
            } else {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true })
            }
          }),
        ])
      } else {
        orderedRows = await this.listInFlight
      }
    } else {
      const execution = fetchOrdered()
      this.listInFlight = execution
      try {
        orderedRows = await execution
        this.cachedOrdered = { rows: orderedRows, expiresAt: Date.now() + 2000 }
      } finally {
        if (this.listInFlight === execution) {
          this.listInFlight = undefined
        }
      }
    }

    const window: SessionSummary[] = []
    const workspaceOf = this.workspaceIdentity()
    for (const row of orderedRows.slice(offset, offset + limit)) {
      signal?.throwIfAborted()
      const summary = row.session === undefined
        ? this.summarizeCold(row)
        : this.summaryFor(row.session)
      const identity = workspaceOf.get(summary.sessionId)
      window.push(identity === undefined ? listRow(summary) : { ...listRow(summary), ...identity })
      await yieldBetweenRows()
    }
    signal?.throwIfAborted()
    const nextOffset = offset + window.length
    return {
      items: window,
      ...(nextOffset < orderedRows.length ? { nextCursor: String(nextOffset) } : {}),
      cwdCounts: this.cwdCounts(orderedRows),
    }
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
    const identities = new Map<SessionId, { readonly workspaceId: WorkspaceId; readonly workspaceTitle: string }>()
    try {
      const registry = this.ctx.get('workspaceRegistry')
      if (registry === undefined) return identities
      for (const workspace of registry.list()) {
        for (const sessionId of workspace.sessionIds) {
          identities.set(sessionId, { workspaceId: workspace.id, workspaceTitle: workspace.title })
        }
      }
    } catch (error) {
      this.ctx.logger.warn(`api-session.list: workspace identity failed; serving rows without it: ${String(error)}`)
    }
    return identities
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
   * Search current visible message content without activating any matching Session.
   * @param query - literal message-content query.
   * @param signal - cancellation for list and search reads.
   * @returns authorized bounded Session search results.
   */
  async search(query: string, signal: AbortSignal): Promise<SessionSearchValue> {
    const normalizedQuery = normalizeSearchQuery(query)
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
      const visible = await provider.listSessions(signal)
      signal.throwIfAborted()
      const visibleIds = new Set(visible
        .filter(record => record.header.cwd !== undefined)
        .map(record => record.header.id))
      if (visibleIds.size === 0) return { items: [], hasMore: false }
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
    } catch (error: unknown) {
      signal.throwIfAborted()
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_ABORTED') {
        throw new RemoteError('gateway/cancelled', 'session search was aborted', {})
      }
      throw new RemoteError('gateway/internal', `session search failed: ${String(error)}`, {})
    }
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
