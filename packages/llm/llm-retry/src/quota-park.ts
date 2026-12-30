/**
 * Deterministic quota-reset parking for model requests.
 *
 * A provider failure that carries a known reset time (a `Retry-After` header,
 * a rate-limit reset header, a provider body field, or a reset phrase in the
 * flattened message) does not fail the turn. The failing step parks in place:
 * a durable `quota/parked` record stores the route and reset instant, the step
 * waits for that instant (plus a small jitter), and the same open turn/step is
 * reissued. The waiter survives process restart through a boot re-arm over the
 * persisted logs, and cancellation ends it through the ordinary abort path.
 *
 * @module @deepseek-ai/dsh-llm-retry/quota-park
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import Schema from '@deepseek-ai/schemastery'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import {
  createUserMessage,
  isPlanPeriodQuotaExceededError,
  isUnrecoverableRouteFailure,
  RATE_LIMIT_REFUSED_CODE,
  type LlmFailure,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'

/** Cordis plugin name. */
export const name = 'quota-park'

/** Required host services. */
export const inject = ['agents']

/** Shortest first in-line wait of a step; it doubles with every further wait. */
const INLINE_WAIT_FLOOR_MS = 1_000

/** Where the growing in-line wait stops growing. */
const INLINE_WAIT_FLOOR_MAX_MS = 30_000

/** Runtime schema for the `quota` settings namespace. */
export interface Config {
  /** Largest reset delay that parks; a farther reset stays a normal error (default 12 h). */
  parkMaxHours: Volatile<number>
  /** Shortest reset delay that becomes a durable park; shorter waits run in-line silently (default 60 s). */
  parkMinSeconds: Volatile<number>
  /** Delay a parked child must wait before its parent is notified; shorter parks notify nobody (default 60 s). */
  parentNoticeDelaySeconds: Volatile<number>
  /** Longest one step keeps waiting in-line across repeated short resets before its error surfaces (default 10 min). */
  inlineWaitMaxMinutes: Volatile<number>
}

/** Mark a schema subtree live-editable; older vendored schemastery predates `.volatile()`. */
function live<T extends object>(schema: T): T {
  return (schema as T & { volatile?: () => T }).volatile?.() ?? schema
}

/** Schema for the `quota` settings namespace. */
export const Config: Schema<Config> = Schema.object({
  parkMaxHours: live(Schema.number().min(0.001).max(168).default(12)
    .description('Largest deterministic reset delay that parks a request; farther resets stay normal errors.')),
  parkMinSeconds: live(Schema.number().min(0).max(86_400).default(60)
    .description('Shortest deterministic reset delay that becomes a durable quota park; shorter waits are handled in-line silently.')),
  parentNoticeDelaySeconds: live(Schema.number().min(0).max(86_400).default(60)
    .description('How long a child park must last before its parent receives the waiting notice; shorter parks send no notice.')),
  inlineWaitMaxMinutes: live(Schema.number().min(0).max(1_440).default(10)
    .description('Longest one step keeps waiting in-line across repeated short resets before its error is shown.')),
}) as unknown as Schema<Config>

/** Durable record appended when a request parks on a known reset. */
export interface QuotaParkedEventData {
  /** Provider route that reported the reset. */
  readonly provider: string
  /** Provider model that reported the reset. */
  readonly model: string
  /** Epoch milliseconds at which the provider window resets. */
  readonly resetAt: number
  /** Header or body field that supplied the reset time. */
  readonly source: string
  /** Provider quota window length in minutes, when the failure body reports it. */
  readonly windowMinutes?: number
  /** Open turn the parked request belongs to. */
  readonly turn: number
  /** Open step the parked request belongs to. */
  readonly step: number
}

/** Durable record appended when a park ends (timer, cancellation, or switch). */
export interface QuotaResumedEventData {
  /** Provider route of the parked request. */
  readonly provider: string
  /** Model of the parked request. */
  readonly model: string
  /** Reset instant the park targeted. */
  readonly resetAt: number
  /** Whether the reset timer fired or the wait was cancelled. */
  readonly outcome: 'reset' | 'cancelled'
  /** Epoch milliseconds at which the park ended. */
  readonly resumedAt: number
  /** Open turn the parked request belonged to. */
  readonly turn: number
  /** Open step the parked request belonged to. */
  readonly step: number
}

/** One active or recorded park observation. */
export interface QuotaParkRecord {
  readonly sessionId: SessionId
  readonly provider: string
  readonly model: string
  readonly resetAt: number
  readonly source: string
  /** Provider quota window length in minutes, when the failure body reports it. */
  readonly windowMinutes?: number
  readonly turn: number
  readonly step: number
}

/** Signal published on Cordis when a park starts or ends. */
export interface QuotaParkSignal extends QuotaParkRecord {
  readonly outcome?: 'reset' | 'cancelled'
  readonly resumedAt?: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Durable record of a request parked until a known provider quota reset. */
    'quota/parked': QuotaParkedEventData
    /** Durable record that a parked quota wait ended (reset timer or cancellation). */
    'quota/resumed': QuotaResumedEventData
  }
}


/** One journaled chat that parked and may still be dangling after a restart. */
interface QuotaParkJournalEntry {
  readonly sessionId: SessionId
  readonly resetAt: number
}

/** The one on-disk journal document form; `version` gates future migrations. */
interface QuotaParkJournalDocument {
  version: 1
  entries: QuotaParkJournalEntry[]
}

/**
 * Resolve the quota-park journal location (`$DSH_HOME/cache/quota-parks.json`
 * or `~/.dsh/cache/quota-parks.json`) lazily so post-import `DSH_HOME`
 * overrides are honored.
 * @returns the resolved journal path.
 */
function quotaParkJournalPath(): string {
  return dshHomePath('cache', 'quota-parks.json')
}

/** Structural guard for journal entries read from disk. */
function isQuotaParkJournalEntry(value: unknown): value is QuotaParkJournalEntry {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return typeof entry['sessionId'] === 'string' && entry['sessionId'] !== ''
    && typeof entry['resetAt'] === 'number' && Number.isFinite(entry['resetAt'])
}

/**
 * Read the journal, treating an absent or corrupt file as "no usable journal"
 * so the bounded upgrade pass can rebuild it.
 */
function readQuotaParkJournal(path: string): { exists: boolean; entries: QuotaParkJournalEntry[] } {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (_absentOrUnreadableJournal) {
    // Absent on first boot; an unreadable file is rebuilt by the upgrade pass.
    return { exists: false, entries: [] }
  }
  try {
    const parsed = JSON.parse(raw) as Partial<QuotaParkJournalDocument>
    return { exists: true, entries: Array.isArray(parsed.entries) ? parsed.entries.filter(isQuotaParkJournalEntry) : [] }
  } catch (_corruptJournal) {
    // A truncated or hand-edited file must not stop boot; rebuild it once.
    return { exists: false, entries: [] }
  }
}

/** Rewrite the journal atomically (temp + rename); a failing write is best-effort. */
function writeQuotaParkJournal(path: string, entries: readonly QuotaParkJournalEntry[]): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const temporary = `${path}.tmp`
    writeFileSync(temporary, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`)
    renameSync(temporary, path)
    return true
  } catch (_journalWriteFailure) {
    // The running process keeps its in-memory state; only cross-restart
    // recovery is lost, which must never fail a request or boot.
    return false
  }
}

/** Service published as `ctx.quotaPark`. */
export interface QuotaParkService {
  /**
   * Whether the session currently has an active park wait.
   * @param sessionId - durable session identity.
   * @returns true while the session is parked.
   */
  isParked(sessionId: SessionId): boolean
  /**
   * Detached list of active park waits.
   * @returns copies of every active park record.
   */
  parked(): readonly QuotaParkRecord[]
  /**
   * Cancel one session's park wait (aborting its turn).
   * @param sessionId - durable session identity.
   * @returns false when the session has no active park wait.
   */
  cancel(sessionId: SessionId): boolean
  /**
   * Re-arm dangling durable parks found in persisted logs (boot recovery).
   * @returns once the persisted-log scan scheduled every dangling park.
   */
  rearm(): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Deterministic quota-reset parking service. */
    quotaPark: QuotaParkService
  }
  interface Events {
    /**
     * A request entered a durable quota-reset wait.
     * @mode emit
     * @param payload - session, route, reset instant, and park coordinates.
     */
    'quota/parked'(payload: QuotaParkSignal): void
    /**
     * A quota-reset wait ended by timer or cancellation.
     * @mode emit
     * @param payload - session, route, reset instant, outcome, and park coordinates.
     */
    'quota/resumed'(payload: QuotaParkSignal): void
  }
}

/** Deterministic test seams (clock and jitter). */
export interface QuotaParkInternals {
  readonly now?: () => number
  /** Jitter sample in [0, 1); 0 disables the added delay. */
  readonly random?: () => number
  readonly log?: (line: string) => void
  /** Delay before the initial boot re-arm scan (default 0 = next macrotask). */
  readonly bootScanDelayMs?: number
}

interface ActivePark {
  readonly record: QuotaParkRecord
  readonly agent: Agent
  readonly promise: Promise<QuotaParkOutcome>
  readonly resolve: (outcome: QuotaParkOutcome) => void
  timer?: ReturnType<typeof setTimeout>
  /** Debounce timer for the parent waiting notice. */
  noticeTimer?: ReturnType<typeof setTimeout> | undefined
  /** True once the parent received the waiting notice for this park. */
  parentNotified?: boolean
  signalListener?: () => void
  signal?: AbortSignal
  done: boolean
}

type QuotaParkOutcome = { readonly kind: 'reset' } | { readonly kind: 'cancelled' } | { readonly kind: 'aborted' }

/** Read one live volatile config value. */
function field<T>(value: T | Volatile<T>): T {
  return typeof (value as Volatile<T> | undefined)?.get === 'function'
    ? (value as Volatile<T>).get() as unknown as T
    : value as T
}

/** Format one epoch as local HH:MM. */
export function clockHHMM(epoch: number): string {
  const date = new Date(epoch)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/**
 * Format one epoch as local `HH:MM ZONE` with the host's zone abbreviation.
 * @param epoch - epoch milliseconds.
 * @returns local clock with zone abbreviation (e.g. `23:31 CET`), or plain HH:MM when no zone name is available.
 */
export function formatClockWithZone(epoch: number): string {
  const clock = clockHHMM(epoch)
  try {
    const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' })
      .formatToParts(new Date(epoch))
      .find(part => part.type === 'timeZoneName')?.value
    return zone === undefined || zone.trim() === '' ? clock : `${clock} ${zone.trim()}`
  } catch (_zoneFormatFailure) {
    return clock
  }
}

/**
 * Format a delay from now as a short relative phrase (`in 2 h 13 min`).
 * @param delayMs - milliseconds until the target instant (negative clamps to zero).
 * @returns relative phrase.
 */
export function formatRelativeDelay(delayMs: number): string {
  const totalSeconds = Math.max(0, Math.round(delayMs / 1000))
  if (totalSeconds < 60) return `in ${totalSeconds} s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours > 0) return minutes > 0 ? `in ${hours} h ${minutes} min` : `in ${hours} h`
  return `in ${minutes} min`
}

/** Failure codes whose deterministic reset represents quota/rate/capacity exhaustion. */
function isParkableCode(code: string): boolean {
  return code !== 'POLICY_REFUSAL' && code !== 'ABORTED' && code !== 'CONTEXT_WINDOW_EXCEEDED'
    && code !== RATE_LIMIT_REFUSED_CODE
}

/**
 * Whether a structured credential-pool summary describes a genuine quota or
 * rate-limit reset. Key cooldowns computed after connection errors, 5xx,
 * timeouts, idle, auth, or unknown failures are transient hygiene, not quota
 * windows: they must never park or notify.
 */
function poolAllowsPark(failure: LlmFailure): boolean {
  const pool = failure.pool
  if (pool === undefined) return true
  return pool.category === 'quota' || pool.category === 'rate_limit'
}

/** Absolute reset lookups learned from `llm/route-failure` events, keyed `provider/model`. */
type ResetLookup = (provider: string, model: string) => number | undefined

/** Read the provider quota window length reported inside a JSON failure body. */
export function failureWindowMinutes(failure: LlmFailure): number | undefined {
  const message = failure.message
  if (typeof message !== 'string' || message.length === 0) return undefined
  const start = message.indexOf('{')
  const end = message.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(message.slice(start, end + 1))
  } catch (_nonJsonMessage) {
    return undefined
  }
  const outer = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
  if (outer === undefined) return undefined
  const inner = typeof outer['error'] === 'object' && outer['error'] !== null
    ? outer['error'] as Record<string, unknown>
    : undefined
  for (const record of [inner, outer]) {
    if (record === undefined) continue
    for (const key of ['limit_window_minutes', 'window_minutes'] as const) {
      const raw = record[key]
      const minutes = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN
      if (Number.isFinite(minutes) && minutes > 0) return minutes
    }
  }
  return undefined
}

/** Whether one failure itself carries a positive reset hint. */
function failureHint(
  failure: LlmFailure,
  now: number,
  lookup?: ResetLookup,
  routeProvider: string = failure.provider ?? '',
  routeModel: string = failure.model ?? '',
): { delayMs: number; source: string } | undefined {
  // A terminal rate-limit refusal is not a quota window to park against.
  if (failure.code === RATE_LIMIT_REFUSED_CODE) return undefined
  const delayMs = failure.providerRetryAfterMs
  if (delayMs !== undefined && Number.isFinite(delayMs) && delayMs > 0) {
    return { delayMs, source: failure.providerRetryAfterSource ?? 'provider-reset' }
  }
  // A billing-period plan allowance has no stated reset instant; a long local
  // cooldown on the route/pool is not a park target to auto-retry against.
  if (isPlanPeriodQuotaExceededError(failure.message)) return undefined
  // Structured credential-pool failure: its summary carries the soonest reset
  // epoch across identities. Only quota/rate-limit windows describe a reset
  // worth parking on; auth/subscription cooldowns are dead-key hygiene.
  const pool = failure.pool
  if (pool !== undefined && pool.resetAt !== undefined
    && (pool.category === 'quota' || pool.category === 'rate_limit')
    && Number.isFinite(pool.resetAt) && pool.resetAt > now
    // A single-model RATE_LIMIT with no provider hint may carry only the
    // pool's local cooldown, not a provider reset window; only a structured
    // pool exhaustion or a provider hint makes that instant a park target.
    && (failure.code === 'PROVIDER_POOL_EXHAUSTED' || failure.providerRetryAfterMs !== undefined)) {
    return { delayMs: pool.resetAt - now, source: `pool:${pool.category}` }
  }
  // Classified ledger seam: the runtime already reported the absolute reset
  // on `llm/route-failure`; use the most recent matching route window.
  const learned = lookup?.(routeProvider, routeModel)
  if (learned !== undefined && Number.isFinite(learned) && learned > now) {
    return { delayMs: learned - now, source: 'route-failure-reset' }
  }
  return undefined
}

/** One member's failed attempt and when it was recorded. */
interface StepAttemptFailure {
  readonly time: number
  readonly data: Record<string, unknown>
}

/**
 * The newest failed attempt of each member since the step opened. One step can
 * run many rounds over a group, so an older answer of a member is superseded.
 */
function stepAttemptFailures(session: Session, step: number): readonly StepAttemptFailure[] {
  const events = session.snapshotEvents()
  let stepStart = -1
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'step/start' && event.data.step === step && event.data.turn !== undefined) {
      stepStart = event.seq
      break
    }
  }
  if (stepStart < 0) return []
  const records = new Map<string, StepAttemptFailure>()
  for (const event of events) {
    if (event.seq < stepStart) continue
    if (event.type !== 'llm/attempt-failed') continue
    const data = event.data as unknown as Record<string, unknown>
    records.set(JSON.stringify([data['provider'], data['model']]), { time: event.time, data })
  }
  return [...records.values()]
}

/** Read the real route from the session's latest request header or context. */
function sessionRoute(session: Session): { provider?: string; model?: string } {
  try {
    const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
    const config = header?.config as { provider?: unknown; model?: unknown } | undefined
    const context = typeof session.requestContext === 'function' ? session.requestContext() : undefined
    const provider = routeName(config?.provider) ?? routeName(context?.provider)
    const model = routeName(config?.model) ?? routeName(context?.model)
    return {
      ...provider === undefined ? {} : { provider },
      ...model === undefined ? {} : { model },
    }
  } catch (_unreadableSessionRoute) {
    return {}
  }
}

/**
 * Resolve the deterministic park window for one terminal request failure.
 * Chain/pool failures require every attempted member that can recover to carry
 * a known reset; the park target is the earliest such reset.
 */
function resolveParkWindow(
  session: Session,
  failure: LlmFailure,
  step: number,
  now: number,
  route: { readonly provider?: string; readonly model?: string },
  lookup?: ResetLookup,
): { resetAt: number; provider: string; model: string; source: string; windowMinutes?: number } | undefined {
  if (!isParkableCode(failure.code)) return undefined
  if (!poolAllowsPark(failure)) return undefined
  const recordedRoute = sessionRoute(session)
  const routeProvider = routeName(route.provider) ?? routeName(failure.provider)
    ?? recordedRoute.provider ?? ''
  const routeModel = routeName(route.model) ?? routeName(failure.model)
    ?? recordedRoute.model ?? ''
  const windowMinutes = failureWindowMinutes(failure)
  const attempts = stepAttemptFailures(session, step)
  const recoverable = attempts.filter(({ data }) => !isUnrecoverableRouteFailure({
    code: String(data['code'] ?? ''),
    message: String(data['message'] ?? ''),
  }))
  const members = recoverable.map(({ time, data: record }) => {
    const provider = routeName(record['provider']) ?? routeProvider
    const model = routeName(record['model']) ?? routeModel
    const recordedDelay = typeof record['providerRetryAfterMs'] === 'number' ? record['providerRetryAfterMs'] : undefined
    const learned = recordedDelay === undefined ? lookup?.(provider, model) : undefined
    // A recorded delay counts from its own answer. One that already ran out means the member is worth a try now.
    const remaining = recordedDelay === undefined || recordedDelay <= 0 ? recordedDelay : Math.max(1, time + recordedDelay - now)
    const delayMs = remaining ?? (learned !== undefined && learned > now ? learned - now : undefined)
    const source = typeof record['providerRetryAfterSource'] === 'string'
      ? record['providerRetryAfterSource']
      : learned !== undefined && learned > now ? 'route-failure-reset' : undefined
    return { provider, model, delayMs, source }
  })
  const aggregate = failure.code === 'MODEL_CHAIN_EXHAUSTED' || failure.code === 'PROVIDER_POOL_EXHAUSTED' || attempts.length > 0
  if (!aggregate || (failure.code !== 'MODEL_CHAIN_EXHAUSTED' && failure.code !== 'PROVIDER_POOL_EXHAUSTED' && attempts.length === 0)) {
    const hint = failureHint(failure, now, lookup, routeProvider, routeModel)
    if (hint === undefined) return undefined
    return {
      resetAt: now + hint.delayMs,
      provider: routeProvider,
      model: routeModel,
      source: hint.source,
      ...windowMinutes === undefined ? {} : { windowMinutes },
    }
  }
  // Include the terminal failure itself as the last attempted member.
  const last = failureHint(failure, now, lookup, routeProvider, routeModel)
  const all = [
    ...members,
    {
      provider: routeProvider,
      model: routeModel,
      delayMs: last?.delayMs,
      source: last?.source,
    },
  ]
  // Deduplicate the terminal failure when its own attempt-failed record exists.
  const deduped = all.filter((member, index) => index === all.length - 1
    || member.provider !== failure.provider || member.model !== failure.model
    || member.delayMs !== last?.delayMs)
  let earliest: typeof deduped[number] | undefined
  let earliestDelay = Number.POSITIVE_INFINITY
  for (const member of deduped) {
    const delayMs = member.delayMs
    if (delayMs === undefined || !Number.isFinite(delayMs) || delayMs <= 0) {
      // One member without a known reset means the request cannot be proven
      // blocked by deterministic windows; keep the normal error path.
      return undefined
    }
    if (delayMs < earliestDelay) {
      earliest = member
      earliestDelay = delayMs
    }
  }
  if (earliest === undefined) return undefined
  return {
    resetAt: now + earliestDelay,
    provider: earliest.provider,
    model: earliest.model,
    source: earliest.source ?? 'provider-reset',
    ...windowMinutes === undefined ? {} : { windowMinutes },
  }
}

/** Accept one non-empty route identifier; blanks and the legacy placeholder are absent. */
function routeName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.toLowerCase() === 'unknown') return undefined
  return trimmed
}

/** Role and task label for one child session's descriptor. */
function childRoleTask(session: Session): { role: string; task: string } {
  let label: string | undefined
  for (const raw of session.snapshotEvents()) {
    const event = raw as unknown as { type: string; data?: unknown }
    if (event.type === 'subagent/descriptor' && typeof (event.data as { label?: unknown } | undefined)?.label === 'string') {
      label = (event.data as { label: string }).label
    }
  }
  if (label === undefined || label.trim() === '') return { role: 'subagent', task: 'task' }
  const match = /^([^:]{1,48}):\s*(.+)$/u.exec(label.trim())
  if (match !== null) return { role: (match[1] ?? '').trim(), task: (match[2] ?? '').trim() }
  return { role: 'subagent', task: label.trim() }
}

/** Render a route as `provider/model` when both parts are known. */
function routeLabel(provider: string, model: string): string | undefined {
  return routeName(provider) !== undefined && routeName(model) !== undefined
    ? `${routeName(provider)}/${routeName(model)}`
    : routeName(provider) ?? routeName(model)
}

/** Build the parent-injected notice text for a parked child. */
export function childParkNoticeText(
  role: string,
  task: string,
  provider: string,
  model: string,
  resetAt: number,
  now: number = Date.now(),
): string {
  const route = routeLabel(provider, model)
  const of = route === undefined ? 'quota reset' : `quota reset of ${route}`
  return `${role} (${task}) is waiting for ${of} until ${formatClockWithZone(resetAt)} `
    + `(${formatRelativeDelay(resetAt - now)}); it will continue automatically. `
    + 'You can wait, cancel it, or ask the user whether to switch its model.'
}

/** Build the follow-up parent notice text when a previously notified child park ends. */
export function childResumeNoticeText(
  role: string,
  task: string,
  provider: string,
  model: string,
  outcome: 'reset' | 'cancelled',
  resumedAt: number,
): string {
  const route = routeLabel(provider, model)
  const of = route === undefined ? 'the quota reset' : `the quota reset of ${route}`
  const when = formatClockWithZone(resumedAt)
  return outcome === 'reset'
    ? `${role} (${task}) resumed at ${when} after waiting for ${of}; it is continuing its task.`
    : `${role} (${task}) cancelled its wait for ${of} at ${when}.`
}

/**
 * Mount the quota-park plugin.
 * @param ctx - host context.
 * @param config - `quota` settings namespace values.
 * @param internals - deterministic test seams.
 */
export function apply(ctx: Context, config: Config, internals: QuotaParkInternals = {}): void {
  const now = internals.now ?? Date.now
  const random = internals.random ?? Math.random
  const log = internals.log ?? ((line: string) => { process.stderr.write(`${line}\n`) })
  const active = new Map<SessionId, ActivePark>()
  const disposed = new AbortController()
  const pendingRearm = new Set<SessionId>()
  // Recent classified reset epochs from the shared ledger's `llm/route-failure`
  // event. Used when an attempt record predates the pool summary or carries no
  // relative hint. Process-local, matching the runtime ledger.
  const routeResets = new Map<string, number>()
  const resetLookup: ResetLookup = (provider, model) => {
    if (provider === '' || model === '') return undefined
    const resetAt = routeResets.get(`${provider}/${model}`)
    if (resetAt === undefined) return undefined
    if (resetAt <= now()) {
      routeResets.delete(`${provider}/${model}`)
      return undefined
    }
    return resetAt
  }
  const disposeRouteFailure = ctx.on('llm/route-failure', (event) => {
    if (event.resetAt === undefined || !Number.isFinite(event.resetAt) || event.resetAt <= now()) return
    if (event.category !== 'quota' && event.category !== 'rate_limit') return
    routeResets.set(`${event.provider}/${event.model}`, event.resetAt)
  })

  const maxDelayMs = (): number => {
    const hours = Number(field(config.parkMaxHours))
    return Number.isFinite(hours) && hours > 0 ? hours * 3_600_000 : 12 * 3_600_000
  }

  const minParkMs = (): number => {
    const seconds = Number(field(config.parkMinSeconds))
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : 60_000
  }

  const inlineWaitMaxMs = (): number => {
    const minutes = Number(field(config.inlineWaitMaxMinutes))
    return Number.isFinite(minutes) && minutes >= 0 ? minutes * 60_000 : 10 * 60_000
  }

  /** In-line waits of each Agent's current step; a new step starts over. */
  const inlineWaits = new WeakMap<Agent, { readonly turn: number; readonly step: number; readonly since: number; readonly count: number }>()

  const parentNoticeDelayMs = (): number => {
    const seconds = Number(field(config.parentNoticeDelaySeconds))
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : 60_000
  }

  const emitSignal = (event: 'quota/parked' | 'quota/resumed', record: QuotaParkRecord, extra: Partial<QuotaParkSignal> = {}): void => {
    try {
      ctx.emit(event, { ...record, ...extra })
    } catch (error: unknown) {
      log(`[quota-park] ${event} listener failed: ${String(error)}`)
    }
  }

  const appendParked = (session: Session, record: QuotaParkRecord): void => {
    session.append('quota/parked', {
      provider: record.provider,
      model: record.model,
      resetAt: record.resetAt,
      source: record.source,
      ...record.windowMinutes === undefined ? {} : { windowMinutes: record.windowMinutes },
      turn: record.turn,
      step: record.step,
    })
  }

  const appendResumed = (session: Session, record: QuotaParkRecord, outcome: 'reset' | 'cancelled', resumedAt: number = now()): void => {
    session.append('quota/resumed', {
      provider: record.provider,
      model: record.model,
      resetAt: record.resetAt,
      outcome,
      resumedAt,
      turn: record.turn,
      step: record.step,
    })
    emitSignal('quota/resumed', record, { outcome, resumedAt })
  }

  const journalAdd = (sessionId: SessionId, resetAt: number): void => {
    const path = quotaParkJournalPath()
    const { entries } = readQuotaParkJournal(path)
    const next = entries.filter(entry => entry.sessionId !== sessionId)
    next.push({ sessionId, resetAt })
    if (!writeQuotaParkJournal(path, next)) {
      log(`[quota-park] journal write failed for "${sessionId}"`)
    }
  }

  const journalRemove = (sessionId: SessionId): void => {
    const path = quotaParkJournalPath()
    const { exists, entries } = readQuotaParkJournal(path)
    if (!exists) return
    const next = entries.filter(entry => entry.sessionId !== sessionId)
    if (next.length === entries.length) return
    if (!writeQuotaParkJournal(path, next)) {
      log(`[quota-park] journal write failed for "${sessionId}"`)
    }
  }

  /** Deliver one notice message to a child's parent without interrupting a live request. */
  const sendParentNotice = (session: Session, parent: Agent, text: string, summary: string): void => {
    try {
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'quota-park', form: 'notice', summary },
      })
      // An idle parent wakes to read the notice; a running parent receives it
      // at its next step without interrupting the live request.
      if (parent.status === 'idle') parent.followup(message)
      else parent.steer(message)
    } catch (error: unknown) {
      log(`[quota-park] parent notice injection failed for "${session.id}": ${String(error)}`)
    }
  }

  const notifyParent = (session: Session, record: QuotaParkRecord): void => {
    const parentId = session.header.parentSession
    if (parentId === undefined || parentId === session.id) return
    const parent = ctx.agents.get(parentId)
    if (parent === undefined) return
    const { role, task } = childRoleTask(session)
    const text = childParkNoticeText(role, task, record.provider, record.model, record.resetAt, now())
    const route = routeLabel(record.provider, record.model)
    sendParentNotice(
      session,
      parent,
      text,
      route === undefined ? 'Waiting for quota reset' : `Waiting for quota reset of ${route}`,
    )
  }

  const notifyParentResumed = (
    session: Session,
    record: QuotaParkRecord,
    outcome: 'reset' | 'cancelled',
    resumedAt: number,
  ): void => {
    const parentId = session.header.parentSession
    if (parentId === undefined || parentId === session.id) return
    const parent = ctx.agents.get(parentId)
    if (parent === undefined) return
    const { role, task } = childRoleTask(session)
    const text = childResumeNoticeText(role, task, record.provider, record.model, outcome, resumedAt)
    const route = routeLabel(record.provider, record.model)
    const summary = outcome === 'reset'
      ? (route === undefined ? 'Resumed after quota reset' : `Resumed after quota reset of ${route}`)
      : (route === undefined ? 'Quota wait cancelled' : `Quota wait of ${route} cancelled`)
    sendParentNotice(session, parent, text, summary)
  }

  const finish = (sessionId: SessionId, outcome: QuotaParkOutcome, emit: boolean): void => {
    const entry = active.get(sessionId)
    if (entry === undefined || entry.done) return
    entry.done = true
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    if (entry.noticeTimer !== undefined) clearTimeout(entry.noticeTimer)
    if (entry.signal !== undefined && entry.signalListener !== undefined) {
      entry.signal.removeEventListener('abort', entry.signalListener)
    }
    active.delete(sessionId)
    if (emit && outcome.kind !== 'reset') {
      const resumedAt = now()
      try {
        appendResumed(entry.agent.session, entry.record, 'cancelled', resumedAt)
        journalRemove(sessionId)
      } catch (error: unknown) {
        log(`[quota-park] resume record append failed for "${sessionId}": ${String(error)}`)
      }
      // Only a parent that already saw the waiting notice gets the follow-up;
      // a park that ended before the debounce sends nothing at all.
      if (entry.parentNotified === true) {
        notifyParentResumed(entry.agent.session, entry.record, 'cancelled', resumedAt)
      }
    }
    entry.resolve(outcome)
  }

  const completeReset = (entry: ActivePark): void => {
    if (entry.done) return
    entry.done = true
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    if (entry.noticeTimer !== undefined) clearTimeout(entry.noticeTimer)
    if (entry.signal !== undefined && entry.signalListener !== undefined) {
      entry.signal.removeEventListener('abort', entry.signalListener)
    }
    active.delete(entry.agent.id)
    const resumedAt = now()
    try {
      appendResumed(entry.agent.session, entry.record, 'reset', resumedAt)
      journalRemove(entry.agent.id)
    } catch (error: unknown) {
      log(`[quota-park] resume record append failed for "${entry.agent.id}": ${String(error)}`)
    }
    if (entry.parentNotified === true) {
      notifyParentResumed(entry.agent.session, entry.record, 'reset', resumedAt)
    }
    entry.resolve({ kind: 'reset' })
  }

  const service: QuotaParkService = {
    isParked: sessionId => active.has(sessionId),
    parked: () => [...active.values()].map(entry => ({ ...entry.record })),
    cancel: (sessionId) => {
      const entry = active.get(sessionId)
      if (entry === undefined) return false
      try { entry.agent.cancel({ kind: 'user' }) } catch (_cancelFailure) {
        finish(sessionId, { kind: 'cancelled' }, true)
      }
      if (!entry.done) finish(sessionId, { kind: 'aborted' }, true)
      return true
    },
    rearm: async () => { await rearm() },
  }
  ctx.provide('quotaPark', service)

  const startPark = async (
    agent: Agent,
    turn: number,
    step: number,
    signal: AbortSignal,
    window: { resetAt: number; provider: string; model: string; source: string; windowMinutes?: number },
  ): Promise<RequestErrorAction> => {
    const record: QuotaParkRecord = {
      sessionId: agent.id,
      provider: window.provider,
      model: window.model,
      resetAt: window.resetAt,
      source: window.source,
      ...window.windowMinutes === undefined ? {} : { windowMinutes: window.windowMinutes },
      turn,
      step,
    }
    // A second request-error for an already-parked session is not nested.
    if (active.has(agent.id)) return undefined
    const waiter = Promise.withResolvers<QuotaParkOutcome>()
    const entry: ActivePark = {
      record,
      agent,
      promise: waiter.promise,
      resolve: waiter.resolve,
      done: false,
      signal,
    }
    active.set(agent.id, entry)
    appendParked(agent.session, record)
    journalAdd(agent.id, record.resetAt)
    emitSignal('quota/parked', record)
    // Debounce the parent notice: a short park that ends before the delay
    // elapses never tells the parent anything at all.
    if (agent.session.header.origin === 'subagent' || agent.session.header.parentSession !== undefined) {
      const noticeDelay = parentNoticeDelayMs()
      if (noticeDelay <= 0) {
        notifyParent(agent.session, record)
        entry.parentNotified = true
      } else {
        entry.noticeTimer = setTimeout(() => {
          entry.noticeTimer = undefined
          if (entry.done) return
          notifyParent(agent.session, record)
          entry.parentNotified = true
        }, Math.min(noticeDelay, 2_147_483_647))
        entry.noticeTimer.unref?.()
      }
    }
    if (signal.aborted) {
      finish(agent.id, { kind: 'aborted' }, true)
      return undefined
    }
    const onAbort = (): void => { finish(agent.id, { kind: 'aborted' }, true) }
    signal.addEventListener('abort', onAbort, { once: true })
    entry.signalListener = onAbort
    const remaining = Math.max(0, record.resetAt - now())
    const jitter = Math.floor(Math.max(0, Math.min(1, random())) * Math.min(1_000, remaining * 0.05 + 250))
    const delay = remaining + jitter
    entry.timer = setTimeout(() => { completeReset(entry) }, Math.min(delay, 2_147_483_647))
    entry.timer.unref?.()

    const outcome = await waiter.promise
    if (outcome.kind === 'reset') return { kind: 'retry', sameRoute: true }
    return undefined
  }

  /** Wait out a reset shorter than the minimum park duration without any record, signal, or notice. */
  const startInlineWait = (signal: AbortSignal, delayMs: number): Promise<RequestErrorAction> => {
    if (signal.aborted) return Promise.resolve(undefined)
    return new Promise<RequestErrorAction>((resolve) => {
      let settled = false
      const onAbort = (): void => { settle('aborted') }
      const timer = setTimeout(() => { settle('reset') }, Math.min(Math.max(0, delayMs), 2_147_483_647))
      function settle(outcome: 'reset' | 'aborted'): void {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        resolve(outcome === 'reset' ? { kind: 'retry', sameRoute: true } : undefined)
      }
      timer.unref?.()
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  const onRequestError = async (
    payload: Parameters<NonNullable<import('@deepseek-ai/cordis').Events['agent/request-error']>>[0],
    next: () => Promise<RequestErrorAction>,
  ): Promise<RequestErrorAction> => {
    if (disposed.signal.aborted) return next()
    const { agent, turn, step, failure, signal } = payload
    if (signal.aborted) return next()
    const route = { provider: payload.provider, model: payload.model }
    const at = now()
    const window = resolveParkWindow(agent.session, failure, step, at, route, resetLookup)
    if (window === undefined) return next()
    const resetDelay = window.resetAt - at
    if (!Number.isFinite(resetDelay) || resetDelay <= 0) return next()
    if (resetDelay > maxDelayMs()) return next()
    // A reset shorter than the minimum park duration is not worth a durable
    // park: wait in-line silently and retry the same route, no record or notice.
    if (resetDelay < minParkMs()) {
      // A short reset is often the pool's own default cooldown, so it can
      // repeat forever while the provider stays limited.
      const previous = inlineWaits.get(agent)
      const wait = previous?.turn === turn && previous.step === step ? previous : { turn, step, since: at, count: 0 }
      inlineWaits.set(agent, { ...wait, count: wait.count + 1 })
      if (at - wait.since >= inlineWaitMaxMs()) return next()
      // Every retry asks the whole group again, so repeated short resets must not turn into a request storm.
      const floor = Math.min(INLINE_WAIT_FLOOR_MS * 2 ** Math.min(wait.count, 16), INLINE_WAIT_FLOOR_MAX_MS)
      return startInlineWait(signal, Math.max(resetDelay, floor))
    }
    return startPark(agent, turn, step, signal, window)
  }
  // Outermost listener: a deterministic reset parks before llm-retry's local
  // wait or another policy can consume retry budget on the same failure.
  const disposeRequestError = ctx.on('agent/request-error', onRequestError, { prepend: true })

  /** Resume one dangling persisted park when its timer fires. */
  const resumePersisted = async (
    sessionId: SessionId,
    record: QuotaParkRecord,
    liveAgent?: Agent,
  ): Promise<void> => {
    let agent = liveAgent ?? ctx.agents.get(sessionId)
    if (agent === undefined) {
      try {
        const handle = await ctx.agents.resume({ resumeSessionId: sessionId })
        agent = handle.agent
      } catch (error: unknown) {
        log(`[quota-park] re-arm resume failed for "${sessionId}": ${String(error)}`)
        return
      }
    }
    try {
      appendResumed(agent.session, record, 'reset')
      journalRemove(sessionId)
      const route = routeLabel(record.provider, record.model)
      const message = createUserMessage({
        content: [{
          type: 'text' as const,
          text: route === undefined
            ? `The quota reset window has ended (${formatClockWithZone(now())}). Continue the interrupted task.`
            : `The quota reset window for ${route} has ended (${formatClockWithZone(now())}). Continue the interrupted task.`,
        }],
        source: {
          kind: 'quota-park',
          form: 'notice',
          summary: route === undefined ? 'Quota reset window ended' : `Quota reset for ${route} ended`,
        },
      })
      agent.followup(message)
    } catch (error: unknown) {
      log(`[quota-park] re-arm resume failed for "${sessionId}": ${String(error)}`)
    }
  }

  const schedulePersisted = (sessionId: SessionId, record: QuotaParkRecord, liveAgent?: Agent): void => {
    if (pendingRearm.has(sessionId) || active.has(sessionId)) return
    pendingRearm.add(sessionId)
    const delay = Math.max(0, record.resetAt - now())
    if (delay > maxDelayMs()) {
      pendingRearm.delete(sessionId)
      return
    }
    const timer = setTimeout(() => {
      pendingRearm.delete(sessionId)
      if (disposed.signal.aborted) return
      void resumePersisted(sessionId, record, liveAgent)
    }, Math.min(delay, 2_147_483_647))
    timer.unref?.()
    ctx.effect(() => () => { clearTimeout(timer); pendingRearm.delete(sessionId) }, `quota-park rearm ${sessionId}`)
  }

  /** Fold one persisted event list to its latest dangling parked record. */
  const danglingParkOf = (sessionId: SessionId, events: readonly SessionEvent[]): QuotaParkRecord | undefined => {
    let parked: QuotaParkRecord | undefined
    for (const event of events) {
      if (event.type === 'quota/parked') {
        const data = event.data
        parked = {
          sessionId,
          provider: data.provider,
          model: data.model,
          resetAt: data.resetAt,
          source: data.source,
          ...typeof data.windowMinutes === 'number' ? { windowMinutes: data.windowMinutes } : {},
          turn: data.turn,
          step: data.step,
        }
      } else if (event.type === 'quota/resumed') {
        const data = event.data
        if (parked !== undefined && data.provider === parked.provider
          && data.model === parked.model && data.resetAt === parked.resetAt) {
          parked = undefined
        }
      } else if (event.type === 'turn/end') {
        // A turn that closed after the park already resumed through the normal
        // error path or cancellation; nothing to re-arm.
        if (parked !== undefined) parked = undefined
      }
    }
    return parked
  }

  interface PersistenceSnapshot {
    readonly header: { readonly id: SessionId }
    readonly revision?: unknown
    readonly sizeBytes?: number
    readonly location?: { readonly kind?: string; readonly path?: string }
  }

  interface PersistenceHandle {
    read?: (from: number, to: undefined, options?: { signal?: AbortSignal }) => Promise<{ events: readonly SessionEvent[] }>
    close?: () => Promise<void> | void
  }

  interface Persistence {
    list?: (options?: { signal?: AbortSignal }) => Promise<readonly PersistenceSnapshot[]>
    open?: (id: SessionId, access: 'read', options?: { signal?: AbortSignal }) => Promise<PersistenceHandle>
  }

  /** Open one stored chat and fold its log to a dangling park; failures are contained. */
  const readDangling = async (
    open: NonNullable<Persistence['open']>,
    id: SessionId,
  ): Promise<{ ok: boolean; dangling: QuotaParkRecord | undefined }> => {
    let handle: PersistenceHandle | undefined
    try {
      handle = await open(id, 'read', { signal: disposed.signal })
      const read = await handle.read?.(0, undefined, { signal: disposed.signal })
      if (read === undefined) return { ok: true, dangling: undefined }
      return { ok: true, dangling: danglingParkOf(id, read.events) }
    } catch (error: unknown) {
      log(`[quota-park] boot scan read failed for "${id}": ${String(error)}`)
      return { ok: false, dangling: undefined }
    } finally {
      try { await handle?.close?.() } catch (_closeFailure) { /* read handle close is best-effort */ }
    }
  }

  /**
   * One-time upgrade pass for a home with no journal yet. A dangling park's
   * reset instant is at most `parkMaxHours` after the park was written, and the
   * log's last write is at or after that park, so only artifacts modified
   * within `parkMaxHours` of now can still hold a dangling park. Snapshots
   * without a materialized location (pending sessions) or with zero bytes hold
   * no events and are skipped. Returns undefined when the listing failed or
   * the scan was aborted, so the journal is not written and the pass retries.
   */
  const upgradeScan = async (
    list: NonNullable<Persistence['list']>,
    open: NonNullable<Persistence['open']>,
  ): Promise<QuotaParkRecord[] | undefined> => {
    let snapshots: readonly PersistenceSnapshot[]
    try {
      snapshots = await list({ signal: disposed.signal })
    } catch (error: unknown) {
      log(`[quota-park] boot scan list failed: ${String(error)}`)
      return undefined
    }
    const cutoff = now() - maxDelayMs()
    const found: QuotaParkRecord[] = []
    for (const snapshot of snapshots) {
      if (disposed.signal.aborted) return undefined
      const id = snapshot.header.id
      if (active.has(id)) continue
      const path = snapshot.location?.path
      if (typeof path !== 'string' || path === '') continue
      if (snapshot.sizeBytes === 0) continue
      let mtimeMs: number
      try {
        mtimeMs = statSync(path).mtimeMs
      } catch (_missingArtifact) {
        // A vanished artifact cannot hold a park; skip it.
        continue
      }
      if (mtimeMs < cutoff) continue
      const result = await readDangling(open, id)
      // A shutdown mid-read proves nothing about this chat; retry the pass next boot.
      if (disposed.signal.aborted) return undefined
      if (!result.ok || result.dangling === undefined) continue
      found.push(result.dangling)
    }
    return found
  }

  const rearm = async (): Promise<void> => {
    const persistence = ctx.get('sessionPersistence') as Persistence | undefined
    // Bound: the real service reads its own state through `this`.
    const list = persistence?.list?.bind(persistence)
    const open = persistence?.open?.bind(persistence)
    if (list === undefined || open === undefined) return
    const path = quotaParkJournalPath()
    const journal = readQuotaParkJournal(path)
    if (!journal.exists) {
      const found = await upgradeScan(list, open)
      if (found === undefined) return
      writeQuotaParkJournal(path, found.map(record => ({ sessionId: record.sessionId, resetAt: record.resetAt })))
      for (const record of found) {
        if (disposed.signal.aborted) return
        if (active.has(record.sessionId)) continue
        if (record.resetAt - now() <= maxDelayMs()) {
          schedulePersisted(record.sessionId, record, ctx.agents.get(record.sessionId))
        }
      }
      return
    }
    for (const entry of journal.entries) {
      if (disposed.signal.aborted) return
      const id = entry.sessionId
      if (active.has(id)) continue
      const result = await readDangling(open, id)
      // A shutdown mid-read must keep the entry for the next boot.
      if (disposed.signal.aborted) return
      if (!result.ok) {
        // One unreadable chat must not block the others or retry every boot.
        journalRemove(id)
        continue
      }
      const dangling = result.dangling
      if (dangling === undefined) {
        journalRemove(id)
        continue
      }
      if (dangling.resetAt - now() <= maxDelayMs()) {
        schedulePersisted(id, dangling, ctx.agents.get(id))
      }
    }
  }

  const bootDelay = internals.bootScanDelayMs ?? 0
  const bootTimer = setTimeout(() => {
    if (disposed.signal.aborted) return
    void rearm()
  }, bootDelay)
  bootTimer.unref?.()

  ctx.effect(() => () => {
    disposed.abort()
    clearTimeout(bootTimer)
    for (const sessionId of [...active.keys()]) finish(sessionId, { kind: 'cancelled' }, false)
    pendingRearm.clear()
  }, 'quota-park: dispose listeners and timers')
  ctx.effect(() => disposeRequestError, 'quota-park: request-error listener')
  ctx.effect(() => disposeRouteFailure, 'quota-park: route-failure listener')
}

export default { name, inject, Config, apply }
