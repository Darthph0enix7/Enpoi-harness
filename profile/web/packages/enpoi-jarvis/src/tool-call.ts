/**
 * Model-free direct tool invocation for the Jarvis hub (doc 113 §2).
 *
 * `tools.list` returns the effective Jarvis seat tool surface (with JSON
 * schemas) as one real Jarvis agent sees it — the preset's registrations after
 * `enpoi-tool-groups`' per-agent seat restriction — minus the protocol-excluded
 * meta/creator/settings tools. `tool.call` executes one tool through the normal
 * `ctx.tools.execute` pipeline (permission policy, approvals decider, guards,
 * bash guard, MCP headers), either inside a live job session or in a hidden,
 * persistent per-automation "automation runner" Jarvis session. Calls are
 * idempotent by requestId (durable bounded cache), deadlined, response-capped,
 * image-referenced (never base64), audit-logged and visible as job activity
 * when tied to a job.
 */
import { Context } from '@deepseek-ai/cordis'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  PluginEventInput, ToolCallRequest, ToolListEntry, ToolResultError, ToolResultImageItem, ToolResultItem,
  ToolResultReply, ToolsListResult,
} from './protocol/types.ts'
import { ProtocolError } from './protocol/validate.ts'
import { DEFAULT_READ_ONLY_TOOLS, matchesToolPattern, requestHash } from './core.ts'
import { DEFAULT_HUB_READ_ONLY_TOOLS, toolReadOnlyMetadata } from './effects.ts'
import type { StoredJob } from './state.ts'

/** Presentation/meta names excluded from the protocol surface unconditionally. */
export const ALWAYS_EXCLUDED_TOOLS: readonly string[] = ['tool_groups', 'run_code']
/** Creator/settings tools excluded from the protocol surface by shipped default. */
export const DEFAULT_EXCLUDED_TOOLS: readonly string[] = [
  ...ALWAYS_EXCLUDED_TOOLS,
  'cordis_inspect', 'plugin_manager', 'settings_describe', 'settings_mutate',
]

/** Tool-call endpoint limits and timeouts (settings-backed). */
export interface ToolCallSettings {
  readonly defaultTimeoutMs: number
  readonly maxTimeoutMs: number
  readonly maxContentBytes: number
  readonly runnerIdleMs: number
  readonly excludedTools: readonly string[]
  readonly auditMaxBytes: number
  readonly auditRotations: number
}

export const DEFAULT_TOOL_CALL_SETTINGS: ToolCallSettings = {
  defaultTimeoutMs: 30_000,
  maxTimeoutMs: 600_000,
  maxContentBytes: 262_144,
  runnerIdleMs: 300_000,
  excludedTools: DEFAULT_EXCLUDED_TOOLS,
  auditMaxBytes: 5 * 1024 * 1024,
  auditRotations: 3,
}

interface ToolSchemaLike {
  readonly name: string
  readonly description?: string
  readonly parameters?: Record<string, unknown>
}

interface ToolExecutionResultLike {
  readonly isError: boolean
  readonly content?: readonly unknown[]
  readonly value?: unknown
  readonly error?: { readonly message?: string; readonly info?: { readonly name?: string; readonly code?: string } }
}

interface ToolBatchResultLike {
  readonly results: readonly { readonly callId: string; readonly result: ToolExecutionResultLike }[]
}

interface ToolDefinitionLike extends ToolSchemaLike {
  readonly annotations?: Readonly<Record<string, unknown>>
}

interface ToolsLike {
  schemas(scope?: unknown): readonly ToolSchemaLike[]
  get?(name: string, scope?: unknown): { readonly annotations?: Record<string, unknown>; readonly readOnly?: unknown } | undefined
  definitions?(scope?: unknown): readonly ToolDefinitionLike[]
  /** Per-call admission token: names admitted for the current async call only. */
  withToolAdmission?<T>(names: readonly string[], fn: () => T): T
  execute(input: {
    readonly calls: readonly { readonly type: 'tool-call'; readonly id: string; readonly name: string; readonly arguments: string }[]
    readonly agent?: unknown
    readonly signal: AbortSignal
  }): Promise<ToolBatchResultLike>
}

export interface AgentLike {
  readonly id?: string
  readonly session?: {
    readonly id?: string
    append?(type: string, data: unknown): void
  }
  runMaintenance?<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
  cancel?(cause: unknown, options?: unknown): void
}

interface AgentsLike {
  get?(id: string): AgentLike | undefined
  withInitiator?<T>(agent: AgentLike, operation: () => T): T
}

interface SessionControllerLike {
  create(request: { cwd: string; agentPreset?: string }): Promise<{ sessionId: string }>
  delete?(request: { sessionId: string }): Promise<unknown> | unknown
  cancel?(request: { sessionId: string; intent?: 'detach' | 'stop-all' }): unknown
  selectModel?(request: { sessionId: string; provider: string; model: string; persistDefault: boolean }): Promise<unknown>
}

interface AttachmentsLike {
  saveImages?(inputs: readonly { data: Buffer; mediaType: string }[]): Promise<readonly {
    readonly attachmentId: string
    readonly mediaType?: string
    readonly bytes?: number
    readonly width?: number
    readonly height?: number
    readonly name?: string
  }[]>
}

export interface ToolCallGatewayOptions {
  /** Cordis context (structural `.get` so tests can pass a fake). */
  readonly ctx: { get(name: string): unknown }
  /** Durable job ledger. */
  readonly state: { job(jobId: string): StoredJob | undefined; jobs?(): readonly StoredJob[] }
  /** Root session id of a live job, when tracked. */
  readonly sessionForJob: (jobId: string) => string | undefined
  /** Core event sink (stream + replay). */
  readonly emitEvent: (input: PluginEventInput) => void
  /** Core hooks.event sink (job.activity, debug-gated like other activity). */
  readonly emitActivity: (input: PluginEventInput) => void
  readonly presetId: string
  readonly workdir: string
  /** Durable audit JSONL path (rotated). */
  readonly auditFile: string
  /** Hub MCP read-only allow-list for tools.list metadata. */
  readonly hubReadOnlyTools?: () => readonly string[]
  /** Read fresh settings on each call so edits stay live. */
  readonly settings: () => ToolCallSettings
  readonly fullAccess?: () => boolean
  readonly route?: () => string | null
  /** Optional host hook to seed a fresh runner session (full-access + route). */
  readonly seedSession?: (sessionId: string) => Promise<void>
  readonly now?: () => number
  readonly log?: (message: string) => void
}

interface Runner {
  readonly automationId: string
  readonly sessionId: string
  runId?: string
  lastUsed: number
  idleTimer: ReturnType<typeof setTimeout> | undefined
  queue: Promise<void>
  pending: number
}

interface CacheEntry {
  readonly hash: string
  readonly at: number
  readonly response: ToolResultReply
}

interface CacheFile {
  version: 1
  entries: Record<string, CacheEntry>
}

const MAX_CACHE_ENTRIES = 500
const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const MAX_DESCRIPTION = 4096

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function bounded(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

/** Redact credential-looking substrings from an audit summary line. */
export function redactAuditText(input: string): string {
  return input
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gu, '$1 [redacted]')
    .replace(/((?:authorization|api[_-]?key|token|secret|password|passwd|cookie)["']?\s*[:=]\s*)["']?[^\s"',}]{4,}/giu, '$1[redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/gu, '[redacted]')
}

/**
 * Shape-only argument summary (property names and value types/lengths, never
 * values) so audit lines and inspection can never carry secrets.
 */
export function summarizeShape(raw: unknown, depth = 0): string {
  if (raw === null || raw === undefined) return 'null'
  if (Array.isArray(raw)) return `[${String(raw.length)} items]`
  if (typeof raw === 'object') {
    if (depth >= 2) return '{…}'
    const keys = Object.keys(raw as Record<string, unknown>)
    if (keys.length === 0) return '{}'
    const parts = keys.slice(0, 12).map(key => `${key}:${typeof (raw as Record<string, unknown>)[key]}`)
    return `{${parts.join(', ')}${keys.length > 12 ? ', …' : ''}}`
  }
  if (typeof raw === 'string') return `string(${String(raw.length)})`
  return typeof raw
}

function isExcluded(name: string, patterns: readonly string[]): boolean {
  if (ALWAYS_EXCLUDED_TOOLS.includes(name)) return true
  return patterns.some(pattern => matchesToolPattern(name, pattern))
}

/**
 * Direct-call handlers published by the mounted tool-groups presets (doc 120
 * C1): names the seat's catalog allows for a hub `tool.call` even while the
 * group is on-demand. The call itself runs inside the tool registry's per-call
 * admission token — the shared presentation restriction is never mutated.
 */
interface ToolGroupsDirectHandler {
  callable(agent: unknown): readonly string[] | undefined
}

function directHandlersFor(ctx: unknown): readonly ToolGroupsDirectHandler[] {
  try {
    const root = ((ctx as Record<symbol, unknown> | undefined)?.[Context.root] ?? ctx) as object
    const registry = (globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoi.toolGroupsDirect')] as
      | WeakMap<object, Map<string, ToolGroupsDirectHandler>>
      | undefined
    const seats = registry?.get(root)
    return seats === undefined ? [] : [...seats.values()]
  } catch {
    return []
  }
}

/** One tool-call gateway bound to a live plugin context. *//** One tool-call gateway bound to a live plugin context. */
export class ToolCallGateway {
  private readonly now: () => number
  private readonly runners = new Map<string, Runner>()
  private readonly sessionQueues = new Map<string, Promise<void>>()
  private readonly inflight = new Map<string, { hash: string; promise: Promise<ToolResultReply> }>()
  private readonly cache = new Map<string, CacheEntry>()
  private cacheLoaded = false
  private saveChain: Promise<void> = Promise.resolve()
  private disposed = false

  constructor(private readonly options: ToolCallGatewayOptions) {
    this.now = options.now ?? Date.now
  }

  private get cacheFile(): string {
    return join(dirname(this.options.auditFile), 'tool-calls-cache.json')
  }

  private settings(): ToolCallSettings {
    const configured = this.options.settings()
    return {
      defaultTimeoutMs: Math.max(1, Math.min(configured.maxTimeoutMs, configured.defaultTimeoutMs)),
      maxTimeoutMs: Math.max(1, configured.maxTimeoutMs),
      maxContentBytes: Math.max(256, configured.maxContentBytes),
      runnerIdleMs: Math.max(0, configured.runnerIdleMs),
      excludedTools: configured.excludedTools,
      auditMaxBytes: Math.max(1024, configured.auditMaxBytes),
      auditRotations: Math.max(0, Math.floor(configured.auditRotations)),
    }
  }

  private tools(): ToolsLike {
    const tools = this.options.ctx.get('tools') as ToolsLike | undefined
    if (tools === undefined) throw new Error('the tool registry is unavailable')
    return tools
  }

  private agents(): AgentsLike {
    const agents = this.options.ctx.get('agents') as AgentsLike | undefined
    if (agents === undefined) throw new Error('the agent registry is unavailable')
    return agents
  }

  private controller(): SessionControllerLike {
    const controller = this.options.ctx.get('sessionController') as SessionControllerLike | undefined
    if (controller === undefined) throw new Error('the session controller is unavailable')
    return controller
  }

  /** Current automation run id for one runner session, for the hub MCP header. */
  automationRunForSession(sessionId: string | undefined): string | undefined {
    if (sessionId === undefined) return undefined
    for (const runner of this.runners.values()) {
      if (runner.sessionId === sessionId) return runner.runId
    }
    return undefined
  }

  /** Whether a session id is a tracked automation runner. */
  isRunnerSession(sessionId: string | undefined): boolean {
    if (sessionId === undefined) return false
    for (const runner of this.runners.values()) if (runner.sessionId === sessionId) return true
    return false
  }

  /**
   * List the effective Jarvis seat tool surface with JSON schemas.
   * @param request - validated `tools.list` request.
   * @returns the `tools.list.result` reply.
   */
  async list(request: { requestId: string }): Promise<ToolsListResult> {
    const timeout = 30_000
    let agents: AgentLike[] = []
    try {
      agents = await this.surfaceAgents(AbortSignal.timeout(timeout))
    } catch (error) {
      throw new ProtocolError('tool/unavailable', `Jarvis tool surface is unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
    const registry = this.tools() as ToolsLike
    const excluded = this.settings().excludedTools
    const merged = new Map<string, { schema: ToolSchemaLike; agent: AgentLike }>()
    for (const agent of agents) {
      let schemas: readonly ToolSchemaLike[]
      try {
        schemas = registry.schemas(agent)
      } catch {
        if (merged.size === 0 && agents.length === 1) {
          throw new ProtocolError('tool/unavailable', 'tool schemas could not be read')
        }
        continue
      }
      for (const schema of schemas) {
        if (isExcluded(schema.name, excluded)) continue
        if (!merged.has(schema.name)) merged.set(schema.name, { schema, agent })
      }
      // Seat-allowed on-demand tools the model-facing surface hides (doc 120 C1)
      // stay listable/callable through the hub without attaching the group.
      for (const schema of this.directToolSchemas(agent)) {
        if (isExcluded(schema.name, excluded)) continue
        if (!merged.has(schema.name)) merged.set(schema.name, { schema, agent })
      }
    }
    if (merged.size === 0 && agents.length === 1) {
      throw new ProtocolError('tool/unavailable', 'tool schemas could not be read')
    }
    const tools: ToolListEntry[] = [...merged.values()]
      .map(({ schema, agent }) => {
        let definition: { readonly annotations?: Record<string, unknown>; readonly readOnly?: unknown } | undefined
        try { definition = registry.get?.(schema.name, agent) } catch { definition = undefined }
        const metadata = toolReadOnlyMetadata(schema.name, definition, DEFAULT_READ_ONLY_TOOLS, this.options.hubReadOnlyTools?.() ?? DEFAULT_HUB_READ_ONLY_TOOLS)
        return {
          name: schema.name,
          description: bounded(schema.description ?? '', MAX_DESCRIPTION),
          inputSchema: isRecord(schema.parameters) ? schema.parameters : { type: 'object' },
          readOnly: metadata.readOnly,
          ...metadata.readOnlyHint === undefined ? {} : { readOnlyHint: metadata.readOnlyHint },
        }
      })
      .sort((left, right) => left.name.localeCompare(right.name))
    return { type: 'tools.list.result', requestId: request.requestId, seat: 'jarvis', tools }
  }

  /** Names the mounted tool-groups presets allow for direct calls on this agent. */
  private directCallableNames(agent: AgentLike): ReadonlySet<string> {
    const names = new Set<string>()
    for (const handler of directHandlersFor(this.options.ctx)) {
      try {
        for (const name of handler.callable(agent) ?? []) names.add(name)
      } catch { /* a failing preset mount contributes nothing */ }
    }
    return names
  }

  /**
   * Schemas for seat-allowed on-demand tools that the model-facing surface
   * hides: the hub may list and call them without attaching the group.
   */
  private directToolSchemas(agent: AgentLike): readonly ToolSchemaLike[] {
    const names = this.directCallableNames(agent)
    if (names.size === 0) return []
    const tools = this.tools()
    let all: readonly ToolDefinitionLike[]
    try {
      all = tools.definitions !== undefined ? tools.definitions() : tools.schemas()
    } catch {
      return []
    }
    return all.filter(schema => names.has(schema.name))
  }

  /**
   * Execute one direct tool call (in-job or jobless runner), idempotent by
   * requestId.
   * @param request - validated `tool.call` request.
   * @returns the `tool.result` reply.
   */
  async call(request: ToolCallRequest): Promise<ToolResultReply> {
    const hash = requestHash(request)
    this.loadCache()
    const cached = this.cache.get(request.requestId)
    if (cached !== undefined) {
      if (cached.hash !== hash) {
        throw new ProtocolError('protocol/request-conflict', 'requestId was reused with a different body', { requestId: request.requestId })
      }
      return { ...cached.response, duplicate: true }
    }
    const running = this.inflight.get(request.requestId)
    if (running !== undefined) {
      if (running.hash !== hash) {
        throw new ProtocolError('protocol/request-conflict', 'requestId was reused with a different body', { requestId: request.requestId })
      }
      const reply = await running.promise
      return { ...reply, duplicate: true }
    }
    const promise = this.executeRequest(request)
    this.inflight.set(request.requestId, { hash, promise })
    try {
      const reply = await promise
      this.remember(request.requestId, hash, reply)
      await this.saveChain
      return reply
    } finally {
      this.inflight.delete(request.requestId)
    }
  }

  private remember(requestId: string, hash: string, response: ToolResultReply): void {
    const cutoff = this.now() - CACHE_TTL_MS
    for (const [id, entry] of [...this.cache]) {
      if (entry.at < cutoff) this.cache.delete(id)
    }
    if (!this.cache.has(requestId) && this.cache.size >= MAX_CACHE_ENTRIES) {
      const ids = [...this.cache.keys()]
      ids.sort((a, b) => (this.cache.get(a)?.at ?? 0) - (this.cache.get(b)?.at ?? 0))
      for (const id of ids.slice(0, ids.length - MAX_CACHE_ENTRIES + 1)) this.cache.delete(id)
    }
    this.cache.set(requestId, { hash, at: this.now(), response })
    this.persistCache()
  }

  private loadCache(): void {
    if (this.cacheLoaded) return
    this.cacheLoaded = true
    try {
      if (!existsSync(this.cacheFile)) return
      const parsed = JSON.parse(readFileSync(this.cacheFile, 'utf8')) as Partial<CacheFile>
      if (parsed.version !== 1 || !isRecord(parsed.entries)) return
      const cutoff = this.now() - CACHE_TTL_MS
      for (const [id, entry] of Object.entries(parsed.entries)) {
        if (!isRecord(entry) || typeof entry.hash !== 'string' || typeof entry.at !== 'number' || !isRecord(entry.response)) continue
        if (entry.at < cutoff) continue
        this.cache.set(id, { hash: entry.hash, at: entry.at, response: entry.response as unknown as ToolResultReply })
      }
    } catch {
      // A corrupt cache is ignored; idempotency degrades to in-process only.
    }
  }

  private persistCache(): void {
    const bytes = `${JSON.stringify({ version: 1, entries: Object.fromEntries(this.cache) } satisfies CacheFile)}\n`
    const write = async (): Promise<void> => {
      mkdirSync(dirname(this.cacheFile), { recursive: true })
      const tmp = `${this.cacheFile}.tmp`
      writeFileSync(tmp, bytes, { mode: 0o600 })
      renameSync(tmp, this.cacheFile)
    }
    this.saveChain = this.saveChain.then(write, write).catch(() => undefined)
  }

  private async executeRequest(request: ToolCallRequest): Promise<ToolResultReply> {
    const startedAt = this.now()
    const settings = this.settings()
    const deadlineMs = Math.max(1, Math.min(settings.maxTimeoutMs, request.timeoutMs ?? settings.defaultTimeoutMs))
    let agent: AgentLike | undefined
    let runner: Runner | undefined
    let sessionId: string
    let base: Pick<ToolResultReply, 'jobId' | 'automationId' | 'runId'> = {}
    let job: StoredJob | undefined
    try {
      if (request.jobId !== undefined) {
        if (request.fence === undefined) throw new ProtocolError('protocol/invalid', 'tool.call with jobId requires fence')
        const found = this.options.state.job(request.jobId)
        if (found === undefined) throw new ProtocolError('job/not-found', 'unknown job', { jobId: request.jobId })
        if (request.fence !== found.fence) {
          throw new ProtocolError('protocol/stale-fence', 'tool.call fence must match the current job fence', { jobId: request.jobId, fence: request.fence, current: found.fence })
        }
        job = found
        sessionId = this.options.sessionForJob(request.jobId) ?? found.sessionId ?? ''
        agent = sessionId === '' ? undefined : this.agents().get?.(sessionId)
        base = { jobId: request.jobId }
      } else {
        const automationId = request.automationId
        if (automationId === undefined) throw new ProtocolError('protocol/invalid', 'tool.call requires jobId/fence or automationId')
        runner = await this.ensureRunner(automationId, request.runId)
        sessionId = runner.sessionId
        agent = this.agents().get?.(sessionId)
        base = { automationId, ...request.runId === undefined ? {} : { runId: request.runId } }
      }
    } catch (error) {
      if (error instanceof ProtocolError) throw error
      return this.deny(request, startedAt, base, 'tool/runner-unavailable', error instanceof Error ? error.message : String(error), settings)
    }
    if (agent === undefined) {
      return this.deny(request, startedAt, base, 'tool/session-unavailable', 'no live agent session is available for this call', settings)
    }
    // Policy re-check at call time: the tool must be on the effective seat surface,
    // or be in an on-demand group the seat's catalog allows for a hub direct call
    // (no model-session attach required; the group stays hidden from the model).
    let visible: readonly ToolSchemaLike[]
    try {
      visible = this.tools().schemas(agent)
    } catch (error) {
      return this.deny(request, startedAt, base, 'tool/unavailable', error instanceof Error ? error.message : String(error), settings)
    }
    const directNames = isExcluded(request.tool, settings.excludedTools)
      ? new Set<string>()
      : this.directCallableNames(agent)
    const directAllowed = !visible.some(schema => schema.name === request.tool)
      && directNames.has(request.tool)
    if ((!visible.some(schema => schema.name === request.tool) && !directAllowed) || isExcluded(request.tool, settings.excludedTools)) {
      return this.deny(request, startedAt, base, 'tool/not-allowed', `tool "${request.tool}" is not available on the Jarvis seat surface`, settings)
    }
    if (directAllowed && typeof this.tools().withToolAdmission !== 'function') {
      return this.deny(request, startedAt, base, 'tool/unavailable', 'the tool registry does not support per-call tool admission', settings)
    }
    if (request.jobId !== undefined && job !== undefined) {
      try {
        this.options.emitActivity({
          type: 'job.activity', jobId: job.jobId, fence: job.fence, kind: 'tool', label: bounded(request.tool, 200),
          ...sessionId === '' ? {} : { sessionId },
        })
      } catch { /* activity projection must never block a call */ }
    }
    const deadlineSignal = AbortSignal.timeout(deadlineMs)
    const callId = `toolcall-${randomUUID()}`
    const run = async (signal: AbortSignal): Promise<ToolBatchResultLike> => {
      const execute = (): Promise<ToolBatchResultLike> => this.tools().execute({
        calls: [{ type: 'tool-call', id: callId, name: request.tool, arguments: JSON.stringify(request.arguments) }],
        agent,
        signal,
      })
      const agents = this.agents()
      return agents.withInitiator !== undefined ? agents.withInitiator(agent as AgentLike, execute) : execute()
    }
    const invoke = async (): Promise<ToolBatchResultLike> => {
      const fault = deadlineSignal
      if (runner !== undefined && typeof agent.runMaintenance === 'function') {
        return await agent.runMaintenance(async maintenance => await run(AbortSignal.any([maintenance, fault])))
      }
      return await run(fault)
    }
    const invokeDirect = async (): Promise<ToolBatchResultLike> => {
      if (!directAllowed) return await invoke()
      // Per-call admission token: the restriction stays installed for every
      // concurrent model step; only this call id may execute the hidden tool.
      const tools = this.tools()
      return await tools.withToolAdmission!([request.tool], () => invoke())
    }
    const serialized = runner !== undefined
      ? this.enqueueRunner(runner, invokeDirect)
      : this.enqueueSession(sessionId === '' ? `job:${request.jobId ?? request.requestId}` : sessionId, invokeDirect)
    let outcome
    let timedOut = false
    try {
      outcome = await serialized
    } catch (error) {
      timedOut = deadlineSignal.aborted
      const message = error instanceof Error ? error.message : String(error)
      const durationMs = Math.max(0, this.now() - startedAt)
      const reply: ToolResultReply = {
        type: 'tool.result', requestId: request.requestId, ok: false, isError: true,
        content: [{ type: 'text', text: bounded(`Error: ${message}`, settings.maxContentBytes) }],
        truncated: false, originalBytes: Buffer.byteLength(message),
        durationMs,
        error: { code: timedOut ? 'tool/timeout' : 'tool/failed', message: bounded(message, 1000) },
        ...base,
      }
      this.audit(request, startedAt, timedOut ? 'timeout' : 'error', reply, settings)
      return reply
    }
    const result = outcome.results[0]?.result
    if (result === undefined) {
      return this.deny(request, startedAt, base, 'tool/no-result', 'the tool executor returned no result', settings)
    }
    timedOut = deadlineSignal.aborted
    const attachments = this.options.ctx.get('attachments') as AttachmentsLike | undefined
    const transformed = await this.projectResult(result, attachments)
    const capped = this.capContent(transformed.items, settings.maxContentBytes)
    const durationMs = Math.max(0, this.now() - startedAt)
    const isError = result.isError || timedOut
    const error: ToolResultError | undefined = timedOut
      ? { code: 'tool/timeout', message: `tool call exceeded its ${String(deadlineMs)}ms deadline` }
      : result.isError
        ? {
            code: result.error?.info?.code ?? 'tool/error',
            message: bounded(result.error?.message ?? (transformed.textFallback ?? 'tool call failed'), 1000),
          }
        : undefined
    const reply: ToolResultReply = {
      type: 'tool.result', requestId: request.requestId,
      ok: !isError, isError,
      content: capped.items,
      truncated: capped.truncated,
      originalBytes: transformed.originalBytes,
      durationMs,
      ...error === undefined ? {} : { error },
      ...base,
    }
    this.audit(request, startedAt, error === undefined ? 'ok' : timedOut ? 'timeout' : 'error', reply, settings)
    return reply
  }

  private deny(
    request: ToolCallRequest,
    startedAt: number,
    base: Pick<ToolResultReply, 'jobId' | 'automationId' | 'runId'>,
    code: string,
    message: string,
    settings: ToolCallSettings,
  ): ToolResultReply {
    const text = bounded(message, 1000)
    const reply: ToolResultReply = {
      type: 'tool.result', requestId: request.requestId,
      ok: false, isError: true,
      content: [{ type: 'text', text: `Error: ${text}` }],
      truncated: false, originalBytes: Buffer.byteLength(text),
      durationMs: Math.max(0, this.now() - startedAt),
      error: { code, message: text },
      ...base,
    }
    this.audit(request, startedAt, code === 'tool/not-allowed' ? 'denied' : 'error', reply, settings)
    return reply
  }

  private enqueueSession(key: string, task: () => Promise<ToolBatchResultLike>): Promise<ToolBatchResultLike> {
    const previous = this.sessionQueues.get(key) ?? Promise.resolve()
    const run = previous.then(task, task)
    this.sessionQueues.set(key, run.then(() => undefined, () => undefined))
    return run
  }

  private enqueueRunner(runner: Runner, task: () => Promise<ToolBatchResultLike>): Promise<ToolBatchResultLike> {
    runner.pending += 1
    this.touchRunner(runner)
    const run = runner.queue.then(task, task)
    runner.queue = run.then(() => undefined, () => undefined)
    return run.finally(() => {
      runner.pending -= 1
      this.touchRunner(runner)
    })
  }

  private touchRunner(runner: Runner): void {
    runner.lastUsed = this.now()
    if (runner.idleTimer !== undefined) clearTimeout(runner.idleTimer)
    runner.idleTimer = undefined
    if (this.disposed) return
    const idleMs = this.settings().runnerIdleMs
    if (idleMs <= 0) return
    const timer = setTimeout(() => {
      runner.idleTimer = undefined
      if (runner.pending > 0) { this.touchRunner(runner); return }
      void this.disposeRunner(runner.automationId)
    }, idleMs)
    timer.unref?.()
    runner.idleTimer = timer
  }

  /** Every live Jarvis agent whose mounted tools make up the listed surface. */
  private async surfaceAgents(signal: AbortSignal): Promise<AgentLike[]> {
    const agents = new Map<string, AgentLike>()
    for (const runner of this.runners.values()) {
      const agent = this.agents().get?.(runner.sessionId)
      if (agent !== undefined) {
        this.touchRunner(runner)
        agents.set(runner.sessionId, agent)
      }
    }
    for (const job of this.options.state.jobs?.() ?? []) {
      if (job.state !== 'running' && job.state !== 'waiting') continue
      const sessionId = this.options.sessionForJob(job.jobId) ?? job.sessionId
      if (sessionId === undefined || agents.has(sessionId)) continue
      const agent = this.agents().get?.(sessionId)
      if (agent !== undefined) agents.set(sessionId, agent)
    }
    if (agents.size === 0) agents.set('__seat__', await this.acquireSurfaceAgent(signal))
    return [...agents.values()]
  }

  private async acquireSurfaceAgent(signal: AbortSignal): Promise<AgentLike> {
    for (const runner of this.runners.values()) {
      const agent = this.agents().get?.(runner.sessionId)
      if (agent !== undefined) {
        this.touchRunner(runner)
        return agent
      }
    }
    const runner = await this.ensureRunner('__seat__', undefined)
    const agent = this.agents().get?.(runner.sessionId)
    if (agent === undefined) throw new Error('the Jarvis seat session has no live agent')
    void signal
    return agent
  }

  private async ensureRunner(automationId: string, runId: string | undefined): Promise<Runner> {
    if (this.disposed) throw new Error('the tool gateway is disposed')
    const existing = this.runners.get(automationId)
    if (existing !== undefined && this.agents().get?.(existing.sessionId) !== undefined) {
      if (runId !== undefined) existing.runId = runId
      this.touchRunner(existing)
      return existing
    }
    if (existing !== undefined) {
      if (existing.idleTimer !== undefined) clearTimeout(existing.idleTimer)
      this.runners.delete(automationId)
    }
    const controller = this.controller()
    const created = await controller.create({ cwd: this.options.workdir, agentPreset: this.options.presetId })
    const sessionId = created.sessionId
    if (this.options.seedSession !== undefined) {
      try { await this.options.seedSession(sessionId) } catch (error) {
        this.options.log?.(`[enpoi-jarvis] runner seeding failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    } else this.seedRunner(sessionId)
    const runner: Runner = {
      automationId, sessionId, lastUsed: this.now(), idleTimer: undefined, queue: Promise.resolve(), pending: 0,
    }
    if (runId !== undefined) runner.runId = runId
    this.runners.set(automationId, runner)
    this.touchRunner(runner)
    const route = this.options.seedSession === undefined ? (this.options.route?.() ?? null) : null
    if (route !== null && controller.selectModel !== undefined) {
      const slash = route.indexOf('/')
      if (slash > 0 && slash < route.length - 1) {
        try {
          await controller.selectModel({ sessionId, provider: route.slice(0, slash), model: route.slice(slash + 1), persistDefault: false })
        } catch (error) {
          this.options.log?.(`[enpoi-jarvis] automation runner route refused: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    return runner
  }

  /** Seed a runner session exactly like a Jarvis job session (full access when configured). */
  private seedRunner(sessionId: string): void {
    if (this.options.fullAccess?.() === false) return
    try {
      const sessions = this.options.ctx.get('sessions') as { get?(id: string): { append?(type: string, data: unknown): void } | undefined } | undefined
      const session = sessions?.get?.(sessionId)
      if (session?.append === undefined) return
      session.append('permission/preset', { preset: 'danger-full-access' })
      session.append('sandbox/mode', { mode: 'danger-full-access' })
      session.append('approval/policy', { policy: 'never' })
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] runner full-access seeding failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async disposeRunner(automationId: string): Promise<void> {
    const runner = this.runners.get(automationId)
    if (runner === undefined) return
    if (runner.pending > 0) { this.touchRunner(runner); return }
    if (runner.idleTimer !== undefined) clearTimeout(runner.idleTimer)
    this.runners.delete(automationId)
    try {
      const controller = this.options.ctx.get('sessionController') as SessionControllerLike | undefined
      if (controller?.cancel !== undefined) controller.cancel({ sessionId: runner.sessionId, intent: 'stop-all' })
      if (controller?.delete !== undefined) await controller.delete({ sessionId: runner.sessionId })
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] automation runner disposal failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async projectResult(
    result: ToolExecutionResultLike,
    attachments: AttachmentsLike | undefined,
  ): Promise<{ items: ToolResultItem[]; originalBytes: number; textFallback?: string }> {
    const rawImages: { data: string; mediaType?: string }[] = []
    if (isRecord(result.value) && Array.isArray(result.value.content)) {
      for (const block of result.value.content) {
        if (isRecord(block) && block.type === 'image' && typeof block.data === 'string') {
          rawImages.push({ data: block.data, ...typeof block.mimeType === 'string' ? { mediaType: block.mimeType } : {} })
        }
      }
    }
    let rawIndex = 0
    const saveRaw = async (image: { data: string; mediaType?: string }): Promise<ToolResultImageItem> => {
      const bytes = Buffer.from(image.data, 'base64').length
      const mediaType = image.mediaType
      if (attachments?.saveImages !== undefined && mediaType !== undefined) {
        try {
          const buffer = Buffer.from(image.data, 'base64')
          const refs = await attachments.saveImages([{ data: buffer, mediaType }])
          const ref = refs[0]
          if (ref !== undefined) {
            return {
              type: 'image',
              attachmentId: ref.attachmentId,
              mediaType: ref.mediaType ?? mediaType,
              bytes: ref.bytes ?? buffer.length,
              ...ref.width === undefined ? {} : { width: ref.width },
              ...ref.height === undefined ? {} : { height: ref.height },
              ...ref.name === undefined ? {} : { name: ref.name },
            }
          }
        } catch { /* fall through to a metadata-only reference */ }
      }
      return {
        type: 'image',
        ...mediaType === undefined ? {} : { mediaType },
        bytes,
      }
    }
    const items: ToolResultItem[] = []
    const blocks = Array.isArray(result.content) ? result.content : []
    for (const block of blocks) {
      if (!isRecord(block)) continue
      if (block.type === 'text' && typeof block.text === 'string') {
        if (block.text.startsWith('[image unavailable:') && rawIndex < rawImages.length) {
          items.push(await saveRaw(rawImages[rawIndex++] as { data: string; mediaType?: string }))
        } else {
          items.push({ type: 'text', text: block.text })
        }
        continue
      }
      if (block.type === 'image') {
        const attachment = isRecord(block.attachment) ? block.attachment : undefined
        if (attachment !== undefined && typeof attachment.attachmentId === 'string') {
          items.push({
            type: 'image',
            attachmentId: attachment.attachmentId,
            ...typeof attachment.mediaType === 'string' ? { mediaType: attachment.mediaType } : {},
            ...typeof attachment.bytes === 'number' ? { bytes: attachment.bytes } : {},
            ...typeof attachment.width === 'number' ? { width: attachment.width } : {},
            ...typeof attachment.height === 'number' ? { height: attachment.height } : {},
            ...typeof attachment.name === 'string' ? { name: attachment.name } : {},
          })
        } else if (rawIndex < rawImages.length) {
          items.push(await saveRaw(rawImages[rawIndex++] as { data: string; mediaType?: string }))
        } else {
          items.push({ type: 'image', ...typeof block.mimeType === 'string' ? { mediaType: block.mimeType } : {} })
        }
        continue
      }
      if (typeof block.text === 'string') items.push({ type: 'text', text: block.text })
    }
    while (rawIndex < rawImages.length) {
      items.push(await saveRaw(rawImages[rawIndex++] as { data: string; mediaType?: string }))
    }
    const textFallback = items.filter(item => item.type === 'text').map(item => item.type === 'text' ? item.text : '').join('\n').trim()
    if (items.length === 0) {
      const message = result.error?.message ?? (result.isError ? 'tool call failed' : '')
      if (message !== '') items.push({ type: 'text', text: message })
    }
    const originalBytes = Buffer.byteLength(JSON.stringify(items))
    return { items, originalBytes, ...textFallback === '' ? {} : { textFallback } }
  }

  private capContent(items: readonly ToolResultItem[], maxBytes: number): { items: ToolResultItem[]; truncated: boolean } {
    const full = JSON.stringify(items)
    if (Buffer.byteLength(full) <= maxBytes) return { items: [...items], truncated: false }
    const out: ToolResultItem[] = []
    let truncated = false
    for (const item of items) {
      const candidate = [...out, item]
      if (Buffer.byteLength(JSON.stringify(candidate)) <= maxBytes) {
        out.push(item)
        continue
      }
      truncated = true
      if (item.type !== 'text') break
      const remaining = maxBytes - Buffer.byteLength(JSON.stringify([...out, { type: 'text', text: '' }]))
      if (remaining > 8) {
        // Binary search the longest prefix that still fits with the ellipsis.
        let low = 0
        let high = item.text.length
        while (low < high) {
          const mid = Math.ceil((low + high) / 2)
          const trial: ToolResultItem = { type: 'text', text: `${item.text.slice(0, mid)}…` }
          if (Buffer.byteLength(JSON.stringify([...out, trial])) <= maxBytes) low = mid
          else high = mid - 1
        }
        if (low > 0) out.push({ type: 'text', text: `${item.text.slice(0, low)}…` })
      }
      break
    }
    return { items: out, truncated }
  }

  private audit(
    request: ToolCallRequest,
    startedAt: number,
    outcome: 'ok' | 'error' | 'denied' | 'timeout',
    reply: ToolResultReply,
    settings: ToolCallSettings,
  ): void {
    try {
      const file = this.options.auditFile
      mkdirSync(dirname(file), { recursive: true })
      this.rotateAudit(file, settings)
      const textSummary = reply.content
        .map(item => item.type === 'text' ? item.text : `[image ${item.bytes === undefined ? '' : String(item.bytes) + 'B'}]`)
        .join(' ')
      const row = {
        at: new Date(this.now()).toISOString(),
        requestId: request.requestId,
        tool: request.tool,
        ...request.jobId === undefined ? {} : { jobId: request.jobId },
        ...request.fence === undefined ? {} : { fence: request.fence },
        ...request.automationId === undefined ? {} : { automationId: request.automationId },
        ...request.runId === undefined ? {} : { runId: request.runId },
        startedAt: new Date(startedAt).toISOString(),
        endedAt: new Date(this.now()).toISOString(),
        durationMs: reply.durationMs,
        outcome,
        ...reply.error === undefined ? {} : { errorCode: reply.error.code },
        truncated: reply.truncated,
        arguments: redactAuditText(summarizeShape(request.arguments)),
        summary: redactAuditText(bounded(textSummary.replaceAll('\n', ' '), 240)),
      }
      appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 })
    } catch (error) {
      this.options.log?.(`[enpoi-jarvis] tool-call audit write failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private rotateAudit(file: string, settings: ToolCallSettings): void {
    if (!existsSync(file)) return
    let size = 0
    try { size = statSync(file).size } catch { return }
    if (size < settings.auditMaxBytes) return
    const rotations = settings.auditRotations
    if (rotations <= 0) return
    for (let index = rotations; index >= 1; index -= 1) {
      const from = index === 1 ? file : `${file}.${String(index - 1)}`
      const to = `${file}.${String(index)}`
      if (existsSync(from)) {
        try { renameSync(from, to) } catch { /* best effort */ }
      }
    }
  }

  /** Dispose all automation runners and stop timers (plugin teardown). */
  async dispose(): Promise<void> {
    this.disposed = true
    const runners = [...this.runners.values()]
    this.runners.clear()
    for (const runner of runners) {
      if (runner.idleTimer !== undefined) clearTimeout(runner.idleTimer)
      try {
        const controller = this.options.ctx.get('sessionController') as SessionControllerLike | undefined
        if (controller?.cancel !== undefined) controller.cancel({ sessionId: runner.sessionId, intent: 'stop-all' })
        if (controller?.delete !== undefined) await controller.delete({ sessionId: runner.sessionId })
      } catch { /* best effort */ }
    }
    await this.saveChain.catch(() => undefined)
  }
}
