/**
 * Harness session executor for Jarvis jobs.
 *
 * One long-lived orchestrator session in the Jarvis workspace receives each
 * job as a queued prompt carrying a machine-readable job marker. The executor
 * translates session events into job lifecycle, usage, progress, activity and
 * result callbacks for {@link WorkerCore}, forwards approvals/questions to the
 * hub, and cancels a job together with its sub-agents.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Executor, ExecutorHooks, ExecutorStatus } from './core.ts'
import type { ResultStatus } from './protocol/types.ts'
import type { StoredJob } from './state.ts'
import { randomUUID } from 'node:crypto'

interface AgentLike {
  readonly id?: string
  readonly session: { readonly id: string }
}

interface SessionControllerLike {
  create(request: { cwd: string; agentPreset?: string; sessionId?: string }): Promise<{ sessionId: string }>
  prompt(request: {
    requestId: string; sessionId: string; mode: 'queue' | 'steer'
    content: readonly { type: 'text'; text: string }[]
  }, signal: AbortSignal): Promise<{ accepted: true }>
  cancel(request: { sessionId: string; intent?: 'detach' | 'stop-all' }): { accepted: true }
  selectModel?(request: { sessionId: string; provider: string; model: string; persistDefault: boolean }): Promise<unknown>
  executionState?(request: { sessionId: string }): {
    latch: string
    activeDescendants: number
    lastTurnEnd?: { reason?: { kind?: string } }
  }
}

interface ApprovalRequestLike {
  readonly agent?: AgentLike
  readonly toolName: string
  readonly reason?: string
  readonly signal?: AbortSignal
  readonly origin?: { readonly sessionId?: string }
}

interface QuestionRequestLike {
  readonly agent?: AgentLike
  readonly questions: readonly { id: string; question: string; detail?: string; options?: readonly { label: string }[] }[]
  readonly signal?: AbortSignal
  readonly origin?: { readonly sessionId?: string }
}

interface SubagentInfoLike {
  readonly id: string
  readonly parentSessionId: string
  readonly label?: string
  readonly role?: string
}

export interface SessionExecutorOptions {
  readonly cwd: string
  readonly presetId: string
  readonly route: () => string | null
  readonly stateOf: (jobId: string) => StoredJob | undefined
  /** Effective hard limits for a job; zero values mean unbounded. */
  readonly limitsFor?: (job: StoredJob) => { tokens: number; wallMs: number; toolCalls: number }
  readonly log?: (message: string) => void
}

interface BudgetHandleLike {
  read(): { terminal: 'budget' | null; usage: { tokens: number } }
  dispose(): void
}

const JOB_MARKER = /^\[JARVIS-JOB ([A-Za-z0-9][A-Za-z0-9._:-]{0,127}) ([0-9]{1,16})\]\n?/u

function textOf(content: readonly { type: string; text?: string }[]): string {
  return content.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text ?? '').join('\n')
}

/** One executor bound to a live harness context. */
export class SessionExecutor implements Executor {
  private hooks: ExecutorHooks | undefined
  private orchestratorId: string | undefined
  private currentJob: StoredJob | undefined
  private readonly jobBySession = new Map<string, StoredJob>()
  private readonly disposers: (() => void)[] = []
  private readonly textByJob = new Map<string, string>()
  private readonly budgets = new Map<string, BudgetHandleLike>()
  private activeSubagents = 0
  private turn = 0

  constructor(private readonly ctx: Context, private readonly options: SessionExecutorOptions) {}

  /** Attach the core hooks after both objects exist. */
  bind(hooks: ExecutorHooks): void {
    this.hooks = hooks
    this.listen()
  }

  private get controller(): SessionControllerLike {
    const controller = this.ctx.get('sessionController') as SessionControllerLike | undefined
    if (controller === undefined) throw new Error('the session controller is unavailable')
    return controller
  }

  private listen(): void {
    const on = this.ctx.on.bind(this.ctx) as (event: string, listener: (...args: never[]) => unknown) => (() => void) | undefined
    const sessionEvent = on('session/event', (session: { id: string }, event: SessionEvent) => {
      this.onSessionEvent(session.id, event)
    })
    if (sessionEvent !== undefined) this.disposers.push(sessionEvent)
    const subagentStart = on('subagent/start', (info: SubagentInfoLike) => {
      if (info.parentSessionId !== this.orchestratorId || this.currentJob === undefined) return
      this.activeSubagents += 1
      this.jobBySession.set(info.id, this.currentJob)
      if (this.hooks !== undefined) {
        this.hooks.event({
          type: 'job.progress', jobId: this.currentJob.jobId, fence: this.currentJob.fence,
          text: `Delegated to ${info.role ?? info.label ?? 'a sub-agent'}.`,
        })
        this.hooks.event({
          type: 'job.activity', jobId: this.currentJob.jobId, fence: this.currentJob.fence,
          kind: 'subagent', label: info.label ?? info.role ?? 'sub-agent', sessionId: info.id,
        })
      }
    })
    if (subagentStart !== undefined) this.disposers.push(subagentStart)
    const subagentEnd = on('subagent/end', (info: { id: string; parentSessionId: string }) => {
      if (info.parentSessionId !== this.orchestratorId) return
      this.activeSubagents = Math.max(0, this.activeSubagents - 1)
      this.jobBySession.delete(info.id)
    })
    if (subagentEnd !== undefined) this.disposers.push(subagentEnd)

    const approval = on('approval/request', (request: ApprovalRequestLike, next: () => Promise<string>) => this.onApproval(request, next))
    if (approval !== undefined) this.disposers.push(approval)
    const question = on('user-questions/request', (request: QuestionRequestLike, next: () => Promise<{ answers: { id: string; selected: string[]; custom?: string }[] }>) => this.onQuestion(request, next))
    if (question !== undefined) this.disposers.push(question)
  }

  async start(job: StoredJob): Promise<void> {
    const state = this.options.stateOf(job.jobId)
    if (state === undefined || state.state === 'cancelled' || state.state === 'done' || state.state === 'failed' || state.state === 'budget' || state.state === 'interrupted') return
    const sessionId = await this.ensureOrchestrator()
    await this.applyRoute(sessionId)
    this.attachBudget(job)
    const text = [
      `[JARVIS-JOB ${job.jobId} ${String(job.fence)}]`,
      ...(job.context === undefined || job.context.length === 0 ? [] : [`Hub context: ${job.context}`]),
      job.goal,
    ].join('\n')
    await this.controller.prompt({
      requestId: `jarvis-${job.jobId}-${String(job.fence)}-${randomUUID()}`,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text }],
    }, AbortSignal.timeout(30_000))
    this.options.log?.(`[enpoi-jarvis] queued job ${job.jobId} fence ${String(job.fence)}`)
  }

  /** Attach the generic harness budget seam to the orchestrator tree when it is composed. */
  private attachBudget(job: StoredJob): void {
    if (this.budgets.has(job.jobId) || this.options.limitsFor === undefined || this.orchestratorId === undefined) return
    const service = this.ctx.get('sessionBudgets') as { attach?: (session: unknown, limits: Record<string, number>) => BudgetHandleLike } | undefined
    if (service?.attach === undefined) return
    const agents = this.ctx.get('agents') as { get?: (id: string) => AgentLike | undefined } | undefined
    const session = agents?.get?.(this.orchestratorId)?.session
    if (session === undefined) return
    const limits = this.options.limitsFor(job)
    const budgetLimits = {
      ...limits.tokens > 0 ? { tokens: limits.tokens } : {},
      ...limits.wallMs > 0 ? { wallMs: limits.wallMs } : {},
      ...limits.toolCalls > 0 ? { toolCalls: limits.toolCalls } : {},
    }
    try {
      this.budgets.set(job.jobId, service.attach(session, budgetLimits))
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] budget attach refused: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Whether the harness budget already tripped for this job. */
  budgetExceeded(jobId: string): boolean {
    return this.budgets.get(jobId)?.read().terminal === 'budget'
  }

  async steer(job: StoredJob, text: string): Promise<void> {
    const sessionId = await this.ensureOrchestrator()
    try {
      await this.controller.prompt({
        requestId: `jarvis-steer-${job.jobId}-${randomUUID()}`,
        sessionId,
        mode: 'steer',
        content: [{ type: 'text', text }],
      }, AbortSignal.timeout(15_000))
    } catch (error) {
      throw new Error(`steering was refused: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async cancel(job: StoredJob, reason: string): Promise<void> {
    const sessionId = this.orchestratorId
    if (sessionId === undefined) return
    if (this.currentJob?.jobId !== job.jobId && job.state !== 'running') return
    this.options.log?.(`[enpoi-jarvis] cancelling job ${job.jobId}: ${reason}`)
    try {
      this.controller.cancel({ sessionId, intent: 'stop-all' })
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] cancel failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** The job a tracked Jarvis session is working on, for per-call MCP headers. */
  jobForSession(sessionId: string | undefined): StoredJob | undefined {
    if (sessionId === undefined) return undefined
    if (sessionId === this.orchestratorId) return this.currentJob
    return this.jobBySession.get(sessionId)
  }

  /** Whether a session belongs to this plugin (orchestrator or a tracked child). */
  tracks(sessionId: string | undefined): boolean {
    return sessionId !== undefined && (sessionId === this.orchestratorId || this.jobBySession.has(sessionId))
  }

  status(): ExecutorStatus {
    const sessionId = this.orchestratorId
    if (sessionId === undefined) return { sessionId: null, state: 'missing', activeSubagents: this.activeSubagents }
    let state: ExecutorStatus['state'] = this.currentJob === undefined ? 'idle' : 'running'
    try {
      const execution = this.controller.executionState?.({ sessionId })
      if (execution !== undefined) {
        const latch = execution.latch
        if (latch === 'running') state = 'running'
        else if (latch === 'waiting_approval') state = 'waiting_approval'
        else if (latch === 'waiting_subagents') state = 'waiting_subagents'
        else if (latch === 'idle') state = this.currentJob === undefined ? 'idle' : state
      }
    } catch {
      // A cold session is still addressable; keep the tracked state.
    }
    return { sessionId, state, activeSubagents: this.activeSubagents }
  }

  async dispose(): Promise<void> {
    for (const budget of this.budgets.values()) budget.dispose()
    this.budgets.clear()
    for (const dispose of this.disposers.splice(0)) {
      try { dispose() } catch { /* listener already gone */ }
    }
  }

  private async ensureOrchestrator(): Promise<string> {
    if (this.orchestratorId !== undefined) return this.orchestratorId
    const agents = this.ctx.get('agents') as { get?: (id: string) => AgentLike | undefined } | undefined
    const remembered = (this.options.stateOf('') as unknown as { orchestratorSessionId?: string } | undefined)?.orchestratorSessionId
    void remembered
    if (this.options.cwd.length === 0) throw new Error('the Jarvis workspace path is empty')
    const created = await this.controller.create({ cwd: this.options.cwd, agentPreset: this.options.presetId })
    this.orchestratorId = created.sessionId
    if (agents?.get !== undefined && agents.get(created.sessionId) === undefined) {
      this.options.log?.('[enpoi-jarvis] orchestrator session was created but is not live yet')
    }
    return created.sessionId
  }

  private async applyRoute(sessionId: string): Promise<void> {
    const route = this.options.route()
    if (route === null || this.controller.selectModel === undefined) return
    const slash = route.indexOf('/')
    if (slash <= 0 || slash === route.length - 1) return
    const provider = route.slice(0, slash)
    const model = route.slice(slash + 1)
    try {
      await this.controller.selectModel({ sessionId, provider, model, persistDefault: false })
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] orchestrator route "${route}" was refused: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Route one session event to the job it belongs to. */
  private onSessionEvent(sessionId: string, event: SessionEvent): void {
    const hooks = this.hooks
    if (hooks === undefined) return
    if (sessionId === this.orchestratorId) {
      if (event.type === 'turn/start') { this.turn += 1; return }
      if (event.type === 'user/message') {
        const text = textOf(event.data.content)
        const match = JOB_MARKER.exec(text)
        if (match === null) return
        const jobId = match[1] ?? ''
        const fence = Number(match[2])
        const job = this.options.stateOf(jobId)
        if (job === undefined || job.fence !== fence) return
        if (job.state === 'cancelled' || job.state === 'done' || job.state === 'failed' || job.state === 'budget' || job.state === 'interrupted') {
          // A cancel raced the queue: drop this turn rather than run withdrawn work.
          try { this.controller.cancel({ sessionId, intent: 'stop-all' }) } catch { /* already stopped */ }
          return
        }
        this.currentJob = job
        this.jobBySession.set(sessionId, job)
        this.textByJob.set(jobId, '')
        hooks.started(jobId, sessionId)
        hooks.event({ type: 'job.progress', jobId, fence: job.fence, text: 'Working on the job.' })
        return
      }
    }
    const job = this.jobBySession.get(sessionId)
    if (job === undefined) return
    switch (event.type) {
      case 'tool/call': {
        hooks.event({ type: 'job.progress', jobId: job.jobId, fence: job.fence, text: `Using ${event.data.name}.` })
        hooks.event({ type: 'job.activity', jobId: job.jobId, fence: job.fence, kind: 'tool', label: event.data.name, sessionId })
        this.noteToolCall(job.jobId)
        return
      }
      case 'assistant/message': {
        const text = textOf(event.data.message.content)
        if (text.length > 0) this.textByJob.set(job.jobId, text)
        const usage = event.data.usage
        if (usage !== undefined) {
          const tokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
          hooks.usage(job.jobId, tokens)
        }
        hooks.event({ type: 'job.activity', jobId: job.jobId, fence: job.fence, kind: 'model', label: 'model response', sessionId })
        return
      }
      case 'turn/end': {
        if (sessionId !== this.orchestratorId || this.currentJob?.jobId !== job.jobId) return
        const kind = event.data.reason.kind
        const budget = this.budgets.get(job.jobId)
        const status: ResultStatus = budget?.read().terminal === 'budget' ? 'budget'
          : kind === 'completed' ? 'done'
          : kind === 'aborted' ? 'cancelled'
            : kind === 'interrupted' ? 'interrupted'
              : 'failed'
        const text = this.textByJob.get(job.jobId) ?? ''
        const summary = summarize(text, status)
        const details = text.length > 0 ? text : undefined
        this.currentJob = undefined
        this.jobBySession.delete(sessionId)
        this.textByJob.delete(job.jobId)
        budget?.dispose()
        this.budgets.delete(job.jobId)
        hooks.turnEnd(job.jobId, status, budget?.read().terminal === 'budget' ? 'Stopped at the job budget.' : summary, details)
        return
      }
      default:
        return
    }
  }

  private noteToolCall(jobId: string): void {
    this.hooks?.toolCall(jobId)
  }

  private async onApproval(request: ApprovalRequestLike, next: () => Promise<string>): Promise<string> {
    const sessionId = request.agent?.session.id ?? request.origin?.sessionId
    const job = sessionId === undefined ? undefined : this.jobBySession.get(sessionId)
    const hooks = this.hooks
    if (job === undefined || hooks === undefined) return next()
    const pending = hooks.ask(
      job.jobId, 'approval', request.reason ?? `Allow ${request.toolName}?`,
      [{ id: 'allow-once', label: 'Allow once' }, { id: 'deny', label: 'Deny' }],
      request.toolName, request.reason,
    )
    const local = next().then(value => ({ value, by: 'local' as const }), () => undefined)
    const hub = pending.answer.then(value => ({ value, by: 'hub' as const }))
    const first = await Promise.race([local, hub])
    if (first !== undefined && first.by === 'local' && first.value !== 'unavailable' && first.value !== 'cancelled') {
      if (first.value === 'allowed-once' || first.value === 'allowed-always' || first.value === 'allowed-always-broad') {
        this.localAnswer(pending.askId, 'allow-once')
        return 'allowed-once'
      }
      this.localAnswer(pending.askId, 'deny')
      return 'rejected'
    }
    const answer = await pending.answer
    return answer === 'allow-once' ? 'allowed-once' : 'rejected'
  }

  private async onQuestion(request: QuestionRequestLike, next: () => Promise<{ answers: { id: string; selected: string[]; custom?: string }[] }>): Promise<{ answers: { id: string; selected: string[]; custom?: string }[] }> {
    const sessionId = request.agent?.session.id ?? request.origin?.sessionId
    const job = sessionId === undefined ? undefined : this.jobBySession.get(sessionId)
    const hooks = this.hooks
    if (job === undefined || hooks === undefined) return next()
    const text = request.questions.map(question => question.detail === undefined ? question.question : `${question.question}\n${question.detail}`).join('\n\n')
    const options = request.questions.flatMap(question => (question.options ?? []).map(option => ({ id: `${question.id}:${option.label}`, label: option.label })))
    const pending = hooks.ask(job.jobId, 'question', text, options.length === 0 ? undefined : options)
    const local = next().then(value => ({ value, by: 'local' as const }), () => undefined)
    const hub = pending.answer.then(value => ({ value, by: 'hub' as const }))
    const first = await Promise.race([local, hub])
    if (first !== undefined && first.by === 'local' && first.value !== undefined && first.value.answers.length > 0) {
      this.localAnswer(pending.askId, first.value)
      return first.value
    }
    const answer = await pending.answer
    if (answer !== undefined && typeof answer !== 'string') {
      return { answers: answer.answers.map(item => ({ id: item.id, selected: [...item.selected], ...item.custom === undefined ? {} : { custom: item.custom } })) }
    }
    return { answers: [] }
  }

  private localAnswer(askId: string, value: import('./protocol/types.ts').AskAnswerValue): void {
    this.hooks?.localAnswer(askId, value)
  }
}

function summarize(text: string, status: ResultStatus): string {
  const trimmed = text.trim()
  if (trimmed.length === 0) return status === 'done' ? 'Job finished.' : `Job ended: ${status}.`
  const first = trimmed.split(/\n{2,}/u)[0] ?? trimmed
  return first.length <= 800 ? first : `${first.slice(0, 797)}…`
}
