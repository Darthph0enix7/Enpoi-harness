/**
 * Jarvis worker core — canonical protocol v1 semantics independent of the
 * harness runtime.
 *
 * The endpoint, the session executor and the tests all drive this object:
 * jobs, fences, idempotent requests, asks, budgets, the durable event stream
 * and the memory mutations. It owns no sockets and no Cordis imports.
 */
import { randomUUID } from 'node:crypto'
import type {
  Ack, AskAnswerRequest, AskAnswerValue, AskKind, AskOption, CapabilitiesGetRequest, CapabilitiesResult, CapabilityManifest,
  Effect, EmbedStatus, JobCancel, JobContext,
  JobInspectRequest, JobInspection, JobInspectionSubagent, JobInspectionTool, JobQuestionRequest,
  JobChange, JobState, JobSteer, JobSubmit, JobSuggestion, JobTraceEntry, MemoryAddRequest, MemoryConfirmRequest, MemoryRescindRequest,
  PluginEvent, PluginEventInput, ResultStatus, StatusEvent, ToolCallRequest, ToolResultReply, ToolsListResult, TraceCompleteness, Usage,
} from './protocol/types.ts'
import { buildResultUsage, type UsageDetail } from './usage.ts'
import { classifyToolCall, type EffectToolCall } from './effects.ts'
import { DEFAULT_GOAL_MAX_CHARS, ProtocolError } from './protocol/validate.ts'
import { traceCompletenessOf, type JobTraceEntry as RecorderTraceEntry } from './trace.ts'
import type { JarvisMemory } from './memory.ts'
import type { StateStore, StoredJob } from './state.ts'

/** Live orchestrator facts the executor reports. */
export interface ExecutorStatus {
  readonly sessionId: string | null
  readonly state: 'idle' | 'running' | 'waiting_approval' | 'waiting_subagents' | 'missing'
  readonly activeSubagents: number
  readonly subagents?: readonly { readonly id: string; readonly role: string; readonly jobId: string }[]
}

/** Evidence the executor gathers for a live `job.inspect` reply. */
export interface JobInspectionEvidence {
  readonly currentStep: string | null
  readonly lastAssistantText: string | null
  readonly recentTools: readonly JobInspectionTool[]
  readonly subagents: readonly JobInspectionSubagent[]
  readonly tokens?: number
  readonly toolCalls?: number
  readonly lastError?: string | null
}

/** Harness-facing execution surface (real session controller or a test script). */
export interface Executor {
  start(job: StoredJob): Promise<void>
  steer(job: StoredJob, text: string): Promise<void>
  cancel(job: StoredJob, reason: string): Promise<void>
  status(): ExecutorStatus
  dispose(): Promise<void>
  /** Whether the harness budget seam already tripped for this job. */
  budgetExceeded?(jobId: string): boolean
  /** Read-only evidence for `job.inspect` (bounded by depth); optional for scripts. */
  inspect?(job: StoredJob, depth: number): Promise<JobInspectionEvidence | undefined>
  /** Detailed cross-tree usage (behind resultUsageDetail); optional for scripts. */
  usageFor?(jobId: string): UsageDetail | undefined
  /** Bounded ordered tool-call trace (behind resultTrace); optional for scripts. */
  traceFor?(jobId: string): readonly JobTraceEntry[] | undefined
  /** Per-job route refusal note for job.result stopReason/summary (doc 115 §1). */
  routeRefusal?(jobId: string): string | undefined
  /** Explicit effects declaration from the model's final answer (doc 115 §2). */
  declaredEffects?(jobId: string): Effect | undefined
  /** Provider/route failure summary when the job could not complete because every route failed (doc 120 D1). */
  providerFailure?(jobId: string): { readonly summary: string; readonly everyRouteFailed: boolean } | undefined
}

/** Callbacks an executor uses to report live work. */
export interface ExecutorHooks {
  readonly event: (input: PluginEventInput) => void
  readonly started: (jobId: string, sessionId: string) => void
  readonly usage: (jobId: string, tokens: number) => void
  readonly turnEnd: (jobId: string, status: ResultStatus, summary: string, details?: string) => void
  /** One tool call; the model-facing tool name, arguments and read-only hint classify side effects. */
  readonly toolCall: (jobId: string, toolName?: string, detail?: { readonly arguments?: unknown; readonly readOnlyHint?: boolean }) => void
  readonly localAnswer: (askId: string, value: AskAnswerValue) => boolean
  readonly ask: (jobId: string, kind: AskKind, text: string, options?: readonly AskOption[], tool?: string, effect?: string) => { readonly askId: string; readonly answer: Promise<AskAnswerValue | undefined> }
}

export interface EffectiveLimits {
  readonly tokens: number
  readonly wallMs: number
  readonly toolCalls: number
}

export interface WorkerCoreOptions {
  readonly state: StateStore
  readonly memory: JarvisMemory
  readonly executor: Executor
  readonly pluginVersion: string
  /** Current settings, read fresh so live reload is visible. */
  readonly settings: () => {
    readonly defaultTokens: number
    readonly defaultWallMs: number
    readonly defaultToolCalls: number
    readonly maxTokens: number
    readonly maxWallMs: number
    readonly maxToolCalls: number
    readonly askTimeoutMs: number
    readonly debug: boolean
    readonly orchestratorRoute: string | null
    readonly subagentsRoute: string | null
    /** Tool-name patterns (exact or `*` wildcard) treated as side-effect free. */
    readonly readOnlyTools?: readonly string[]
    /** Shell command basenames treated as read-only by the effects classifier. */
    readonly readOnlyCommands?: readonly string[]
    /** Hub MCP read-only tool allow-list (raw or prefixed names). */
    readonly readOnlyHubTools?: readonly string[]
    /** When true, a harness restart re-queues an in-flight job instead of interrupting it. */
    readonly resumeAfterRestart?: boolean
    /** Emit PROVISIONAL job.result changes[]/suggestions[] (off until the hub decoder accepts them). */
    readonly resultLearning?: boolean
    /** Emit PROVISIONAL job.result.trace[] (bounded tool-call trace; off for strict hubs). */
    readonly resultTrace?: boolean
    /** Emit PROVISIONAL extended suggestion item shape (title/body/trigger/confidence, kind fact); off folds into legacy payload. */
    readonly resultSuggestionDetail?: boolean
    /** Emit PROVISIONAL first-class suggestion context[] mirroring payload.observedContext (off keeps only the payload copy). */
    readonly resultSuggestionContext?: boolean
    /** Emit PROVISIONAL extended job.result.usage buckets/provider/model (off for strict hubs). */
    readonly resultUsageDetail?: boolean
    /** Emit PROVISIONAL top-level status.notes (off for strict hubs; mcp.notes is always additive). */
    readonly statusNotes?: boolean
    /** Emit PROVISIONAL job.result.effectUnknownReason when effects stayed unknown (doc 120 A1). */
    readonly resultEffectsDetail?: boolean
    /** Emit PROVISIONAL job.result.outcome/reason classification (doc 120 D1/D2). */
    readonly resultOutcome?: boolean
    /** Emit PROVISIONAL job.result.traceCompleteness (lane w116; off for strict hubs). */
    readonly resultTraceCompleteness?: boolean
    /** Emit PROVISIONAL status.capabilities/limits/protocolExtensions (lane w116; off for strict hubs). */
    readonly statusCapabilities?: boolean
    /** Configured job.submit.goal character ceiling (settings limits.goalMaxChars). */
    readonly goalMaxChars?: number
    /** Maximum jobs running (or started) at once; default 3. 1 = old serial behaviour. */
    readonly maxConcurrent?: number
  }
  /** Explicit hub-requested tool roster refresh (`tools.refresh`, job start). */
  readonly onRefreshTools?: () => void | Promise<void>
  /** Optional protocol extension snapshot: Jarvis MCP servers/tools per session. */
  readonly mcpStatus?: () => Record<string, unknown> | undefined
  /** PROVISIONAL: what Jarvis created/changed this job (included in job.result). */
  readonly changesFor?: (jobId: string) => readonly JobChange[] | undefined
  /** PROVISIONAL: learning suggestions recorded during this job (included in job.result). */
  readonly suggestionsFor?: (jobId: string) => readonly JobSuggestion[] | undefined
  /** Hub notes availability for status (`available` | `unavailable` | `disabled`). */
  readonly notesStatus?: () => 'available' | 'unavailable' | 'disabled'
  /** PROVISIONAL (doc 113): direct model-free tool surface (`tools.list`/`tool.call`). */
  readonly toolGateway?: {
    list(request: { readonly requestId: string }): Promise<ToolsListResult>
    call(request: ToolCallRequest): Promise<ToolResultReply>
  }
  /** PROVISIONAL (doc 113): active embedding endpoint state/fingerprint for `status.embed`. */
  readonly embedStatus?: () => EmbedStatus | undefined
  /** PROVISIONAL (lane w116): live effective capability manifest for `capabilities.get`/`status.capabilities`. */
  readonly capabilities?: (depth?: number) => CapabilityManifest | undefined
  readonly now?: () => number
}

interface PendingAsk {
  readonly askId: string
  readonly jobId: string
  readonly fence: number
  readonly kind: AskKind
  readonly text: string
  readonly options: readonly AskOption[]
  readonly tool?: string
  readonly effect?: 'R0' | 'R1' | 'R2' | 'R3'
  readonly openedAt: number
  readonly expiresAt: number
  readonly resolve: (value: AskAnswerValue | undefined) => void
  timer: ReturnType<typeof setTimeout> | undefined
}

interface RetainedEvent {
  readonly seq: number
  readonly event: PluginEvent
}

const TERMINAL: ReadonlySet<JobState> = new Set(['done', 'failed', 'cancelled', 'budget', 'interrupted'])
const MAX_RETAINED_EVENTS = 2000
const USAGE_FLUSH_MS = 2000
const EFFECT_CLASSES = new Set(['R0', 'R1', 'R2', 'R3'])

/**
 * Shipped side-effect-free tool patterns (exact names or `*` wildcards).
 * Anything not matched is assumed possibly mutating, so an unknown write can
 * never be reported as `effects: none`.
 */
export const DEFAULT_READ_ONLY_TOOLS: readonly string[] = [
  'read', 'read_image', 'glob', 'grep',
  // Peer read-only tools (doc 120 C1 / H2): discovery, status, asks and result reads.
  'peer_status', 'peer_sessions', 'peer_find', 'peer_read', 'peer_peek', 'peer_asks', 'peer_result', 'peer_device_info',
  'peer_models', 'peer_providers', 'peer_settings_get', 'peer_debug',
  'peer_fs_read', 'peer_fs_list', 'peer_fs_stat', 'peer_fs_grep', 'peer_sysinfo',
  'device_list', 'device_pending', 'device_sharing_get',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'ask_user_question', 'todo_read', 'web_search', 'web_fetch',
  'mcp', 'jarvis_memory_search', 'coding_memory_search', 'skill',
  'mcp__jarvis-hub__knowledge_search', 'mcp__jarvis-hub__knowledge_facts',
  'mcp__jarvis-hub__calendar_agenda', 'mcp__jarvis-hub__calendar_events_list',
  'mcp__jarvis-hub__tasks_list', 'mcp__jarvis-hub__devices_status',
  'mcp__jarvis-hub__unical_events', 'mcp__jarvis-hub__unical_changes',
  'mcp__jarvis-hub__unical_course_rules_list', 'mcp__jarvis-hub__operator_rules_list',
  'mcp__jarvis-hub__automation_list', 'mcp__jarvis-hub__automation_status',
  'mcp__jarvis-hub__approval_status', 'mcp__jarvis-hub__report_progress',
  // Bare hub names (prefixed form above is what the MCP bridge registers; the
  // bare names keep older fixtures and direct tool names classified honestly).
  'knowledge_search', 'knowledge_facts', 'calendar_agenda', 'calendar_events_list',
  'tasks_list', 'devices_status', 'unical_events', 'unical_changes',
  'unical_course_rules_list', 'operator_rules_list', 'automation_list',
  'automation_status', 'approval_status', 'report_progress',
]

/** Match a tool name against one exact or `*`-wildcard pattern. */
export function matchesToolPattern(name: string, pattern: string): boolean {
  if (pattern === name) return true
  if (!pattern.includes('*')) return false
  const escaped = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('.*')
  return new RegExp(`^${escaped}$`, 'u').test(name)
}

/** One worker core. */
export class WorkerCore {
  private readonly state: StateStore
  private readonly memory: JarvisMemory
  private readonly executor: Executor
  private readonly now: () => number
  private readonly retained: RetainedEvent[] = []
  /** Jobs handed to the executor, not yet terminal (occupy a concurrency slot). */
  private readonly dispatched = new Set<string>()
  private readonly asks = new Map<string, PendingAsk>()
  private readonly toolCalls = new Map<string, number>()
  private readonly mutatingJobs = new Set<string>()
  private readonly writeClassReasons = new Map<string, string[]>()
  private readonly grantedApprovals = new Set<string>()
  private readonly outcomeByJob = new Map<string, { readonly outcome: string; readonly reason?: string }>()
  private readonly subscribers = new Set<(event: PluginEvent) => void>()
  private statusTimer: ReturnType<typeof setInterval> | undefined
  private watchdog: ReturnType<typeof setInterval> | undefined
  private usageTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  readonly hooks: ExecutorHooks

  constructor(private readonly options: WorkerCoreOptions) {
    this.state = options.state
    this.memory = options.memory
    this.executor = options.executor
    this.now = options.now ?? Date.now
    this.hooks = {
      event: input => {
        if (input.type === 'job.activity' && !this.options.settings().debug && input.kind !== 'route.refused' && input.kind !== 'effects.unknown' && input.kind !== 'quota.parked' && input.kind !== 'quota.resumed') return
        this.emit(input)
      },
      started: (jobId, sessionId) => { this.started(jobId, sessionId) },
      usage: (jobId, tokens) => { this.addUsage(jobId, tokens) },
      turnEnd: (jobId, status, summary, details) => { this.finish(jobId, status, summary, details) },
      toolCall: (jobId, toolName, detail) => { this.noteToolCall(jobId, toolName, detail) },
      localAnswer: (askId, value) => this.localAnswer(askId, value),
      ask: (jobId, kind, text, options, tool, effect) => this.openAskWithId(jobId, kind, text, options, tool, effect),
    }
  }

  /** Reconcile persisted state after a restart, then resume queued work. */
  async start(): Promise<void> {
    const resume = this.options.settings().resumeAfterRestart === true
    this.dispatched.clear()
    for (const job of this.state.jobs()) {
      if (job.state === 'running' || job.state === 'waiting') {
        if (resume) {
          // Opt-in for a harness that resumes turns in place after its own
          // restart: re-queue the job under the same fence instead of ending it.
          job.state = 'accepted'
          delete job.sessionId
          delete job.finishedAt
          this.state.putJob(job)
          continue
        }
        job.state = 'interrupted'
        job.lastError = 'plugin restarted'
        job.finishedAt = this.now()
        this.state.putJob(job)
        this.emit({
          type: 'job.result', jobId: job.jobId, fence: job.fence, status: 'interrupted',
          summary: 'The plugin restarted before this job finished.', stopReason: 'restart', effects: 'unknown',
          usage: this.resultUsage(job.jobId),
          ...this.resultExtras(job.jobId),
        })
      }
    }
    await this.state.save()
    this.schedule()
    this.watchdog = setInterval(() => { this.checkLimits(); this.schedule() }, 5000)
    this.watchdog.unref?.()
    this.statusTimer = setInterval(() => { this.publishStatus() }, 30000)
    this.statusTimer.unref?.()
  }

  /** Stop timers and reject pending asks without touching the executor. */
  async shutdown(): Promise<void> {
    this.disposed = true
    if (this.statusTimer !== undefined) clearInterval(this.statusTimer)
    if (this.watchdog !== undefined) clearInterval(this.watchdog)
    if (this.usageTimer !== undefined) clearTimeout(this.usageTimer)
    for (const ask of this.asks.values()) {
      if (ask.timer !== undefined) clearTimeout(ask.timer)
      ask.resolve(undefined)
    }
    this.asks.clear()
    await this.state.save()
  }

  /** Subscribe one stream; the callback receives live events after replay. */
  subscribe(listener: (event: PluginEvent) => void): () => void {
    this.subscribers.add(listener)
    return () => { this.subscribers.delete(listener) }
  }

  /** Retained events with `seq > cursor`, oldest first. */
  replay(cursor: number): PluginEvent[] {
    return this.retained.filter(row => row.seq > cursor).map(row => row.event)
  }

  /**
   * Re-announce every still-open ask on a freshly connected stream. A hub that
   * restarted may have lost its in-memory ask projection while the plugin
   * legitimately kept the job and its asks alive; the same askId lets the hub
   * de-duplicate when its state survived a transient reconnect. Also refreshes
   * the hub's job view through `onStreamConnected` callbacks.
   */
  reannounceOpenAsks(): void {
    for (const ask of this.asks.values()) this.emit(askOpenEvent(ask))
  }

  /** Current sequence head. */
  get seq(): number {
    return this.state.value.seq
  }

  /** Last acknowledged event sequence (the durable resume floor). */
  get acknowledged(): number {
    return this.state.value.ackedSeq
  }

  /** Acknowledge events; drops them from the retained buffer. */
  acknowledge(seq: number): void {
    this.state.ack(seq)
    while (this.retained.length > 0 && (this.retained[0]?.seq ?? 0) <= seq) this.retained.shift()
    void this.state.save()
  }

  /**
   * Handle one validated request and return its JSON response: an `ack` for
   * mutations, the status snapshot for `status.get`.
   */
  async handle(request: JobSubmit | JobSteer | JobCancel | AskAnswerRequest | MemoryAddRequest | MemoryConfirmRequest | MemoryRescindRequest | JobInspectRequest | JobQuestionRequest | ToolCallRequest | CapabilitiesGetRequest | { type: 'tools.list'; requestId: string } | { type: 'tools.refresh'; requestId: string } | { type: 'status.get'; requestId: string } | { type: 'stream.ack'; seq: number }): Promise<Ack | StatusEvent | JobInspection | ToolsListResult | ToolResultReply | CapabilitiesResult | Record<string, unknown>> {
    // A status read is never cached: the hub reuses one requestId for every poll.
    if (request.type === 'status.get') return this.status()
    // Capability reads are live, read-only and never cached (the manifest revision changes live).
    if (request.type === 'capabilities.get') {
      const depth = Math.max(1, Math.min(5, Math.floor(request.depth ?? 1)))
      const manifest = this.options.capabilities?.(depth)
      if (manifest === undefined) throw new ProtocolError('capability/unavailable', 'this plugin build has no capability manifest provider')
      return { type: 'capabilities.result', requestId: request.requestId, depth, capabilities: manifest }
    }
    // Direct tool calls carry their own durable idempotency cache and bounded results; never cache them in state.json.
    if (request.type === 'tools.list' || request.type === 'tool.call') {
      const gateway = this.options.toolGateway
      if (gateway === undefined) throw new ProtocolError('tool/unavailable', 'this plugin build has no direct tool gateway')
      return request.type === 'tools.list' ? await gateway.list(request) : await gateway.call(request)
    }
    if (request.type === 'stream.ack') { this.acknowledge(request.seq); return { type: 'ack', requestId: `req_${'0'.repeat(8)}`, status: 'applied' } }
    // Inspection is a live read (never cached), bounded by depth and read-only.
    if (request.type === 'job.inspect') return await this.inspect(request)
    if (request.type === 'job.question') {
      this.requireJob(request.jobId, request.fence)
      throw new ProtocolError('job/unsupported', 'job.question is not supported by this plugin build: no side-call path without session-log writes is available; use job.inspect', { jobId: request.jobId })
    }
    if (request.type === 'tools.refresh') {
      try {
        await this.options.onRefreshTools?.()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.state.setLastError(`tool refresh failed: ${message}`.slice(0, 500))
        return { type: 'ack', requestId: request.requestId, status: 'rejected', reason: `tool refresh failed: ${message}`.slice(0, 500) }
      }
      return { type: 'ack', requestId: request.requestId, status: 'accepted' }
    }
    const requestId = request.requestId
    const remembered = this.state.remembered(requestId)
    if (remembered !== undefined) {
      const hash = requestHash(request)
      if (remembered.hash !== hash) {
        throw new ProtocolError('protocol/request-conflict', 'requestId was reused with a different body', { requestId })
      }
      const prior = remembered.response as Ack
      return { ...prior, status: 'duplicate' }
    }
    const response = await this.dispatch(request)
    this.state.rememberRequest(requestId, requestHash(request), response)
    await this.state.save()
    return response
  }

  private async dispatch(request: JobSubmit | JobSteer | JobCancel | AskAnswerRequest | MemoryAddRequest | MemoryConfirmRequest | MemoryRescindRequest): Promise<Ack> {
    switch (request.type) {
      case 'job.submit': return this.submit(request)
      case 'job.steer': return this.steer(request)
      case 'job.cancel': return this.cancel(request)
      case 'ask.answer': return this.answer(request)
      case 'memory.add': return this.memoryAdd(request)
      case 'memory.confirm': return this.memoryConfirm(request)
      case 'memory.rescind': return this.memoryRescind(request)
    }
  }

  private ack(request: { requestId: string; jobId?: string; fence?: number }, status: Ack['status'], reason?: string): Ack {
    return {
      type: 'ack', requestId: request.requestId, status,
      ...reason === undefined ? {} : { reason },
      ...request.jobId === undefined ? {} : { jobId: request.jobId },
      ...request.fence === undefined ? {} : { fence: request.fence },
    }
  }

  private async submit(request: JobSubmit): Promise<Ack> {
    const existing = this.state.job(request.jobId)
    if (existing !== undefined && request.fence < existing.fence) {
      throw new ProtocolError('protocol/stale-fence', 'a newer fence already owns this job', { jobId: request.jobId, fence: request.fence, current: existing.fence })
    }
    if (existing !== undefined && request.fence === existing.fence) {
      return this.ack(request, 'duplicate')
    }
    if (existing !== undefined && (existing.state === 'running' || existing.state === 'waiting')) {
      // Terminal first: the executor's own cancellation callback must not overwrite it with `cancelled`.
      this.finish(existing.jobId, 'interrupted', 'Superseded by a new fence.', undefined, true, 'unknown')
      await this.executor.cancel(existing, 'superseded by a new fence')
    }
    const job: StoredJob = {
      jobId: request.jobId, fence: request.fence, state: 'accepted', goal: request.goal,
      context: request.context,
      ...request.limits === undefined ? {} : { limits: request.limits },
      ...request.route === undefined ? {} : { route: request.route },
      ...request.priority === undefined ? {} : { priority: request.priority },
      ...request.context.serialKey === undefined ? {} : { serialKey: request.context.serialKey },
      acceptedAt: this.now(), usage: 0,
    }
    this.state.putJob(job)
    await this.state.save()
    this.schedule()
    return this.ack(request, 'accepted')
  }

  private async steer(request: JobSteer): Promise<Ack> {
    const job = this.requireJob(request.jobId, request.fence)
    if (job.state !== 'running') throw new ProtocolError('job/not-running', 'steering requires the job turn to be active', { jobId: job.jobId, state: job.state })
    await this.executor.steer(job, request.text)
    return this.ack(request, 'accepted')
  }

  private async cancel(request: JobCancel): Promise<Ack> {
    const job = this.requireJob(request.jobId, request.fence)
    if (TERMINAL.has(job.state)) return this.ack(request, 'duplicate')
    // Terminal first: the hub waits a bounded grace for the plugin's own
    // cancelled result, so nothing (a hung inbox edit, a slow session stop)
    // may delay or suppress it. The executor stop is best-effort afterwards.
    this.closeAsks(job.jobId, 'cancelled', 'cancel')
    this.finish(job.jobId, 'cancelled', `Cancelled: ${request.reason}`, undefined, true, this.effectsFor(job.jobId, 'cancelled'))
    // Cancel reaches the executor for queued jobs too: the executor removes a
    // not-yet-started prompt from the inbox instead of leaving withdrawn work
    // for the orchestrator to pick up.
    try {
      await this.executor.cancel(job, request.reason)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.state.setLastError(`cancel failed for ${job.jobId}: ${message}`)
    }
    return this.ack(request, 'accepted')
  }

  private async answer(request: AskAnswerRequest): Promise<Ack> {
    const ask = this.asks.get(request.askId)
    if (ask === undefined) throw new ProtocolError('ask/already-settled', 'no pending ask with that id', { askId: request.askId })
    if (ask.jobId !== request.jobId || ask.fence !== request.fence) {
      throw new ProtocolError('ask/stale-fence', 'the ask belongs to a different job generation', { askId: request.askId })
    }
    if (ask.kind === 'approval' && typeof request.answer !== 'string') {
      throw new ProtocolError('protocol/invalid', 'an approval ask takes "allow-once" or "deny"')
    }
    if (ask.kind === 'question' && typeof request.answer === 'string') {
      throw new ProtocolError('protocol/invalid', 'a question ask takes a reply or selections object')
    }
    if (ask.kind === 'approval' && request.answer === 'allow-once') this.grantedApprovals.add(ask.jobId)
    this.settle(ask, request.answer, request.answeredBy)
    return this.ack(request, 'accepted')
  }

  private memoryAdd(request: MemoryAddRequest): Ack {
    this.memory.add({
      fact: request.fact.text,
      ...request.fact.subject === undefined ? {} : { subject: request.fact.subject },
      ...request.fact.source === undefined ? {} : { source: request.fact.source },
      ...request.reason === '' ? {} : { reason: request.reason },
    })
    return this.ack(request, 'accepted')
  }

  private memoryConfirm(request: MemoryConfirmRequest): Ack {
    const ok = this.memory.confirm(request.factId, request.reason)
    return ok ? this.ack(request, 'accepted') : this.ack(request, 'rejected', 'unknown or rescinded fact')
  }

  private memoryRescind(request: MemoryRescindRequest): Ack {
    const ok = this.memory.rescind(request.factId, request.reason)
    return ok ? this.ack(request, 'accepted') : this.ack(request, 'rejected', 'unknown fact')
  }

  /** Status snapshot shared by `status.get` and the periodic event. */
  status(): StatusEvent {
    const settings = this.options.settings()
    const jobs = this.state.jobs()
    const running = jobs.filter(job => job.state === 'running' || job.state === 'waiting')
    const queued = jobs.filter(job => job.state === 'accepted' || job.state === 'queued')
    const executor = this.executor.status()
    const state = executor.state === 'missing' ? 'stopped'
      : executor.state === 'idle' ? 'idle'
        : 'busy'
    const subagents = executor.subagents ?? []
    return {
      type: 'status', protocolVersion: '1', pluginVersion: this.options.pluginVersion,
      orchestrator: { sessionId: executor.sessionId ?? '', state },
      queued: queued.map(jobSummary),
      running: running.map(job => ({
        ...jobSummary(job),
        ...job.sessionId === undefined ? {} : { sessionId: job.sessionId },
      })),
      openAsks: [...this.asks.values()].map(ask => ({
        askId: ask.askId, jobId: ask.jobId, kind: ask.kind,
        expiresAt: new Date(ask.expiresAt).toISOString(),
      })),
      subagents: subagents.map(row => ({ id: row.id, role: row.role, jobId: row.jobId })),
      routes: {
        orchestrator: settings.orchestratorRoute ?? 'default',
        subagents: settings.subagentsRoute ?? 'inherit',
      },
      usage: jobs.filter(job => job.usage > 0).map(job => ({ jobId: job.jobId, tokens: job.usage })),
      ...(() => {
        if (settings.statusNotes !== true) return {}
        const notes = this.options.notesStatus?.()
        return notes === undefined ? {} : { notes }
      })(),
      ...this.state.value.lastError === undefined ? {} : { lastError: { code: 'worker', message: this.state.value.lastError } },
      ...(() => {
        const mcp = this.options.mcpStatus?.()
        return mcp === undefined ? {} : { mcp }
      })(),
      ...(() => {
        const embed = this.options.embedStatus?.()
        return embed === undefined ? {} : { embed }
      })(),
      ...(() => {
        // Lane w116: status capability advertisement stays behind a default-off switch.
        if (settings.statusCapabilities !== true) return {}
        const capabilities = this.options.capabilities?.(1)
        return {
          ...capabilities === undefined ? {} : { capabilities },
          limits: {
            goalMaxChars: settings.goalMaxChars ?? DEFAULT_GOAL_MAX_CHARS,
            unit: 'characters' as const,
          },
          protocolExtensions: protocolExtensionSwitches(settings),
        }
      })(),
    } as StatusEvent
  }

  /** Emit the periodic status event. */
  publishStatus(): void {
    if (this.disposed) return
    this.emit(this.status())
  }

  private requireJob(jobId: string, fence: number): StoredJob {
    const job = this.state.job(jobId)
    if (job === undefined) throw new ProtocolError('job/not-found', 'unknown job', { jobId })
    if (fence < job.fence) throw new ProtocolError('protocol/stale-fence', 'a newer fence already owns this job', { jobId, fence, current: job.fence })
    if (fence > job.fence) throw new ProtocolError('protocol/stale-fence', 'steer/cancel must carry the current fence; re-submit to adopt a new one', { jobId, fence, current: job.fence })
    return job
  }

  /**
   * Start every queued job that currently fits the concurrency cap and the
   * `context.serialKey` rule (same key runs one after another; no key runs in
   * parallel). Called on submit, finish and the watchdog, so `maxConcurrent`
   * edits take effect live.
   */
  private schedule(): void {
    if (this.disposed) return
    const configured = this.options.settings().maxConcurrent ?? 3
    const max = Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : 3
    const blocked = new Set<string>()
    for (const job of this.state.jobs()) {
      if (TERMINAL.has(job.state)) {
        this.dispatched.delete(job.jobId)
        continue
      }
      const active = this.dispatched.has(job.jobId)
      if (active) {
        if (job.serialKey !== undefined) blocked.add(job.serialKey)
        continue
      }
      if (job.state !== 'accepted' && job.state !== 'queued') continue
      if (job.serialKey !== undefined && blocked.has(job.serialKey)) continue
      if (this.dispatched.size >= max) continue
      if (job.serialKey !== undefined) blocked.add(job.serialKey)
      this.safeStart(job)
    }
  }

  /** Re-run scheduling now (live `jobs.maxConcurrent` change). */
  reschedule(): void {
    this.schedule()
  }

  /** Build a read-only inspection reply for one job, bounded by `depth`. */
  private async inspect(request: JobInspectRequest): Promise<JobInspection> {
    const job = this.requireJob(request.jobId, request.fence)
    const depth = Math.max(1, Math.min(200, request.depth ?? 20))
    const now = this.now()
    const elapsedMs = Math.max(0, (job.finishedAt ?? now) - (job.startedAt ?? job.acceptedAt))
    let evidence: JobInspectionEvidence | undefined
    try {
      evidence = await this.executor.inspect?.(job, depth)
    } catch {
      // Evidence gathering is read-only and best-effort; the ledger still answers.
      evidence = undefined
    }
    const recentTools = (evidence?.recentTools ?? []).slice(-depth)
    const subagents = (evidence?.subagents ?? []).slice(0, depth)
    const trackedCalls = this.toolCalls.get(job.jobId) ?? 0
    const tokens = Math.max(job.usage, evidence?.tokens ?? 0)
    return {
      type: 'job.inspection',
      requestId: request.requestId,
      jobId: job.jobId,
      fence: job.fence,
      state: job.state,
      elapsedMs,
      currentStep: evidence?.currentStep ?? null,
      lastAssistantText: evidence?.lastAssistantText ?? null,
      recentTools,
      subagents,
      usage: { tokens, toolCalls: evidence?.toolCalls ?? trackedCalls },
      lastError: evidence?.lastError ?? job.lastError ?? null,
    }
  }

  private safeStart(job: StoredJob): void {
    job.state = 'queued'
    this.state.putJob(job)
    void this.state.save()
    this.dispatched.add(job.jobId)
    void this.executor.start(job).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      this.state.setLastError(message)
      this.finish(job.jobId, 'failed', `The orchestrator could not start the job: ${message}`, undefined, true, 'unknown')
    })
  }

  private started(jobId: string, sessionId: string): void {
    const job = this.state.job(jobId)
    if (job === undefined || TERMINAL.has(job.state)) return
    job.state = 'running'
    job.startedAt = this.now()
    job.sessionId = sessionId
    this.state.putJob(job)
    // A successful start proves the preset and session resolved; a stale
    // historical error must not keep showing on /worker.
    this.state.setLastError(undefined)
    this.emit({ type: 'job.accepted', jobId, fence: job.fence, sessionId })
    void this.state.save()
  }

  private resultExtras(jobId: string): {
    changes?: readonly JobChange[]
    suggestions?: readonly JobSuggestion[]
    trace?: readonly JobTraceEntry[]
    traceCompleteness?: TraceCompleteness
    effectUnknownReason?: string
    outcome?: string
    reason?: string
  } {
    const settings = this.options.settings()
    const extras: {
      changes?: readonly JobChange[]
      suggestions?: readonly JobSuggestion[]
      trace?: readonly JobTraceEntry[]
      traceCompleteness?: TraceCompleteness
      effectUnknownReason?: string
      outcome?: string
      reason?: string
    } = {}
    // A strict hub decoder rejects unknown job.result fields; stay off until enabled.
    if (settings.resultLearning === true) {
      const changes = this.options.changesFor?.(jobId)
      const suggestions = this.options.suggestionsFor?.(jobId)
      if (changes !== undefined && changes.length > 0) extras.changes = changes.slice(0, 64)
      if (suggestions !== undefined && suggestions.length > 0) {
        const extended = settings.resultSuggestionDetail === true
        const suggestionContext = settings.resultSuggestionContext === true
        extras.suggestions = suggestions.slice(0, 64).map(suggestion => prepareSuggestionForWire(suggestion, extended, suggestionContext))
      }
    }
    if (settings.resultTrace === true || settings.resultTraceCompleteness === true) {
      const trace = this.executor.traceFor?.(jobId)
      if (trace !== undefined) {
        if (settings.resultTrace === true && trace.length > 0) extras.trace = trace.slice(-200)
        if (settings.resultTraceCompleteness === true) {
          extras.traceCompleteness = traceCompletenessOf(trace) ?? fallbackTraceCompleteness(trace, this.toolCalls.get(jobId) ?? 0)
        }
      }
    }
    if (settings.resultEffectsDetail === true) {
      const reason = this.effectUnknownReasonFor(jobId)
      if (reason !== undefined) extras.effectUnknownReason = reason
    }
    if (settings.resultOutcome === true) {
      const classification = this.classificationFor(jobId)
      if (classification !== undefined) {
        extras.outcome = classification.outcome
        if (classification.reason !== undefined) extras.reason = classification.reason
      }
    }
    return extras
  }

  /** Why one job's effects stayed unknown (first bounded write-class reasons). */
  private effectUnknownReasonFor(jobId: string): string | undefined {
    if (this.mutatingJobs.has(jobId)) {
      const reasons = this.writeClassReasons.get(jobId) ?? []
      const text = reasons.length > 0 ? reasons.join('; ') : 'write-class tool or unclassified call'
      return text.length > 1000 ? `${text.slice(0, 999)}…` : text
    }
    if (this.grantedApprovals.has(jobId)) return 'approval granted during the job'
    return undefined
  }

  /** Provisional outcome classification (doc 120 D1/D2; machine-readable route refusal in lane w120). */
  private classificationFor(jobId: string): { readonly outcome: string; readonly reason?: string } | undefined {
    const provider = this.executor.providerFailure?.(jobId)
    if (provider !== undefined) return { outcome: 'provider_unavailable', reason: provider.summary }
    const refusal = this.executor.routeRefusal?.(jobId)
    if (refusal !== undefined && refusal !== '') return { outcome: 'refused', reason: 'route_unavailable' }
    return this.outcomeByJob.get(jobId)
  }

  /** Build the job.result usage object (always present; extended buckets gated). */
  private resultUsage(jobId: string): Usage {
    const job = this.state.job(jobId)
    const tokens = job?.usage ?? 0
    const detail = this.executor.usageFor?.(jobId)
    return buildResultUsage(tokens, detail, this.options.settings().resultUsageDetail === true)
  }

  private finish(jobId: string, status: ResultStatus, summary: string, details?: string, emit = true, effects?: Effect): void {
    const job = this.state.job(jobId)
    if (job === undefined) return
    // Emit-once: every terminal state (including `interrupted` from a restart
    // or a superseding fence) is final; a late executor turn end must not send
    // a second job.result for the same fence.
    if (TERMINAL.has(job.state)) return
    job.state = status
    job.finishedAt = this.now()
    this.state.putJob(job)
    this.dispatched.delete(jobId)
    this.closeAsks(jobId, status === 'cancelled' ? 'cancelled' : 'expired', status === 'cancelled' ? 'cancel' : 'expired')
    if (emit) {
      const declared: Effect = effects ?? this.effectsFor(jobId, status)
      const refusal = this.executor.routeRefusal?.(jobId)
      const refusalNote = refusal === undefined || refusal === '' ? undefined : refusal.length > 160 ? `${refusal.slice(0, 159)}…` : refusal
      const provider = this.executor.providerFailure?.(jobId)
      const providerSummary = provider === undefined ? undefined
        : provider.summary.length > 200 ? `${provider.summary.slice(0, 199)}…` : provider.summary
      let finalSummary = refusalNote === undefined ? summary
        : `${summary.length > 0 ? `${summary}\n` : ''}Route note: ${refusalNote}`.slice(0, 4096)
      if (providerSummary !== undefined) {
        finalSummary = `Provider unavailable: ${providerSummary}${finalSummary.length > 0 ? `\n${finalSummary}` : ''}`.slice(0, 4096)
      }
      const stopReason = providerSummary !== undefined ? `provider_unavailable: ${providerSummary}`.slice(0, 200)
        : refusalNote === undefined ? status : `${status}; route refused: ${refusalNote}`.slice(0, 200)
      this.emit({
        type: 'job.result', jobId, fence: job.fence, status, summary: finalSummary.length === 0 ? status : finalSummary,
        ...details === undefined ? {} : { details: details.length > 65536 ? details.slice(0, 65533) + '…' : details },
        usage: this.resultUsage(jobId),
        stopReason,
        effects: declared,
        ...this.resultExtras(jobId),
      })
    }
    this.toolCalls.delete(jobId)
    this.mutatingJobs.delete(jobId)
    this.writeClassReasons.delete(jobId)
    this.grantedApprovals.delete(jobId)
    this.outcomeByJob.delete(jobId)
    void this.state.save()
    this.schedule()
  }

  /** Classify one observed tool call against the effects grammar. */
  private classifyToolCall(jobId: string, call: EffectToolCall): void {
    const settings = this.options.settings()
    const verdict = classifyToolCall(call, {
      readOnlyTools: settings.readOnlyTools,
      readOnlyCommands: settings.readOnlyCommands,
      ...settings.readOnlyHubTools === undefined ? {} : { hubReadOnlyTools: settings.readOnlyHubTools },
    })
    if (verdict.writeClass) {
      this.mutatingJobs.add(jobId)
      const reasons = this.writeClassReasons.get(jobId) ?? []
      if (reasons.length < 16) reasons.push(`${call.name}: ${verdict.reason}`)
      this.writeClassReasons.set(jobId, reasons)
    }
  }

  /**
   * Derive a terminal result's effect declaration from observed tool calls.
   * A write-class call or granted approval is `unknown` (the model's
   * declaration is ignored). With no write-class call, the model's explicit
   * declaration is honored when present, otherwise `none`.
   */
  private effectsFor(jobId: string, status: ResultStatus): Effect {
    if (this.mutatingJobs.has(jobId) || this.grantedApprovals.has(jobId)) return 'unknown'
    // No potentially-mutating tool ran and no approval was granted: nothing
    // external could have changed. A cancelled/failed read-only job is `none` too.
    void status
    const declared = this.executor.declaredEffects?.(jobId)
    if (declared !== undefined) return declared
    return 'none'
  }

  private addUsage(jobId: string, tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return
    const job = this.state.job(jobId)
    if (job === undefined) return
    job.usage += Math.floor(tokens)
    this.state.putJob(job)
    if (this.usageTimer === undefined) {
      this.usageTimer = setTimeout(() => { this.usageTimer = undefined; void this.state.save() }, USAGE_FLUSH_MS)
      this.usageTimer.unref?.()
    }
    this.checkLimits(job)
  }

  private effectiveLimits(job: StoredJob): EffectiveLimits {
    const settings = this.options.settings()
    const pick = (requested: number | undefined, fallback: number, ceiling: number): number => {
      const base = requested !== undefined && requested > 0 ? requested : fallback
      if (ceiling > 0 && base > 0) return Math.min(base, ceiling)
      return ceiling > 0 && base === 0 ? ceiling : base
    }
    return {
      tokens: pick(job.limits?.tokens, settings.defaultTokens, settings.maxTokens),
      wallMs: pick(job.limits?.wallMs, settings.defaultWallMs, settings.maxWallMs),
      toolCalls: pick(job.limits?.toolCalls, settings.defaultToolCalls, settings.maxToolCalls),
    }
  }

  /** Record one tool call; a tool-call ceiling is a budget terminal. */
  noteToolCall(jobId: string, toolName?: string, detail?: { readonly arguments?: unknown; readonly readOnlyHint?: boolean }): void {
    const count = (this.toolCalls.get(jobId) ?? 0) + 1
    this.toolCalls.set(jobId, count)
    if (toolName !== undefined) this.classifyToolCall(jobId, { name: toolName, ...detail })
    const job = this.state.job(jobId)
    if (job === undefined) return
    const limits = this.effectiveLimits(job)
    if (limits.toolCalls > 0 && count > limits.toolCalls) this.budget(job, `tool call limit ${String(limits.toolCalls)} reached`)
  }

  private checkLimits(only?: StoredJob): void {
    const jobs = only === undefined ? this.state.jobs() : [only]
    for (const job of jobs) {
      if (job.state !== 'running') continue
      const limits = this.effectiveLimits(job)
      if (this.executor.budgetExceeded?.(job.jobId) === true) { this.budget(job, 'session budget reached'); continue }
      if (limits.tokens > 0 && job.usage >= limits.tokens) { this.budget(job, `token limit ${String(limits.tokens)} reached`); continue }
      if (limits.wallMs > 0 && job.startedAt !== undefined && this.now() - job.startedAt >= limits.wallMs) {
        this.budget(job, `wall time limit ${String(limits.wallMs)}ms reached`)
      }
    }
  }

  private budget(job: StoredJob, reason: string): void {
    if (job.state !== 'running') return
    void this.executor.cancel(job, 'budget').catch(() => undefined)
    job.state = 'budget'
    job.finishedAt = this.now()
    this.state.putJob(job)
    this.dispatched.delete(job.jobId)
    this.closeAsks(job.jobId, 'expired', 'timeout')
    const wall = reason.startsWith('wall time limit')
    const outcomeReason = wall ? 'wall_budget' : reason.startsWith('token limit') ? 'token_budget' : reason.startsWith('tool call limit') ? 'tool_call_budget' : undefined
    if (outcomeReason !== undefined) this.outcomeByJob.set(job.jobId, { outcome: 'incomplete', reason: outcomeReason })
    else this.outcomeByJob.set(job.jobId, { outcome: 'incomplete' })
    this.emit({
      type: 'job.result', jobId: job.jobId, fence: job.fence, status: 'budget',
      summary: `Stopped at the job budget: ${reason}.`, usage: this.resultUsage(job.jobId),
      stopReason: wall ? 'wall_budget' : reason, effects: 'unknown',
      ...this.resultExtras(job.jobId),
    })
    void this.state.save()
    this.schedule()
  }

  private openAskWithId(jobId: string, kind: AskKind, text: string, options?: readonly AskOption[], tool?: string, effect?: string): { askId: string; answer: Promise<AskAnswerValue | undefined> } {
    const askId = `ask_${randomUUID().replaceAll('-', '')}`
    const job = this.state.job(jobId)
    if (job === undefined || TERMINAL.has(job.state)) return { askId, answer: Promise.resolve(undefined) }
    const openedAt = this.now()
    const expiresAt = openedAt + this.options.settings().askTimeoutMs
    const effectClass = effect !== undefined && EFFECT_CLASSES.has(effect) ? effect as 'R0' | 'R1' | 'R2' | 'R3' : undefined
    const answer = new Promise<AskAnswerValue | undefined>((resolve) => {
      const ask: PendingAsk = {
        askId, jobId, fence: job.fence, kind, text, options: options ?? [],
        ...tool === undefined ? {} : { tool: tool.slice(0, 96) },
        ...effectClass === undefined ? {} : { effect: effectClass },
        openedAt, expiresAt, resolve, timer: undefined,
      }
      ask.timer = setTimeout(() => {
        this.settle(ask, undefined, 'timeout')
      }, Math.max(1, this.options.settings().askTimeoutMs))
      ask.timer.unref?.()
      this.asks.set(askId, ask)
      this.emit(askOpenEvent(ask))
    })
    return { askId, answer }
  }

  private settle(ask: PendingAsk, value: AskAnswerValue | undefined, by: 'operator' | 'fast-agent' | 'local' | 'timeout' | 'cancel' | 'expired'): void {
    if (this.asks.get(ask.askId) !== ask) return
    this.asks.delete(ask.askId)
    if (ask.timer !== undefined) clearTimeout(ask.timer)
    const outcome = value === undefined
      ? (by === 'cancel' ? 'cancelled' : by === 'expired' ? 'expired' : 'timeout')
      : 'answered'
    const closer: 'operator' | 'fast-agent' | 'plugin' | 'local' | 'hub' = value === undefined
      ? 'plugin'
      : by === 'local' ? 'local' : by === 'operator' ? 'operator' : by === 'fast-agent' ? 'fast-agent' : 'plugin'
    this.emit({ type: 'ask.closed', askId: ask.askId, jobId: ask.jobId, fence: ask.fence, outcome, by: closer })
    ask.resolve(value)
  }

  /** Settle a local Web/TUI answer; the first answer always wins. */
  localAnswer(askId: string, value: AskAnswerValue): boolean {
    const ask = this.asks.get(askId)
    if (ask === undefined) return false
    if (ask.kind === 'approval' && value === 'allow-once') this.grantedApprovals.add(ask.jobId)
    this.settle(ask, value, 'local')
    return true
  }

  /**
   * Close one open hub ask because the decider seam settled it locally (the
   * Web/TUI chain won the race). Emits the protocol `ask.closed` event and
   * resolves the waiter with no hub answer.
   */
  closeFromLocal(askId: string, _outcome: 'allow-once' | 'deny' | 'answered'): boolean {
    const ask = this.asks.get(askId)
    if (ask === undefined) return false
    this.asks.delete(askId)
    if (ask.timer !== undefined) clearTimeout(ask.timer)
    // The local Web/TUI chain answered; the hub is told the ask is answered,
    // by local, and its own answer can no longer be applied.
    this.emit({ type: 'ask.closed', askId, jobId: ask.jobId, fence: ask.fence, outcome: 'answered', by: 'local' })
    ask.resolve(undefined)
    return true
  }

  private closeAsks(jobId: string, outcome: 'cancelled' | 'expired', by: 'cancel' | 'timeout' | 'expired'): void {
    for (const ask of [...this.asks.values()]) {
      if (ask.jobId !== jobId) continue
      this.settle(ask, undefined, by === 'cancel' ? 'cancel' : by === 'expired' ? 'expired' : 'timeout')
    }
    void outcome
  }

  /** Emit one event: assign seq (except status), retain, broadcast and persist. */
  emit(input: PluginEventInput): PluginEvent {
    if (input.type === 'status') {
      for (const listener of this.subscribers) {
        try { listener(input) } catch { this.subscribers.delete(listener) }
      }
      return input
    }
    const seq = this.state.nextSeq()
    const event = { ...input, seq } as PluginEvent
    this.retained.push({ seq, event })
    while (this.retained.length > MAX_RETAINED_EVENTS) this.retained.shift()
    for (const listener of this.subscribers) {
      try {
        listener(event)
      } catch {
        this.subscribers.delete(listener)
      }
    }
    void this.state.save()
    return event
  }

  /** Debug flag for activity projection. */
  get debug(): boolean {
    return this.options.settings().debug
  }
}

/**
 * Shape one learning suggestion for the wire. Extended shape (doc 113 §4:
 * `{kind note|skill|tool|automation|fact, title, body, trigger?, evidence,
 * confidence}` plus legacy `summary`/`payload`) requires the hub decoder to
 * accept those fields; when `protocolExtensions.resultSuggestionDetail` is
 * off, `fact` downgrades to the hub's current `memory` kind and the extra
 * fields ride inside the already-allowed `payload` object so the strict hub
 * still decodes the result.
 * @param suggestion - internal suggestion.
 * @param extended - whether the extended wire shape is enabled.
 * @returns wire suggestion.
 */
export function prepareSuggestionForWire(
  suggestion: JobSuggestion,
  extended: boolean,
  suggestionContext = false,
): JobSuggestion {
  // First-class observed context mirrors payload.observedContext when the
  // resultSuggestionContext extension is on; the payload copy is always kept
  // for compatibility with strict hubs.
  const mirrored = suggestionContext ? suggestionContextForWire(suggestion) : undefined
  const withContext = (value: JobSuggestion): JobSuggestion =>
    mirrored === undefined ? value : { ...value, context: mirrored }
  if (extended) return withContext(suggestion)
  const { title, body, trigger, confidence, context: _context, ...base } = suggestion
  const learning: Record<string, unknown> = {
    ...title === undefined ? {} : { title },
    ...body === undefined ? {} : { body },
    ...trigger === undefined ? {} : { trigger },
    ...confidence === undefined ? {} : { confidence },
  }
  const payload = { ...suggestion.payload ?? {}, ...Object.keys(learning).length === 0 ? {} : { learning } }
  return withContext({
    ...base,
    kind: suggestion.kind === 'fact' ? 'memory' : suggestion.kind,
    ...Object.keys(payload).length === 0 ? {} : { payload },
  })
}

/** Bounded first-class context derived from payload.observedContext (flag-gated). */
function suggestionContextForWire(suggestion: JobSuggestion): readonly JobTraceContext[] | undefined {
  const raw = suggestion.context ?? (suggestion.payload as { observedContext?: unknown } | undefined)?.observedContext
  if (!Array.isArray(raw)) return undefined
  const out: { kind: string; value: string; source?: string }[] = []
  for (const item of raw) {
    if (out.length >= 24) break
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    if (typeof row.kind !== 'string' || typeof row.value !== 'string') continue
    const kind = row.kind.trim().slice(0, 64)
    const value = row.value.trim().slice(0, 1000)
    if (kind === '' || value === '') continue
    const source = typeof row.source === 'string' && row.source.trim() !== '' ? row.source.trim().slice(0, 32) : undefined
    out.push({ kind, value, ...source === undefined ? {} : { source } })
  }
  return out.length === 0 ? undefined : out
}

function askOpenEvent(ask: PendingAsk): PluginEventInput {
  return {
    type: 'ask.open', askId: ask.askId, jobId: ask.jobId, fence: ask.fence, kind: ask.kind, text: ask.text,
    options: ask.options,
    ...ask.tool === undefined ? {} : { tool: ask.tool },
    ...ask.effect === undefined ? {} : { effect: ask.effect },
    expiresAt: new Date(ask.expiresAt).toISOString(),
  }
}

function jobSummary(job: StoredJob): { jobId: string; fence: number; goal?: string } {
  return {
    jobId: job.jobId, fence: job.fence,
    ...job.goal.length > 0 ? { goal: job.goal.length > 200 ? `${job.goal.slice(0, 200)}` : job.goal } : {},
  }
}

/** Flat effective protocol-extension switch map advertised with status (lane w116). */
function protocolExtensionSwitches(settings: ReturnType<WorkerCoreOptions['settings']>): Record<string, boolean> {
  const read = settings as unknown as Record<string, unknown>
  const names = [
    'resultLearning', 'resultSuggestionDetail', 'resultSuggestionContext', 'resultTrace', 'resultUsageDetail', 'statusNotes',
    'quotaActivity', 'resultEffectsDetail', 'resultOutcome', 'sessionChanged',
    'statusCapabilities', 'resultTraceCompleteness',
  ]
  return Object.fromEntries(names.map(name => [name, read[name] === true]))
}

/**
 * Completeness for a plain trace array that carries no recorder metadata
 * (scripted executors). Missing calls are reported as pending, never as a
 * complete trace.
 */
function fallbackTraceCompleteness(trace: readonly RecorderTraceEntry[], callCount: number): TraceCompleteness {
  const returned = trace.length
  const totalSeen = Math.max(returned, Number.isFinite(callCount) && callCount > 0 ? Math.floor(callCount) : 0)
  const pending = Math.max(0, totalSeen - returned)
  const coverage = totalSeen === 0 ? 1 : Math.round((returned / totalSeen) * 10_000) / 10_000
  return { totalSeen, dropped: 0, pending, returned, complete: pending === 0, coverage }
}

/** Stable body hash for request-id replay (key order independent). */
export function requestHash(value: unknown): string {
  const seen = new WeakSet<object>()
  const canonical = (input: unknown): string => {
    if (input === null || typeof input !== 'object') return JSON.stringify(input) ?? 'null'
    if (seen.has(input)) throw new Error('request must be JSON without cycles')
    seen.add(input)
    if (Array.isArray(input)) return `[${input.map(canonical).join(',')}]`
    const record = input as Record<string, unknown>
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`
  }
  return canonical(value)
}

/** Unused type kept for adapters that reference the context shape. */
export type { JobContext }
