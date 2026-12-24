/**
 * Pre-boot attach for `dsh web` (fork).
 *
 * When a Harness Web instance already serves the requested endpoint, the
 * launcher prints that instance's authenticated URL, hands it to the browser,
 * and exits instead of booting a second server that would fail on the occupied
 * port. The serving instance records its URL under `$DSH_HOME/state/web-url.json`
 * at readiness; this module reads that record before any profile mounts.
 *
 * When nothing answers the managed unit's own loopback endpoint, the launcher
 * delegates to `dsh service` instead of silently serving an unsupervised
 * process that dies with the terminal: a stopped unit is started and its
 * readiness awaited, an active unit's boot is waited out, and an incomplete
 * install names its remedy before the terminal fallback. Every service probe
 * fails soft; an unreadable or uninspectable service state keeps today's
 * behavior with a warning. Any other explicit endpoint is not the managed
 * unit's to serve, so it keeps today's behavior untouched.
 *
 * `--foreground` opts out and always serves, which is what supervised units
 * pass. A non-interactive invocation (no TTY) also serves unchanged, so tests
 * and pipelines keep today's behavior.
 * @module @deepseek-ai/dsh/attach
 */

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { resolve as resolvePath } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { isHarnessProcess, loopbackProbeHost, webStatePath } from '@deepseek-ai/dsh-web-app/state'
import { installStatePath, probeManagedService, readInstallState, resolveManagedPort, runService, type InstallState, type ManagedServiceState } from './service.ts'

/** What one `dsh web` invocation decided to do. */
export type AttachOutcome = 'attached' | 'occupied' | 'serve'

/** The endpoint an invocation targets, or `serve` when attach never applies. */
export type AttachEndpoint =
  | { host: string
    port: number }
  | 'serve'

/** Probe timeout: loopback refusal arrives immediately, so this only bounds a hung listener. */
const PROBE_TIMEOUT_MS = 250

/** Hosts that mean "this machine" for endpoint matching. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

/** How long the launcher waits for a managed service; a laptop's first boot takes about 20 s. */
const MANAGED_READY_TIMEOUT_MS = 60_000

/** Readiness poll interval while waiting on a managed service. */
const MANAGED_READY_POLL_MS = 250

/**
 * Whether the invocation targets the loopback endpoint the managed unit owns.
 * The unit serves one fixed loopback endpoint; any other requested endpoint is
 * not its to serve and keeps the historical path.
 * @param endpoint - the resolved attach endpoint.
 * @returns true when the managed service can answer this invocation.
 */
function targetsManagedEndpoint(endpoint: { host: string; port: number }, state: InstallState | undefined): boolean {
  return endpoint.port === resolveManagedPort(state) && LOOPBACK_HOSTS.has(endpoint.host)
}

/**
 * Read a `--flag value` or `--flag=value` option from raw inner arguments.
 * @param args - raw arguments after the launcher's own flags.
 * @param flag - the option name including dashes.
 * @returns the value, or undefined when absent or followed by another option.
 */
export function optionValue(args: readonly string[], flag: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (token === undefined) continue
    if (token === flag) {
      const next = args[index + 1]
      return next !== undefined && !next.startsWith('-') ? next : undefined
    }
    if (token.startsWith(`${flag}=`)) return token.slice(flag.length + 1)
  }
  return undefined
}

/**
 * Whether a boolean option is present in any accepted spelling.
 * @param args - raw arguments after the launcher's own flags.
 * @param flag - the option name including dashes.
 * @returns true when the token appears verbatim.
 */
export function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag)
}

/**
 * Resolve the endpoint this invocation targets, or refuse attach when the
 * invocation asks for something else: explicit help, forced foreground, or the
 * OS-assigned port `0` (nothing can be attached to a port that is not fixed).
 * @param args - raw arguments after the launcher's own flags.
 * @returns the endpoint, or `serve`.
 */
export function resolveAttachEndpoint(args: readonly string[], defaultPort: number = 3080): AttachEndpoint {
  if (hasFlag(args, '--foreground')) return 'serve'
  if (hasFlag(args, '-h') || hasFlag(args, '--help')) return 'serve'
  const port = optionValue(args, '--port')
  // A bare `--port` (no value) is an app usage error; attach would misread it
  // as the default endpoint and silently open the wrong instance.
  if (hasFlag(args, '--port') && port === undefined) return 'serve'
  if (port !== undefined && !/^\d+$/u.test(port)) return 'serve'
  const host = optionValue(args, '--host')
  if (hasFlag(args, '--host') && host === undefined) return 'serve'
  const portNumber = port === undefined ? defaultPort : Number(port)
  if (portNumber === 0) return 'serve'
  return { host: host ?? '127.0.0.1', port: portNumber }
}

/** One shape check for the state record read from disk. */
function parseState(raw: string): { url: string; host: string; port: number; pid: number } | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const record = parsed as Record<string, unknown>
    const { url, host, port, pid } = record
    if (typeof url !== 'string' || typeof host !== 'string') return undefined
    if (typeof port !== 'number' || typeof pid !== 'number') return undefined
    return { url, host, port, pid }
  } catch {
    return undefined
  }
}

/**
 * Whether a process with this id exists. `EPERM` still proves existence.
 * @param pid - the recorded process id.
 * @returns true when the process is alive.
 */
function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * One HTTP GET to the recorded endpoint; any HTTP response proves a listener.
 * @param host - the recorded host.
 * @param port - the recorded port.
 * @returns a promise resolving true when the endpoint answers.
 */
function defaultProbe(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const call = request({ host: loopbackProbeHost(host), port, path: '/', method: 'HEAD', timeout: PROBE_TIMEOUT_MS }, (response) => {
      response.resume()
      resolve(true)
    })
    call.once('timeout', () => { call.destroy(); resolve(false) })
    call.once('error', () => { resolve(false) })
    call.end()
  })
}

/** Rewrite a wildcard bind URL to its loopback authority for opening. */
function loopbackUrl(raw: string): string {
  try {
    const url = new URL(raw)
    const host = url.hostname.toLowerCase()
    if (host === '0.0.0.0' || host === '*') url.hostname = '127.0.0.1'
    else if (host === '::' || host === '[::]' || host === '0:0:0:0:0:0:0:0' || host === '[0:0:0:0:0:0:0:0]') url.hostname = '[::1]'
    return url.href
  } catch {
    return raw
  }
}

/**
 * The platform's default browser handoff, detached so the launcher can exit.
 * @param url - the URL to open.
 * @param warn - sink for a failed launch; the URL is already printed.
 * @returns nothing; the opener runs independently.
 */
function defaultOpenBrowser(url: string, warn: (message: string) => void): void {
  const command = process.platform === 'darwin'
    ? 'open'
    : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true })
    child.once('error', (error: Error) => { warn(`could not open the default browser because ${error.message}; use the printed URL`) })
    child.unref()
  } catch (error) {
    warn(`could not open the default browser because ${(error as Error).message}; use the printed URL`)
  }
}

/** Injected seams for {@link runAttach}; production uses the defaults. */
export interface AttachOptions {
  /** Interactive-terminal gate; defaults to the real stdout. */
  tty?: boolean
  /** Environment consulted for the SSH suppression; defaults to the real one. */
  env?: NodeJS.ProcessEnv
  /** URL line sink. */
  stdout?: { write: (chunk: string) => unknown }
  /** Diagnostics sink. */
  stderr?: { write: (chunk: string) => unknown }
  /** Attach state file override (tests). */
  statePath?: string
  /** Liveness check override (tests). */
  pidAlive?: (pid: number) => boolean
  /** Endpoint probe override (tests). */
  probe?: (host: string, port: number) => Promise<boolean>
  /** Browser handoff override (tests). */
  openBrowser?: (url: string) => void
  /** Managed-service inspection override (tests); defaults to {@link probeManagedService}. */
  managedService?: () => ManagedServiceState
  /** Managed-service start override (tests); defaults to `dsh service start`. */
  startService?: () => Promise<number> | number
  /** Install-state path override for the tailnet line (tests). */
  installStatePath?: string
  /** Readiness budget override (tests) for a delegated managed service. */
  managedReadyTimeoutMs?: number
}

/**
 * Decide and, on a live instance, print + open + report `attached`. When the
 * managed service owns the requested endpoint, starting or waiting for it
 * replaces the unsupervised serve fallback; otherwise the outcome is the
 * historical one.
 * @param args - raw arguments after the launcher's own flags.
 * @param options - injected seams; every field defaults to production behavior.
 * @returns the outcome the launcher acts on (`serve` continues to profile boot).
 */
export async function runAttach(args: readonly string[], options: AttachOptions = {}): Promise<AttachOutcome> {
  const tty = options.tty ?? process.stdout.isTTY === true
  if (!tty) return 'serve'
  const env = options.env ?? process.env
  const stateFile = options.installStatePath ?? installStatePath()
  const installState = readInstallState(stateFile)
  const endpoint = resolveAttachEndpoint(args, resolveManagedPort(installState, env))
  if (endpoint === 'serve') return 'serve'
  const stdout = options.stdout ?? process.stdout
  const stderr = options.stderr ?? process.stderr
  const pidAlive = options.pidAlive ?? defaultPidAlive
  const probe = options.probe ?? defaultProbe
  const openBrowser = options.openBrowser
    ?? ((url: string) => { defaultOpenBrowser(url, (message) => { stderr.write(`dsh web: ${message}\n`) }) })
  const statePath = options.statePath ?? webStatePath()
  const managedService = options.managedService ?? (() => probeManagedService())
  const startService = options.startService ?? (() => runService(['start'], { stdout, stderr }))
  const readyTimeoutMs = options.managedReadyTimeoutMs ?? MANAGED_READY_TIMEOUT_MS

  /** Print the tailnet URL when `dsh tailscale serve` enabled it, else a hint. */
  const writeTailnetLine = (): void => {
    const tailnet = installState?.tailnet
    if (tailnet?.enabled === true && typeof tailnet.url === 'string') {
      stdout.write(`dsh web: tailnet: ${tailnet.url}\n`)
    } else {
      stdout.write('dsh web: tailnet: not enabled — run `dsh tailscale serve` to expose the Web UI\n')
    }
    stdout.write('dsh web: terminal UI: run `dsh`\n')
  }

  /** Read the current attach record, or undefined when absent or malformed. */
  const readState = (): { url: string; host: string; port: number; pid: number } | undefined => {
    try {
      return parseState(readFileSync(statePath, 'utf8'))
    } catch {
      return undefined
    }
  }

  /** One attach attempt against the recorded state; prints and opens on success. */
  const attemptAttach = async (): Promise<boolean> => {
    const state = readState()
    const hostMatches = state !== undefined
      && (loopbackProbeHost(state.host) === loopbackProbeHost(endpoint.host)
        || (LOOPBACK_HOSTS.has(loopbackProbeHost(state.host)) && LOOPBACK_HOSTS.has(loopbackProbeHost(endpoint.host))))
    if (state === undefined || !hostMatches || state.port !== endpoint.port || !pidAlive(state.pid)) return false
    if (options.pidAlive === undefined && !await isHarnessProcess(state.pid)) return false
    if (!await probe(state.host, state.port)) return false
    const attachUrl = loopbackUrl(state.url)
    stdout.write(`dsh web: ${attachUrl}\n`)
    writeTailnetLine()
    const viaSsh = Boolean(env.SSH_CONNECTION ?? env.SSH_CLIENT ?? env.SSH_TTY)
    if (!hasFlag(args, '--no-open') && !viaSsh) {
      stdout.write('dsh web: opening the default browser; pass --no-open to disable\n')
      openBrowser(attachUrl)
    }
    return true
  }

  /** Poll the attach attempt until the managed service answers or the budget runs out. */
  const waitForAttach = async (): Promise<boolean> => {
    const deadline = Date.now() + readyTimeoutMs
    for (;;) {
      if (await attemptAttach()) return true
      if (Date.now() >= deadline) return false
      await new Promise<void>((resolve) => { setTimeout(resolve, MANAGED_READY_POLL_MS) })
    }
  }

  if (await attemptAttach()) return 'attached'

  if (await probe(endpoint.host, endpoint.port)) {
    const recorded = readState()
    const recordedLive = recorded !== undefined && recorded.port !== endpoint.port && pidAlive(recorded.pid)
    stderr.write(recordedLive
      ? `dsh web: ${endpoint.host}:${String(endpoint.port)} already answers, but the attach record names the live instance at `
        + `${recorded.host}:${String(recorded.port)} (pid ${String(recorded.pid)}); stop the instance on this port to start a server here, or use \`dsh web\` for the recorded one\n`
      : `dsh web: ${endpoint.host}:${String(endpoint.port)} already answers but has no attach state`
        + ' (another program, or a Harness started before this feature); stop it or pass --port\n')
    return 'occupied'
  }

  // Nothing answers. Before serving an unsupervised process that dies with the
  // terminal, delegate to the managed background service for its own endpoint:
  // start a stopped unit and attach to it, wait out an active unit's boot, or
  // name the remedy when the install is incomplete.
  const managed: ManagedServiceState = targetsManagedEndpoint(endpoint, installState)
    ? managedService()
    : { kind: 'none' }
  let delegated = false
  switch (managed.kind) {
    case 'stopped': {
      const code = await startService()
      if (code === 0) {
        stdout.write('dsh web: started the background service; attaching\n')
        delegated = true
      } else {
        stderr.write('dsh web: could not start the background service; run `dsh service start`\n')
      }
      break
    }
    case 'active': {
      stdout.write('dsh web: waiting for the background service; attaching\n')
      delegated = true
      break
    }
    case 'missing': {
      stderr.write('dsh web: the background service unit is missing; run `dsh service install`\n')
      break
    }
    case 'unknown': {
      stderr.write('dsh web: could not determine the background service state\n')
      break
    }
    case 'none': break
  }
  if (delegated) {
    if (await waitForAttach()) return 'attached'
    stderr.write(managed.kind === 'stopped'
      ? 'dsh web: the background service did not answer in time; check it with `dsh service status`\n'
      : 'dsh web: the background service is active but did not answer; check it with `dsh service status`\n')
    return 'occupied'
  }
  stderr.write('dsh web: serving in the terminal; this server is unsupervised and stops when the terminal closes\n')
  writeTailnetLine()
  return 'serve'
}

/**
 * Make sure the terminal UI has a Host to attach to: start a stopped managed
 * service and wait out a booting one. The TUI reports a missing Host itself,
 * so a false result never blocks the launch.
 * @param options - injected seams; every field defaults to production behavior.
 * @returns whether a Host is ready to attach to.
 */
export async function ensureHostForTui(options: AttachOptions = {}): Promise<boolean> {
  const env = options.env ?? process.env
  if ((env.ENPOI_HOST_URL ?? '').trim() !== '') return true
  const statePath = options.statePath ?? webStatePath()
  const pidAlive = options.pidAlive ?? defaultPidAlive
  const probe = options.probe ?? defaultProbe
  const stderr = options.stderr ?? process.stderr
  const ready = async (): Promise<boolean> => {
    let raw: string
    try { raw = readFileSync(statePath, 'utf8') } catch { return false }
    const state = parseState(raw)
    if (state === undefined || !pidAlive(state.pid)) return false
    if (options.pidAlive === undefined && !await isHarnessProcess(state.pid)) return false
    return await probe(state.host, state.port)
  }
  if (await ready()) return true
  // The recorded service serves its own home; a scratch DSH_HOME must not wait for it.
  const recordedHome = readInstallState(options.installStatePath)?.dshHome
  if (recordedHome !== undefined && resolvePath(recordedHome) !== resolvePath(resolveDshHome())) return false
  const managed = (options.managedService ?? (() => probeManagedService()))()
  if (managed.kind === 'stopped') {
    stderr.write('dsh: starting the background service\n')
    const start = options.startService ?? (() => runService(['start'], { stdout: stderr, stderr }))
    if (await start() !== 0) {
      stderr.write('dsh: could not start the background service; run `dsh service start`\n')
      return false
    }
  } else if (managed.kind === 'active') {
    stderr.write('dsh: waiting for the background service to finish starting\n')
  } else return false
  const deadline = Date.now() + (options.managedReadyTimeoutMs ?? MANAGED_READY_TIMEOUT_MS)
  for (;;) {
    if (await ready()) return true
    if (Date.now() >= deadline) break
    await new Promise<void>((resolve) => { setTimeout(resolve, MANAGED_READY_POLL_MS) })
  }
  stderr.write('dsh: the background service did not answer in time; check it with `dsh service status`\n')
  return false
}
