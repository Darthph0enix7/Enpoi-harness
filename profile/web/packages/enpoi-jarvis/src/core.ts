/**
 * Jarvis worker core — protocol semantics independent of the harness runtime.
 *
 * The endpoint, the session executor and the tests all drive this object:
 * jobs, fences, idempotent requests, asks, budgets, the durable event stream
 * and the memory mutations. It owns no sockets and no Cordis imports.
 */
import { randomUUID } from 'node:crypto'
import type {
  AskAnswerRequest, AskAnswerValue, AskKind, JobCancel, JobState, JobSteer, JobSubmit,
  MemoryAddRequest, MemoryConfirmRequest, MemoryRescindRequest, PluginEvent, PluginEventInput, ResultStatus,
  StatusEvent,
} from './protocol/types.ts'
import { ProtocolError } from './protocol/validate.ts'
import type { JarvisMemory } from './memory.ts'
import type { StateStore, StoredJob } from './state.ts'

/** Live orchestrator facts the executor reports. */
export interface ExecutorStatus {
  readonly sessionId: string | null
  readonly state: 'idle' | 'running' | 'waiting_approval' | 'waiting_subagents' | 'missing'
  readonly activeSubagents: number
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
}

/** Callbacks an executor uses to report live work. */
export interface ExecutorHooks {
  readonly event: (input: PluginEventInput) => void
  readonly started: (jobId: string, sessionId: string) => void
  readonly usage: (jobId: string, tokens: number) => void
  readonly turnEnd: (jobId: string, status: ResultStatus, summary: string, details?: string) => void
  readonly toolCall: (jobId: string) => void
  readonly localAnswer: (askId: string, value: AskAnswerValue) => boolean
  readonly ask: (jobId: string, kind: AskKind, text: string, options?: readonly { id: string; label: string }[], tool?: string, effect?: string) => { readonly askId: string; readonly answer: Promise<AskAnswerValue | undefined> }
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
  }
  readonly now?: () => number
}

interface PendingAsk {
  readonly askId: string
  readonly jobId: string
  readonly fence: number
  readonly kind: AskKind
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

/** One worker core. */
export class WorkerCore {
  private readonly state: StateStore
  private readonly memory: JarvisMemory
  private readonly executor: Executor
  private readonly now: () => number
  private readonly retained: RetainedEvent[] = []
  private readonly asks = new Map<string, PendingAsk>()
  private readonly toolCalls = new Map<string, number>()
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
        if (input.type === 'job.activity' && !this.options.settings().debug) return
        this.emit(input)
      },
      started: (jobId, sessionId) => { this.started(jobId, sessionId) },
      usage: (jobId, tokens) => { this.addUsage(jobId, tokens) },
      turnEnd: (jobId, status, summary, details) => { this.finish(jobId, status, summary, details) },
      toolCall: jobId => { this.noteToolCall(jobId) },
      localAnswer: (askId, value) => this.localAnswer(askId, value),
      ask: (jobId, kind, text, options, tool, effect) => this.openAskWithId(jobId, kind, text, options, tool, effect),
    }
  }

  /** Reconcile persisted state after a restart, then resume queued work. */
  async start(): Promise<void> {
    for (const job of this.state.jobs()) {
      if (job.state === 'running' || job.state === 'waiting') {
        job.state = 'interrupted'
        job.lastError = 'plugin restarted'
        this.state.putJob(job)
        this.emit({
          type: 'job.result', jobId: job.jobId, fence: job.fence, status: 'interrupted',
          summary: 'The plugin restarted before this job finished.', stopReason: 'restart',
        })
      }
    }
    await this.state.save()
    for (const job of this.state.jobs()) {
      if (job.state === 'accepted' || job.state === 'queued') {
        this.safeStart(job)
      }
    }
    this.watchdog = setInterval(() => { this.checkLimits() }, 5000)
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

  /** Handle one validated request and return its JSON result. */
  async handle(request: JobSubmit | JobSteer | JobCancel | AskAnswerRequest | MemoryAddRequest | MemoryConfirmRequest | MemoryRescindRequest | { type: 'status.get'; requestId: string } | { type: 'stream.ack'; ackSeq: number; requestId?: string }): Promise<unknown> {
    const requestId = 'requestId' in request ? request.requestId : undefined
    if (requestId !== undefined) {
      const remembered = this.state.remembered(requestId)
      if (remembered !== undefined) {
        const hash = requestHash(request)
        if (remembered.hash !== hash) {
          throw new ProtocolError('protocol/request-conflict', 'requestId was reused with a different body', { requestId })
        }
        return remembered.response
      }
    }
    const response = await this.dispatch(request)
    if (requestId !== undefined) {
      this.state.rememberRequest(requestId, requestHash(request), response)
      await this.state.save()
    }
    return response
  }

  private async dispatch(request: JobSubmit | JobSteer | JobCancel | AskAnswerRequest | MemoryAddRequest | MemoryConfirmRequest | MemoryRescindRequest | { type: 'status.get' } | { type: 'stream.ack'; ackSeq: number }): Promise<unknown> {
    switch (request.type) {
      case 'job.submit': return this.submit(request)
      case 'job.steer': return this.steer(request)
      case 'job.cancel': return this.cancel(request)
      case 'ask.answer': return this.answer(request)
      case 'memory.add': return this.memoryAdd(request)
      case 'memory.confirm': return this.memoryConfirm(request)
      case 'memory.rescind': return this.memoryRescind(request)
      case 'status.get': return this.status()
      case 'stream.ack': { this.acknowledge(request.ackSeq); return { acked: request.ackSeq } }
    }
  }

  private async submit(request: JobSubmit): Promise<unknown> {
    const existing = this.state.job(request.jobId)
    if (existing !== undefined && request.fence < existing.fence) {
      throw new ProtocolError('protocol/stale-fence', 'a newer fence already owns this job', { jobId: request.jobId, fence: request.fence, current: existing.fence })
    }
    if (existing !== undefined && request.fence === existing.fence && !TERMINAL.has(existing.state)) {
      return { accepted: true, jobId: request.jobId, fence: request.fence, state: existing.state, duplicate: true }
    }
    if (existing !== undefined && request.fence === existing.fence && TERMINAL.has(existing.state)) {
      return { accepted: true, jobId: request.jobId, fence: request.fence, state: existing.state, duplicate: true }
    }
    if (existing !== undefined && (existing.state === 'running' || existing.state === 'waiting')) {
      // Terminal first: the executor's own cancellation callback must not overwrite it with `cancelled`.
      this.finish(existing.jobId, 'interrupted', 'Superseded by a new fence.')
      await this.executor.cancel(existing, 'superseded by a new fence')
    }
    const job: StoredJob = {
      jobId: request.jobId, fence: request.fence, state: 'accepted', goal: request.goal,
      ...request.context === undefined ? {} : { context: request.context },
      ...request.limits === undefined ? {} : { limits: request.limits },
      ...request.route === undefined ? {} : { route: request.route },
      ...request.priority === undefined ? {} : { priority: request.priority },
      acceptedAt: this.now(), usage: 0,
    }
    this.state.putJob(job)
    await this.state.save()
    this.safeStart(job)
    return { accepted: true, jobId: job.jobId, fence: job.fence, state: 'accepted' }
  }

  private async steer(request: JobSteer): Promise<unknown> {
    const job = this.requireJob(request.jobId, request.fence)
    if (job.state !== 'running') throw new ProtocolError('job/not-running', 'steering requires the job turn to be active', { jobId: job.jobId, state: job.state })
    await this.executor.steer(job, request.text)
    return { accepted: true, jobId: job.jobId }
  }

  private async cancel(request: JobCancel): Promise<unknown> {
    const job = this.requireJob(request.jobId, request.fence)
    if (TERMINAL.has(job.state)) return { accepted: true, jobId: job.jobId, state: job.state, duplicate: true }
    // Cancel reaches the executor for queued jobs too: the executor removes a
    // not-yet-started prompt from the inbox instead of leaving withdrawn work
    // for the orchestrator to pick up.
    await this.executor.cancel(job, request.reason ?? 'cancelled by the hub')
    this.closeAsks(job.jobId, 'cancelled', 'cancel')
    this.finish(job.jobId, 'cancelled', request.reason === undefined ? 'Cancelled by the hub.' : `Cancelled: ${request.reason}`)
    return { accepted: true, jobId: job.jobId, state: 'cancelled' }
  }

  private async answer(request: AskAnswerRequest): Promise<unknown> {
    const ask = this.asks.get(request.askId)
    if (ask === undefined) throw new ProtocolError('ask/already-settled', 'no pending ask with that id', { askId: request.askId })
    if (ask.jobId !== request.jobId || ask.fence !== request.fence) {
      throw new ProtocolError('ask/stale-fence', 'the ask belongs to a different job generation', { askId: request.askId })
    }
    if (ask.kind === 'approval' && typeof request.answer !== 'string') {
      throw new ProtocolError('protocol/invalid', 'an approval ask takes "allow-once" or "deny"')
    }
    if (ask.kind === 'question' && typeof request.answer === 'string') {
      throw new ProtocolError('protocol/invalid', 'a question ask takes an answers object')
    }
    this.settle(ask, request.answer, request.answeredBy)
    return { accepted: true, askId: ask.askId }
  }

  private memoryAdd(request: MemoryAddRequest): unknown {
    const result = this.memory.add({ fact: request.fact, ...request.category === undefined ? {} : { category: request.category }, ...request.tags === undefined ? {} : { tags: request.tags }, ...request.reason === undefined ? {} : { reason: request.reason } })
    return { accepted: true, factId: result.factId, duplicate: result.duplicate }
  }

  private memoryConfirm(request: MemoryConfirmRequest): unknown {
    const ok = this.memory.confirm(request.factId, request.reason)
    return ok ? { accepted: true, factId: request.factId } : { accepted: false, factId: request.factId, reason: 'unknown-or-rescinded' }
  }

  private memoryRescind(request: MemoryRescindRequest): unknown {
    const ok = this.memory.rescind(request.factId, request.reason)
    return ok ? { accepted: true, factId: request.factId } : { accepted: false, factId: request.factId, reason: 'unknown' }
  }

  /** Status snapshot shared by `status.get` and the periodic event. */
  status(): StatusEvent {
    const settings = this.options.settings()
    const jobs = this.state.jobs()
    const running = jobs.filter(job => job.state === 'running' || job.state === 'waiting')
    const queued = jobs.filter(job => job.state === 'accepted' || job.state === 'queued')
    return {
      type: 'status', protocolVersion: '1', seq: this.state.value.seq, pluginVersion: this.options.pluginVersion,
      orchestrator: this.executor.status(),
      queued: queued.map(jobSummary),
      running: running.map(jobSummary),
      openAsks: [...this.asks.values()].map(ask => ({ askId: ask.askId, jobId: ask.jobId, kind: ask.kind, openedAt: ask.openedAt, expiresAt: ask.expiresAt })),
      activeSubagents: this.executor.status().activeSubagents,
      routes: { orchestrator: settings.orchestratorRoute, subagents: settings.subagentsRoute },
      usage: { tokens: jobs.reduce((sum, job) => sum + job.usage, 0) },
      lastError: this.state.value.lastError ?? null,
      occurredAt: this.now(),
    }
  }

  /** Emit the periodic status event. */
  publishStatus(): void {
    if (this.disposed) return
    const snapshot = this.status()
    this.emit({ ...snapshot, type: 'status' })
  }

  private requireJob(jobId: string, fence: number): StoredJob {
    const job = this.state.job(jobId)
    if (job === undefined) throw new ProtocolError('job/not-found', 'unknown job', { jobId })
    if (fence < job.fence) throw new ProtocolError('protocol/stale-fence', 'a newer fence already owns this job', { jobId, fence, current: job.fence })
    if (fence > job.fence) throw new ProtocolError('protocol/stale-fence', 'steer/cancel must carry the current fence; re-submit to adopt a new one', { jobId, fence, current: job.fence })
    return job
  }

  private safeStart(job: StoredJob): void {
    job.state = 'queued'
    this.state.putJob(job)
    void this.state.save()
    void this.executor.start(job).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      this.state.setLastError(message)
      this.finish(job.jobId, 'failed', `The orchestrator could not start the job: ${message}`)
    })
  }

  private started(jobId: string, sessionId: string): void {
    const job = this.state.job(jobId)
    if (job === undefined || TERMINAL.has(job.state)) return
    job.state = 'running'
    job.startedAt = this.now()
    job.sessionId = sessionId
    this.state.putJob(job)
    this.emit({ type: 'job.accepted', jobId, fence: job.fence, sessionId })
    void this.state.save()
  }

  private finish(jobId: string, status: ResultStatus, summary: string, details?: string, emit = true): void {
    const job = this.state.job(jobId)
    if (job === undefined) return
    if (TERMINAL.has(job.state) && job.state !== 'interrupted') return
    job.state = status
    this.state.putJob(job)
    this.closeAsks(jobId, status === 'cancelled' ? 'cancelled' : 'expired', status === 'cancelled' ? 'cancel' : 'timeout')
    if (emit) {
      this.emit({
        type: 'job.result', jobId, fence: job.fence, status, summary,
        ...details === undefined ? {} : { details },
        usage: { tokens: job.usage },
        stopReason: status,
      })
    }
    void this.state.save()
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
  noteToolCall(jobId: string): void {
    const count = (this.toolCalls.get(jobId) ?? 0) + 1
    this.toolCalls.set(jobId, count)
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
    this.state.putJob(job)
    this.closeAsks(job.jobId, 'expired', 'timeout')
    this.emit({
      type: 'job.result', jobId: job.jobId, fence: job.fence, status: 'budget',
      summary: `Stopped at the job budget: ${reason}.`, usage: { tokens: job.usage }, stopReason: reason,
    })
    void this.state.save()
  }

  private openAskWithId(jobId: string, kind: AskKind, text: string, options?: readonly { id: string; label: string }[], tool?: string, effect?: string): { askId: string; answer: Promise<AskAnswerValue | undefined> } {
    const askId = `ask-${randomUUID()}`
    const job = this.state.job(jobId)
    if (job === undefined || TERMINAL.has(job.state)) return { askId, answer: Promise.resolve(undefined) }
    const openedAt = this.now()
    const expiresAt = openedAt + this.options.settings().askTimeoutMs
    const answer = new Promise<AskAnswerValue | undefined>((resolve) => {
      const ask: PendingAsk = { askId, jobId, fence: job.fence, kind, openedAt, expiresAt, resolve, timer: undefined }
      ask.timer = setTimeout(() => {
        this.settle(ask, undefined, 'timeout')
      }, Math.max(1, this.options.settings().askTimeoutMs))
      ask.timer.unref?.()
      this.asks.set(askId, ask)
      this.emit({
        type: 'ask.open', askId, jobId, fence: job.fence, kind, text,
        ...options === undefined ? {} : { options },
        ...tool === undefined ? {} : { tool },
        ...effect === undefined ? {} : { effect },
        expiresAt,
      })
    })
    return { askId, answer }
  }

  private settle(ask: PendingAsk, value: AskAnswerValue | undefined, by: 'operator' | 'fast-agent' | 'local' | 'timeout' | 'cancel'): void {
    if (this.asks.get(ask.askId) !== ask) return
    this.asks.delete(ask.askId)
    if (ask.timer !== undefined) clearTimeout(ask.timer)
    const outcome = value === undefined
      ? (ask.kind === 'approval' ? 'deny' : 'timeout')
      : typeof value === 'string' ? value : 'answered'
    this.emit({ type: 'ask.closed', askId: ask.askId, jobId: ask.jobId, fence: ask.fence, outcome, by })
    ask.resolve(value)
  }

  /** Settle a local Web/TUI answer; the first answer always wins. */
  localAnswer(askId: string, value: AskAnswerValue): boolean {
    const ask = this.asks.get(askId)
    if (ask === undefined) return false
    this.settle(ask, value, 'local')
    return true
  }

  /**
   * Close one open hub ask because the decider seam settled it locally (the
   * Web/TUI chain won the race). Emits the protocol `ask.closed` event and
   * resolves the waiter with no hub answer.
   * @param askId - plugin ask id.
   * @param outcome - normalized local outcome for the hub.
   * @returns whether an ask was open.
   */
  closeFromLocal(askId: string, outcome: 'allow-once' | 'deny' | 'answered'): boolean {
    const ask = this.asks.get(askId)
    if (ask === undefined) return false
    this.asks.delete(askId)
    if (ask.timer !== undefined) clearTimeout(ask.timer)
    this.emit({ type: 'ask.closed', askId, jobId: ask.jobId, fence: ask.fence, outcome, by: 'local' })
    ask.resolve(undefined)
    return true
  }

  private closeAsks(jobId: string, outcome: 'cancelled' | 'expired', by: 'cancel' | 'timeout'): void {
    for (const ask of [...this.asks.values()]) {
      if (ask.jobId !== jobId) continue
      this.asks.delete(ask.askId)
      if (ask.timer !== undefined) clearTimeout(ask.timer)
      this.emit({ type: 'ask.closed', askId: ask.askId, jobId, fence: ask.fence, outcome, by })
      ask.resolve(undefined)
    }
  }

  /** Emit one event: assign seq, retain, broadcast and persist. */
  emit(input: PluginEventInput): PluginEvent {
    const seq = this.state.nextSeq()
    const event = { ...input, protocolVersion: '1' as const, seq, occurredAt: input.occurredAt ?? this.now() } as PluginEvent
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

function jobSummary(job: StoredJob): { jobId: string; fence: number; state: JobState; usage: number; startedAt?: number } {
  return {
    jobId: job.jobId, fence: job.fence, state: job.state, usage: job.usage,
    ...job.startedAt === undefined ? {} : { startedAt: job.startedAt },
  }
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
