/**
 * Generic hard session budgets (`ctx.sessionBudgets`).
 *
 * A budget attaches to one Session and, by default, its subagent tree. It
 * counts provider tokens (input, output, cache read, cache write), committed
 * tool calls, and wall time, and enforces the limits deny-only: a reached
 * limit cancels the running work and records a structured `budget` terminal.
 * It never raises a limit or allows a call.
 *
 * @module @deepseek-ai/dsh-session-budget
 */

import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { normalizeTokenUsage, type TokenUsage } from '@deepseek-ai/dsh-llm/types'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionBudgets: SessionBudgetService
  }

  interface Events {
    /**
     * A budget reached one of its limits. The report carries the limit that
     * tripped and the exact usage observed; the running work has been asked to
     * cancel before the event is emitted.
     * @param report - the detached budget report at the trip.
     * @mode parallel
     */
    'session-budget/reached'(report: SessionBudgetReport): void | Promise<void>
  }
}

/** Per-budget limits. An omitted field is unbounded. */
export interface SessionBudgetLimits {
  /** Cumulative provider tokens, counting cache reads and writes. */
  tokens?: number
  /** Committed tool-call events across the attached tree. */
  toolCalls?: number
  /** Milliseconds since the budget was attached. */
  wallMs?: number
}

/** Attachment options. */
export interface SessionBudgetOptions {
  /** Count descendant sessions too (default `true`). */
  tree?: boolean
  /** Hook cancel reason and report reason (default `'budget'`). */
  terminalReason?: string
}

/** Usage observed for one budget. */
export interface SessionBudgetUsage {
  tokens: number
  toolCalls: number
  wallMs: number
}

/** One member session's contribution. */
export interface SessionBudgetEntry {
  id: string
  tokens: number
  toolCalls: number
}

/** Detached budget report returned by `read()`/`report()`. */
export interface SessionBudgetReport {
  /** `'budget'` once a limit tripped; null while under every limit. */
  terminal: 'budget' | null
  reason: string
  /** The limit that tripped, when `terminal` is set. */
  limit?: keyof SessionBudgetLimits
  limits: SessionBudgetLimits
  usage: SessionBudgetUsage
  sessions: readonly SessionBudgetEntry[]
}

/** Caller-owned budget handle. */
export interface SessionBudgetHandle {
  /** The attached root session id. */
  readonly sessionId: string
  /**
   * Merge new limits into this budget. Omitted fields keep their current value.
   * @param limits - partial limits to merge.
   * @returns the current report.
   */
  update(limits: SessionBudgetLimits): SessionBudgetReport
  /**
   * Read the current report without changing enforcement.
   * @returns the detached report.
   */
  read(): SessionBudgetReport
  /** Alias of {@link SessionBudgetHandle.read}. */
  report(): SessionBudgetReport
  /** Remove the budget and its listeners. Idempotent. */
  dispose(): void
}

/** Plugin configuration. */
export interface Config {
  /** How often the wall-clock lane checks attached budgets. */
  wallCheckIntervalMs?: number
}

/** One attached budget. */
interface BudgetRecord {
  readonly id: string
  readonly rootId: string
  readonly startedAt: number
  readonly tree: boolean
  readonly terminalReason: string
  limits: SessionBudgetLimits
  terminal: 'budget' | null
  limit?: keyof SessionBudgetLimits
  readonly members: Set<string>
  readonly tokens: Map<string, number>
  readonly toolCalls: Map<string, number>
  readonly fallbackTokens: Map<string, number>
  readonly inflight: Set<string>
}

/** Structural session store read for tree discovery. */
interface SessionStoreSeam {
  list(): readonly Session[]
  get(id: string): Session | undefined
}

/** Structural agent registry used for cancellation. */
interface AgentRegistrySeam {
  get?(id: string): Agent | undefined
}

/** Structural observation returned by the optional session-query service. */
interface Observation {
  readonly projections?: { readonly values?: Record<string, unknown> }
  [Symbol.dispose]?: () => void
}

/** Structural session-query read. */
interface SessionQuerySeam {
  observeSession(id: string, options: { projectionMode: 'all' }): Promise<Observation>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function positive(value: number | undefined, name: string): void {
  if (value === undefined) return
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`session budget ${name} must be a positive integer`)
}

function sumUsage(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined
  // The projection's wire view is the flat four-bucket object; accept the
  // legacy `{ totals }` state wrapper too so either observation shape works.
  const totals = isRecord(value.totals) ? value.totals : value
  const parts = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
  let total = 0
  let seen = 0
  for (const part of parts) {
    const count = totals[part]
    if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) continue
    total += count
    seen += 1
  }
  return seen === 0 ? undefined : total
}

/** Read one baked settlement or failed attempt's provider usage, if any. */
function eventUsage(event: SessionEvent): number {
  let usage: TokenUsage | undefined
  if (event.type === 'assistant/message') usage = event.data.usage
  else if (event.type === 'assistant/attempt') {
    const stream = event.data.stream
    if (Array.isArray(stream)) {
      for (let index = stream.length - 1; index >= 0; index -= 1) {
        const chunk = (stream[index] as { chunk?: { type?: string; usage?: typeof usage } } | undefined)?.chunk
        if (chunk?.type === 'usage' && chunk.usage !== undefined) { usage = chunk.usage; break }
      }
    }
  }
  if (usage === undefined) return 0
  const normalized = normalizeTokenUsage(usage)
  return normalized.inputTokens + normalized.outputTokens
    + (normalized.cacheReadTokens ?? 0) + (normalized.cacheWriteTokens ?? 0)
}

/**
 * Hard session/tree budget service.
 */
export class SessionBudgetService extends Service {
  static Config: z<Config> = z.object({
    wallCheckIntervalMs: z.natural().default(250),
  })

  private readonly records = new Map<string, BudgetRecord>()
  /** Durable-time-excluded quota park intervals per session (wall clock pauses while parked). */
  private readonly parkIntervals = new Map<string, { start: number; end?: number }[]>()
  private readonly membership = new Map<string, Set<string>>()
  private readonly recordsByRoot = new Map<string, Set<string>>()

  constructor(ctx: Context, public config: Config) {
    super(ctx, 'sessionBudgets')
  }

  protected async [Service.init](): Promise<void> {
    this.ctx.on('session/event', (session, event) => { this.onEvent(session, event) })
    this.ctx.on('session/created', (session) => { this.onCreated(session) })
    const timer = setInterval(() => { this.tick() }, this.config.wallCheckIntervalMs ?? 250)
    timer.unref?.()
    this.ctx.effect(() => () => clearInterval(timer), 'sessionBudgets: wall clock')
  }

  /**
   * Attach a budget to a session and (by default) its subagent tree.
   * The caller owns the handle: dispose it, or wrap this call in `ctx.effect`.
   * @param session - the root session to bound.
   * @param limits - token, tool-call, and wall-time limits; omitted fields are unbounded.
   * @param options - tree inclusion and terminal reason.
   * @returns the caller-owned handle.
   */
  attach(session: Session, limits: SessionBudgetLimits = {}, options: SessionBudgetOptions = {}): SessionBudgetHandle {
    positive(limits.tokens, 'tokens')
    positive(limits.toolCalls, 'toolCalls')
    positive(limits.wallMs, 'wallMs')
    const id = `${String(session.id)}:${randomUUID()}`
    const rootId = String(session.id)
    const tree = options.tree ?? true
    const record: BudgetRecord = {
      id,
      rootId,
      startedAt: Date.now(),
      tree,
      terminalReason: options.terminalReason ?? 'budget',
      limits: { ...limits },
      terminal: null,
      members: new Set([rootId]),
      tokens: new Map(),
      toolCalls: new Map(),
      fallbackTokens: new Map(),
      inflight: new Set(),
    }
    if (tree) for (const descendant of this.descendantsOf(session)) record.members.add(descendant)
    const handle: SessionBudgetHandle = {
      sessionId: rootId,
      update: (next) => {
        positive(next.tokens, 'tokens')
        positive(next.toolCalls, 'toolCalls')
        positive(next.wallMs, 'wallMs')
        if (next.tokens !== undefined) record.limits.tokens = next.tokens
        if (next.toolCalls !== undefined) record.limits.toolCalls = next.toolCalls
        if (next.wallMs !== undefined) record.limits.wallMs = next.wallMs
        this.check(record)
        return this.reportOf(record)
      },
      read: () => this.reportOf(record),
      report: () => this.reportOf(record),
      dispose: () => { this.detach(record) },
    }
    this.records.set(id, record)
    this.indexMembership(record)
    const roots = this.recordsByRoot.get(rootId) ?? new Set<string>()
    roots.add(id)
    this.recordsByRoot.set(rootId, roots)
    // A budget may be attached to a session that already exceeds a count.
    this.check(record)
    return handle
  }

  private detach(record: BudgetRecord): void {
    if (!this.records.delete(record.id)) return
    for (const member of record.members) {
      const ids = this.membership.get(member)
      ids?.delete(record.id)
      if (ids?.size === 0) this.membership.delete(member)
    }
    const roots = this.recordsByRoot.get(record.rootId)
    roots?.delete(record.id)
    if (roots?.size === 0) this.recordsByRoot.delete(record.rootId)
  }

  private indexMembership(record: BudgetRecord): void {
    for (const member of record.members) {
      const ids = this.membership.get(member) ?? new Set<string>()
      ids.add(record.id)
      this.membership.set(member, ids)
    }
  }

  /** Every descendant session id reachable from the root by `parentSession`. */
  private descendantsOf(session: Session): readonly string[] {
    const store = this.ctx.get('sessions') as SessionStoreSeam | undefined
    if (store === undefined) return []
    const rootId = String(session.id)
    const out: string[] = []
    for (const candidate of store.list()) {
      if (String(candidate.id) === rootId) continue
      if (this.belongsTo(candidate, rootId, store)) out.push(String(candidate.id))
    }
    return out
  }

  private belongsTo(session: Session, rootId: string, store: SessionStoreSeam): boolean {
    const seen = new Set<string>()
    let parent = (session.header as { readonly parentSession?: unknown }).parentSession
    while (typeof parent === 'string' && parent !== '') {
      if (parent === rootId) return true
      if (seen.has(parent)) return false
      seen.add(parent)
      parent = (store.get(parent)?.header as { readonly parentSession?: unknown } | undefined)?.parentSession
    }
    return false
  }

  private onCreated(session: Session): void {
    const id = String(session.id)
    const store = this.ctx.get('sessions') as SessionStoreSeam | undefined
    if (store === undefined) return
    const parent = (session.header as { readonly parentSession?: unknown }).parentSession
    if (typeof parent !== 'string' || parent === '') return
    // The parent may be the attached root or a deeper descendant already
    // counted by a tree budget; both indexes must be consulted.
    const budgetIds = new Set([...(this.recordsByRoot.get(parent) ?? []), ...(this.membership.get(parent) ?? [])])
    for (const budgetId of budgetIds) {
      const record = this.records.get(budgetId)
      if (record === undefined || !record.tree) continue
      if (!this.belongsTo(session, record.rootId, store)) continue
      record.members.add(id)
      this.indexMembership(record)
    }
  }

  private onEvent(session: Session, event: SessionEvent): void {
    const id = String(session.id)
    const budgetIds = this.membership.get(id)
    if (budgetIds === undefined || budgetIds.size === 0) return
    const eventType = event.type as string
    if (eventType === 'quota/parked') {
      const list = this.parkIntervals.get(id) ?? []
      if (list.at(-1)?.end === undefined) list.push({ start: Date.now() })
      this.parkIntervals.set(id, list)
    } else if (eventType === 'quota/resumed' || event.type === 'turn/end') {
      const list = this.parkIntervals.get(id)
      const open = list?.at(-1)
      if (open !== undefined && open.end === undefined) open.end = Date.now()
    }
    for (const budgetId of budgetIds) {
      const record = this.records.get(budgetId)
      if (record === undefined) continue
      if (event.type === 'tool/call' && record.members.has(String(session.id))) {
        record.toolCalls.set(String(session.id), (record.toolCalls.get(String(session.id)) ?? 0) + 1)
        this.check(record)
        continue
      }
      if (event.type === 'assistant/message' || event.type === 'turn/end') {
        if (this.ctx.get('sessionQuery') === undefined) {
          const used = eventUsage(event)
          if (used > 0) {
            record.fallbackTokens.set(String(session.id), (record.fallbackTokens.get(String(session.id)) ?? 0) + used)
          }
        } else {
          void this.refreshTokens(record, String(session.id))
        }
        this.check(record)
      }
    }
  }

  private async refreshTokens(record: BudgetRecord, sessionId: string): Promise<void> {
    if (record.inflight.has(sessionId)) return
    const query = this.ctx.get('sessionQuery') as SessionQuerySeam | undefined
    if (query === undefined) return
    record.inflight.add(sessionId)
    const observation = await query.observeSession(sessionId, { projectionMode: 'all' }).catch(() => undefined)
    try {
      if (observation !== undefined) {
        const total = sumUsage(observation.projections?.values?.['tokenUsage'])
        if (total !== undefined) record.tokens.set(sessionId, total)
      }
    } finally {
      observation?.[Symbol.dispose]?.()
      record.inflight.delete(sessionId)
    }
    this.check(record)
  }

  private usageOf(record: BudgetRecord): SessionBudgetUsage {
    let tokens = 0
    let toolCalls = 0
    for (const member of record.members) {
      tokens += record.tokens.get(member) ?? record.fallbackTokens.get(member) ?? 0
      toolCalls += record.toolCalls.get(member) ?? 0
    }
    return { tokens, toolCalls, wallMs: Math.max(0, Date.now() - record.startedAt - this.pausedMs(record)) }
  }

  /** Union of quota-park intervals of every member, clipped to this budget's lifetime. */
  private pausedMs(record: BudgetRecord): number {
    const now = Date.now()
    const spans: { start: number; end: number }[] = []
    for (const member of record.members) {
      for (const interval of this.parkIntervals.get(member) ?? []) {
        const start = Math.max(record.startedAt, interval.start)
        const end = Math.min(now, interval.end ?? now)
        if (end > start) spans.push({ start, end })
      }
    }
    const first = spans[0]
    if (first === undefined) return 0
    spans.sort((left, right) => left.start - right.start)
    let total = 0
    let currentStart = first.start
    let currentEnd = first.end
    for (const span of spans.slice(1)) {
      if (span.start <= currentEnd) {
        if (span.end > currentEnd) currentEnd = span.end
      } else {
        total += currentEnd - currentStart
        currentStart = span.start
        currentEnd = span.end
      }
    }
    total += currentEnd - currentStart
    return total
  }

  private reportOf(record: BudgetRecord): SessionBudgetReport {
    const usage = this.usageOf(record)
    const sessions: SessionBudgetEntry[] = [...record.members].map(id => ({
      id,
      tokens: record.tokens.get(id) ?? record.fallbackTokens.get(id) ?? 0,
      toolCalls: record.toolCalls.get(id) ?? 0,
    }))
    return {
      terminal: record.terminal,
      reason: record.terminalReason,
      ...record.limit === undefined ? {} : { limit: record.limit },
      limits: { ...record.limits },
      usage,
      sessions,
    }
  }

  private check(record: BudgetRecord): void {
    if (record.terminal !== null) return
    const usage = this.usageOf(record)
    let limit: keyof SessionBudgetLimits | undefined
    if (record.limits.tokens !== undefined && usage.tokens >= record.limits.tokens) limit = 'tokens'
    else if (record.limits.toolCalls !== undefined && usage.toolCalls >= record.limits.toolCalls) limit = 'toolCalls'
    else if (record.limits.wallMs !== undefined && usage.wallMs >= record.limits.wallMs) limit = 'wallMs'
    if (limit === undefined) return
    record.terminal = 'budget'
    record.limit = limit
    this.cancelMembers(record)
    this.ctx.logger.warn(
      `session budget ${record.rootId} reached ${limit} limit `
      + `(${JSON.stringify(usage)} against ${JSON.stringify(record.limits)})`,
    )
    const report = this.reportOf(record)
    void Promise.resolve(this.ctx.emit('session-budget/reached', report)).catch((error: unknown) => {
      this.ctx.logger.warn(`session-budget/reached listener failed: ${String(error)}`)
    })
  }

  private cancelMembers(record: BudgetRecord): void {
    const agents = this.ctx.get('agents') as AgentRegistrySeam | undefined
    for (const id of record.members) {
      const agent = agents?.get?.(id)
      if (agent?.status !== 'running') continue
      try {
        agent.cancel({ kind: 'hook', reason: record.terminalReason }, { keepInbox: true })
      } catch {
        // The agent detached between the status read and the stop; work is over.
      }
    }
  }

  private tick(): void {
    for (const record of this.records.values()) this.check(record)
  }
}

export default SessionBudgetService
