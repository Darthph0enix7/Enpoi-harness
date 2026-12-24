/**
 * Attach state for the Web surface (fork): the serving instance records its
 * authenticated loopback URL at readiness, and a later `dsh web` reads it
 * before booting to attach to the running instance instead of starting a
 * second server that would fail on the occupied port. The file is written
 * atomically with mode 0600 and removed on clean exit only by the process
 * that recorded itself.
 *
 * A record is only trustworthy while its pid is alive and its listener
 * answers. Claiming the record checks both, gives a managed service priority
 * over an unmanaged instance, and serializes concurrent claims through a
 * short-lived lock file. The serving instance re-checks its record on an
 * unref'd timer and writes it again when missing, corrupt, or stale.
 * @module @deepseek-ai/dsh-web-app/state
 */

import { randomBytes } from 'node:crypto'
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { dirname, join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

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
  const { url, host, port, pid, startedAt, managed } = value
  if (typeof url !== 'string' || url === '' || typeof host !== 'string' || host === '') return undefined
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined
  if (typeof startedAt !== 'string') return undefined
  if (managed !== undefined && typeof managed !== 'boolean') return undefined
  return { url, host, port, pid, startedAt, ...(managed === undefined ? {} : { managed }) }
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

/** Read a process command line without blocking more than a short probe. */
function readProcessCommandLine(pid: number): string | undefined {
  /* v8 ignore start -- Windows-only process command line probe */
  if (process.platform === 'win32') {
    const result = spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${String(pid)}" | Select-Object -ExpandProperty CommandLine)`,
    ], { encoding: 'utf8', windowsHide: true, timeout: PROBE_TIMEOUT_MS })
    if (result.error === undefined && result.status === 0) {
      const line = result.stdout.trim()
      if (line !== '') return line
    }
    return undefined
  }
  /* v8 ignore stop */
  try {
    const line = readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').replaceAll('\0', ' ').trim()
    /* v8 ignore next -- a kernel/zombie process has an empty command line */
    if (line !== '') return line
  } catch {
    // macOS has no procfs; fall through to ps.
  }
  /* v8 ignore start -- macOS has no procfs; ps fallback */
  if (process.platform === 'darwin') {
    const result = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS })
    if (result.error === undefined && result.status === 0) {
      const line = result.stdout.trim()
      if (line !== '') return line
    }
  }
  /* v8 ignore stop */
  /* v8 ignore next -- unreadable command line (vanished process) */
  return undefined
}

/**
 * Whether the live pid still names a Harness process rather than a recycled
 * pid. An unreadable command line is treated as ours so a live owner is never
 * stolen by suspicion alone.
 * @param pid - the recorded process id.
 * @returns false only when the command line proves it is another program.
 */
export function isHarnessProcess(pid: number): boolean {
  if (!isPidAlive(pid)) return false
  if (pid === process.pid) return true
  const command = readProcessCommandLine(pid)
  /* v8 ignore next -- unreadable command line stays conservative */
  if (command === undefined) return true
  const normalized = command.toLowerCase().replaceAll('\\', '/')
  if (/(?:^|[\/\s"'])apps\/cli\//u.test(normalized)) return true
  if (/(?:^|[\/\s"'])bin\.js(?:\s|$)/u.test(normalized)) return true
  if (/(?:^|\s)--profile\s+web(?:\s|$)/u.test(normalized)) return true
  if (/(?:^|[\/\s"'])dsh(?:\.m?js|\.cmd)?(?:\s|$)/u.test(normalized)) return true
  return false
}

/** One HTTP request to the recorded endpoint; any response proves a listener. */
function defaultProbe(record: WebInstanceState): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: boolean): void => {
      /* v8 ignore next -- error and timeout can race after destroy */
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
      host: record.host,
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
  isHarnessProcess?: (pid: number) => boolean
  probe?: (record: WebInstanceState) => Promise<boolean>
}

/**
 * Whether an existing record names a live, answering Harness instance.
 * @param record - parsed record to check.
 * @param deps - injected liveness seams for tests.
 * @returns true only when the recorded pid is alive, is a Harness, and answers.
 */
export async function isWebStateLive(record: WebInstanceState, deps: WebStateLivenessDeps = {}): Promise<boolean> {
  const alive = (deps.isPidAlive ?? isPidAlive)(record.pid)
  if (!alive) return false
  if (!(deps.isHarnessProcess ?? isHarnessProcess)(record.pid)) return false
  return await (deps.probe ?? defaultProbe)(record)
}

function sameRecord(left: WebInstanceState, right: WebInstanceState): boolean {
  return left.pid === right.pid
    && left.url === right.url
    && left.host === right.host
    && left.port === right.port
    && (left.managed === true) === (right.managed === true)
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

/** Re-check a lock file; dead owner or excessive age makes it stale. */
function lockIsStale(lockPath: string): boolean {
  try {
    const info = statSync(lockPath)
    if (Date.now() - info.mtimeMs > LOCK_STALE_MS) return true
    const text = readFileSync(lockPath, 'utf8').trim()
    const pid = Number(text.split(/\s+/u)[0])
    return !Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)
  /* v8 ignore start -- vanished between probes: let the retry take it */
  } catch {
    return true
  }
  /* v8 ignore stop */
}

/** Acquire a short-lived cross-process lock beside the state file. */
async function acquireLock(lockPath: string): Promise<() => void> {
  const token = `${String(process.pid)} ${randomBytes(6).toString('hex')}\n`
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
 * - identical to ours: keep it (no write);
 * - a live, answering Harness owner: keep it, unless ours is the managed
 *   service and the owner is unmanaged (managed priority);
 * - missing, malformed, dead, non-answering, or a reused pid: overwrite.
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
  await mkdir(dirname(path), { recursive: true })
  const release = await acquireLock(`${path}.lock`)
  try {
    const existing = readWebStateSync(home)
    if (existing !== undefined) {
      if (sameRecord(existing, state)) return 'kept'
      if (existing.pid !== state.pid) {
        const live = await isWebStateLive(existing, options.deps)
        if (live && !(state.managed === true && existing.managed !== true)) return 'kept'
      }
    }
    if (options.shouldWrite !== undefined && !options.shouldWrite()) return 'skipped'
    await writeWebState(state, home)
    return 'written'
  } finally {
    release()
  }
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
