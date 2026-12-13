/**
 * Scripted executor for the fake-hub acceptance harness. It implements the
 * real {@link Executor} surface without a harness composition, so the protocol
 * endpoint, core semantics and stream are exercised end to end.
 */
import type { Executor, ExecutorHooks, ExecutorStatus } from '../src/core.ts'
import type { AskAnswerValue } from '../src/protocol/types.ts'
import type { StoredJob } from '../src/state.ts'

interface Run {
  readonly job: StoredJob
  cancelled: boolean
  readonly done: Promise<void>
  resolve: () => void
}

export type Script = (job: StoredJob, hooks: ExecutorHooks, run: { cancelled: () => boolean }) => Promise<void>

/** A tiny deterministic model: each scripted job emits usage, progress and a result. */
export class FakeExecutor implements Executor {
  hooks: ExecutorHooks | undefined
  readonly jobs: StoredJob[] = []
  readonly steers: { jobId: string; text: string }[] = []
  readonly cancels: { jobId: string; reason: string }[] = []
  readonly answers: { askId: string; value: AskAnswerValue }[] = []
  statusValue: ExecutorStatus = { sessionId: 'fake-orchestrator', state: 'idle', activeSubagents: 0 }
  script: Script = defaultScript
  private readonly runs = new Map<string, Run>()
  private readonly queue: StoredJob[] = []
  private sessionSeq = 0

  async start(job: StoredJob): Promise<void> {
    this.jobs.push(job)
    this.queue.push(job)
    this.pump()
  }

  async steer(job: StoredJob, text: string): Promise<void> {
    this.steers.push({ jobId: job.jobId, text })
  }

  async cancel(job: StoredJob, reason: string): Promise<void> {
    this.cancels.push({ jobId: job.jobId, reason })
    const run = this.runs.get(job.jobId)
    if (run !== undefined) {
      run.cancelled = true
      run.resolve()
      await run.done
    }
  }

  status(): ExecutorStatus {
    return { ...this.statusValue, state: this.runs.size === 0 ? 'idle' : this.statusValue.state }
  }

  async dispose(): Promise<void> {
    for (const run of this.runs.values()) {
      run.cancelled = true
      run.resolve()
    }
  }

  /** Run queued jobs concurrently (two jobs must both progress). */
  private pump(): void {
    while (this.queue.length > 0) {
      const job = this.queue.shift()!
      let resolve = (): void => {}
      const done = new Promise<void>(r => { resolve = r })
      const run: Run = { job, cancelled: false, done, resolve }
      this.runs.set(job.jobId, run)
      this.sessionSeq += 1
      const hooks = this.requireHooks()
      this.statusValue = { ...this.statusValue, state: 'running' }
      hooks.started(job.jobId, `fake-session-${String(this.sessionSeq)}`)
      void this.script(job, hooks, { cancelled: () => run.cancelled })
        .finally(() => {
          this.runs.delete(job.jobId)
          if (this.runs.size === 0) this.statusValue = { ...this.statusValue, state: 'idle' }
          resolve()
        })
    }
  }

  private requireHooks(): ExecutorHooks {
    if (this.hooks === undefined) throw new Error('FakeExecutor is not bound')
    return this.hooks
  }
}

/** Default model script: progress, usage, then a summary. */
export async function defaultScript(job: StoredJob, hooks: ExecutorHooks, run: { cancelled: () => boolean }): Promise<void> {
  const goal = job.goal
  hooks.event({ type: 'job.progress', jobId: job.jobId, fence: job.fence, text: 'Reading the request.', percent: 10 })
  await delay(goal.includes('slow') ? 10_000 : 20, () => run.cancelled())
  if (run.cancelled()) {
    hooks.turnEnd(job.jobId, 'cancelled', 'Cancelled.')
    return
  }
  if (goal.includes('ask')) {
    const pending = hooks.ask(job.jobId, 'approval', 'Write the chosen events?', [{ id: 'allow-once', label: 'Allow once' }, { id: 'deny', label: 'Deny' }], 'calendar_write', 'Creates events')
    const answer = await pending.answer
    if (answer !== 'allow-once') {
      hooks.turnEnd(job.jobId, 'cancelled', 'The write was denied.')
      return
    }
  }
  hooks.usage(job.jobId, goal.includes('budget') ? 25_000 : 120)
  hooks.event({ type: 'job.progress', jobId: job.jobId, fence: job.fence, text: 'Finished the work.', percent: 100 })
  await delay(10, () => run.cancelled())
  if (goal.includes('fail')) {
    hooks.turnEnd(job.jobId, 'failed', 'The calendar write failed.')
    return
  }
  hooks.turnEnd(job.jobId, 'done', goal.includes('ask') ? 'Wrote the chosen events.' : 'Done as asked.')
}

function delay(ms: number, cancelled: () => boolean): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
    const tick = setInterval(() => {
      if (cancelled()) { clearInterval(tick); clearTimeout(timer); resolve() }
    }, 5)
    tick.unref?.()
  })
}
