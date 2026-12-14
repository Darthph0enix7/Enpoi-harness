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
import type { AskAnswerValue, AskOption, JobContext, ResultStatus } from './protocol/types.ts'
import type { StoredJob } from './state.ts'
import { randomUUID } from 'node:crypto'

interface AgentLike {
  readonly id?: string
  readonly session: { readonly id: string }
  readonly inbox?: {
    readonly nextTurn: readonly { readonly id: string; readonly source?: { readonly rpcId?: string } }[]
    readonly nextStep: readonly { readonly id: string; readonly source?: { readonly rpcId?: string } }[]
  }
}

interface SessionControllerLike {
  create(request: { cwd: string; agentPreset?: string; sessionId?: string }): Promise<{ sessionId: string }>
  prompt(request: {
    requestId: string; sessionId: string; mode: 'queue' | 'steer'
    content: readonly { type: 'text'; text: string }[]
  }, signal: AbortSignal): Promise<{ accepted: true }>
  cancel(request: { sessionId: string; intent?: 'detach' | 'stop-all' }): { accepted: true }
  selectModel?(request: { sessionId: string; provider: string; model: string; persistDefault: boolean }): Promise<unknown>
  updateQueue?(request: {
    sessionId: string
    itemId: string
    action: { kind: 'remove' }
  }): Promise<{ accepted: true }>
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
  /**
   * Forward approvals/questions from this executor's own event listeners.
   * Set false when the W66 decider seam owns forwarding instead (the default
   * when that seam is present).
   */
  readonly forwardAsks?: boolean
  /** Routes the hub may request per job; empty means every harness-visible route. */
  readonly allowedRoutes?: readonly string[]
  /** Whether a hub-requested per-job route may override the configured one. */
  readonly hubRouteOverride?: boolean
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
  /** The prompt requestId used to locate a still-queued job in the inbox. */
  private readonly requestIdByJob = new Map<string, string>()
  private activeSubagents = 0
  private readonly subagentInfo = new Map<string, { id: string; role: string; jobId: string }>()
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
      this.subagentInfo.set(info.id, { id: info.id, role: info.role ?? info.label ?? 'sub-agent', jobId: this.currentJob.jobId })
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
      this.subagentInfo.delete(info.id)
    })
    if (subagentEnd !== undefined) this.disposers.push(subagentEnd)

    // With the W66 decider seam the core registers a scoped decider; adding
    // these listeners too would forward one ask twice.
    if (this.options.forwardAsks !== false) {
      const approval = on('approval/request', (request: ApprovalRequestLike, next: () => Promise<string>) => this.onApproval(request, next))
      if (approval !== undefined) this.disposers.push(approval)
      const question = on('user-questions/request', (request: QuestionRequestLike, next: () => Promise<{ answers: { id: string; selected: string[]; custom?: string }[] }>) => this.onQuestion(request, next))
      if (question !== undefined) this.disposers.push(question)
    }
  }

  async start(job: StoredJob): Promise<void> {
    const state = this.options.stateOf(job.jobId)
    if (state === undefined || state.state === 'cancelled' || state.state === 'done' || state.state === 'failed' || state.state === 'budget' || state.state === 'interrupted') return
    const sessionId = await this.ensureOrchestrator()
    await this.applyRoute(sessionId, job)
    const brief = contextText(job.context)
    const text = [
      `[JARVIS-JOB ${job.jobId} ${String(job.fence)}]`,
      ...(brief.length === 0 ? [] : [`Hub context:\n${brief}`]),
      job.goal,
    ].join('\n')
    const requestId = `jarvis-${job.jobId}-${String(job.fence)}-${randomUUID()}`
    this.requestIdByJob.set(job.jobId, requestId)
    await this.controller.prompt({
      requestId,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text }],
    }, AbortSignal.timeout(30_000))
    // Attach on publish: the prompt is now in the live agent's inbox, so the
    // generic budget seam has a real session to attach to (attaching at job
    // submission raced session creation and silently attached nothing).
    this.attachBudget(job)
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
    const running = job.state === 'running' || job.state === 'waiting' || this.currentJob?.jobId === job.jobId
    if (!running) {
      // The job is queued but its turn never started. Remove the prompt from
      // the inbox so it never runs; cancelling a session only stops a live turn.
      const requestId = this.requestIdByJob.get(job.jobId)
      if (requestId !== undefined && await this.removeQueued(sessionId, requestId)) {
        this.requestIdByJob.delete(job.jobId)
        this.options.log?.(`[enpoi-jarvis] removed queued job ${job.jobId} (${reason})`)
        return
      }
    }
    this.options.log?.(`[enpoi-jarvis] cancelling job ${job.jobId}: ${reason}`)
    try {
      this.controller.cancel({ sessionId, intent: 'stop-all' })
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] cancel failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Find and remove one still-queued prompt by its requestId. */
  private async removeQueued(sessionId: string, requestId: string): Promise<boolean> {
    const updateQueue = this.controller.updateQueue
    if (updateQueue === undefined) return false
    const agents = this.ctx.get('agents') as { get?: (id: string) => AgentLike | undefined } | undefined
    const inbox = agents?.get?.(sessionId)?.inbox
    if (inbox === undefined) return false
    for (const message of [...inbox.nextTurn, ...inbox.nextStep]) {
      if (message.source?.rpcId !== requestId) continue
      try {
        await updateQueue.call(this.controller, { sessionId, itemId: message.id, action: { kind: 'remove' } })
        return true
      } catch (error) {
        this.options.log?.(`[enpoi-jarvis] queue removal failed: ${error instanceof Error ? error.message : String(error)}`)
        return false
      }
    }
    return false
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
    const subagents = [...this.subagentInfo.values()]
    if (sessionId === undefined) return { sessionId: null, state: 'missing', activeSubagents: this.activeSubagents, subagents }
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
    return { sessionId, state, activeSubagents: this.activeSubagents, subagents }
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

  private async applyRoute(sessionId: string, job: StoredJob): Promise<void> {
    let route = this.options.route()
    const requested = typeof job.route === 'string' && job.route.trim() !== '' ? job.route.trim() : undefined
    if (requested !== undefined) {
      if (this.options.hubRouteOverride === false) {
        this.options.log?.(`[enpoi-jarvis] hub-requested route "${requested}" ignored (hubRouteOverride=false)`)
      } else if (await this.routeAllowed(requested)) {
        route = requested
      } else {
        this.options.log?.(`[enpoi-jarvis] hub-requested route "${requested}" refused (not in allowedRoutes / not harness-visible)`)
      }
    }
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

  /** Whether a hub-requested route is permitted by settings and the harness catalog. */
  private async routeAllowed(route: string): Promise<boolean> {
    const allowed = this.options.allowedRoutes ?? []
    if (allowed.length > 0) return allowed.includes(route)
    const slash = route.indexOf('/')
    if (slash <= 0 || slash === route.length - 1) return false
    const llm = this.ctx.get('llm') as {
      resolveModelInfo?: (provider: string, model: string) => Promise<unknown>
    } | undefined
    if (llm?.resolveModelInfo === undefined) return true
    try {
      await llm.resolveModelInfo(route.slice(0, slash), route.slice(slash + 1))
      return true
    } catch {
      return false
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
        this.attachBudget(job)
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
        this.requestIdByJob.delete(job.jobId)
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
      [{ label: 'Allow once' }, { label: 'Deny' }],
      request.toolName,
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
    const options: AskOption[] = request.questions.flatMap(question => (question.options ?? []).map(option => ({ label: option.label })))
    const pending = hooks.ask(job.jobId, 'question', text, options.length === 0 ? undefined : options)
    const local = next().then(value => ({ value, by: 'local' as const }), () => undefined)
    const hub = pending.answer.then(value => ({ value, by: 'hub' as const }))
    const first = await Promise.race([local, hub])
    if (first !== undefined && first.by === 'local' && first.value !== undefined && first.value.answers.length > 0) {
      this.localAnswer(pending.askId, {
        selections: first.value.answers.map(item => ({
          id: item.id,
          selected: [...item.selected],
          ...item.custom === undefined ? {} : { custom: item.custom },
        })),
      })
      return first.value
    }
    const answer = await pending.answer
    if (answer !== undefined && typeof answer !== 'string') {
      return { answers: mapHubQuestionAnswer(request.questions, answer) }
    }
    return { answers: [] }
  }

  private localAnswer(askId: string, value: AskAnswerValue): void {
    this.hooks?.localAnswer(askId, value)
  }
}

/** Flatten a canonical hub context object into labelled prompt text. */
function contextText(context: JobContext | undefined): string {
  if (context === undefined) return ''
  const lines: string[] = []
  if (context.conversationTail.length > 0) lines.push(`Conversation tail:\n- ${context.conversationTail.join('\n- ')}`)
  if (context.operatorFacts !== undefined && context.operatorFacts.length > 0) lines.push(`Operator facts:\n- ${context.operatorFacts.join('\n- ')}`)
  if (context.devices !== undefined && context.devices.length > 0) lines.push(`Devices:\n- ${context.devices.join('\n- ')}`)
  if (context.rules !== undefined && context.rules.length > 0) lines.push(`Rules:\n- ${context.rules.join('\n- ')}`)
  if (context.knowledge !== undefined && context.knowledge.length > 0) lines.push(`Knowledge:\n${context.knowledge}`)
  return lines.join('\n')
}

/** Map a canonical question answer (reply/selections) back to harness answers. */
function mapHubQuestionAnswer(
  questions: readonly { id: string; options?: readonly { label: string }[] }[],
  answer: { reply?: string; selections?: readonly { id: string; selected: readonly string[]; custom?: string }[] },
): { id: string; selected: string[]; custom?: string }[] {
  const selections = answer.selections ?? []
  const out: { id: string; selected: string[]; custom?: string }[] = []
  for (const [index, question] of questions.entries()) {
    const labels = new Set((question.options ?? []).map(option => option.label))
    const match = selections.find(selection => selection.id === question.id)
      ?? selections.find(selection => selection.selected.some(label => labels.has(label)))
      ?? selections[index]
    if (match !== undefined) {
      out.push({ id: question.id, selected: [...match.selected], ...match.custom === undefined ? {} : { custom: match.custom } })
      continue
    }
    if (index === 0 && answer.reply !== undefined) {
      out.push({ id: question.id, selected: [], custom: answer.reply })
      continue
    }
    out.push({ id: question.id, selected: [] })
  }
  return out
}

function summarize(text: string, status: ResultStatus): string {
  const trimmed = text.trim()
  if (trimmed.length === 0) return status === 'done' ? 'Job finished.' : `Job ended: ${status}.`
  const first = trimmed.split(/\n{2,}/u)[0] ?? trimmed
  return first.length <= 800 ? first : `${first.slice(0, 797)}…`
}
