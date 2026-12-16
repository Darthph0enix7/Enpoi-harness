/**
 * enpoi-diagnostics — the `diagnostics` Typert Remote namespace (doc 68 §L3).
 *
 * Endpoints (wire names): `diagnostics/report`, `diagnostics/list`,
 * `diagnostics/patterns`, `diagnostics/mute`, `diagnostics/systemHealth`.
 * The UI wiring is a later lane; this file owns the endpoint surface only and
 * delegates every validated payload to `api.ts` (decorator-free so the profile
 * vitest pipeline can test it).
 *
 * @module dsh-enpoi-diagnostics/remote
 */

import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  listIncidentsFrom,
  listPatternsFrom,
  mutePattern,
  submitClientReport,
  systemHealthFrom,
  type ClientReportRequest,
  type ClientReportValue,
  type ListRequest,
  type ListValue,
  type MuteRequest,
  type MuteValue,
  type PatternsRequest,
  type PatternsValue,
  type SystemHealthValue,
} from './api.js'
import type { IncidentBus } from './capture.js'
import type { IncidentStore } from './store.js'
import {
  applyContextRunEvent,
  contextRunsFromState,
  createContextRunsState,
  type ContextRunEvent,
  type ContextRunsState,
  type ContextRunView,
} from './context-runs.js'

/** Cordis service key and Typert wire namespace. */
export const DIAGNOSTICS_NAMESPACE = 'diagnostics'

/** One resolved embedding tier from the embedder's hardware probe. */
export interface EmbedderTierDecision {
  readonly tier: string
  readonly modelId?: string
  readonly reason: string
}

/** Lifecycle snapshot the embedder service publishes. */
export interface EmbedderLifecycleStatus {
  readonly state: 'off' | 'loading' | 'ready' | 'indexing' | 'circuit-open'
  readonly modelId?: string
  readonly tier?: string
  readonly reason?: string
  readonly rssMB?: number
  readonly crashCount: number
  readonly lastError?: string
}

/** `diagnostics.embedderStatus` answer. */
export interface EmbedderStatusValue {
  readonly available: boolean
  readonly status?: EmbedderLifecycleStatus
  readonly decision?: EmbedderTierDecision
}

/** `diagnostics.backfillStatus` answer (project-history indexing progress). */
export interface BackfillStatusValue {
  readonly available: boolean
  readonly status?: {
    readonly running: boolean
    readonly paused: boolean
    readonly sessionsTotal: number
    readonly sessionsDone: number
    readonly eventsDone: number
    readonly eventsTotal: number
    readonly message: string
  }
}

/** Structural face of the optional `ctx.embedder` service. */
interface EmbedderStatusSource {
  status: () => EmbedderLifecycleStatus
  resolve?: () => Promise<{ decision: EmbedderTierDecision }>
}

/** `diagnostics.contextRuns` request: one session to fold. */
export interface ContextRunsRequest {
  readonly sessionId: string
}

/** `diagnostics.contextRuns` answer. */
export interface ContextRunsValue {
  readonly available: boolean
  readonly runs: readonly ContextRunView[]
}

/** Structural face of the optional `ctx.sessionQuery` service. */
interface SessionLogSource {
  readSession?: (sessionId: string) => Promise<{ events: readonly ContextRunEvent[] }>
}

/** Service construction dependencies (passed as the plugin config object). */
export interface DiagnosticsServiceOptions {
  readonly store: IncidentStore
  readonly bus: IncidentBus
  readonly degradeWindowMs?: number
  readonly now?: () => number
}

/**
 * The `diagnostics` Remote service. Reads fold the store; `report` ingests one
 * client failure; `mute` toggles pattern notification suppression.
 */
export class DiagnosticsService extends TypertRemoteService {
  /** Nothing is injected into the service fiber; the plugin passes its deps. */
  static inject: string[] = []

  private readonly store: IncidentStore
  private readonly bus: IncidentBus
  private readonly degradeWindowMs: number
  private readonly now: () => number
  /** Recent context-run folds, keyed by session; a panel poll does not clone the log each time. */
  private readonly runsCache = new Map<string, { at: number; value: ContextRunsValue }>()
  /** One in-flight fold per session: concurrent panel/chip reads share it. */
  private readonly runsInflight = new Map<string, Promise<ContextRunsValue>>()
  /** Context-run cache lifetime; the client polls at 60 s, so this absorbs duplicate reads. */
  private static readonly RUNS_TTL_MS = 10_000
  /** Bound the cache so a host browsing many sessions does not retain them all. */
  private static readonly RUNS_CACHE_MAX = 16
  /**
   * Incremental per-session compaction index built from the live event stream.
   * Once a session has been read once, panel/header polls fold new events
   * instead of cloning the complete log (W59: a 79k-event session cloned ~50 MB
   * per poll).
   */
  private readonly runsIndex = new Map<string, ContextRunsState>()

  /**
   * @param ctx - owning context (service registration is automatic).
   * @param options - store, bus, and optional test seams.
   */
  constructor(ctx: Context, options: DiagnosticsServiceOptions) {
    super(ctx, DIAGNOSTICS_NAMESPACE)
    this.store = options.store
    this.bus = options.bus
    this.degradeWindowMs = options.degradeWindowMs ?? 0
    this.now = options.now ?? Date.now
    // Feed the incremental run index from the same live event stream the
    // diagnostics capture uses. No index exists until a session is first read,
    // so a mounted-late service never serves a partial history.
    this.ctx.on('session/event', (session: { id?: unknown }, event: ContextRunEvent) => {
      const id = String(session.id ?? '')
      if (id === '') return
      const state = this.runsIndex.get(id)
      if (state === undefined) return
      applyContextRunEvent(state, event)
    })
    const on = this.ctx.on.bind(this.ctx) as (event: string, listener: () => void) => () => void
    on('power/sleep', () => { this.releaseCaches() })
  }

  /** Drop per-session run caches and incremental indexes (light sleep). */
  releaseCaches(): void {
    this.runsCache.clear()
    this.runsInflight.clear()
    this.runsIndex.clear()
  }

  /**
   * Ingest one client-observed failure (`window.onerror`, unhandled rejection,
   * failed RPC, UI invariant trip). Malformed input is rejected at the
   * boundary; a storage failure is swallowed so a reporter never has to care.
   *
   * @param request - client report payload.
   * @returns the stable fingerprint and code so the client can dedupe.
   * @throws RemoteError `gateway/bad-request` for malformed input.
   */
  @Remote
  report(request: ClientReportRequest): ClientReportValue {
    return submitClientReport(this.bus, request)
  }

  /**
   * Read the recent incident tail.
   *
   * @param request - limit/since/severity/source/kind/fingerprint filters.
   * @returns incidents newest first; empty on any store failure.
   */
  @Remote('list')
  list(request: ListRequest): ListValue {
    return listIncidentsFrom(this.store, request, this.now, this.bus)
  }

  /**
   * Read pattern rollups with a sliding-window count.
   *
   * @param request - window/limit/minCount/kind filters.
   * @returns patterns by most recent activity; empty on any store failure.
   */
  @Remote('patterns')
  patterns(request: PatternsRequest): PatternsValue {
    return listPatternsFrom(this.store, request, this.now, this.bus)
  }

  /**
   * Mute or unmute one pattern by fingerprint. Muting never drops data; it
   * only removes the pattern from the default report fold.
   *
   * @param request - fingerprint plus the desired state (default mute).
   * @returns the resulting state; unknown fingerprints report `ok: false`.
   * @throws RemoteError `gateway/bad-request` for malformed input.
   */
  @Remote
  mute(request: MuteRequest): MuteValue {
    return mutePattern(this.store, this.bus, request)
  }

  /**
   * Compact health projection: degraded subsystems, top patterns, and counters.
   *
   * @returns the health fold; `status: 'degraded'` when any subsystem is flagged.
   */
  @Remote('systemHealth')
  systemHealth(): SystemHealthValue {
    return systemHealthFrom(this.store, this.bus, {
      ...(this.degradeWindowMs === 0 ? {} : { degradeWindowMs: this.degradeWindowMs }),
      now: this.now,
    })
  }

  /**
   * Per-session context/compaction runs for the right-sidebar panel and the
   * session-header dropdown. Reads the complete log through the session-query
   * service (live-preferred), so a persisted session works without making it
   * live. Fail-open: an unavailable service or an unreadable log answers
   * `available: false` with an empty list.
   * @param request - session whose runs are read.
   * @returns the newest-first run list.
   */
  @Remote('contextRuns')
  async contextRuns(request: ContextRunsRequest): Promise<ContextRunsValue> {
    const query = this.ctx.get('sessionQuery') as SessionLogSource | undefined
    // `SessionQuery.readSession` is a prototype method that reads `this._corpus`;
    // a detached reference throws. Bind to the service before awaiting (W59).
    const read = query?.readSession === undefined ? undefined : query.readSession.bind(query)
    if (read === undefined) return { available: false, runs: [] }
    const indexed = this.runsIndex.get(request.sessionId)
    if (indexed !== undefined) {
      this.catchUpRuns(request.sessionId, indexed)
      const value: ContextRunsValue = { available: true, runs: contextRunsFromState(indexed) }
      this.rememberRuns(request.sessionId, value)
      return value
    }
    const cached = this.runsCache.get(request.sessionId)
    if (cached !== undefined && Date.now() - cached.at < DiagnosticsService.RUNS_TTL_MS) {
      return cached.value
    }
    // A live session already holds the complete event log in memory. Seed the
    // index from it directly: the first panel read must not decompress and
    // clone the whole persisted log (13.7 s on a 79k-event session).
    const live = this.liveSession(request.sessionId)
    if (live !== undefined) {
      const state = createContextRunsState()
      for (let seq = 0; seq < live.seq; seq += 1) {
        const event = live.eventAt(seq)
        if (event !== undefined) applyContextRunEvent(state, event)
      }
      this.rememberRunsIndex(request.sessionId, state)
      const value: ContextRunsValue = { available: true, runs: contextRunsFromState(state) }
      this.rememberRuns(request.sessionId, value)
      return value
    }
    const inflight = this.runsInflight.get(request.sessionId)
    if (inflight !== undefined) return inflight
    const fold = (async (): Promise<ContextRunsValue> => {
      try {
        const snapshot = await read(request.sessionId)
        const state = createContextRunsState()
        for (const event of snapshot.events) applyContextRunEvent(state, event)
        this.rememberRunsIndex(request.sessionId, state)
        const value: ContextRunsValue = { available: true, runs: contextRunsFromState(state) }
        this.rememberRuns(request.sessionId, value)
        return value
      } catch {
        return { available: false, runs: [] }
      }
    })()
    this.runsInflight.set(request.sessionId, fold)
    try {
      return await fold
    } finally {
      this.runsInflight.delete(request.sessionId)
    }
  }

  /** Store one fold under a small LRU-ish cap. */
  private rememberRuns(sessionId: string, value: ContextRunsValue): void {
    this.runsCache.delete(sessionId)
    this.runsCache.set(sessionId, { at: Date.now(), value })
    while (this.runsCache.size > DiagnosticsService.RUNS_CACHE_MAX) {
      const oldest = this.runsCache.keys().next().value
      if (oldest === undefined) break
      this.runsCache.delete(oldest)
    }
  }

  /** Store one incremental index under the same small bound as the read cache. */
  private rememberRunsIndex(sessionId: string, state: ContextRunsState): void {
    this.runsIndex.delete(sessionId)
    this.runsIndex.set(sessionId, state)
    while (this.runsIndex.size > DiagnosticsService.RUNS_CACHE_MAX) {
      const oldest = this.runsIndex.keys().next().value
      if (oldest === undefined) break
      this.runsIndex.delete(oldest)
    }
  }

  /** Structural live-session lookup for the in-memory seed path. */
  private liveSession(sessionId: string): {
    seq: number
    eventAt: (seq: number) => ContextRunEvent | undefined
  } | undefined {
    const sessions = this.ctx.get('sessions') as {
      get?: (id: string) => {
        seq: number
        eventAt?: (seq: number) => ContextRunEvent | undefined
      } | undefined
    } | undefined
    const live = sessions?.get?.(sessionId)
    return live === undefined || live.eventAt === undefined
      ? undefined
      : { seq: live.seq, eventAt: live.eventAt.bind(live) }
  }

  /**
   * Fold any events appended between the last indexed seq and the live tail.
   * The read snapshot and the event subscription can race by a few events; the
   * live session is authoritative and the catch-up is usually zero-length.
   */
  private catchUpRuns(sessionId: string, state: ContextRunsState): void {
    const live = this.liveSession(sessionId)
    if (live === undefined) return
    for (let seq = state.seq + 1; seq < live.seq; seq += 1) {
      const event = live.eventAt(seq)
      if (event !== undefined) applyContextRunEvent(state, event)
    }
  }

  /**
   * Context embedder lifecycle for the Settings status line.
   *
   * The embedder service is optional: a profile that does not mount it answers
   * `available: false` instead of failing the read. The tier decision comes from
   * the service's cached hardware probe, so the Settings page can explain an
   * `auto` selection without probing again.
   *
   * @returns the live state plus the resolved tier/hardware decision when mounted.
   */
  @Remote('embedderStatus')
  async embedderStatus(): Promise<EmbedderStatusValue> {
    const embedder = this.ctx.get('embedder') as EmbedderStatusSource | undefined
    if (embedder === undefined || typeof embedder.status !== 'function') return { available: false }
    let decision: EmbedderTierDecision | undefined
    if (typeof embedder.resolve === 'function') {
      try {
        decision = (await embedder.resolve()).decision
      } catch {
        // A failed hardware probe omits the decision; the lifecycle status still answers.
      }
    }
    return { available: true, status: embedder.status(), ...(decision === undefined ? {} : { decision }) }
  }

  /**
   * Project-history backfill progress for the Settings status line.
   *
   * The recall service is optional; a profile without it answers
   * `available: false`. With no session argument the service reports the
   * actively running project (or the most recent incomplete one), which is what
   * a sessionless settings page needs.
   *
   * @returns the recall backfill progress, when the recall service is mounted.
   */
  @Remote('backfillStatus')
  async backfillStatus(): Promise<BackfillStatusValue> {
    const recall = this.ctx.get('contextRecall') as {
      backfillStatus?: () => Promise<NonNullable<BackfillStatusValue['status']>>
    } | undefined
    if (recall === undefined || typeof recall.backfillStatus !== 'function') return { available: false }
    try {
      return { available: true, status: await recall.backfillStatus() }
    } catch {
      return { available: false }
    }
  }
}
