/**
 * Attach state for the Web surface (fork): the serving instance records its
 * authenticated loopback URL at readiness, and a later `dsh web` reads it
 * before booting to attach to the running instance instead of starting a
 * second server that would fail on the occupied port. The file is written
 * atomically with mode 0600 and removed on clean exit only by the process
 * that recorded itself.
 *
 * A record is only trustworthy while its pid is alive, still names a Harness
 * process, and its listener answers. Claiming the record checks all three,
 * gives a managed service priority over an unmanaged instance, keeps a slow
 * live owner's record across a few failed probes, and serializes concurrent
 * claims through a short-lived lock file taken only when a write is needed.
 * @module @deepseek-ai/dsh-web-app/state
 */

import { randomBytes } from 'node:crypto'
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

const execFileAsync = promisify(execFile)

/** One serving instance's record, as stored in {@link webStatePath}. */
export interface WebInstanceState {
  /** Authenticated loopback URL (`?token=` included). */
  url: string
  /** Host the instance listens on, as probed by attach. */
  host: string
  /** Bound port; an OS-assigned port when `--port 0` was used. */
  port: number
  /** Serving process id, for staleness detection. */
  pid: number
  /** ISO timestamp of readiness. */
  startedAt: string
  /** True when the instance runs under the managed background service. */
  managed?: boolean
  /** Explicit stick PC identity that wrote the record; normal installs omit it. */
  machine?: string
}

/** State directory and file name, relative to `$DSH_HOME`. */
const STATE_DIR = 'state'
const STATE_FILE = 'web-url.json'
/** How long a claim waits for another claimer's lock before giving up. */
const LOCK_WAIT_MS = 1_500
/** A lock file older than this belongs to a crashed claimer. */
const LOCK_STALE_MS = 10_000
/** Stale temporary files older than this are removed even without a dead pid. */
const TEMP_STALE_MS = 60_000
/** Probe timeout for an existing record's listener. */
const PROBE_TIMEOUT_MS = 500
/**
 * Windows can take over 5 s to answer the first process query. The queries use
 * [wmisearcher]: cmdlets like Get-CimInstance load modules, 18-37 s on Windows ARM.
 */
const PROCESS_PROBE_TIMEOUT_MS = 20_000
/** How long a process-command-line result is reused for the same pid/record. */
const HARNESS_CACHE_TTL_MS = 10_000
/** Consecutive failed probes before a live Harness pid loses its record. */
const UNRESPONSIVE_CHECKS = 3
/** How long two unmanaged instances are kept from swapping a record back. */
const HANDOFF_HOLD_MS = 30_000

/**
 * Absolute path of the attach state file.
 * @param home - DSH home override for tests; defaults to the resolved home.
 * @returns the state file path.
 */
export function webStatePath(home?: string): string {
  return join(home ?? resolveDshHome(), STATE_DIR, STATE_FILE)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validate one parsed attach record. */
function instanceOf(value: unknown): WebInstanceState | undefined {
  if (!isRecord(value)) return undefined
  const { url, host, port, pid, startedAt, managed, machine } = value
  if (typeof url !== 'string' || url === '' || typeof host !== 'string' || host === '') return undefined
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined
  if (typeof startedAt !== 'string') return undefined
  if (managed !== undefined && typeof managed !== 'boolean') return undefined
  if (machine !== undefined && (typeof machine !== 'string' || machine === '')) return undefined
  return {
    url, host, port, pid, startedAt,
    ...(managed === undefined ? {} : { managed }),
    ...(machine === undefined ? {} : { machine }),
  }
}

/**
 * Parse a raw attach record, rejecting anything malformed.
 * @param raw - file contents.
 * @returns the validated record, or undefined.
 */
export function parseWebInstanceState(raw: string): WebInstanceState | undefined {
  try {
    return instanceOf(JSON.parse(raw) as unknown)
  } catch {
    return undefined
  }
}

/**
 * Read the attach record synchronously; absent or malformed reads as undefined.
 * @param home - DSH home override for tests.
 * @returns the validated record, or undefined.
 */
export function readWebStateSync(home?: string): WebInstanceState | undefined {
  try {
    return parseWebInstanceState(readFileSync(webStatePath(home), 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Whether a process with this id exists. `EPERM` still proves existence.
 * @param pid - process id.
 * @returns true when the process is alive.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Injected process probe seams (tests). */
export interface ProcessCheckDeps {
  /** Whether the pid exists; defaults to {@link isPidAlive}. */
  isPidAlive?: ((pid: number) => boolean) | undefined
  /** Async command-line reader; defaults to the platform probe. */
  readCommandLine?: ((pid: number) => Promise<string | undefined>) | undefined
  /** Clock for the harness-process cache. */
  now?: (() => number) | undefined
  /** Cache identity (pid plus record); defaults to the pid alone. */
  cacheKey?: string | undefined
  /** Platform override (tests); defaults to the running platform. */
  platform?: NodeJS.Platform | undefined
}

interface HarnessCacheEntry {
  readonly value: boolean
  readonly expiresAt: number
}

const harnessCache = new Map<string, HarnessCacheEntry>()
const unresponsiveChecks = new Map<string, number>()
const handoffHold = new Map<string, number>()

/**
 * Reset in-memory liveness caches and retry counters (tests).
 */
export function resetWebStateLivenessState(): void {
  harnessCache.clear()
  unresponsiveChecks.clear()
  handoffHold.clear()
}

async function runCommandLine(
  command: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(command, [...args], {
      encoding: 'utf8',
      timeout: PROCESS_PROBE_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      ...env === undefined ? {} : { env },
    })
    const line = stdout.trim()
    return line === '' ? undefined : line
  } catch {
    return undefined
  }
}

/** Read a process command line asynchronously so a busy Host never blocks. */
async function readProcessCommandLine(pid: number, platform: NodeJS.Platform): Promise<string | undefined> {
  if (platform === 'win32') {
    // PowerShell writes its startup-profile cache under LOCALAPPDATA. Point
    // that at the temporary folder for this probe so the cache never lands in
    // the PC user's folder (on the stick, TEMP is the stick's own folder).
    const cache = join(tmpdir(), 'dsh-powershell-cache')
    await mkdir(cache, { recursive: true })
    const line = await runCommandLine('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `([wmisearcher]'SELECT CommandLine FROM Win32_Process WHERE ProcessId=${String(pid)}').Get() | ForEach-Object { $_.CommandLine }`,
    ], { ...process.env, LOCALAPPDATA: cache })
    if (line !== undefined) return line
    return undefined
  }
  try {
    const line = (await readFile(`/proc/${String(pid)}/cmdline`, 'utf8')).replaceAll('\0', ' ').trim()
    /* v8 ignore next -- a kernel/zombie process has an empty command line */
    if (line !== '') return line
  } catch {
    // macOS has no procfs; fall through to ps.
  }
  if (platform === 'darwin') {
    return await runCommandLine('ps', ['-p', String(pid), '-o', 'command='])
  }
  return undefined
}

/** Match one process command line against the Harness launch patterns. */
export function isHarnessCommandLine(command: string): boolean {
  const normalized = command.toLowerCase().replaceAll('\\', '/')
  if (/(?:^|[\/\s"'])apps\/cli\//u.test(normalized)) return true
  if (/(?:^|[\/\s"'])dsh-desktop-host\//u.test(normalized)) return true
  if (/(?:^|[\/\s"'])(?:apps\/)?desktop-host\/lib\/(?:index|cli)\.js(?:\s|$)/u.test(normalized)) return true
  const isNode = /(?:^|[\/\s"'])(?:node|node\.exe|electron|electron\.exe)(?:\s|$)/u.test(normalized)
  if (isNode && /(?:^|[\/\s"'])bin\.js(?:\s|$)/u.test(normalized)) return true
  if (/(?:^|\s)--profile\s+web(?:\s|$)/u.test(normalized)) return true
  if (/(?:^|[\/\s"'])dsh(?:\.m?js|\.cmd)?(?:\s|$)/u.test(normalized)) return true
  return false
}

/**
 * Whether the live pid still names a Harness process rather than a recycled
 * pid. The platform probe is asynchronous, bounded, and cached per pid and
 * record; an unreadable command line is treated as ours so a live owner is
 * never stolen by suspicion alone.
 * @param pid - the recorded process id.
 * @param deps - injected probe seams for tests.
 * @returns false only when the command line proves it is another program.
 */
export async function isHarnessProcess(pid: number, deps: ProcessCheckDeps = {}): Promise<boolean> {
  if (!(deps.isPidAlive ?? isPidAlive)(pid)) return false
  if (pid === process.pid) return true
  const key = deps.cacheKey ?? `pid:${String(pid)}`
  const now = (deps.now ?? Date.now)()
  const cached = harnessCache.get(key)
  if (cached !== undefined && cached.expiresAt > now) return cached.value
  const platform = deps.platform ?? process.platform
  const command = await (deps.readCommandLine ?? ((target: number) => readProcessCommandLine(target, platform)))(pid)
  /* v8 ignore next -- an unreadable command line stays conservative */
  if (command === undefined) return true
  const result = isHarnessCommandLine(command)
  harnessCache.set(key, { value: result, expiresAt: now + HARNESS_CACHE_TTL_MS })
  return result
}

/**
 * Whether the current process is the directly started managed background
 * service. systemd marks its directly exec'd main process with
 * `SYSTEMD_EXEC_PID=<pid>` (children inherit the parent's id); launchd marks
 * its direct child with a non-zero `XPC_SERVICE_NAME` and parent pid 1; the
 * Windows supervisor sets its marker plus its own pid so inherited copies in
 * children or terminals do not qualify.
 * @param input - platform, environment, pid, and parent pid overrides (tests).
 * @returns true only for the managed service's directly spawned process.
 */
export function isManagedServiceProcess(input: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  pid?: number
  ppid?: number
} = {}): boolean {
  const platform = input.platform ?? process.platform
  const env = input.env ?? process.env
  const pid = input.pid ?? process.pid
  const ppid = input.ppid ?? process.ppid
  if (platform === 'linux') {
    return typeof env.SYSTEMD_EXEC_PID === 'string' && env.SYSTEMD_EXEC_PID.trim() === String(pid)
  }
  if (platform === 'darwin') {
    const service = env.XPC_SERVICE_NAME?.trim() ?? ''
    return service !== '' && service !== '0' && ppid === 1
  }
  if (platform === 'win32') {
    return env.DSH_WEB_MANAGED === '1'
      && typeof env.DSH_WEB_SUPERVISOR_PID === 'string'
      && env.DSH_WEB_SUPERVISOR_PID.trim() === String(ppid)
  }
  return false
}

/**
 * Turn a wildcard bind address into the matching loopback address a local
 * probe or client can connect to.
 * @param host - recorded host.
 * @returns the probe host, loopback for `0.0.0.0` / `::`.
 */
export function loopbackProbeHost(host: string): string {
  const trimmed = host.trim()
  const lower = trimmed.toLowerCase()
  if (lower === '0.0.0.0' || lower === '*' || lower === '::0') return '127.0.0.1'
  if (lower === '::' || lower === '[::]' || lower === '0:0:0:0:0:0:0:0' || lower === '[0:0:0:0:0:0:0:0]') return '::1'
  return trimmed
}

/** One HTTP request to the recorded endpoint; any response proves a listener. */
function defaultProbe(record: WebInstanceState): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: boolean): void => {
      /* v8 ignore next -- error and timer can race after destroy */
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    let protocol = 'http:'
    try {
      protocol = new URL(record.url).protocol
    } catch {
      // Fall back to plain HTTP for a malformed url; the host/port still decides.
    }
    /* v8 ignore next -- local HTTPS listeners are probed by the same rule */
    const request = protocol === 'https:' ? httpsRequest : httpRequest
    const call = request({
      host: loopbackProbeHost(record.host),
      port: record.port,
      path: '/',
      method: 'HEAD',
      /* v8 ignore next -- self-signed local HTTPS certificates still prove a listener */
      ...(protocol === 'https:' ? { rejectUnauthorized: false } : {}),
    }, (response) => {
      response.resume()
      finish(true)
    })
    const timer = setTimeout(() => { call.destroy(); finish(false) }, PROBE_TIMEOUT_MS)
    timer.unref()
    call.once('error', () => { finish(false) })
    call.end()
  })
}

/** Injected seams for record liveness checks (tests). */
export interface WebStateLivenessDeps {
  isPidAlive?: (pid: number) => boolean
  isHarnessProcess?: (pid: number) => boolean | Promise<boolean>
  probe?: (record: WebInstanceState) => Promise<boolean>
  readCommandLine?: (pid: number) => Promise<string | undefined>
  now?: () => number
  cacheKey?: string
}

/** What one owner check proved. */
export interface WebStateOwnerCheck {
  readonly pidAlive: boolean
  readonly harness: boolean
  readonly answering: boolean
}

/**
 * Check whether a record names a live, answering Harness instance.
 * @param record - parsed record to check.
 * @param deps - injected liveness seams for tests.
 * @returns the three independent facts.
 */
export async function checkWebStateProcess(
  record: WebInstanceState,
  deps: WebStateLivenessDeps = {},
): Promise<{ readonly pidAlive: boolean; readonly harness: boolean }> {
  // Only the stick uses the explicit PC identity: a record written on another
  // PC names a PID that may exist here by chance. Normal installs ignore it.
  const identity = stickPcIdentity()
  if (record.machine !== undefined && identity !== undefined && record.machine !== identity) {
    return { pidAlive: false, harness: false }
  }
  const alive = (deps.isPidAlive ?? isPidAlive)(record.pid)
  if (!alive) return { pidAlive: false, harness: false }
  const harness = deps.isHarnessProcess !== undefined
    ? await deps.isHarnessProcess(record.pid)
    : await isHarnessProcess(record.pid, {
      isPidAlive: deps.isPidAlive,
      readCommandLine: deps.readCommandLine,
      now: deps.now,
      cacheKey: deps.cacheKey ?? `record:${String(record.pid)}:${record.startedAt}:${record.host}:${String(record.port)}:${record.url}`,
    })
  return { pidAlive: true, harness }
}

/**
 * Whether a record names a live Harness process, without probing its listener.
 * A busy/slow Harness stays usable; the caller's real connection decides.
 * @param record - parsed record to check.
 * @param deps - injected liveness seams for tests.
 * @returns true only when the recorded pid is alive and is a Harness.
 */
export async function isWebStateProcessLive(
  record: WebInstanceState,
  deps: WebStateLivenessDeps = {},
): Promise<boolean> {
  const check = await checkWebStateProcess(record, deps)
  return check.pidAlive && check.harness
}

/**
 * Check whether a record names a live, answering Harness instance.
 * @param record - parsed record to check.
 * @param deps - injected liveness seams for tests.
 * @returns the three independent facts.
 */
export async function checkWebStateOwner(
  record: WebInstanceState,
  deps: WebStateLivenessDeps = {},
): Promise<WebStateOwnerCheck> {
  const processCheck = await checkWebStateProcess(record, deps)
  if (!processCheck.pidAlive || !processCheck.harness) return { ...processCheck, answering: false }
  const answering = await (deps.probe ?? defaultProbe)(record)
  return { pidAlive: true, harness: true, answering }
}

/**
 * Whether an existing record names a live, answering Harness instance.
 * @param record - parsed record to check.
 * @param deps - injected liveness seams for tests.
 * @returns true only when the recorded pid is alive, is a Harness, and answers.
 */
export async function isWebStateLive(record: WebInstanceState, deps: WebStateLivenessDeps = {}): Promise<boolean> {
  const check = await checkWebStateOwner(record, deps)
  return check.pidAlive && check.harness && check.answering
}

function sameRecord(left: WebInstanceState, right: WebInstanceState): boolean {
  return left.pid === right.pid
    && left.url === right.url
    && left.host === right.host
    && left.port === right.port
    && (left.managed === true) === (right.managed === true)
    && left.machine === right.machine
}

function recordIdentity(record: WebInstanceState): string {
  return `${String(record.pid)}|${record.startedAt}|${record.host}|${String(record.port)}|${record.url}|${record.managed === true ? 'm' : 'u'}|${record.machine ?? ''}`
}

function handoffKey(path: string, leftPid: number, rightPid: number): string {
  const low = Math.min(leftPid, rightPid)
  const high = Math.max(leftPid, rightPid)
  return `${path}|${String(low)}:${String(high)}`
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

/** Explicit per-PC identity the USB launcher sets for the stick. */
function stickPcIdentity(): string | undefined {
  const value = process.env.DSH_STICK_PC_IDENTITY
  return value !== undefined && value !== '' ? value : undefined
}

/** Re-check a lock file; dead owner, foreign stick identity, or excessive age makes it stale. */
function lockIsStale(lockPath: string): boolean {
  try {
    const info = statSync(lockPath)
    if (Date.now() - info.mtimeMs > LOCK_STALE_MS) return true
    const text = readFileSync(lockPath, 'utf8').trim()
    const [pidText, , identity] = text.split(/\s+/u)
    const currentIdentity = stickPcIdentity()
    if (identity !== undefined && currentIdentity !== undefined && identity !== currentIdentity) return true
    const pid = Number(pidText)
    return !Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)
  } catch {
    /* v8 ignore next 2 -- vanished between probes: let the retry take it */
    return true
  }
}

/** Acquire a short-lived cross-process lock beside the state file. */
async function acquireLock(lockPath: string): Promise<() => void> {
  const identity = stickPcIdentity()
  const token = identity === undefined
    ? `${String(process.pid)} ${randomBytes(6).toString('hex')}\n`
    : `${String(process.pid)} ${randomBytes(6).toString('hex')} ${identity}\n`
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeSync(fd, token)
      } catch {
        /* v8 ignore next -- disk-full lock write; age cleanup still applies */
      } finally {
        closeSync(fd)
      }
      let released = false
      return () => {
        /* v8 ignore next -- release is idempotent */
        if (released) return
        released = true
        try {
          /* v8 ignore next -- content differs only when another cleaner replaced a stale lock */
          if (readFileSync(lockPath, 'utf8') === token) unlinkSync(lockPath)
        } catch { /* v8 ignore next -- already gone */ }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      /* v8 ignore next -- non-EEXIST open failures surface to the caller */
      if (code !== 'EEXIST') throw error
      if (lockIsStale(lockPath)) {
        try { unlinkSync(lockPath) } catch { /* v8 ignore next -- raced another cleaner */ }
        continue
      }
      if (Date.now() >= deadline) throw new Error(`web attach state lock is busy: ${lockPath}`)
      await sleep(15)
    }
  }
}

/** Replace one file atomically, retrying transient Windows replace failures. */
async function replaceFile(temporary: string, path: string): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rename(temporary, path)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException).code
      /* v8 ignore next -- transient Windows replace failures retry */
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw error
      /* v8 ignore next -- transient retry delay */
      await sleep(10 * (attempt + 1))
    }
  }
  /* v8 ignore next -- rename always rejects with an Error */
  throw lastError instanceof Error ? lastError : new Error('web attach state replace failed')
}

/**
 * Record a serving instance's attach state atomically.
 * @param state - the record to write.
 * @param home - DSH home override for tests.
 * @returns a promise that settles when the record is in place.
 */
export async function writeWebState(state: WebInstanceState, home?: string): Promise<void> {
  const path = webStatePath(home)
  const temporary = `${path}.tmp.${String(process.pid)}.${randomBytes(4).toString('hex')}`
  await mkdir(dirname(path), { recursive: true })
  try {
    await writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600, flag: 'wx' })
    await replaceFile(temporary, path)
  } catch (error) {
    try { await unlink(temporary) } catch { /* temp never created or already renamed */ }
    throw error
  }
}

/**
 * Remove stale `web-url.json.tmp.*` leftovers whose owner pid is gone (or
 * whose name carries no pid and whose mtime is old). A live writer's temp is
 * left alone so two instances never delete each other's in-flight write.
 * @param home - DSH home override for tests.
 * @param deps - injected pid liveness seam for tests.
 * @returns the removed file names.
 */
export async function cleanupStaleWebStateTemps(
  home?: string,
  deps: { isPidAlive?: (pid: number) => boolean; now?: number } = {},
): Promise<string[]> {
  const path = webStatePath(home)
  const dir = dirname(path)
  const prefix = `${STATE_FILE}.tmp.`
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const removed: string[] = []
  const alive = deps.isPidAlive ?? isPidAlive
  const now = deps.now ?? Date.now()
  for (const name of names) {
    if (!name.startsWith(prefix)) continue
    const suffix = name.slice(prefix.length)
    const match = /^(\d+)(?:\.|$)/u.exec(suffix)
    const stale = match === null
      ? await isOld(join(dir, name), now)
      : !alive(Number(match[1]))
    if (!stale) continue
    try {
      await unlink(join(dir, name))
      removed.push(name)
    } catch { /* v8 ignore next -- raced another cleaner */ }
  }
  return removed
}

async function isOld(path: string, now: number): Promise<boolean> {
  try {
    const info = await stat(path)
    return now - info.mtimeMs > TEMP_STALE_MS
  } catch {
    /* v8 ignore next -- file vanished between readdir and stat */
    return false
  }
}

/** Options for {@link claimWebState}. */
export interface ClaimWebStateOptions {
  /** DSH home override for tests. */
  home?: string
  /** Injected liveness seams for tests. */
  deps?: WebStateLivenessDeps
  /** Abort the final write when shutdown started while claim was waiting. */
  shouldWrite?: () => boolean
}

/**
 * Claim the attach record for this instance. Existing record rules:
 * - identical to ours: keep it immediately, without touching the disk;
 * - a live, answering Harness owner: keep it, unless ours is the managed
 *   service and the owner is unmanaged (managed priority);
 * - a live Harness pid whose listener only fails temporarily: keep it until
 *   several consecutive checks fail (and avoid unmanaged ping-pong);
 * - missing, malformed, dead, proven non-Harness, or sustained-unresponsive:
 *   take the lock, re-read, and overwrite.
 * @param state - our record.
 * @param options - home, liveness seams, and write guard.
 * @returns `written` when the file now holds our record, else `kept`/`skipped`.
 */
export async function claimWebState(
  state: WebInstanceState,
  options: ClaimWebStateOptions = {},
): Promise<'written' | 'kept' | 'skipped'> {
  const home = options.home
  const path = webStatePath(home)
  const deps = options.deps ?? {}
  const now = deps.now ?? Date.now

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const existing = readWebStateSync(home)
    if (existing !== undefined && sameRecord(existing, state)) return 'kept'
    const evaluatedIdentity = existing === undefined ? undefined : recordIdentity(existing)
    let liveOwner: WebInstanceState | undefined
    if (existing !== undefined && existing.pid !== state.pid) {
      const key = `${path}|${evaluatedIdentity}`
      const check = await checkWebStateOwner(existing, {
        ...deps,
        cacheKey: deps.cacheKey ?? key,
      })
      if (check.pidAlive && check.harness) {
        if (check.answering) {
          unresponsiveChecks.delete(key)
          const managedTakeover = state.managed === true && existing.managed !== true
          if (!managedTakeover) return 'kept'
          liveOwner = existing
        } else {
          const failures = (unresponsiveChecks.get(key) ?? 0) + 1
          unresponsiveChecks.set(key, failures)
          const holdUntil = handoffHold.get(handoffKey(path, existing.pid, state.pid)) ?? 0
          const held = state.managed !== true && existing.managed !== true && now() < holdUntil
          if (failures < UNRESPONSIVE_CHECKS || held) return 'kept'
          liveOwner = existing
        }
      } else {
        unresponsiveChecks.delete(key)
      }
    }

    // A write may be needed: serialize it, then re-read under the lock.
    await mkdir(dirname(path), { recursive: true })
    const release = await acquireLock(`${path}.lock`)
    try {
      const locked = readWebStateSync(home)
      /* v8 ignore next -- another instance took the lock and wrote our exact record */
      if (locked !== undefined && sameRecord(locked, state)) return 'kept'
      const lockedIdentity = locked === undefined ? undefined : recordIdentity(locked)
      /* v8 ignore next -- another instance changed the record while we waited for the lock */
      if (lockedIdentity !== evaluatedIdentity) continue
      if (options.shouldWrite !== undefined && !options.shouldWrite()) return 'skipped'
      await writeWebState(state, home)
      if (evaluatedIdentity !== undefined) unresponsiveChecks.delete(`${path}|${evaluatedIdentity}`)
      if (liveOwner !== undefined && state.managed !== true && liveOwner.managed !== true) {
        handoffHold.set(handoffKey(path, liveOwner.pid, state.pid), now() + HANDOFF_HOLD_MS)
      }
      return 'written'
    } finally {
      release()
    }
  }
  /* v8 ignore next -- contention retries bound the loop; last lock owner wins */
  return 'kept'
}

/**
 * Remove the attach state when it belongs to `pid`; any other record, or an
 * absent or unreadable file, is left untouched.
 * @param pid - the caller's process id.
 * @param home - DSH home override for tests.
 * @returns a promise that settles after the best-effort removal.
 */
export async function removeWebState(pid: number, home?: string): Promise<void> {
  const path = webStatePath(home)
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<WebInstanceState>
    if (parsed.pid !== pid) return
    await unlink(path)
  } catch {
    // Absent, unreadable, or already removed: nothing to clean up.
  }
}

/**
 * Synchronous counterpart of {@link removeWebState} for `process.on('exit')`,
 * where only synchronous work can run.
 * @param pid - the caller's process id.
 * @param home - DSH home override for tests.
 */
export function removeWebStateSync(pid: number, home?: string): void {
  const path = webStatePath(home)
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<WebInstanceState>
    if (parsed.pid !== pid) return
    unlinkSync(path)
  } catch {
    // Absent, unreadable, or already removed: nothing to clean up.
  }
}
