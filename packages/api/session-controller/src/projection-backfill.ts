/**
 * Authenticated POST /api/session-projections/backfill — runs the persisted
 * projection-cache reindex inside the live host.
 *
 * The route exists so an operator (or the `dsh-projections-backfill` CLI) can
 * repair derived per-session rows after a session-format migration, a
 * projection `stateVersion` bump, or a restore from an older cache, without
 * opening each session. The connection service authenticates the request
 * before this handler; the host services supply listing, reading, and the
 * fold. Each call is bounded by its `limit`, so a client loops with
 * `limit` pages and the pass resumes from whatever is still unserved.
 * @module @deepseek-ai/dsh-api-session-controller/projection-backfill
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import { backfillProjectionCache } from '@deepseek-ai/dsh-session-query'
import type { ProjectionBackfillKey, ProjectionBackfillOptions } from '@deepseek-ai/dsh-session-query'
import { pruneEmptySessions } from './empty-session-sweep.ts'

const NO_STORE = { 'Cache-Control': 'private, no-store' } as const

/** Delay before the low-priority boot maintenance pass (projection refold + prune). */
const BOOT_MAINTENANCE_DELAY_MS = 30_000
/** Wall-clock slice one boot maintenance pass may spend before yielding to a later slice. */
const BOOT_MAINTENANCE_BUDGET_MS = 15_000
/** Sessions examined per event-loop batch inside one boot maintenance pass. */
const BOOT_MAINTENANCE_BATCH_SIZE = 8
/** Quiet gap between maintenance slices when a pass stopped at its budget. */
const BOOT_MAINTENANCE_PAUSE_MS = 45_000
/** Default stored-log ceiling (4 MiB) for the low-priority background refold pass. */
const BOOT_MAINTENANCE_MAX_BYTES = 512 * 1024

/** Deployment policy for the low-priority boot maintenance pass. */
export interface BootMaintenancePolicy {
  /** Delay after boot or wake before the first maintenance slice. */
  readonly delayMs?: number
  /** Wall-clock budget per slice; the pass resumes after pauseMs when exhausted. */
  readonly budgetMs?: number
  /** Sessions examined per event-loop batch before a setImmediate yield. */
  readonly batchSize?: number
  /** Quiet gap before the next slice after a budget-bounded pass. */
  readonly pauseMs?: number
  /** Stored-log byte ceiling for background refolds; larger histories refold on demand. */
  readonly maxBytes?: number
}

/**
 * One-shot boot maintenance: refold projection rows the cache has not served
 * (a restored or migrated cache leaves stale rows, so devices list different
 * Session facts), then prune header-only Sessions that never received a turn.
 * Both steps are idempotent and contain their own failures: a maintenance error
 * must never block the host from serving.
 * @param ctx - host context supplying the session and projection services.
 */
async function runBootMaintenance(
  ctx: Context,
  signal?: AbortSignal,
  policy: BootMaintenancePolicy = {},
): Promise<{ readonly pending: boolean }> {
  // Only refold sessions whose cached rows do not already serve the currently
  // registered client-visible projections. Asking for the summary key set keeps
  // an up-to-date cache a zero-log-read skip instead of re-reading every stored
  // Session log (including multi-hundred-megabyte histories) on every boot.
  const projections = ctx.get('sessionProjections') as { summaryKeys?: () => ReadonlySet<string> } | undefined
  const summaryKeys = projections?.summaryKeys?.()
  const keys: ProjectionBackfillKey[] | undefined = summaryKeys === undefined || summaryKeys.size === 0
    ? undefined
    : [...summaryKeys] as ProjectionBackfillKey[]
  let stoppedEarly = false
  try {
    const report = await backfillProjectionCache(ctx, {
      limit: 4_000,
      delayMs: 0,
      budgetMs: policy.budgetMs ?? BOOT_MAINTENANCE_BUDGET_MS,
      batchSize: policy.batchSize ?? BOOT_MAINTENANCE_BATCH_SIZE,
      maxBytes: policy.maxBytes ?? BOOT_MAINTENANCE_MAX_BYTES,
      ...(keys === undefined ? {} : { keys }),
      ...signal === undefined ? {} : { signal },
    })
    stoppedEarly = report.stoppedEarly
    if (report.folded > 0) {
      ctx.logger.info(
        `session-controller: projection backfill folded ${String(report.folded)} session(s) of ${String(report.total)}`
        + (report.stoppedEarly ? ' (slice budget reached; continues in a later slice)' : ''),
      )
    }
  } catch (error: unknown) {
    ctx.logger.warn(`session-controller: boot projection backfill failed: ${String(error)}`)
    return { pending: false }
  }
  // A sleep pause aborts the fold loop; wake resumes from the remaining rows.
  if (signal?.aborted === true) return { pending: true }
  if (stoppedEarly) return { pending: true }
  try {
    const report = await pruneEmptySessions(ctx)
    if (report.pruned.length > 0) {
      ctx.logger.info(`session-controller: pruned ${String(report.pruned.length)} never-started session(s)`)
    }
  } catch (error: unknown) {
    ctx.logger.warn(`session-controller: boot empty-session prune failed: ${String(error)}`)
  }
  return { pending: false }
}

/**
 * Parse one JSON request body into backfill options, rejecting foreign shapes
 * at the wire boundary.
 * @param request - the buffered route request.
 * @returns parsed options, or the refusal message.
 */
async function parseOptions(request: Request): Promise<{ options: ProjectionBackfillOptions } | { error: string }> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return { error: 'request body must be JSON' }
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { error: 'request body must be a JSON object' }
  }
  const record = body as Readonly<Record<string, unknown>>
  const { keys, delayMs, limit } = record
  if (keys !== undefined
    && (!Array.isArray(keys) || keys.some(key => typeof key !== 'string' || key.length === 0))) {
    return { error: 'keys must be an array of non-empty projection key strings' }
  }
  if (delayMs !== undefined
    && (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0)) {
    return { error: 'delayMs must be a non-negative number' }
  }
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1)) {
    return { error: 'limit must be a positive integer' }
  }
  return {
    options: {
      ...(keys === undefined ? {} : { keys: keys as readonly ProjectionBackfillKey[] }),
      ...(delayMs === undefined ? {} : { delayMs }),
      ...(limit === undefined ? {} : { limit }),
    },
  }
}

/**
 * Projection-cache backfill contribution. The connection service supplies
 * authentication; the query, persistence, session, and cache services supply
 * the corpus read and the durable fold.
 */
export const SessionProjectionBackfill = {
  inject: ['connection', 'sessionQuery', 'sessionPersistence', 'sessions', 'sessionProjectionCache'],
  apply(ctx: Context, policy: BootMaintenancePolicy = {}): void {
    ctx.effect(() => ctx.connection.fetch.register({
      path: '/api/session-projections/backfill',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const parsed = await parseOptions(request)
        if ('error' in parsed) {
          return Response.json({ ok: false, error: parsed.error }, { status: 400, headers: NO_STORE })
        }
        const report = await backfillProjectionCache(ctx, { ...parsed.options, signal: request.signal })
        return Response.json({ ok: true, report }, { headers: NO_STORE })
      },
    }), 'session-controller: /api/session-projections/backfill')
    ctx.effect(() => ctx.connection.fetch.register({
      path: '/api/sessions/prune-empty',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const report = await pruneEmptySessions(ctx, { signal: request.signal })
        return Response.json({ ok: true, report }, { headers: NO_STORE })
      },
    }), 'session-controller: /api/sessions/prune-empty')
    // Low-priority boot maintenance, deferred so it never competes with the
    // first client connection. Light sleep pauses it (aborting the fold loop)
    // and wake resumes the remaining rows after a short settle delay.
    ctx.effect(() => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let controller: AbortController | undefined
      let sleeping = false
      let completed = false
      let disposed = false
      const schedule = (delayMs: number): void => {
        if (timer !== undefined) { clearTimeout(timer); timer = undefined }
        if (disposed || sleeping || completed) return
        timer = setTimeout(() => {
          timer = undefined
          if (disposed || sleeping || completed) return
          controller = new AbortController()
          const signal = controller.signal
          void runBootMaintenance(ctx, signal, policy).then(({ pending }) => {
            if (signal.aborted || disposed) return
            if (pending) schedule(policy.pauseMs ?? BOOT_MAINTENANCE_PAUSE_MS)
            else completed = true
          }, (error: unknown) => {
            ctx.logger.warn(`session-controller: boot maintenance pass failed: ${String(error)}`)
          })
        }, delayMs)
        timer.unref?.()
      }
      const on = ctx.on.bind(ctx) as (event: string, listener: () => void) => () => void
      const offSleep = on('power/sleep', () => {
        sleeping = true
        if (timer !== undefined) { clearTimeout(timer); timer = undefined }
        controller?.abort()
      })
      const offWake = on('power/wake', () => {
        if (!sleeping) return
        sleeping = false
        if (!completed) schedule(5_000)
      })
      schedule(policy.delayMs ?? BOOT_MAINTENANCE_DELAY_MS)
      return () => {
        disposed = true
        if (timer !== undefined) clearTimeout(timer)
        controller?.abort()
        offSleep()
        offWake()
      }
    }, 'session-controller: boot maintenance')
  },
}
