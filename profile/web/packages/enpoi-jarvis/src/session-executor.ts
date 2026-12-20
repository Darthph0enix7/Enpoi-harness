/**
 * Harness session executor for Jarvis jobs.
 *
 * Every job runs in its own fresh session in the Jarvis workspace created with
 * the `jarvis` preset (`agentPreset`), so context, cancel, budget and crash
 * boundaries are per job while memory, skills, tools and MCP stay shared. The
 * executor translates each job session's events into job lifecycle, usage,
 * progress, activity and result callbacks for {@link WorkerCore}, forwards
 * approvals/questions to the hub, answers `job.inspect` from the session log /
 * budget / sub-agent catalog, and cancels a job together with its sub-agents.
 *
 * There is no long-lived orchestrator session: `status()` aggregates the live
 * job sessions (the protocol keeps its `orchestrator` status field for wire
 * compatibility).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Executor, ExecutorHooks, ExecutorStatus, JobInspectionEvidence } from './core.ts'
import type {
  AskAnswerValue, AskOption, JobContext, JobInspectionSubagent, JobInspectionTool, ResultStatus,
} from './protocol/types.ts'
import type { StoredJob } from './state.ts'
import { randomUUID } from 'node:crypto'
import { contentText, extractContext, extractKnownContext, type ContextRef, type SourcedContextRef } from './context-extract.ts'
import {
  callContext, callHubNotesFor, HUB_PREFLIGHT_TOOL, NotesDedupe, notesMessage, notesToolAvailable, recordNotesReceipt,
  renderNotes, resolveNotesSettings, type NotesCallResult, type NotesSettings, type NoteItem, type ToolRegistryLike,
} from './notes-injection.ts'
import { TraceRecorder, type JobTraceEntry } from './trace.ts'
import { parseDeclaredEffect } from './effects.ts'
import { reportRouteDiagnostic, resolveRouteReference, routeAllowedByPatterns, type ResolvedRoute } from './routes.ts'
import { UsageAccumulator, type ModelPrice, type UsageDetail } from './usage.ts'

interface AgentLike {
  readonly id?: string
  readonly session: { readonly id: string }
  readonly inject?: (message: unknown) => void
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
  selectModel?(request: {
    sessionId: string; provider: string; model: string; persistDefault: boolean
    chain?: string; reasoningEffort?: string
  }): Promise<unknown>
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

interface SessionObservationLike {
  readonly events: readonly SessionEvent[]
  dispose?: () => void
  [Symbol.dispose]?: () => void
}

interface SessionQueryLike {
  observeSession?: (
    sessionId: string,
    options?: { projectionMode?: 'all' | 'none'; signal?: AbortSignal },
  ) => Promise<SessionObservationLike>
  readSession?: (sessionId: string) => Promise<{ readonly events: readonly SessionEvent[] }>
}

interface SubagentCatalogRow {
  readonly id: string
  readonly label?: string
  readonly name?: string
  readonly mode?: string
}

interface SubagentServiceLike {
  listDescendants?: (rootSessionId: string, signal?: AbortSignal) => Promise<readonly SubagentCatalogRow[]>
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
  readonly allowedRoutes?: readonly string[] | (() => readonly string[])
  /** Whether a hub-requested per-job route may override the configured one. */
  readonly hubRouteOverride?: boolean | (() => boolean)
  /** Seed new job sessions as full access (no local approvals). */
  readonly fullAccess?: () => boolean
  /** Shell safety guard limits, read fresh so settings stay live. */
  readonly guard?: () => { readonly shellTimeoutMs: number; readonly maxShellCallsPerJob: number }
  /** Called when a job starts (before its prompt is queued); e.g. refresh the hub MCP roster. */
  readonly onJobStart?: (job: StoredJob) => void | Promise<void>
  /** Live notes-injection settings (doc 113 §3): extractors, budget, timeout. */
  readonly notes?: () => Partial<NotesSettings> | undefined
  /** Live trace cap (doc 113 §5); default 200. */
  readonly trace?: () => { readonly maxEntries: number } | undefined
  /** Live per-route usage prices (USD per 1M tokens) for `usage.cost`. */
  readonly prices?: () => Readonly<Record<string, ModelPrice>> | undefined
  /** Whether provisional quota.parked/quota.resumed job.activity records may be emitted. */
  readonly quotaActivity?: () => boolean
  readonly log?: (message: string) => void
}

interface ToolHookExecLike {
  readonly name: string
  readonly arguments?: unknown
  readonly agent?: AgentLike & { readonly inject?: (message: unknown) => void }
  readonly origin?: { readonly sessionId?: string }
}

interface ToolHookResultLike {
  readonly isError?: boolean
  readonly content?: unknown
}

interface BudgetHandleLike {
  read(): { terminal: 'budget' | null; usage: { tokens: number; toolCalls?: number; wallMs?: number } }
  dispose(): void
}

const JOB_MARKER = /^\[JARVIS-JOB ([A-Za-z0-9][A-Za-z0-9._:-]{0,127}) ([0-9]{1,16})\]\n?/u
const TERMINAL_STATES: ReadonlySet<string> = new Set(['done', 'failed', 'cancelled', 'budget', 'interrupted'])
const MAX_TRACKED_TEXTS = 200

function contextKey(entry: { readonly kind: string; readonly value: string }): string {
  return `${entry.kind}\u0000${entry.value}`
}

/** Context entries explained by tool arguments (vs only by the tool result). */
function runToolContext(name: string, args: unknown, settings: NotesSettings): Set<string> {
  const keys = new Set<string>()
  try {
    const argumentOnly = extractContext({ name, args, extractors: settings.extractors, tlds: settings.tlds })
    for (const entry of argumentOnly) keys.add(contextKey(entry))
  } catch {
    // Provenance tagging is best effort; unknown tags fall back to result.
  }
  return keys
}

function textOf(content: readonly { type: string; text?: string }[] | undefined): string {
  if (content === undefined) return ''
  return content.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text ?? '').join('\n')
}

function isTerminal(state: string): boolean {
  return TERMINAL_STATES.has(state)
}


/**
 * Whether a submit explicitly authorized a fallback to the configured/default
 * route after an explicit hub-requested route was refused. Tolerant adapter:
 * works whether the optional fields exist in the protocol or arrive on the job
 * context (and never treats truthy prose as authorization).
 */
export function explicitRouteFallbackAllowed(job: StoredJob | undefined): boolean {
  if (job === undefined) return false
  const allowValue = (value: unknown, depth = 0): boolean => {
    if (depth > 2) return false
    if (value === true) return true
    if (typeof value === 'string') return ['allow', 'allowed', 'true', 'explicit'].includes(value.trim().toLowerCase())
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>
      return allowValue(record.allowed ?? record.enabled ?? record.mode ?? record.policy, depth + 1)
    }
    return false
  }
  const sources: unknown[] = [job.context, job]
  const keys = [
    'routeFallback', 'allowRouteFallback', 'fallbackAllowed', 'allowFallback', 'fallback',
    'routeFallbackPolicy', 'fallbackPolicy',
  ] as const
  for (const source of sources) {
    if (source === null || typeof source !== 'object' || Array.isArray(source)) continue
    const record = source as Record<string, unknown>
    for (const key of keys) {
      if (key in record && allowValue(record[key])) return true
    }
  }
  return false
}

/** One executor bound to a live harness context. */
export class SessionExecutor implements Executor {
  private hooks: ExecutorHooks | undefined
  /** Root job session and tracked sub-agent sessions mapped to their job. */
  private readonly jobBySession = new Map<string, StoredJob>()
  /** Root session per job. */
  private readonly sessionByJob = new Map<string, string>()
  /** The prompt requestId of a dispatched job whose turn has not been admitted yet. */
  private readonly pendingPromptByJob = new Map<string, { sessionId: string; requestId: string }>()
  /** Steer prompt requestId → jobId, until the durable user/message admits it. */
  private readonly steerRequests = new Map<string, string>()
  private readonly startedJobs = new Set<string>()
  private readonly disposers: (() => void)[] = []
  private readonly textByJob = new Map<string, string>()
  private readonly budgets = new Map<string, BudgetHandleLike>()
  private readonly shellCallsByJob = new Map<string, number>()
  private readonly subagentInfo = new Map<string, { id: string; role: string; label: string; jobId: string }>()
  private readonly notesDedupe = new NotesDedupe()
  private readonly routeRefusals = new Map<string, string>()
  private readonly declaredEffectByJob = new Map<string, 'none' | 'applied' | 'unknown'>()
  private readonly providerAttempts = new Map<string, string[]>()
  private readonly providerFailureByJob = new Map<string, { readonly summary: string; readonly everyRouteFailed: boolean }>()
  private readonly traces = new Map<string, TraceRecorder>()
  private readonly usages = new Map<string, UsageAccumulator>()
  private readonly traceSlots = new WeakMap<object, { jobId: string; seq: number; startedAt: number }>()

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
      const parentJob = this.jobBySession.get(info.parentSessionId)
      if (parentJob === undefined) return
      const job = this.options.stateOf(parentJob.jobId) ?? parentJob
      if (isTerminal(job.state)) return
      const role = info.role ?? info.label ?? 'sub-agent'
      this.jobBySession.set(info.id, job)
      this.subagentInfo.set(info.id, { id: info.id, role, label: info.label ?? role, jobId: job.jobId })
      if (this.hooks !== undefined) {
        this.hooks.event({
          type: 'job.progress', jobId: job.jobId, fence: job.fence,
          text: `Delegated to ${role}.`,
        })
        this.hooks.event({
          type: 'job.activity', jobId: job.jobId, fence: job.fence,
          kind: 'subagent', label: info.label ?? role, sessionId: info.id,
        })
      }
    })
    if (subagentStart !== undefined) this.disposers.push(subagentStart)
    const subagentEnd = on('subagent/end', (info: { id: string; parentSessionId: string }) => {
      this.jobBySession.delete(info.id)
      this.subagentInfo.delete(info.id)
    })
    if (subagentEnd !== undefined) this.disposers.push(subagentEnd)

    // Shell stuck guard: a hung or looping shell in a Jarvis session is
    // bounded by a per-call timeout (the command's signal is aborted, so the
    // shell executor kills the process) and a per-job call ceiling that denies
    // further shell calls with a clear instruction to report the blocker.
    const isShell = (name: string): boolean => name === 'bash' || name === 'pwsh' || name === 'shell' || name === 'run_shell'
    const toolSessionId = (exec: { agent?: { session?: { id?: string } }; origin?: { sessionId?: string } }): string | undefined =>
      exec.agent?.session?.id ?? exec.origin?.sessionId
    const preExecute = on('tools/pre-execute', async (exec: { name: string; agent?: { session?: { id?: string } }; origin?: { sessionId?: string } }, next: () => Promise<unknown>) => {
      if (!isShell(exec.name)) return next()
      const sessionId = toolSessionId(exec)
      const job = this.jobForSession(sessionId)
      if (job === undefined) return next()
      const max = this.options.guard?.().maxShellCallsPerJob ?? 0
      const used = this.shellCallsByJob.get(job.jobId) ?? 0
      if (max > 0 && used >= max) {
        this.options.log?.(`[enpoi-jarvis] shell stuck guard denied ${exec.name} for job ${job.jobId} after ${String(used)} calls`)
        return {
          kind: 'deny',
          reason: `Shell guard: this job already made ${String(used)} shell calls (limit ${String(max)}). Stop shell loops; use the hub tools or report the blocker and what you tried.`,
          info: { name: 'ShellStuckGuardDenied', code: 'SHELL_CALL_LIMIT' },
        }
      }
      this.shellCallsByJob.set(job.jobId, used + 1)
      return next()
    })
    if (preExecute !== undefined) this.disposers.push(preExecute)
    const execute = on('tools/execute', async (exec: { name: string; signal: AbortSignal; agent?: { session?: { id?: string } }; origin?: { sessionId?: string } }, next: () => Promise<{ isError: boolean; content?: unknown; error?: unknown }>) => {
      if (!isShell(exec.name)) return next()
      const job = this.jobForSession(toolSessionId(exec))
      if (job === undefined) return next()
      const timeoutMs = this.options.guard?.().shellTimeoutMs ?? 0
      if (!(timeoutMs > 0)) return next()
      const upstream = exec.signal
      const timeout = AbortSignal.timeout(timeoutMs)
      exec.signal = AbortSignal.any([upstream, timeout])
      try {
        const result = await next()
        if (timeout.aborted && !upstream.aborted) {
          const message = `shell command timed out after ${String(timeoutMs)}ms and was killed (stuck-shell guard)`
          this.options.log?.(`[enpoi-jarvis] ${message} for job ${job.jobId}`)
          return {
            isError: true,
            content: [{ type: 'text', text: `Error: ${message}` }],
            error: { message, info: { name: 'ShellStuckGuardTimeout', code: 'SHELL_TIMED_OUT' } },
          }
        }
        return result
      } finally {
        exec.signal = upstream
      }
    })
    if (execute !== undefined) this.disposers.push(execute)

    // Doc 113 §3/§5: trace timing/order and hub notes injection run only for
    // tracked Jarvis job sessions (root and sub-agents). Both hooks fail open.
    const preNotes = on('tools/pre-execute', async (exec: ToolHookExecLike, next: () => Promise<unknown>) => {
      const job = this.jobForSession(toolSessionId(exec))
      if (job !== undefined) {
        try {
          const seq = this.traceRecorder(job.jobId).begin(exec.name)
          this.traceSlots.set(exec, { jobId: job.jobId, seq, startedAt: Date.now() })
        } catch { /* timing is best-effort */ }
      }
      return next()
    })
    if (preNotes !== undefined) this.disposers.push(preNotes)
    const postNotes = on('tools/post-execute', async (exec: ToolHookExecLike, result: ToolHookResultLike, next: () => Promise<unknown>) => {
      const decision = await next()
      const job = this.jobForSession(toolSessionId(exec))
      if (job === undefined) return decision
      try {
        const settings = resolveNotesSettings(this.options.notes?.())
        const resultText = contentText(result.content)
        const context: ContextRef[] = callContext({ name: exec.name, args: exec.arguments, resultText }, settings)
        const triggered = runToolContext(exec.name, exec.arguments, settings)
        const sourced: SourcedContextRef[] = context.map(entry => ({
          ...entry,
          source: triggered.has(contextKey(entry)) ? 'tool-arguments' : 'tool-result',
        }))
        const slot = this.traceSlots.get(exec)
        const startedAt = slot?.jobId === job.jobId ? slot.startedAt : Date.now()
        const durationMs = Math.max(0, Date.now() - startedAt)
        const outcome: 'ok' | 'error' = result.isError === true || (decision as { kind?: string } | undefined)?.kind === 'block' ? 'error' : 'ok'
        const recorder = this.traceRecorder(job.jobId)
        if (slot !== undefined && slot.jobId === job.jobId) recorder.complete(slot.seq, { context, outcome, durationMs })
        else recorder.complete(recorder.begin(exec.name), { context, outcome, durationMs })
        if (settings.enabled) {
          const sessionId = this.sessionByJob.get(job.jobId) ?? job.sessionId ?? toolSessionId(exec)
          await this.injectNotes(job, exec, sourced, settings, sessionId)
        }
      } catch (error) {
        this.options.log?.(`[enpoi-jarvis] notes/trace hook failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      return decision
    })
    if (postNotes !== undefined) this.disposers.push(postNotes)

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
    if (state === undefined || isTerminal(state.state)) return
    if (this.options.cwd.length === 0) throw new Error('the Jarvis workspace path is empty')
    if (this.sessionByJob.has(job.jobId)) return
    const created = await this.controller.create({ cwd: this.options.cwd, agentPreset: this.options.presetId })
    const sessionId = created.sessionId
    const agents = this.ctx.get('agents') as { get?: (id: string) => AgentLike | undefined } | undefined
    if (agents?.get !== undefined && agents.get(sessionId) === undefined) {
      this.options.log?.('[enpoi-jarvis] job session was created but is not live yet')
    }
    this.seedFullAccess(sessionId)
    // A new fence is a fresh job: reset per-job notes/trace/usage accumulators.
    this.notesDedupe.forget(job.jobId)
    this.traces.delete(job.jobId)
    this.usages.delete(job.jobId)
    this.providerAttempts.delete(job.jobId)
    this.providerFailureByJob.delete(job.jobId)
    this.sessionByJob.set(job.jobId, sessionId)
    this.jobBySession.set(sessionId, job)
    // The job may have been cancelled or superseded while the session was being created.
    if (isTerminal((this.options.stateOf(job.jobId) ?? job).state)) {
      this.forgetJob(job.jobId)
      try { this.controller.cancel({ sessionId, intent: 'stop-all' }) } catch { /* already stopped */ }
      return
    }
    this.routeRefusals.delete(job.jobId)
    await this.applyRoute(sessionId, job)
    // An explicit hub-requested route refusal must never silently select the
    // configured/default (possibly paid) route. Only a submit that explicitly
    // authorizes fallback may proceed; otherwise refuse the job before any
    // prompt/model request is issued.
    if (this.routeRefusals.has(job.jobId) && !explicitRouteFallbackAllowed(job)) {
      this.refuseJobStart(job, sessionId)
      return
    }
    try {
      await this.options.onJobStart?.(job)
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] job-start hook failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (isTerminal((this.options.stateOf(job.jobId) ?? job).state)) {
      this.forgetJob(job.jobId)
      try { this.controller.cancel({ sessionId, intent: 'stop-all' }) } catch { /* already stopped */ }
      return
    }
    // Known-context preflight (doc 123 §4): query notes_for before the first
    // model step with goal/context refs known at submit time. Fail open and
    // bounded by the same timeout/token budget as post-tool injection.
    const notesSettings = resolveNotesSettings(this.options.notes?.())
    if (notesSettings.enabled) {
      const known = extractKnownContext({ goal: job.goal, context: job.context, job, extractors: notesSettings.extractors, tlds: notesSettings.tlds })
      if (known.length > 0) {
        try {
          await this.preflightNotes(job, sessionId, notesSettings, known)
        } catch (error) {
          this.options.log?.(`[enpoi-jarvis] notes preflight failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    if (isTerminal((this.options.stateOf(job.jobId) ?? job).state)) {
      this.forgetJob(job.jobId)
      try { this.controller.cancel({ sessionId, intent: 'stop-all' }) } catch { /* already stopped */ }
      return
    }
    const brief = contextText(job.context)
    const text = [
      `[JARVIS-JOB ${job.jobId} ${String(job.fence)}]`,
      ...(brief.length === 0 ? [] : [`Hub context:\n${brief}`]),
      job.goal,
    ].join('\n')
    const requestId = `jarvis-${job.jobId}-${String(job.fence)}-${randomUUID()}`
    this.pendingPromptByJob.set(job.jobId, { sessionId, requestId })
    try {
      await this.controller.prompt({
        requestId,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, AbortSignal.timeout(30_000))
    } catch (error) {
      this.pendingPromptByJob.delete(job.jobId)
      this.forgetJob(job.jobId)
      throw error
    }
    // Attach on publish: the prompt is now in the live agent's inbox, so the
    // generic budget seam has a real session to attach to.
    this.attachBudget(job, sessionId)
    this.options.log?.(`[enpoi-jarvis] queued job ${job.jobId} fence ${String(job.fence)} in session ${sessionId}`)
  }

  /** Attach the generic harness budget seam to one job session when it is composed. */
  private attachBudget(job: StoredJob, sessionId: string): void {
    if (this.budgets.has(job.jobId) || this.options.limitsFor === undefined) return
    const service = this.ctx.get('sessionBudgets') as { attach?: (session: unknown, limits: Record<string, number>) => BudgetHandleLike } | undefined
    if (service?.attach === undefined) return
    const agents = this.ctx.get('agents') as { get?: (id: string) => AgentLike | undefined } | undefined
    const sessions = this.ctx.get('sessions') as { get?: (id: string) => unknown } | undefined
    const session = agents?.get?.(sessionId)?.session ?? sessions?.get?.(sessionId)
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

  /** Detailed cross-tree usage aggregate for one job (behind resultUsageDetail). */
  usageFor(jobId: string): UsageDetail | undefined {
    return this.usages.get(jobId)?.detail(this.options.prices?.() ?? {})
  }

  /** Bounded ordered tool-call trace for one job (behind resultTrace). */
  traceFor(jobId: string): readonly JobTraceEntry[] {
    const trace = this.traces.get(jobId)?.snapshot() ?? []
    return trace.slice(-Math.max(1, Math.min(200, Math.floor(this.options.trace?.()?.maxEntries ?? 200))))
  }

  private traceRecorder(jobId: string): TraceRecorder {
    let recorder = this.traces.get(jobId)
    if (recorder === undefined) {
      const max = Math.max(1, Math.min(200, Math.floor(this.options.trace?.()?.maxEntries ?? 200)))
      recorder = new TraceRecorder(max)
      this.traces.set(jobId, recorder)
      pruneMap(this.traces, 200)
    }
    return recorder
  }

  private usageAccumulator(jobId: string): UsageAccumulator {
    let acc = this.usages.get(jobId)
    if (acc === undefined) {
      acc = new UsageAccumulator()
      this.usages.set(jobId, acc)
      pruneMap(this.usages, 200)
    }
    return acc
  }

  /** Call hub `notes_for` for new context triggers and inject logged notes next step. */
  private async injectNotes(
    job: StoredJob,
    exec: ToolHookExecLike,
    context: readonly SourcedContextRef[],
    settings: NotesSettings,
    sessionId?: string,
  ): Promise<void> {
    if (this.notesDedupe.claim(job.jobId, context) === undefined) return
    const tools = this.ctx.get('tools') as ToolRegistryLike | undefined
    const agent = exec.agent as (AgentLike & { readonly inject?: (message: unknown) => void }) | undefined
    if (agent === undefined || typeof agent.inject !== 'function') return
    if (!notesToolAvailable(tools, agent)) return
    const result = await callHubNotesFor({
      tools, agent, context, tool: exec.name, jobId: job.jobId, timeoutMs: settings.timeoutMs,
    })
    await this.deliverNotes({ job, agent, context, result, settings, tool: exec.name, ...sessionId === undefined ? {} : { sessionId } })
  }

  /** Recent session agent for preflight injection before the first prompt. */
  private agentForSession(sessionId: string): (AgentLike & { readonly inject?: (message: unknown) => void }) | undefined {
    try {
      const agents = this.ctx.get('agents') as { get?: (id: string) => unknown } | undefined
      const agent = agents?.get?.(sessionId)
      return agent !== null && typeof agent === 'object'
        ? agent as AgentLike & { readonly inject?: (message: unknown) => void }
        : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Known-context preflight before the first model step: derive bounded refs
   * from the submitted goal/context through the extractor table and query the
   * hub once. Fail open, deduped per job, and never blocks the prompt beyond
   * the bounded notes timeout.
   */
  private async preflightNotes(
    job: StoredJob,
    sessionId: string,
    settings: NotesSettings,
    known: readonly SourcedContextRef[],
  ): Promise<void> {
    if (known.length === 0) return
    const agent = this.agentForSession(sessionId)
    if (agent === undefined || typeof agent.inject !== 'function') return
    const tools = this.ctx.get('tools') as ToolRegistryLike | undefined
    if (!notesToolAvailable(tools, agent)) return
    if (this.notesDedupe.claim(job.jobId, known) === undefined) return
    const result = await callHubNotesFor({
      tools, agent, context: known, tool: HUB_PREFLIGHT_TOOL, jobId: job.jobId, timeoutMs: settings.timeoutMs,
    })
    await this.deliverNotes({ job, agent, context: known, result, settings, tool: HUB_PREFLIGHT_TOOL, sessionId })
  }

  /** Dedupe/render/inject one notes result and record attempted/matched/delivered receipt. */
  private async deliverNotes(input: {
    readonly job: StoredJob
    readonly agent: AgentLike & { readonly inject?: (message: unknown) => void }
    readonly context: readonly SourcedContextRef[]
    readonly result: NotesCallResult
    readonly settings: NotesSettings
    readonly tool: string
    readonly sessionId?: string
  }): Promise<void> {
    const { job, agent, context, result, settings, tool, sessionId } = input
    let deliveredNotes: readonly NoteItem[] = []
    if (result.supported && result.notes.length > 0) {
      const unseen = this.notesDedupe.unseen(job.jobId, result.notes)
      const rendered = unseen.length === 0
        ? undefined
        : renderNotes(unseen, { tokenBudget: settings.tokenBudget, maxNotes: settings.maxNotes, tool })
      if (rendered !== undefined && typeof agent.inject === 'function') {
        try {
          agent.inject(notesMessage(rendered.text))
          deliveredNotes = rendered.notes
        } catch (error) {
          this.options.log?.(`[enpoi-jarvis] notes injection failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    const idsOf = (notes: readonly NoteItem[]): string[] =>
      notes.map(note => note.id).filter((id): id is string => id !== undefined && id !== '')
    recordNotesReceipt({
      jobId: job.jobId,
      ...sessionId === undefined ? {} : { sessionId },
      tool,
      context,
      supported: result.supported,
      matched: result.notes.length,
      matchedIds: idsOf(result.notes),
      delivered: deliveredNotes.length,
      deliveredIds: idsOf(deliveredNotes),
      trimmed: Math.max(0, result.notes.length - deliveredNotes.length),
    })
  }

  /** Refuse a job before its prompt because an explicit requested route was refused. */
  private refuseJobStart(job: StoredJob, sessionId: string): void {
    const reason = this.routeRefusals.get(job.jobId) ?? 'requested route refused'
    const summary = `Job refused before start: ${reason}. No fallback route was selected because the submit did not explicitly allow route fallback.`
    this.options.log?.(`[enpoi-jarvis] job ${job.jobId} refused before start: ${reason}`)
    this.pendingPromptByJob.delete(job.jobId)
    this.forgetJob(job.jobId)
    try { this.controller.cancel({ sessionId, intent: 'stop-all' }) } catch { /* session never started */ }
    if (this.hooks === undefined) throw new Error(reason)
    this.hooks.turnEnd(job.jobId, 'failed', summary, undefined)
  }

  async steer(job: StoredJob, text: string): Promise<void> {
    const sessionId = this.sessionByJob.get(job.jobId) ?? job.sessionId
    if (sessionId === undefined) throw new Error('steering was refused: the job session is not running')
    const requestId = `jarvis-steer-${job.jobId}-${randomUUID()}`
    this.steerRequests.set(requestId, job.jobId)
    try {
      await this.controller.prompt({
        requestId,
        sessionId,
        mode: 'steer',
        content: [{ type: 'text', text }],
      }, AbortSignal.timeout(15_000))
    } catch (error) {
      this.steerRequests.delete(requestId)
      throw new Error(`steering was refused: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async cancel(job: StoredJob, reason: string): Promise<void> {
    const sessionId = this.sessionByJob.get(job.jobId) ?? job.sessionId
    if (sessionId === undefined) return
    // A dispatched job whose turn never started: remove the prompt from its
    // session inbox so it never runs; cancelling a session only stops a live turn.
    const pending = this.pendingPromptByJob.get(job.jobId)
    if (pending !== undefined && pending.sessionId === sessionId) {
      if (await this.removeQueued(sessionId, pending.requestId)) {
        this.options.log?.(`[enpoi-jarvis] removed queued job ${job.jobId} (${reason})`)
        this.forgetJob(job.jobId)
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

  /** Find and remove one still-queued prompt by its requestId in one session's inbox. */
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

  /** Root live session id of one job (tracked session or the stored ledger session). */
  sessionForJob(jobId: string): string | undefined {
    return this.sessionByJob.get(jobId) ?? this.options.stateOf(jobId)?.sessionId
  }

  /**
   * Prepare a non-job Jarvis session (the hidden automation runner) with the
   * same full-access seed and route a job session receives.
   */
  async seedRunnerSession(sessionId: string): Promise<void> {
    this.seedFullAccess(sessionId)
    await this.applyRoute(sessionId, undefined)
  }

  /** The job a tracked Jarvis session (root or sub-agent) is working on, for per-call MCP headers. */
  jobForSession(sessionId: string | undefined): StoredJob | undefined {
    if (sessionId === undefined) return undefined
    return this.jobBySession.get(sessionId)
  }

  /** Whether a session belongs to this plugin (a job session or a tracked child). */
  tracks(sessionId: string | undefined): boolean {
    return sessionId !== undefined && this.jobBySession.has(sessionId)
  }

  status(): ExecutorStatus {
    const active = [...this.sessionByJob.entries()].filter(([jobId]) => {
      const job = this.options.stateOf(jobId)
      return job !== undefined && !isTerminal(job.state)
    })
    const subagents = [...this.subagentInfo.values()]
    if (active.length === 0) return { sessionId: null, state: 'idle', activeSubagents: subagents.length, subagents }
    let state: ExecutorStatus['state'] = 'running'
    let preferred: string | undefined
    for (const [, sessionId] of active) {
      preferred ??= sessionId
      try {
        const execution = this.controller.executionState?.({ sessionId })
        if (execution === undefined) continue
        if (execution.latch === 'waiting_approval') state = 'waiting_approval'
        else if (execution.latch === 'waiting_subagents' && state === 'running') state = 'waiting_subagents'
      } catch {
        // A cold session is still addressable; keep the tracked state.
      }
    }
    return { sessionId: preferred ?? null, state, activeSubagents: subagents.length, subagents }
  }

  async dispose(): Promise<void> {
    for (const budget of this.budgets.values()) budget.dispose()
    this.budgets.clear()
    for (const dispose of this.disposers.splice(0)) {
      try { dispose() } catch { /* listener already gone */ }
    }
  }

  /**
   * Full-access Jarvis preset: each job session runs with danger-full-access
   * and approval policy `never`, so its own tools, shell, files and internal
   * MCP probes never raise local approval asks. Hub-side approvals (R2 hub
   * tools) remain hub decisions, and the decider seam still forwards any ask
   * that still arises if the preset is later tightened. Delegated children
   * inherit the sandbox override and full-access preset through the sub-agent
   * delegation capture (and always pin approval `never`).
   */
  private seedFullAccess(sessionId: string): void {
    if (this.options.fullAccess?.() === false) return
    const sessions = this.ctx.get('sessions') as { get?: (id: string) => { append?: (type: string, data: unknown) => void } | undefined } | undefined
    const session = sessions?.get?.(sessionId)
    if (session?.append === undefined) {
      this.options.log?.('[enpoi-jarvis] full-access seeding skipped: session store unavailable')
      return
    }
    try {
      session.append('permission/preset', { preset: 'danger-full-access' })
      session.append('sandbox/mode', { mode: 'danger-full-access' })
      session.append('approval/policy', { policy: 'never' })
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] full-access seeding failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Kept for the live preset/roles reload call site. Job sessions are created
   * fresh for every job, so a preset revision change never binds an existing
   * long-lived session; there is nothing to recycle.
   */
  resetOrchestratorIfIdle(): void {
    // No long-lived orchestrator session exists (one session per job).
  }

  private async applyRoute(sessionId: string, job: StoredJob | undefined): Promise<void> {
    const configured = this.options.route()
    const requested = job !== undefined && typeof job.route === 'string' && job.route.trim() !== '' ? job.route.trim() : undefined
    let configuredFailure: string | undefined
    let requestedRefused = false
    if (requested !== undefined) {
      const overrideAllowed = typeof this.options.hubRouteOverride === 'function' ? this.options.hubRouteOverride() : this.options.hubRouteOverride !== false
      if (!overrideAllowed) {
        this.refuseRoute(job, sessionId, `requested route "${requested}" refused: hubRouteOverride is false`)
        requestedRefused = true
      } else {
        const resolution = await resolveRouteReference(this.ctx, requested)
        if (!resolution.ok) {
          this.refuseRoute(job, sessionId, `requested route "${requested}" refused: ${resolution.reason}`)
          requestedRefused = true
        } else {
          const rawAllowed = this.options.allowedRoutes
          const allowed = typeof rawAllowed === 'function' ? rawAllowed() : rawAllowed ?? []
          if (!routeAllowedByPatterns(requested, allowed, resolution)) {
            this.refuseRoute(job, sessionId, `requested route "${requested}" refused: not in allowedRoutes`)
            requestedRefused = true
          } else if (await this.selectRoute(sessionId, resolution)) {
            return
          } else {
            this.refuseRoute(job, sessionId, `requested route "${requested}" refused: the session controller rejected the route`)
            requestedRefused = true
          }
        }
      }
    }
    // A refused explicit hub route only falls through to the configured route
    // when the submit explicitly authorized fallback; start() refuses the job
    // otherwise so no unintended paid/default route is selected.
    if (requestedRefused && (job === undefined || !explicitRouteFallbackAllowed(job))) return
    if (configured === null || configured.trim() === '' || configured.trim() === 'default' || configured.trim() === 'inherit') return
    const configuredRef = configured.trim()
    const resolution = await resolveRouteReference(this.ctx, configuredRef)
    if (!resolution.ok) {
      configuredFailure = resolution.reason
    } else if (await this.selectRoute(sessionId, resolution)) {
      return
    } else {
      configuredFailure = 'the session controller rejected the route'
    }
    if (configuredFailure !== undefined) {
      // Configured route is stale or unusable: fall through to the session
      // default (the harness's own default selection) and name the stale ref.
      const message = `configured job route "${configuredRef}" is stale/unusable: ${configuredFailure}; falling through to the session default (${job === undefined ? 'runner session' : `job ${job.jobId}`})`
      reportRouteDiagnostic(this.ctx, 'model-routes/stale-route', message, this.options.log)
      if (job !== undefined && this.hooks !== undefined) {
        this.hooks.event({ type: 'job.activity', jobId: job.jobId, fence: job.fence, kind: 'route.stale', label: message, sessionId })
      }
    }
  }

  /** Select one resolved route on a session; false when selectModel is unavailable or refuses it. */
  private async selectRoute(sessionId: string, route: ResolvedRoute): Promise<boolean> {
    if (this.controller.selectModel === undefined) return false
    try {
      await this.controller.selectModel({
        sessionId, provider: route.provider, model: route.model, persistDefault: false,
        ...route.chain === undefined ? {} : { chain: route.chain },
        ...route.effort === undefined ? {} : { reasoningEffort: route.effort },
      })
      return true
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] job route "${route.route}" was refused: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /** Record one refused hub-requested route and surface it as activity + result note. */
  private refuseRoute(job: StoredJob | undefined, sessionId: string, reason: string): void {
    this.options.log?.(`[enpoi-jarvis] ${reason}`)
    if (job === undefined) return
    this.routeRefusals.set(job.jobId, reason)
    while (this.routeRefusals.size > 500) {
      const oldest = this.routeRefusals.keys().next().value
      if (oldest === undefined) break
      this.routeRefusals.delete(oldest)
    }
    if (this.hooks !== undefined) {
      this.hooks.event({ type: 'job.activity', jobId: job.jobId, fence: job.fence, kind: 'route.refused', label: reason, sessionId })
    }
  }

  /** Route refusal note for job.result (empty when none). */
  routeRefusal(jobId: string): string | undefined {
    return this.routeRefusals.get(jobId)
  }

  /** Provider/route failure summary when every route failed (doc 120 D1). */
  providerFailure(jobId: string): { readonly summary: string; readonly everyRouteFailed: boolean } | undefined {
    return this.providerFailureByJob.get(jobId)
  }

  /** Record one durable provider-attempt failure (bounded per job). */
  private recordProviderAttempt(jobId: string, raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return
    const data = raw as Record<string, unknown>
    const provider = typeof data.provider === 'string' ? data.provider : ''
    const model = typeof data.model === 'string' ? data.model : ''
    const code = typeof data.code === 'string' ? data.code : 'UNKNOWN'
    const message = typeof data.message === 'string' ? data.message.replace(/\s+/gu, ' ').trim().slice(0, 300) : ''
    const next = typeof data.next === 'object' && data.next !== null
      ? (() => {
          const row = data.next as Record<string, unknown>
          return typeof row.provider === 'string' && typeof row.model === 'string' ? `${row.provider}/${row.model}` : typeof row.identity === 'string' ? row.identity : ''
        })()
      : ''
    const label = `${provider === '' ? 'provider' : provider}/${model === '' ? 'model' : model}`
    const line = `${label}: ${code}${message === '' ? '' : ` (${message})`}${next === '' ? '' : ` → ${next}`}`
    const list = this.providerAttempts.get(jobId) ?? []
    list.push(line.length > 400 ? `${line.slice(0, 399)}…` : line)
    if (list.length > 8) list.splice(0, list.length - 8)
    this.providerAttempts.set(jobId, list)
    while (this.providerAttempts.size > 500) {
      const oldest = this.providerAttempts.keys().next().value
      if (oldest === undefined) break
      this.providerAttempts.delete(oldest)
    }
  }

  /** Whether one LlmFailure-like error names a provider/route failure rather than a tool or harness bug. */
  private isProviderFailure(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) return false
    const outer = error as Record<string, unknown>
    const row = typeof outer.failure === 'object' && outer.failure !== null
      ? outer.failure as Record<string, unknown>
      : outer
    const code = typeof row.code === 'string' ? row.code : ''
    if (code === 'TOOL_ACTIVATION_FAILED' || code === 'UNKNOWN') return false
    // Unified LLM failure vocabulary (packages/llm/llm error.ts / retry-policy):
    // empty answers and first-token/idle timeouts are provider failures too.
    if ([
      'MODEL_CHAIN_EXHAUSTED', 'PROVIDER_POOL_EXHAUSTED', 'TIMEOUT', 'IDLE_TIMEOUT', 'EMPTY_RESPONSE',
      'STREAM_CUT', 'STREAM_CLOSED', 'MALFORMED_RESPONSE', 'INVALID_RESPONSE', 'RATE_LIMIT', 'SERVER',
      'TRANSPORT', 'AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'ENTITLEMENT_GATED', 'FREE_TIER_GATED',
      'POLICY_REFUSAL', 'CONTENT_REFUSED', 'UPSTREAM',
    ].includes(code)) return true
    if (/PROVIDER|ROUTE|CHAIN|POOL|TIMEOUT|EMPTY|STREAM|TRANSPORT|UPSTREAM|RATE|QUOTA|AUTH|SERVER|IDLE/i.test(code)) return true
    if (typeof row.pool === 'object' && row.pool !== null) return true
    const message = typeof row.message === 'string' ? row.message : ''
    return /exhausted|all routes|provider.*(unavailable|failed|timeout)|timed? ?out|idle timeout|empty (response|answer)|connection error/i.test(message)
  }

  /** Render the unified LlmFailure.pool summary (category/scope + attempts). */
  private formatPoolFailure(pool: unknown): string {
    if (typeof pool !== 'object' || pool === null) return ''
    const raw = pool as Record<string, unknown>
    const category = typeof raw.category === 'string' ? raw.category : ''
    const scope = typeof raw.scope === 'string' ? raw.scope : ''
    const attempts = Array.isArray(raw.attempts) ? raw.attempts : []
    const rows: string[] = []
    for (const item of attempts.slice(0, 8)) {
      if (typeof item !== 'object' || item === null) continue
      const record = item as Record<string, unknown>
      const identity = typeof record.identity === 'string' ? record.identity : 'identity'
      const kind = typeof record.category === 'string' ? record.category : 'unknown'
      const detail = typeof record.detail === 'string' ? record.detail.replace(/\s+/gu, ' ').trim().slice(0, 160) : ''
      rows.push(`${identity}: ${kind}${detail === '' ? '' : ` (${detail})`}`)
    }
    if (category === '' && rows.length === 0) return ''
    const head = `pool ${category === '' ? 'unknown' : category}/${scope === '' ? 'unknown' : scope}`
    return rows.length === 0 ? head : `${head}: ${rows.join(', ')}`
  }

  /** Build and store the provider failure summary for one failed turn (doc 120 D1). */
  private recordProviderFailure(jobId: string, error: unknown): void {
    const attempts = this.providerAttempts.get(jobId) ?? []
    const outer = typeof error === 'object' && error !== null ? error as Record<string, unknown> : {}
    // turn/end carries the unified LlmFailure (code/message/provider/model/pool);
    // some callers wrap it under `failure`.
    const row = typeof outer.failure === 'object' && outer.failure !== null
      ? outer.failure as Record<string, unknown>
      : outer
    const code = typeof row.code === 'string' ? row.code : 'UNKNOWN'
    const message = typeof row.message === 'string' ? row.message.replace(/\s+/gu, ' ').trim().slice(0, 400) : ''
    const provider = typeof row.provider === 'string' ? row.provider : ''
    const model = typeof row.model === 'string' ? row.model : ''
    const route = provider === '' && model === '' ? '' : `${provider === '' ? 'provider' : provider}/${model === '' ? 'model' : model} `
    const pool = this.formatPoolFailure(row.pool)
    const final = `${route}${code}${message === '' ? '' : `: ${message}`}${pool === '' ? '' : ` [${pool}]`}`
    const parts = [...attempts.slice(-4)]
    if (!parts.some(part => part.includes(code))) parts.push(`final: ${final}`)
    else parts.push(`final: ${route}${code}${pool === '' ? '' : ` [${pool}]`}`)
    const summary = parts.join('; ')
    this.providerFailureByJob.set(jobId, {
      summary: summary.length > 1000 ? `${summary.slice(0, 999)}…` : summary,
      everyRouteFailed: true,
    })
    while (this.providerFailureByJob.size > 500) {
      const oldest = this.providerFailureByJob.keys().next().value
      if (oldest === undefined) break
      this.providerFailureByJob.delete(oldest)
    }
  }

  /** Explicit effects declaration from the model's final answer, when present. */
  declaredEffects(jobId: string): 'none' | 'applied' | 'unknown' | undefined {
    return this.declaredEffectByJob.get(jobId)
  }

  /** Route one session event to the job it belongs to. */
  private onSessionEvent(sessionId: string, event: SessionEvent): void {
    const hooks = this.hooks
    if (hooks === undefined) return
    if (event.type === 'user/message') {
      const data = event.data as unknown as { content?: readonly { type: string; text?: string }[]; source?: { rpcId?: string } }
      const rpcId = typeof data.source?.rpcId === 'string' ? data.source.rpcId : undefined
      if (rpcId !== undefined) {
        const steerJobId = this.steerRequests.get(rpcId)
        if (steerJobId !== undefined) {
          this.steerRequests.delete(rpcId)
          const tracked = this.jobBySession.get(sessionId)
          const job = tracked?.jobId === steerJobId ? tracked : this.options.stateOf(steerJobId)
          if (job !== undefined) {
            hooks.event({
              type: 'job.activity', jobId: job.jobId, fence: job.fence,
              kind: 'steer.received', label: 'steer received', sessionId, requestId: rpcId,
            })
          }
        }
      }
      const text = textOf(data.content)
      const match = JOB_MARKER.exec(text)
      if (match !== null) {
        const jobId = match[1] ?? ''
        const fence = Number(match[2])
        const job = this.options.stateOf(jobId)
        if (job === undefined || job.fence !== fence) return
        // Never let a foreign session adopt a job marker (cross-talk guard).
        const expected = this.sessionByJob.get(jobId)
        if (expected !== undefined && expected !== sessionId) return
        if (isTerminal(job.state)) {
          // A cancel raced the start: drop this turn rather than run withdrawn work.
          try { this.controller.cancel({ sessionId, intent: 'stop-all' }) } catch { /* already stopped */ }
          this.forgetJob(jobId)
          return
        }
        this.jobBySession.set(sessionId, job)
        if (!this.startedJobs.has(jobId)) {
          this.startedJobs.add(jobId)
          this.pendingPromptByJob.delete(jobId)
          this.textByJob.set(jobId, '')
          this.pruneTexts()
          this.shellCallsByJob.set(jobId, 0)
          this.attachBudget(job, sessionId)
          hooks.started(jobId, sessionId)
          hooks.event({ type: 'job.progress', jobId, fence: job.fence, text: 'Working on the job.' })
        }
        return
      }
    }
    const job = this.jobBySession.get(sessionId)
    if (job === undefined) return
    switch (event.type) {
      case 'llm/attempt-failed': {
        this.recordProviderAttempt(job.jobId, event.data)
        return
      }
      case 'tool/call': {
        const data = event.data as unknown as { name: string; arguments?: unknown }
        hooks.event({ type: 'job.progress', jobId: job.jobId, fence: job.fence, text: `Using ${data.name}.` })
        hooks.event({ type: 'job.activity', jobId: job.jobId, fence: job.fence, kind: 'tool', label: data.name, sessionId })
        const parsedArgs = parseToolArguments(data.arguments)
        const readOnlyHint = this.toolReadOnlyHint(data.name, sessionId)
        this.noteToolCall(job.jobId, data.name, {
          ...parsedArgs === undefined ? {} : { arguments: parsedArgs },
          ...readOnlyHint === undefined ? {} : { readOnlyHint },
        })
        return
      }
      case 'quota/parked':
      case 'quota/resumed': {
        if (this.options.quotaActivity?.() !== true) return
        const data = event.data as unknown as { provider?: unknown; model?: unknown; resetAt?: unknown }
        const provider = typeof data.provider === 'string' ? data.provider : 'provider'
        const model = typeof data.model === 'string' ? data.model : 'model'
        const resetAt = typeof data.resetAt === 'number' && Number.isFinite(data.resetAt) ? data.resetAt : undefined
        const kind = event.type === 'quota/parked' ? 'quota.parked' : 'quota.resumed'
        hooks.event({
          type: 'job.activity', jobId: job.jobId, fence: job.fence, kind,
          label: `${event.type === 'quota/parked' ? 'waiting for quota reset of' : 'resumed after quota reset of'} ${provider}/${model}`,
          sessionId,
          ...resetAt === undefined ? {} : { resetAt },
        })
        return
      }
      case 'assistant/message': {
        const data = event.data as unknown as {
          message: { content: readonly { type: string; text?: string }[]; source?: { provider?: unknown; model?: unknown } }
          usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number }
        }
        const text = textOf(data.message.content)
        if (text.length > 0) {
          this.textByJob.set(job.jobId, text)
          const declared = parseDeclaredEffect(text)
          if (declared !== undefined) {
            this.declaredEffectByJob.set(job.jobId, declared)
            while (this.declaredEffectByJob.size > 500) {
              const oldest = this.declaredEffectByJob.keys().next().value
              if (oldest === undefined) break
              this.declaredEffectByJob.delete(oldest)
            }
          }
          this.pruneTexts()
        }
        const usage = data.usage
        if (usage !== undefined) {
          const tokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
          hooks.usage(job.jobId, tokens)
          const source = data.message.source
          this.usageAccumulator(job.jobId).add(usage, {
            ...typeof source?.provider === 'string' ? { provider: source.provider } : {},
            ...typeof source?.model === 'string' ? { model: source.model } : {},
          })
        }
        hooks.event({ type: 'job.activity', jobId: job.jobId, fence: job.fence, kind: 'model', label: 'model response', sessionId })
        return
      }
      case 'turn/end': {
        // Only the job's root session turn ends the job; a child's turn/end is not the job end.
        if (this.sessionByJob.get(job.jobId) !== sessionId) return
        const data = event.data as unknown as { reason: { kind: string; error?: unknown } }
        const kind = data.reason.kind
        const budget = this.budgets.get(job.jobId)
        const budgetTerminal = budget?.read().terminal === 'budget'
        const status: ResultStatus = budgetTerminal ? 'budget'
          : kind === 'completed' ? 'done'
          : kind === 'aborted' ? 'cancelled'
            : kind === 'interrupted' ? 'interrupted'
              : 'failed'
        if (!budgetTerminal && status !== 'done' && status !== 'interrupted' && data.reason.error !== undefined && this.isProviderFailure(data.reason.error)) {
          this.recordProviderFailure(job.jobId, data.reason.error)
        } else if (!budgetTerminal && status === 'failed' && (this.providerAttempts.get(job.jobId)?.length ?? 0) > 0) {
          this.recordProviderFailure(job.jobId, { code: 'PROVIDER_UNAVAILABLE', message: 'model route failed after retries' })
        }
        const text = this.textByJob.get(job.jobId) ?? ''
        const summary = summarize(text, status)
        const details = text.length > 0 ? text : undefined
        this.forgetJob(job.jobId)
        budget?.dispose()
        this.budgets.delete(job.jobId)
        hooks.turnEnd(job.jobId, status, budgetTerminal ? 'Stopped at the job budget.' : summary, details)
        return
      }
      default:
        return
    }
  }

  private pruneTexts(): void {
    while (this.textByJob.size > MAX_TRACKED_TEXTS) {
      const oldest = this.textByJob.keys().next().value
      if (oldest === undefined) break
      this.textByJob.delete(oldest)
    }
  }

  /** Drop all live bookkeeping for one job (root session and children). */
  private forgetJob(jobId: string): void {
    this.sessionByJob.delete(jobId)
    this.startedJobs.delete(jobId)
    this.pendingPromptByJob.delete(jobId)
    this.shellCallsByJob.delete(jobId)
    this.notesDedupe.forget(jobId)
    for (const [sessionId, job] of [...this.jobBySession]) {
      if (job.jobId === jobId) this.jobBySession.delete(sessionId)
    }
    for (const [requestId, steerJobId] of [...this.steerRequests]) {
      if (steerJobId === jobId) this.steerRequests.delete(requestId)
    }
  }

  private noteToolCall(jobId: string, toolName?: string, detail?: { readonly arguments?: unknown; readonly readOnlyHint?: boolean }): void {
    this.hooks?.toolCall(jobId, toolName, detail)
  }

  /** Read a tool definition's declared readOnlyHint (MCP annotations / script declaration). */
  private toolReadOnlyHint(name: string, sessionId: string): boolean | undefined {
    try {
      const tools = this.ctx.get('tools') as { get?: (name: string, scope?: unknown) => { annotations?: Record<string, unknown>; readOnly?: boolean } | undefined } | undefined
      if (tools?.get === undefined) return undefined
      const agents = this.ctx.get('agents') as { get?: (id: string) => unknown } | undefined
      const definition = tools.get(name, agents?.get?.(sessionId))
      if (definition === undefined) return undefined
      if (definition.annotations?.readOnlyHint === true || definition.readOnly === true) return true
      if (definition.annotations?.readOnlyHint === false) return false
      return undefined
    } catch {
      return undefined
    }
  }

  /**
   * Read-only inspection evidence for one job: session log via `sessionQuery`,
   * per-job budget handle, and the sub-agent catalog. Bounded by `depth`.
   */
  async inspect(job: StoredJob, depth: number): Promise<JobInspectionEvidence | undefined> {
    const sessionId = this.sessionByJob.get(job.jobId) ?? job.sessionId
    const terminal = isTerminal(job.state)
    const events = sessionId === undefined ? [] : await this.sessionEvents(sessionId).catch(() => [])
    const tools: JobInspectionTool[] = []
    const indexByCall = new Map<string, { index: number; at: number }>()
    const openCalls = new Map<string, string>()
    let lastEventType: string | undefined
    let lastAssistant: string | undefined
    let toolCallCount = 0
    let lastError: string | null = null
    for (const event of events) {
      // Log-only meta events (title updates, background usage receipts) can land
      // between a tool call and its result; they do not change the job's step.
      const meta = (event as { ignorable?: unknown }).ignorable === true
        || event.type === 'session/title'
        || event.type === 'session/title-llm-request'
      if (!meta) lastEventType = event.type
      const data = event.data as unknown as Record<string, unknown>
      switch (event.type) {
        case 'tool/call': {
          const callId = String(data.callId ?? '')
          const name = String(data.name ?? 'tool')
          const entry: JobInspectionTool = {
            name,
            summary: summarizeToolArguments(data.arguments),
            status: terminal ? 'error' : 'running',
            durationMs: 0,
          }
          tools.push(entry)
          indexByCall.set(callId, { index: tools.length - 1, at: event.time })
          openCalls.set(callId, name)
          toolCallCount += 1
          break
        }
        case 'tool/result': {
          const message = data.message as { toolCallId?: string; isError?: boolean } | undefined
          const callId = String(message?.toolCallId ?? '')
          const open = indexByCall.get(callId)
          openCalls.delete(callId)
          if (open !== undefined) {
            const entry = tools[open.index]
            if (entry !== undefined) {
              tools[open.index] = {
                ...entry,
                status: message?.isError === true ? 'error' : 'ok',
                durationMs: Math.max(0, event.time - open.at),
              }
            }
          }
          break
        }
        case 'assistant/message': {
          const message = data.message as { content?: readonly { type: string; text?: string }[] } | undefined
          const text = textOf(message?.content)
          if (text.trim().length > 0) lastAssistant = text
          break
        }
        case 'llm/attempt-failed': {
          const message = typeof data.message === 'string' ? data.message : 'model attempt failed'
          lastError = message.length > 500 ? `${message.slice(0, 497)}…` : message
          break
        }
        default:
          break
      }
    }
    // Unresolved calls stay `running` for a live job; there is nothing to mark once terminal.
    void openCalls
    let currentStep: string | null = null
    if (!terminal) {
      if (lastEventType === 'tool/call') {
        let callId: string | undefined
        for (const event of events) {
          if (event.type === 'tool/call') {
            const data = event.data as unknown as { callId?: string; name?: string }
            callId = data.callId === undefined ? undefined : String(data.callId)
            if (callId !== undefined) currentStep = `calling ${String(data.name ?? 'tool')}`
          } else if (event.type === 'tool/result') {
            const data = event.data as unknown as { message?: { toolCallId?: string } }
            if (callId !== undefined && String(data.message?.toolCallId ?? '') === callId) currentStep = 'processing tool result'
          }
        }
      } else if (lastEventType === 'tool/result') {
        currentStep = 'processing tool result'
      } else if (lastEventType === 'assistant/message') {
        currentStep = 'model response'
      } else if (lastEventType === 'user/message' || lastEventType === 'turn/start' || lastEventType === 'step/start') {
        currentStep = 'thinking'
      }
    }
    const budget = this.budgets.get(job.jobId)
    const budgetUsage = budget?.read().usage
    const subagents = await this.collectSubagents(job, sessionId, depth)
    const lastAssistantText = (lastAssistant ?? (this.textByJob.get(job.jobId) || undefined)) ?? null
    return {
      currentStep,
      lastAssistantText: lastAssistantText === null ? null : truncate(lastAssistantText, 4000),
      recentTools: tools.slice(-depth),
      subagents: subagents.slice(0, depth),
      ...budgetUsage?.tokens === undefined ? {} : { tokens: budgetUsage.tokens },
      toolCalls: budgetUsage?.toolCalls ?? toolCallCount,
      lastError,
    }
  }

  private async collectSubagents(job: StoredJob, rootSessionId: string | undefined, depth: number): Promise<JobInspectionSubagent[]> {
    const rows: JobInspectionSubagent[] = []
    const seen = new Set<string>()
    for (const info of this.subagentInfo.values()) {
      if (info.jobId !== job.jobId) continue
      seen.add(info.id)
      const taskText = rows.length < depth ? await this.lastUserText(info.id).catch(() => '') : ''
      rows.push({
        role: info.role,
        state: 'running',
        task: taskText === '' ? info.label : truncate(taskText, 300),
      })
    }
    const service = this.ctx.get('subagents') as SubagentServiceLike | undefined
    if (service?.listDescendants !== undefined && rootSessionId !== undefined && rows.length < depth) {
      try {
        const catalog = await service.listDescendants(rootSessionId, AbortSignal.timeout(2000))
        for (const row of catalog) {
          if (seen.has(row.id)) continue
          seen.add(row.id)
          const label = row.label ?? row.name ?? row.mode ?? 'sub-agent'
          rows.push({ role: label, state: 'ended', task: label })
          if (rows.length >= depth * 2) break
        }
      } catch {
        // Catalog unavailable: tracked sub-agents above are still reported.
      }
    }
    return rows
  }

  private async lastUserText(sessionId: string): Promise<string> {
    const events = await this.sessionEvents(sessionId)
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'user/message') continue
      const data = event.data as unknown as { content?: readonly { type: string; text?: string }[] }
      const text = textOf(data.content).trim()
      if (text.length > 0) return text
    }
    return ''
  }

  /** Read one session's events through `sessionQuery` (live-preferred, cold fallback). */
  private async sessionEvents(sessionId: string): Promise<readonly SessionEvent[]> {
    const query = this.ctx.get('sessionQuery') as SessionQueryLike | undefined
    if (query?.observeSession !== undefined) {
      const observation = await query.observeSession(sessionId, { projectionMode: 'none', signal: AbortSignal.timeout(2500) })
      try {
        return observation.events
      } finally {
        try {
          if (typeof observation.dispose === 'function') observation.dispose()
          else if (typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]()
        } catch { /* already released */ }
      }
    }
    if (query?.readSession !== undefined) return (await query.readSession(sessionId)).events
    return []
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

/** Parse a tool/call event's JSON argument string; undefined when absent or unreadable. */
function parseToolArguments(raw: unknown): unknown {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try { return JSON.parse(raw) as unknown } catch { return undefined }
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
  if (context.targets?.includes('harness') === true) lines.push('Targets: harness (editing harness source is permitted for this job; otherwise treat harness source as read-only and report).')
  if (context.urls !== undefined && context.urls.length > 0) lines.push(`URLs:\n- ${context.urls.join('\n- ')}`)
  if (context.paths !== undefined && context.paths.length > 0) lines.push(`Paths:\n- ${context.paths.join('\n- ')}`)
  if (context.project !== undefined && context.project.trim() !== '') lines.push(`Project: ${context.project}`)
  if (context.automation !== undefined && context.automation.trim() !== '') lines.push(`Automation: ${context.automation}`)
  if (context.workspace !== undefined && context.workspace.trim() !== '') lines.push(`Workspace: ${context.workspace}`)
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

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

/**
 * Summarize one tool call's arguments by shape only: property names and value
 * types/lengths, never values (so secrets and file contents can never leak).
 */
export function summarizeToolArguments(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return 'invalid JSON'
  }
  const shape = shapeOf(parsed, 0)
  return shape.length > 160 ? `${shape.slice(0, 159)}…` : shape
}

function shapeOf(value: unknown, depth: number): string {
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return `[${String(value.length)} items]`
  if (typeof value === 'object') {
    if (depth >= 2) return '{…}'
    const keys = Object.keys(value as Record<string, unknown>)
    if (keys.length === 0) return '{}'
    const parts = keys.slice(0, 12).map(key => `${key}:${typeOf((value as Record<string, unknown>)[key])}`)
    return `{${parts.join(', ')}${keys.length > 12 ? ', …' : ''}}`
  }
  return typeOf(value)
}

function typeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return `[${String(value.length)}]`
  if (typeof value === 'object') return '{…}'
  if (typeof value === 'string') return `string(${String(value.length)})`
  if (typeof value === 'number') return 'number'
  if (typeof value === 'boolean') return 'boolean'
  return typeof value
}

function summarize(text: string, status: ResultStatus): string {
  const trimmed = text.trim()
  if (trimmed.length === 0) return status === 'done' ? 'Job finished.' : `Job ended: ${status}.`
  const first = trimmed.split(/\n{2,}/u)[0] ?? trimmed
  return first.length <= 800 ? first : `${first.slice(0, 797)}…`
}

function pruneMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}
