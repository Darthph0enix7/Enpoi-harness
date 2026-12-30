/**
 * Sidecar lifecycle: one child per host, lazy start, bounded batch queue,
 * per-request timeout, RSS/CPU watchdogs, idle unload and a crash circuit.
 *
 * The supervisor is deliberately independent of Cordis so tests can drive it
 * with a fake child and fake timers.
 *
 * @module @deepseek-ai/dsh-embedder/supervisor
 */

import { execFile, fork, type ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { constants as osConstants, setPriority } from 'node:os'
import type { Int8Vector } from './quantize.ts'
import type { EmbedKind, SidecarModel, SidecarReply, SidecarRequest } from './protocol.ts'
import {
  decideUnload,
  readHostPressure,
  type HostPressure,
  type PressurePolicy,
} from './pressure.ts'

/** Observable lifecycle state (also shown in Context Insights). */
export type EmbedderState = 'off' | 'loading' | 'ready' | 'indexing' | 'circuit-open'

/** Public status snapshot. */
export interface EmbedderStatus {
  state: EmbedderState
  modelId?: string | undefined
  tier?: string | undefined
  reason?: string | undefined
  rssMB?: number | undefined
  pid?: number | undefined
  circuitUntil?: number | undefined
  /** When an open circuit reopens for a trial (same instant as circuitUntil). */
  circuitOpenUntil?: number | undefined
  crashCount: number
  lastError?: string | undefined
  /** Last crash/kill cause, kept separate from the circuit-open `lastError`. */
  lastCrashReason?: string | undefined
}

/** Minimal child-process surface the supervisor needs. */
export interface EmbedderChild {
  pid?: number
  send: (message: unknown, callback?: (error: Error | null) => void) => boolean
  kill: (signal?: NodeJS.Signals | number) => boolean
  on: (event: string, listener: (...args: unknown[]) => void) => unknown
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown
}

/** Injection point for tests. */
export type SpawnChild = (entry: string, env: NodeJS.ProcessEnv) => EmbedderChild

/** Failure raised when the circuit is open. */
export class CircuitOpenError extends Error {
  override readonly name = 'CircuitOpenError'
  /** @param until - epoch ms when the circuit closes. */
  constructor(readonly until: number) {
    super(`embedder circuit is open until ${new Date(until).toISOString()}`)
  }
}

/** Failure raised for one timed-out batch. */
export class EmbedRequestTimeoutError extends Error {
  override readonly name = 'EmbedRequestTimeoutError'
}

/** Failure raised when the child exits before answering. */
export class SidecarExitedError extends Error {
  override readonly name = 'SidecarExitedError'
}

/** Supervisor configuration. */
export interface SupervisorOptions {
  entry: string
  modelId: string
  tier: string
  reason: string
  model: SidecarModel
  idleUnloadSec: number
  requestTimeoutMs: number
  loadTimeoutMs?: number
  maxRssMB: number
  /** Extra room above the configured ceiling before the RSS watchdog fires. */
  rssGraceMB?: number
  spawn?: SpawnChild
  readRss?: (pid: number) => Promise<number | undefined> | number | undefined
  readCpuTicks?: (pid: number) => Promise<number | undefined> | number | undefined
  /** Watchdog polling interval in milliseconds (default 1000). */
  watchdogIntervalMs?: number
  logger?: (line: string) => void
  /** Clock override for tests. */
  now?: () => number
  /** Expected model peak RSS, used by the RAM-pressure unload gate. */
  expectedRssMB?: number
  /** RAM/load policy; defaults to the shipped pressure policy. */
  pressurePolicy?: PressurePolicy
  /** Host-pressure probe; defaults to the real OS reader. */
  readPressure?: () => Promise<HostPressure | undefined>
  /** Consecutive low-RAM watchdog ticks required before an early unload (default 3). */
  pressureUnloadTicks?: number
}

interface Pending {
  resolve: (reply: SidecarReply) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const CRASH_WINDOW_MS = 10 * 60 * 1000
const CIRCUIT_MS = 30 * 60 * 1000

function defaultSpawn(entry: string, env: NodeJS.ProcessEnv): EmbedderChild {
  const child = fork(entry, [], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    serialization: 'advanced',
    env,
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim()
    if (text !== '') process.stderr.write(`[embedder] ${text}\n`)
  })
  return child as unknown as EmbedderChild
}

/** Timeout bound for the Windows PowerShell RSS probe. */
export const WINDOWS_RSS_TIMEOUT_MS = 5000
/** Minimum interval between per-PID PowerShell RSS probes (watchdog ticks are 1 s). */
export const WINDOWS_RSS_MIN_INTERVAL_MS = 5000

/** External command runner used by {@link createWindowsRssProbe}. */
export type ProbeExec = (file: string, args: readonly string[]) => Promise<string>

/** Options for {@link createWindowsRssProbe}. */
export interface WindowsRssProbeOptions {
  timeoutMs?: number
  minIntervalMs?: number
  now?: () => number
}

/**
 * Build a cached, timeout-bound Windows sidecar RSS probe. A watchdog tick
 * faster than `minIntervalMs` reuses the in-flight/last result instead of
 * spawning PowerShell again, and a hung probe resolves `undefined` at the
 * timeout so it can never wedge the watchdog.
 */
export function createWindowsRssProbe(
  exec: ProbeExec,
  options: WindowsRssProbeOptions = {},
): (pid: number) => Promise<number | undefined> {
  const timeoutMs = options.timeoutMs ?? WINDOWS_RSS_TIMEOUT_MS
  const minIntervalMs = options.minIntervalMs ?? WINDOWS_RSS_MIN_INTERVAL_MS
  const now = options.now ?? Date.now
  const cache = new Map<number, { at: number; value: Promise<number | undefined> }>()
  return (pid: number): Promise<number | undefined> => {
    const at = now()
    const cached = cache.get(pid)
    if (cached !== undefined && at >= cached.at && at - cached.at < minIntervalMs) return cached.value
    if (cache.size > 16) {
      for (const [key, entry] of cache) {
        if (key !== pid && Math.abs(at - entry.at) >= minIntervalMs) cache.delete(key)
      }
    }
    const value = new Promise<number | undefined>((resolve) => {
      let settled = false
      const finish = (rss: number | undefined): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(rss)
      }
      const timer = setTimeout(() => { finish(undefined) }, timeoutMs)
      timer.unref?.()
      Promise.resolve()
        .then(() => exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`]))
        .then(
          (out) => {
            const bytes = Number(out.trim())
            finish(Number.isFinite(bytes) ? bytes / 1024 / 1024 : undefined)
          },
          () => { finish(undefined) },
        )
    })
    cache.set(pid, { at, value })
    return value
  }
}

const defaultWindowsRssProbe = createWindowsRssProbe((file, args) => new Promise<string>((resolve, reject) => {
  execFile(file, [...args], { timeout: WINDOWS_RSS_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
    if (error === null) resolve(stdout)
    else reject(error instanceof Error ? error : new Error('sidecar process error'))
  })
}))

async function defaultReadRss(pid: number): Promise<number | undefined> {
  try {
    if (process.platform === 'linux') {
      const status = await readFile(`/proc/${pid}/status`, 'utf8')
      const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status)
      return match?.[1] === undefined ? undefined : Number(match[1]) / 1024
    }
    if (process.platform === 'darwin') {
      const out = await new Promise<string>((resolve, reject) => execFile('ps', ['-o', 'rss=', '-p', String(pid)], { timeout: 5000 }, (error, stdout) => { if (error === null) resolve(stdout); else reject(error instanceof Error ? error : new Error('sidecar process error')) }))
      const kb = Number(out.trim())
      return Number.isFinite(kb) ? kb / 1024 : undefined
    }
    return await defaultWindowsRssProbe(pid)
  } catch {
    return undefined
  }
}

async function defaultReadCpuTicks(pid: number): Promise<number | undefined> {
  if (process.platform !== 'linux') return undefined
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    const close = stat.lastIndexOf(')')
    const fields = stat.slice(close + 2).trim().split(/\s+/)
    const utime = Number(fields[11])
    const stime = Number(fields[12])
    return Number.isFinite(utime) && Number.isFinite(stime) ? utime + stime : undefined
  } catch {
    return undefined
  }
}

/** Host-singleton ONNX sidecar manager. */
export class SidecarSupervisor {
  private readonly options: SupervisorOptions
  private child: EmbedderChild | undefined
  private state: EmbedderState = 'off'
  private ready = false
  private startPromise: Promise<void> | undefined
  private pending = new Map<number, Pending>()
  private nextId = 1
  private watchdog: ReturnType<typeof setInterval> | undefined
  private lastUsed = 0
  private inflight = 0
  /** Children this supervisor stopped on purpose; their exit is not a crash. */
  private readonly stopped = new WeakSet<EmbedderChild>()
  private crashes: number[] = []
  private circuitUntil = 0
  private lastError: string | undefined
  private lastCrashReason: string | undefined
  private halfOpen = false
  private rssMB: number | undefined
  private sampling = false
  private cpuSample: { ticks: number; at: number } | undefined
  private highCpuSince: number | undefined
  private pressureLowTicks = 0
  private indexing = false
  private indexingDepth = 0
  private disposed = false

  constructor(options: SupervisorOptions) {
    this.options = options
    this.lastUsed = this.now()
  }

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  /** Warn-level lifecycle log for every exit/kill/circuit reason. */
  private log(line: string): void {
    this.options.logger?.(line)
  }

  /** Start the child and load the model. Concurrent callers share one start. */
  async ensureStarted(): Promise<void> {
    if (this.disposed) throw new Error('embedder supervisor is disposed')
    if (this.state === 'circuit-open') {
      if (this.now() < this.circuitUntil) throw new CircuitOpenError(this.circuitUntil)
      // Cooldown elapsed: half-open, allow one trial. A successful start clears
      // the crash window; another failure re-opens the circuit.
      this.state = 'off'
      this.halfOpen = true
    }
    if (this.ready && this.child !== undefined) return
    this.startPromise ??= this.startChild().finally(() => { this.startPromise = undefined })
    await this.startPromise
  }

  private async startChild(): Promise<void> {
    // A stopped child may still be exiting; its late events are ignored once it
    // is replaced, so its open requests are settled here.
    this.rejectPending(new SidecarExitedError('embedder sidecar was replaced'))
    this.state = 'loading'
    const env: NodeJS.ProcessEnv = { ...process.env }
    const child = (this.options.spawn ?? defaultSpawn)(this.options.entry, env)
    this.child = child
    child.on('message', (message: unknown) => { if (this.child === child) this.onMessage(message) })
    child.on('exit', (code: unknown, signal: unknown) => { this.onExit(child, code, signal) })
    child.on('error', (error: unknown) => { if (this.child === child) this.onError(error) })
    if (child.pid !== undefined) {
      try {
        setPriority(child.pid, process.platform === 'win32' ? osConstants.priority.PRIORITY_BELOW_NORMAL : 10)
      } catch {
        // Nice is best-effort; a hosted CI may forbid it.
      }
    }
    this.startWatchdog()
    const request: SidecarRequest = { id: this.nextId++, type: 'init', model: this.options.model }
    try {
      await this.request(request, this.options.loadTimeoutMs ?? 60_000)
    } catch (error) {
      // A child that answers the load with an error stays alive. Stop it and
      // count the failure, or every retry would leave another process behind.
      if (this.child === child && !this.stopped.has(child)) {
        this.crash(error instanceof Error ? error.message : 'model load failed')
      }
      throw error
    }
    this.ready = true
    this.state = 'ready'
    this.lastUsed = this.now()
    if (this.halfOpen) {
      this.halfOpen = false
      this.crashes = []
      this.circuitUntil = 0
      this.log('embedder circuit half-open trial succeeded; crash window reset')
    }
  }

  private startWatchdog(): void {
    this.stopWatchdog()
    this.watchdog = setInterval(() => { void this.sample() }, this.options.watchdogIntervalMs ?? 1000)
    const timer = this.watchdog as unknown as { unref?: () => void }
    timer.unref?.()
  }

  private stopWatchdog(): void {
    if (this.watchdog !== undefined) clearInterval(this.watchdog)
    this.watchdog = undefined
  }

  private async sample(): Promise<void> {
    const child = this.child
    if (this.sampling || child?.pid === undefined) return
    this.sampling = true
    try {
      const pid = child.pid
      const rss = await (this.options.readRss ?? defaultReadRss)(pid)
      if (this.child !== child) return
      if (rss !== undefined) {
        this.rssMB = rss
        if (rss > this.options.maxRssMB + (this.options.rssGraceMB ?? 0)) {
          this.crash(`rss ceiling: ${rss.toFixed(0)} MB > ${this.options.maxRssMB} MB`)
          return
        }
      }
      if (this.disposed) return
      if (!this.indexing) {
        const ticks = await (this.options.readCpuTicks ?? defaultReadCpuTicks)(pid)
        if (this.child !== child) return
        if (ticks !== undefined) {
          const at = this.now()
          if (this.cpuSample !== undefined) {
            const seconds = (at - this.cpuSample.at) / 1000
            const percent = seconds > 0 ? ((ticks - this.cpuSample.ticks) / 100) / seconds * 100 : 0
            if (percent >= 90) {
              this.highCpuSince ??= at
              if (at - this.highCpuSince > 60_000) {
                this.crash(`CPU watchdog: ${percent.toFixed(0)}% for over 60 s`)
                return
              }
            } else {
              this.highCpuSince = undefined
            }
          }
          this.cpuSample = { ticks, at }
        }
      }
      if (this.state === 'ready' && this.inflight === 0) {
        if (this.options.idleUnloadSec > 0 && this.now() - this.lastUsed > this.options.idleUnloadSec * 1000) {
          this.unload()
          return
        }
        if (this.options.expectedRssMB !== undefined) {
          const pressure = await (this.options.readPressure ?? readHostPressure)()
          if (this.child !== child) return
          if (pressure !== undefined) {
            const decision = decideUnload(pressure, this.options.expectedRssMB, this.options.pressurePolicy)
            if (!decision.allow) {
              // Hysteresis: a single noisy sample must not unload a warm model.
              this.pressureLowTicks += 1
              if (this.pressureLowTicks >= Math.max(1, this.options.pressureUnloadTicks ?? 3)) {
                this.options.logger?.(`embedder unload: ${decision.reason}`)
                this.lastError = decision.reason
                this.pressureLowTicks = 0
                this.unload()
                return
              }
            } else {
              this.pressureLowTicks = 0
            }
          }
        }
      }
    } finally {
      this.sampling = false
    }
  }

  private onMessage(message: unknown): void {
    if (typeof message !== 'object' || message === null) return
    const reply = message as SidecarReply
    if (typeof reply.id !== 'number') return
    if (reply.id === -1) {
      this.lastError = reply.type === 'error' ? reply.message : 'sidecar failure'
      this.crash(this.lastError)
      return
    }
    const pending = this.pending.get(reply.id)
    if (pending === undefined) return
    this.pending.delete(reply.id)
    clearTimeout(pending.timer)
    if (reply.type === 'error') pending.reject(new Error(reply.message))
    else pending.resolve(reply)
  }

  private onExit(child: EmbedderChild, code: unknown, signal: unknown): void {
    const expected = this.stopped.has(child)
    if (this.child !== child) {
      this.log(`embedder sidecar exit (code=${String(code)}, signal=${String(signal)}, expected=${String(expected)})`)
      return
    }
    this.child = undefined
    this.ready = false
    this.stopWatchdog()
    this.cpuSample = undefined
    this.highCpuSince = undefined
    this.pressureLowTicks = 0
    this.rssMB = undefined
    this.rejectPending(new SidecarExitedError(`embedder sidecar exited (code ${String(code)}, signal ${String(signal)})`))
    this.log(`embedder sidecar exit (code=${String(code)}, signal=${String(signal)}, expected=${String(expected)})`)
    if (expected) {
      if (this.state !== 'circuit-open') this.state = 'off'
      return
    }
    const reason = `sidecar exited (code ${String(code)}, signal ${String(signal)})`
    this.lastCrashReason = reason
    this.lastError = reason
    this.recordCrash()
  }

  private onError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    this.lastCrashReason = message
    this.lastError = message
    this.log(`embedder sidecar error: ${message}`)
    this.crash(message)
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      clearTimeout(pending.timer)
      pending.reject(error)
    }
  }

  private recordCrash(): void {
    const now = this.now()
    this.crashes = this.crashes.filter(at => now - at < CRASH_WINDOW_MS)
    this.crashes.push(now)
    if (this.crashes.length >= 3) {
      this.circuitUntil = now + CIRCUIT_MS
      this.state = 'circuit-open'
      this.halfOpen = false
      this.lastError = `circuit open after ${this.crashes.length} crashes in 10 minutes`
      this.log(`embedder circuit open until ${new Date(this.circuitUntil).toISOString()} after ${this.crashes.length} crashes; last crash: ${this.lastCrashReason ?? 'unknown'}`)
      this.terminate()
    } else {
      this.state = 'off'
    }
  }

  private crash(reason: string): void {
    this.lastCrashReason = reason
    this.lastError = reason
    this.log(`embedder crash: ${reason}`)
    this.terminate()
    this.recordCrash()
  }

  private terminate(): void {
    if (this.child === undefined) return
    this.stopped.add(this.child)
    // A stopped child must not serve another request while it exits.
    this.ready = false
    try {
      this.child.kill('SIGKILL')
    } catch {
      // Exit already observed.
    }
  }

  private request(request: SidecarRequest, timeoutMs: number): Promise<SidecarReply> {
    const child = this.child
    if (child === undefined) return Promise.reject(new SidecarExitedError('embedder sidecar is not running'))
    return new Promise<SidecarReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(request.id)
        reject(new EmbedRequestTimeoutError(`embed request timed out after ${timeoutMs} ms`))
        this.crash(`request timeout after ${timeoutMs} ms`)
      }, timeoutMs)
      const entry: Pending = { resolve, reject, timer }
      this.pending.set(request.id, entry)
      try {
        child.send(request, (error: Error | null) => {
          if (error === null) return
          this.pending.delete(request.id)
          clearTimeout(timer)
          reject(new SidecarExitedError(error.message))
        })
      } catch (error) {
        this.pending.delete(request.id)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error('sidecar process error'))
      }
    })
  }

  /** Run one watchdog pass immediately (tests and diagnostics). */
  async checkNow(): Promise<void> {
    await this.sample()
  }

  /** Whether the sidecar is warm. Never starts it. */
  isReady(): boolean {
    return this.ready
  }

  /** Mark bulk indexing so the CPU watchdog does not mistake it for a hang (nested calls ref-count). */
  setIndexing(indexing: boolean): void {
    if (indexing) this.indexingDepth += 1
    else this.indexingDepth = Math.max(0, this.indexingDepth - 1)
    this.indexing = this.indexingDepth > 0
    if (this.ready) this.state = this.indexing ? 'indexing' : 'ready'
  }

  /** Quantized embeddings for one batch group; splits at `batchSize`. */
  async embed(texts: readonly string[], kind: EmbedKind): Promise<Int8Vector[]> {
    if (texts.length === 0) return []
    await this.ensureStarted()
    this.lastUsed = this.now()
    this.inflight += 1
    try {
      const out: Int8Vector[] = []
      const batchSize = this.options.model.batchSize
      for (let start = 0; start < texts.length; start += batchSize) {
        const slice = texts.slice(start, start + batchSize)
        const reply = await this.request({ id: this.nextId++, type: 'embed', texts: slice, kind }, this.options.requestTimeoutMs)
        if (reply.type !== 'vectors') throw new Error(`unexpected reply ${reply.type}`)
        out.push(...reply.vectors)
      }
      return out
    } finally {
      this.inflight -= 1
      this.lastUsed = this.now()
    }
  }

  /** Unload the child, returning RSS to zero. Safe to call when off. */
  unload(): void {
    if (this.child === undefined) {
      this.state = 'off'
      return
    }
    try {
      this.child.send({ id: this.nextId++, type: 'shutdown' } satisfies SidecarRequest)
    } catch {
      // Fall through to kill.
    }
    this.terminate()
    this.state = 'off'
  }

  /** Stop permanently and clear every timer/pending request. */
  dispose(): void {
    this.disposed = true
    this.stopWatchdog()
    this.rejectPending(new SidecarExitedError('embedder supervisor disposed'))
    this.terminate()
    this.child = undefined
    this.ready = false
    this.state = 'off'
  }

  /** Current status for the Context Insights panel and diagnostics. */
  status(): EmbedderStatus {
    // After cooldown the circuit is half-open (a trial is allowed); report it
    // as off rather than staying circuit-open.
    const cooldownElapsed = this.state === 'circuit-open' && this.now() >= this.circuitUntil
    const state = cooldownElapsed ? 'off' : this.state
    return {
      state,
      modelId: this.options.modelId,
      tier: this.options.tier,
      reason: this.options.reason,
      rssMB: this.rssMB,
      pid: this.child?.pid,
      circuitUntil: state === 'circuit-open' ? this.circuitUntil : undefined,
      circuitOpenUntil: state === 'circuit-open' ? this.circuitUntil : undefined,
      crashCount: this.crashes.length,
      lastError: this.lastError,
      lastCrashReason: this.lastCrashReason,
    }
  }
}

// Keep the ChildProcess type referenced for consumers that narrow fork().
export type { ChildProcess }
