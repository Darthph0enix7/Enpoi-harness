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

/**
 * One-shot boot maintenance: refold projection rows the cache has not served
 * (a restored or migrated cache leaves stale rows, so devices list different
 * Session facts), then prune header-only Sessions that never received a turn.
 * Both steps are idempotent and contain their own failures: a maintenance error
 * must never block the host from serving.
 * @param ctx - host context supplying the session and projection services.
 */
async function runBootMaintenance(ctx: Context, signal?: AbortSignal): Promise<void> {
  try {
    const report = await backfillProjectionCache(ctx, { limit: 4_000, delayMs: 5, ...signal === undefined ? {} : { signal } })
    if (report.folded > 0) {
      ctx.logger.info(`session-controller: projection backfill folded ${String(report.folded)} session(s) of ${String(report.total)}`)
    }
  } catch (error: unknown) {
    ctx.logger.warn(`session-controller: boot projection backfill failed: ${String(error)}`)
    return
  }
  // A sleep pause aborts the fold loop; wake resumes from the remaining rows.
  if (signal?.aborted === true) return
  try {
    const report = await pruneEmptySessions(ctx)
    if (report.pruned.length > 0) {
      ctx.logger.info(`session-controller: pruned ${String(report.pruned.length)} never-started session(s)`)
    }
  } catch (error: unknown) {
    ctx.logger.warn(`session-controller: boot empty-session prune failed: ${String(error)}`)
  }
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
  apply(ctx: Context): void {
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
          void runBootMaintenance(ctx, signal).finally(() => {
            if (!signal.aborted && !disposed) completed = true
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
      schedule(BOOT_MAINTENANCE_DELAY_MS)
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
