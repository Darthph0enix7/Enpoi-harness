/**
 * Sessions of jobs that were still open when the plugin started.
 *
 * `WorkerCore.start()` ends such a job as `interrupted`, or queues it again for
 * a new session. Either way its old session has no job any more: it would spend
 * tokens and change things while the hub refuses its calls. The harness asks
 * before it continues a session after a restart, and this module refuses those.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { StateStore } from './state.ts'

/** Stops what is still running when only the plugin, not the harness, restarted. */
export interface RestartSessionGuard {
  stopLive(): void
}

/**
 * Remember the open jobs' sessions and refuse their continuation. Call before
 * `core.start()`, which closes or re-queues the jobs and drops the session ids.
 */
export function guardRestartedJobSessions(ctx: Context, state: StateStore): RestartSessionGuard {
  const orphaned = new Map<string, string>()
  for (const job of state.jobs()) {
    if ((job.state === 'running' || job.state === 'waiting') && job.sessionId !== undefined) orphaned.set(job.sessionId, job.jobId)
  }
  ctx.on('agent/restart-continue', ({ sessionId }) => {
    const jobId = orphaned.get(sessionId)
    return jobId === undefined ? undefined : `Jarvis job ${jobId} no longer uses this session`
  })
  return {
    stopLive() {
      const agents = ctx.get('agents') as { get?: (id: string) => { status?: string } | undefined } | undefined
      const controller = ctx.get('sessionController') as { cancel?: (request: { sessionId: string; intent: 'stop-all' }) => unknown } | undefined
      for (const [sessionId, jobId] of orphaned) {
        if (agents?.get?.(sessionId)?.status !== 'running') continue
        try {
          controller?.cancel?.({ sessionId, intent: 'stop-all' })
          ctx.logger?.info(`[enpoi-jarvis] stopped session ${sessionId}: job ${jobId} no longer uses it`)
        } catch { /* already stopped */ }
      }
    },
  }
}
