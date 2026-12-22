/**
 * Host resource-pressure policy for the embedder (D3 §10, D4 Phase 4b).
 *
 * The embedder must never load a model the device cannot afford, must unload
 * early when RAM runs low, and must defer bulk indexing on battery or while
 * the host is busy. Every probe is injectable so each platform branch and each
 * threshold is testable with canned input; the defaults read the OS directly
 * and always fail open (a probe error never blocks a load by itself).
 *
 * @module @deepseek-ai/dsh-embedder/pressure
 */

import { execFile } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { cpus, freemem, loadavg } from 'node:os'
import { join } from 'node:path'

/** Facts a pressure decision needs. Absent values mean "unknown". */
export interface HostPressure {
  /** Available/usable physical memory in MB. */
  availableMB?: number | undefined
  /** 1-minute load average. */
  load1?: number | undefined
  /** Logical processor count. */
  cores?: number | undefined
  /** True when the device is running on battery. */
  onBattery?: boolean | undefined
  /** True when the OS reports low-power mode. */
  lowPower?: boolean | undefined
}

/** Injectable probes for {@link readHostPressure}. */
export interface PressureIo {
  platform: string
  readFile: (path: string) => Promise<string>
  readdir: (path: string) => Promise<string[]>
  exec: (file: string, args: readonly string[]) => Promise<string>
  loadavg: () => number[]
  cpuCount: () => number
  /** In-process free physical memory in bytes (Windows memory pressure; never spawns a shell). */
  freemem?: () => number
  /** Clock override for the cached Windows battery probe (tests). */
  now?: () => number
  /** Timeout bound for an external PowerShell probe (default 5 s). */
  powerShellTimeoutMs?: number
  /** Minimum interval between external PowerShell probes (default 10 s). */
  powerShellIntervalMs?: number
}

/** Timeout bound for an external Windows PowerShell probe. */
export const WINDOWS_PROBE_TIMEOUT_MS = 5000
/** Minimum interval between repeated Windows PowerShell probes (battery/fallback). */
export const WINDOWS_PROBE_INTERVAL_MS = 10_000

const DEFAULT_IO: PressureIo = {
  platform: process.platform,
  readFile: path => readFile(path, 'utf8'),
  readdir: path => readdir(path),
  exec: (file, args) => new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: WINDOWS_PROBE_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      if (error !== null) reject(error instanceof Error ? error : new Error('pressure probe failed'))
      else resolve(stdout)
    })
  }),
  loadavg: () => loadavg(),
  cpuCount: () => cpus().length,
  freemem: () => freemem(),
  now: () => Date.now(),
}

/** Resolve with the task's result, or undefined after `timeoutMs` (never rejects, never hangs). */
export function withProbeTimeout<T>(task: () => Promise<T>, timeoutMs: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    let settled = false
    const finish = (value: T | undefined): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => { finish(undefined) }, timeoutMs)
    timer.unref?.()
    Promise.resolve().then(task).then(
      (value) => { finish(value) },
      () => { finish(undefined) },
    )
  })
}

const windowsProbeCache = new WeakMap<PressureIo, Map<string, { at: number; value: Promise<string | undefined> }>>()

/**
 * Cache and timeout-bound one external Windows PowerShell probe per `PressureIo`
 * instance so a fast poll loop can never spawn PowerShell repeatedly or hang.
 */
function cachedWindowsProbe(io: PressureIo, key: string, args: readonly string[]): Promise<string | undefined> {
  const now = (io.now ?? Date.now)()
  const interval = io.powerShellIntervalMs ?? WINDOWS_PROBE_INTERVAL_MS
  let entries = windowsProbeCache.get(io)
  if (entries === undefined) {
    entries = new Map()
    windowsProbeCache.set(io, entries)
  }
  const cached = entries.get(key)
  if (cached !== undefined && now >= cached.at && now - cached.at < interval) return cached.value
  const value = withProbeTimeout(
    () => io.exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', ...args]),
    io.powerShellTimeoutMs ?? WINDOWS_PROBE_TIMEOUT_MS,
  )
  entries.set(key, { at: now, value })
  return value
}

/** Parse Linux `/proc/meminfo` into available megabytes. */
export function parseAvailableMeminfo(text: string): number | undefined {
  const match = /^MemAvailable:\s+(\d+)\s*kB$/im.exec(text)
  if (match?.[1] === undefined) return undefined
  return Math.round(Number(match[1]) / 1024)
}

/**
 * Parse macOS `vm_stat` plus the page size reported on its first line.
 * "Available" is the sum of free and inactive pages, the closest analogue of
 * Linux MemAvailable for a load decision.
 */
export function parseDarwinVmStat(text: string): number | undefined {
  const pageSize = /page size of (\d+) bytes/im.exec(text)
  const size = pageSize?.[1] === undefined ? 4096 : Number(pageSize[1])
  const value = (label: string): number => {
    const match = new RegExp(`^${label}:\\s+(\\d+)\\.`, 'm').exec(text)
    return match?.[1] === undefined ? 0 : Number(match[1])
  }
  const pages = value('Pages free') + value('Pages inactive')
  if (pages === 0) return undefined
  return Math.round((pages * size) / 1024 / 1024)
}

/** Parse macOS `pmset -g batt` for battery/low-power state. */
export function parseDarwinPower(text: string): { onBattery?: boolean; lowPower?: boolean } {
  const onBattery = /Battery Power/i.test(text)
  const lowPower = /low power|LowPowerMode\s*1/i.test(text)
  return {
    ...onBattery ? { onBattery } : {},
    ...lowPower ? { lowPower } : {},
  }
}

/** Parse Linux `/sys/class/power_supply/*` `status` values. */
export function parseLinuxPower(statuses: readonly string[]): { onBattery?: boolean; lowPower?: boolean } {
  const online = statuses.some(status => /^Charging|Full$/i.test(status.trim()))
  const discharging = statuses.some(status => /^Discharging$/i.test(status.trim()))
  // A device with no battery is desktop-powered, never "on battery".
  if (!online && !discharging) return {}
  return discharging ? { onBattery: true } : { onBattery: false }
}

/** Parse Windows CIM free physical memory in KB into megabytes. */
export function parseWindowsFreeMemory(text: string): number | undefined {
  const match = /(\d+)/.exec(text.trim())
  if (match?.[1] === undefined) return undefined
  return Math.round(Number(match[1]) / 1024)
}

/** Parse Windows `Win32_Battery` status (2 = on AC, other = discharging). */
export function parseWindowsBattery(text: string): { onBattery?: boolean } {
  const number = Number((/(\d+)/.exec(text) ?? [])[1])
  if (!Number.isFinite(number)) return {}
  return { onBattery: number !== 2 }
}

/** Read the platform's pressure facts. A failing probe yields an unknown field. */
export async function readHostPressure(io: PressureIo = DEFAULT_IO): Promise<HostPressure> {
  const pressure: HostPressure = {
    load1: io.loadavg()[0],
    cores: io.cpuCount(),
  }
  const safe = async <T>(task: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await task()
    } catch {
      return undefined
    }
  }
  if (io.platform === 'linux') {
    const meminfo = await safe(() => io.readFile('/proc/meminfo'))
    if (meminfo !== undefined) pressure.availableMB = parseAvailableMeminfo(meminfo)
    const supplies = await safe(() => io.readdir('/sys/class/power_supply'))
    if (supplies !== undefined) {
      const statuses: string[] = []
      for (const supply of supplies) {
        const status = await safe(() => io.readFile(join('/sys/class/power_supply', supply, 'status')))
        if (status !== undefined) statuses.push(status)
      }
      Object.assign(pressure, parseLinuxPower(statuses))
    }
  } else if (io.platform === 'darwin') {
    const vmStat = await safe(() => io.exec('vm_stat', []))
    if (vmStat !== undefined) pressure.availableMB = parseDarwinVmStat(vmStat)
    const pmset = await safe(() => io.exec('pmset', ['-g', 'batt']))
    if (pmset !== undefined) Object.assign(pressure, parseDarwinPower(pmset))
  } else if (io.platform === 'win32') {
    // Host memory pressure comes from the in-process OS counters, so the
    // watchdog tick never spawns PowerShell for RAM. Only the fallback (a
    // fixture without freemem) and battery state use a cached, timeout-bounded
    // PowerShell probe.
    if (io.freemem !== undefined) {
      pressure.availableMB = Math.round(io.freemem() / 1024 / 1024)
    } else {
      const free = await cachedWindowsProbe(io, 'free-memory', [
        '(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory',
      ])
      if (free !== undefined) pressure.availableMB = parseWindowsFreeMemory(free)
    }
    const battery = await cachedWindowsProbe(io, 'battery', [
      '(Get-CimInstance Win32_Battery).BatteryStatus',
    ])
    if (battery !== undefined) Object.assign(pressure, parseWindowsBattery(battery))
  }
  return pressure
}

/** Thresholds that gate loading, unloading and bulk indexing. */
export interface PressurePolicy {
  /** Available RAM must exceed `expectedRssMB * ramMultiplier + ramMarginMB`. */
  ramMultiplier: number
  /** Fixed headroom above the model's expected peak. */
  ramMarginMB: number
  /** Unload when available RAM drops below `expectedRssMB + ramMarginMB`. */
  unloadFactor: number
  /** Defer bulk indexing when `load1 / cores` exceeds this. */
  maxLoadRatio: number
  /** Defer bulk indexing while the device is on battery. */
  deferOnBattery: boolean
}

/** Shipped policy defaults; every value is overridable through settings. */
export const DEFAULT_PRESSURE_POLICY: PressurePolicy = {
  ramMultiplier: 2,
  ramMarginMB: 512,
  unloadFactor: 1,
  maxLoadRatio: 0.8,
  deferOnBattery: true,
}

/** One gate decision with a stable reason for Context Insights. */
export interface PressureDecision {
  allow: boolean
  reason?: string
}

/**
 * Whether it is safe to cold-load the model now.
 * @param pressure - host facts.
 * @param expectedRssMB - the model's expected peak RSS.
 * @param policy - thresholds.
 */
export function decideLoad(
  pressure: HostPressure,
  expectedRssMB: number,
  policy: PressurePolicy = DEFAULT_PRESSURE_POLICY,
): PressureDecision {
  if (pressure.availableMB === undefined) return { allow: true }
  const need = Math.round(expectedRssMB * policy.ramMultiplier + policy.ramMarginMB)
  if (pressure.availableMB < need) {
    return { allow: false, reason: `available RAM ${pressure.availableMB} MB < required ${need} MB` }
  }
  return { allow: true }
}

/**
 * Whether a loaded model should be unloaded early because RAM is running low.
 * @param pressure - host facts.
 * @param expectedRssMB - the model's expected peak RSS.
 * @param policy - thresholds.
 */
export function decideUnload(
  pressure: HostPressure,
  expectedRssMB: number,
  policy: PressurePolicy = DEFAULT_PRESSURE_POLICY,
): PressureDecision {
  if (pressure.availableMB === undefined) return { allow: true }
  const floor = Math.round(expectedRssMB * policy.unloadFactor + policy.ramMarginMB)
  if (pressure.availableMB < floor) {
    return { allow: false, reason: `RAM pressure: available ${pressure.availableMB} MB < ${floor} MB` }
  }
  return { allow: true }
}

/**
 * Whether a bulk indexing pass may start. Never starts while a turn streams.
 * @param pressure - host facts.
 * @param streaming - whether a model turn is streaming right now.
 * @param policy - thresholds.
 */
export function decideBulkIndex(
  pressure: HostPressure,
  streaming: boolean,
  policy: PressurePolicy = DEFAULT_PRESSURE_POLICY,
): PressureDecision {
  if (streaming) return { allow: false, reason: 'a turn is streaming' }
  if (policy.deferOnBattery && pressure.onBattery === true) return { allow: false, reason: 'on battery' }
  if (pressure.lowPower === true) return { allow: false, reason: 'low-power mode' }
  if (pressure.load1 !== undefined && pressure.cores !== undefined && pressure.cores > 0) {
    if (pressure.load1 / pressure.cores > policy.maxLoadRatio) {
      return { allow: false, reason: `host busy (load1 ${pressure.load1.toFixed(2)} / ${pressure.cores} cores)` }
    }
  }
  return { allow: true }
}
