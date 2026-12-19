/**
 * enpoi-power — in-process light sleep for the Web Host.
 *
 * The Host does not exit. After a configurable idle window with no work and no
 * visible client it pauses its periodic background work (`power/sleep`), closes
 * idle MCP connections so they reconnect on demand, unloads the embedding
 * sidecar, releases reclaimable caches, and trims the V8 heap. Any HTTP or
 * WebSocket request, peer call, or Jarvis protocol request wakes the Host
 * synchronously and re-arms background work through `power/wake`.
 *
 * The Jarvis hub's persistent event stream is not activity: only its job
 * requests (`POST /v1/protocol/request`) wake the Host.
 *
 * Settings namespace `power` (entry id) owns every knob:
 * `idleSleep.enabled`, `idleSleep.idleMinutes`, and the reserved `deepSleep`.
 * @module dsh-enpoi-power
 */
import type { Context, Volatile } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

export const name = 'enpoi-power'
export const inject: string[] = []

/** Mark a schema subtree live-editable; older vendored schemastery predates `.volatile()`. */
function live<T extends object>(schema: T): T {
  return (schema as T & { volatile?: () => T }).volatile?.() ?? schema
}

/** Plugin configuration (`power` settings namespace). */
export interface Config {
  /** In-process light sleep policy. */
  idleSleep: {
    /** Enable light sleep after the idle window (default true). */
    enabled: Volatile<boolean>
    /** Idle minutes before light sleep (default 10; minimum 1). */
    idleMinutes: Volatile<number>
  }
  /** Reserved: process exit + socket activation. Off until cold start <= 3 s is proven. */
  deepSleep: Volatile<boolean>
}

export const Config: Schema<Config> = Schema.object({
  idleSleep: Schema.object({
    enabled: live(Schema.boolean().default(true).description('Enter light sleep after the idle window.')),
    idleMinutes: live(Schema.number().min(1).max(10_080).default(10).description('Idle minutes before light sleep.')),
  }).description('In-process light sleep policy.'),
  deepSleep: live(Schema.boolean().default(false).description('Reserved: exit the process and rely on socket activation (off).')),
})

/** Observable power state. */
export type PowerState = 'awake' | 'sleeping'

/** Snapshot returned by `power.status()`. */
export interface PowerStatus {
  readonly state: PowerState
  readonly enabled: boolean
  readonly idleMinutes: number
  readonly idleForMs: number
  readonly visibleClients: number
  readonly activeTurns: number
  readonly sleepCount: number
  readonly wakeCount: number
  readonly lastWakeReason: string | undefined
  readonly lastSleepAt: number | undefined
  readonly lastWakeAt: number | undefined
  readonly deepSleep: boolean
}

/** Power control service registered as `ctx.power`. */
export interface PowerService {
  readonly state: PowerState
  status(): PowerStatus
  /** Reset the idle clock and wake synchronously when sleeping. */
  noteActivity(source?: string): void
  /** Wake now (a no-op while awake). */
  wake(reason?: string): void
  /** Enter light sleep now when the Host is idle (tests and remote control). */
  sleepIfIdle(): Promise<boolean>
  /** Add a synchronous/asynchronous blocker that defers light sleep while it returns true. */
  registerBlocker(name: string, blocker: () => boolean | Promise<boolean>): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** In-process light sleep control and status. */
    power: PowerService
  }
  interface Events {
    /** Light sleep entered: background timers, discovery, and idle connections pause/close. @mode emit */
    'power/sleep'(): void
    /** Light sleep ended by a request or explicit wake; work resumes lazily. @mode emit */
    'power/wake'(): void
    /** An inbound request or unit of work arrived; resets the idle clock and wakes if sleeping. @mode emit */
    'power/activity'(source: string): void
  }
}

const DEFAULT_IDLE_CHECK_MS = 30_000

function field<T>(value: T | Volatile<T>): T {
  return typeof (value as Volatile<T> | undefined)?.get === 'function'
    ? (value as Volatile<T>).get()
    : value as T
}

/** Run V8 GC when exposed (or expose a private one-shot context to collect). */
async function trimHeap(): Promise<void> {
  const exposed = (globalThis as { gc?: () => void }).gc
  if (typeof exposed === 'function') {
    try { exposed(); return } catch { /* fall through */ }
  }
  try {
    const [v8, vm] = await Promise.all([import('node:v8'), import('node:vm')])
    v8.setFlagsFromString('--expose_gc')
    try {
      const collect = vm.runInNewContext('gc') as () => void
      collect()
    } finally {
      v8.setFlagsFromString('--no-expose_gc')
    }
  } catch {
    // Heap trimming is best-effort.
  }
}

/**
 * Mount the power manager.
 * @param ctx - owning Cordis context.
 * @param config - settings-namespace configuration.
 */
export function apply(ctx: Context, config: Config): void {
  let state: PowerState = 'awake'
  let lastActivity = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let sleepCount = 0
  let wakeCount = 0
  let lastWakeReason: string | undefined
  let lastSleepAt: number | undefined
  let lastWakeAt: number | undefined
  let activeTurns = 0
  let evaluating = false
  const visibleSockets = new Set<object>()
  const blockers = new Map<string, () => boolean | Promise<boolean>>()
  /** Sessions parked on a deterministic quota reset, mapped to their reset instant. */
  const parkedUntil = new Map<string, number>()
  /** Sessions whose parked turn was removed from the active-turn count. */
  const parkedSessions = new Set<string>()

  const emit = ctx.emit.bind(ctx) as (event: string, ...args: unknown[]) => void
  const on = ctx.on.bind(ctx) as (event: string, listener: (...args: unknown[]) => unknown, options?: { global?: boolean; prepend?: boolean }) => () => void

  const enabled = (): boolean => field(config.idleSleep?.enabled) !== false
  const idleMinutes = (): number => {
    const minutes = Number(field(config.idleSleep?.idleMinutes))
    return Number.isFinite(minutes) && minutes >= 1 ? Math.min(minutes, 10_080) : 10
  }
  const idleMs = (): number => idleMinutes() * 60_000

  const schedule = (delayMs?: number): void => {
    if (timer !== undefined) { clearTimeout(timer); timer = undefined }
    if (disposed || state !== 'awake' || !enabled()) return
    const remaining = delayMs ?? Math.max(0, lastActivity + idleMs() - Date.now())
    timer = setTimeout(() => {
      timer = undefined
      void evaluate()
    }, Math.max(10, Math.min(remaining, 2_147_483_647)))
    timer.unref?.()
  }

  const retry = (): void => {
    if (disposed || state !== 'awake') return
    timer = setTimeout(() => { timer = undefined; void evaluate() }, DEFAULT_IDLE_CHECK_MS)
    timer.unref?.()
  }

  const enterSleep = (): void => {
    if (disposed || state === 'sleeping') return
    state = 'sleeping'
    sleepCount += 1
    lastSleepAt = Date.now()
    if (timer !== undefined) { clearTimeout(timer); timer = undefined }
    emit('power/sleep')
    const embedder = ctx.get('embedder') as { unload?: () => void } | undefined
    try { embedder?.unload?.() } catch { /* best effort */ }
    process.stderr.write(`[enpoi-power] light sleep after ${String(idleMinutes())}m idle (clients=${String(visibleSockets.size)}, turns=${String(activeTurns)})\n`)
    void trimHeap()
  }

  const wake = (reason = 'explicit'): void => {
    if (disposed || state !== 'sleeping') return
    state = 'awake'
    wakeCount += 1
    lastWakeReason = reason
    lastWakeAt = Date.now()
    lastActivity = Date.now()
    emit('power/wake')
    process.stderr.write(`[enpoi-power] awake (${reason}) after ${String(Date.now() - (lastSleepAt ?? Date.now()))}ms sleep\n`)
    schedule()
  }

  /** Reset the idle clock and wake when sleeping, without emitting an event. */
  const touch = (source = 'activity'): void => {
    if (disposed) return
    lastActivity = Date.now()
    if (state === 'sleeping') wake(source)
    else schedule()
  }

  const noteActivity = (source = 'activity'): void => {
    if (disposed) return
    touch(source)
    emit('power/activity', source)
  }

  const blocked = async (): Promise<boolean> => {
    if (activeTurns > 0 || visibleSockets.size > 0) return true
    const jobs = ctx.get('jobs') as { list?: () => readonly { status?: string }[] } | undefined
    try {
      if (jobs?.list?.().some(job => job.status === 'running' || job.status === 'stopping')) return true
    } catch { /* missing seam cannot block sleep */ }
    // A parked quota timer due inside the idle window is a due wake-up, not
    // activity: keep the host awake until it fires (like a scheduled delivery).
    for (const resetAt of parkedUntil.values()) {
      if (Number.isFinite(resetAt) && resetAt <= Date.now() + idleMs()) return true
    }
    const scheduleService = ctx.get('schedule') as {
      list?: (request: { active?: boolean; limit?: number }) => Promise<{ items?: readonly { scheduledAt?: string }[] }>
    } | undefined
    try {
      const listed = await scheduleService?.list?.({ active: true, limit: 500 })
      const horizon = Date.now() + idleMs()
      if (listed?.items?.some(task => {
        const at = typeof task.scheduledAt === 'string' ? Date.parse(task.scheduledAt) : Number.NaN
        return Number.isFinite(at) && at <= horizon
      }) === true) return true
    } catch { /* schedule seam is advisory for sleep */ }
    for (const blocker of blockers.values()) {
      try {
        if (await blocker()) return true
      } catch { /* a failing blocker never prevents sleep */ }
    }
    return false
  }

  const evaluate = async (): Promise<boolean> => {
    if (disposed || state !== 'awake' || evaluating) return false
    if (!enabled()) return false
    if (Date.now() - lastActivity < idleMs()) { schedule(); return false }
    evaluating = true
    try {
      if (await blocked()) { retry(); return false }
      // Re-check synchronous conditions after awaits; any arrival resets activity.
      if (disposed || state !== 'awake' || Date.now() - lastActivity < idleMs()) { schedule(); return false }
      if (await blocked()) { retry(); return false }
      enterSleep()
      return true
    } finally {
      evaluating = false
    }
  }

  const service: PowerService = {
    get state() { return state },
    status: () => ({
      state,
      enabled: enabled(),
      idleMinutes: idleMinutes(),
      idleForMs: Math.max(0, Date.now() - lastActivity),
      visibleClients: visibleSockets.size,
      activeTurns,
      sleepCount,
      wakeCount,
      lastWakeReason,
      lastSleepAt,
      lastWakeAt,
      deepSleep: field(config.deepSleep) === true,
    }),
    noteActivity,
    wake,
    sleepIfIdle: evaluate,
    registerBlocker: (id, blocker) => {
      blockers.set(id, blocker)
      return () => { if (blockers.get(id) === blocker) blockers.delete(id) }
    },
  }
  ctx.provide('power', service)

  const trackSocket = (socket: unknown): void => {
    if (typeof socket !== 'object' || socket === null) return
    if (visibleSockets.has(socket)) return
    visibleSockets.add(socket)
    const onClose = (): void => { visibleSockets.delete(socket) }
    try {
      const target = socket as { once?: (event: string, listener: () => void) => void }
      target.once?.('close', onClose)
    } catch { /* an untracked socket still wakes on requests */ }
  }

  const offRequest = on('webserver/request', (...args: unknown[]) => {
    const next = args[2]
    noteActivity('http')
    return typeof next === 'function' ? (next as () => unknown)() : undefined
  }, { global: true, prepend: true })
  const offUpgrade = on('webserver/upgrade', (...args: unknown[]) => {
    const next = args[4]
    trackSocket(args[1])
    noteActivity('ws')
    return typeof next === 'function' ? (next as () => unknown)() : undefined
  }, { global: true, prepend: true })
  // Other plugins report inbound work through `power/activity`; touch without
  // re-emitting so the event cannot feed back into itself.
  const offActivity = on('power/activity', (...args: unknown[]) => {
    touch(typeof args[0] === 'string' ? args[0] : 'activity')
  }, { global: true })
  const offEvents = on('session/event', (...args: unknown[]) => {
    const session = args[0] as { id?: string } | undefined
    const key = typeof session?.id === 'string' ? session.id : ''
    const event = args[1] as { type?: string; data?: Record<string, unknown> } | undefined
    if (event?.type === 'turn/start') {
      activeTurns += 1
      noteActivity('turn')
    } else if (event?.type === 'turn/end') {
      if (key !== '' && parkedSessions.delete(key)) {
        parkedUntil.delete(key)
        activeTurns = Math.max(0, activeTurns - 1)
      } else {
        activeTurns = Math.max(0, activeTurns - 1)
      }
      noteActivity('turn')
    } else if (event?.type === 'quota/parked') {
      // A parked turn waits on a timer: it is not running work, and entering
      // the park must not reset the idle clock (no noteActivity).
      const resetAt = typeof event.data?.['resetAt'] === 'number' ? event.data.resetAt : Number.NaN
      if (key !== '') {
        parkedUntil.set(key, resetAt)
        if (!parkedSessions.has(key)) {
          parkedSessions.add(key)
          activeTurns = Math.max(0, activeTurns - 1)
        }
      }
      schedule()
    } else if (event?.type === 'quota/resumed') {
      if (key !== '') {
        parkedUntil.delete(key)
        if (parkedSessions.delete(key)) activeTurns += 1
      }
      // The due timer wakes a sleeping host; the resumed request itself is
      // ordinary turn work again.
      if (state === 'sleeping') wake('quota-resumed')
      else schedule()
    } else if (event?.type === 'user/message') {
      noteActivity('message')
    }
  }, { global: true })

  schedule()

  ctx.effect(() => () => {
    disposed = true
    if (timer !== undefined) { clearTimeout(timer); timer = undefined }
    visibleSockets.clear()
    offRequest()
    offUpgrade()
    offActivity()
    offEvents()
  }, 'enpoi-power: timers and listeners')
}
