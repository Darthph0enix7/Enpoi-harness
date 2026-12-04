/**
 * `dsh tailscale` (fork): explicit, one-command tailnet exposure for the Web
 * UI. Install and update never touch Tailscale: they neither claim an HTTPS
 * port nor inject trusted hosts nor install a forwarder. Operators opt in
 * with `dsh tailscale serve`, can inspect with `status`, and can undo exactly
 * what this command added with `stop`.
 *
 * `serve` records its exposure in `install-state.json` so `dsh web` and the
 * installer summary can show the tailnet URL without spawning tailscale, and
 * so a unit rewrite keeps the recorded `--trusted-host` authorities.
 *
 * The command reuses the service module's unit rendering and state parsing;
 * the tailnet code paths are reachable from here rather than from the
 * install/update flow.
 * @module @deepseek-ai/dsh/tailscale
 */

import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  installStatePath,
  parseTailnetExposure,
  readInstallState,
  renderLaunchdPlist,
  renderSystemdUnit,
  resolveManagedPort,
  resolveUnit,
  runService,
  tailnetHttpsPort,
  type InstallState,
  type TailnetState,
} from './service.ts'

/** The command surface, as printed by `dsh tailscale help`. */
export const TAILSCALE_USAGE = `Usage: dsh tailscale <command> [options]

Commands:
  status                show the binary, login state, node, serve mapping, and health
  serve [--port N]      claim the tailnet HTTPS port, trust the tailnet hosts in the
                        service unit, reload it, verify, and print the URL (default port 8443)
  stop                  remove only this command's serve mapping and trusted hosts
  restart               re-apply the recorded exposure idempotently
  repair                same as restart
  url                   print the recorded tailnet URL
  help                  show this help

Environment:
  DSH_TAILNET_PORT      default HTTPS port for serve (8443)
  DSH_TAILSCALE_BIN     explicit path to the tailscale CLI

On macOS the Tailscale app bundle at
/Applications/Tailscale.app/Contents/MacOS/Tailscale is detected automatically.
`

/** One `tailscale status --json` projection. */
export interface TailscaleStatus {
  backendState?: string | undefined
  dnsName?: string | undefined
  ips: string[]
  online: boolean
}

/** Injected seams for {@link runTailscale}; production uses the defaults. */
export interface TailscaleDeps {
  platform?: NodeJS.Platform
  home?: string
  statePath?: string
  env?: NodeJS.ProcessEnv
  /** Resolve the tailscale executable; undefined when not installed. */
  locate?: () => string | undefined
  /** Capture a command's stdout; undefined when it fails. */
  capture?: (command: string, args: readonly string[]) => string | undefined
  /** Run a command inheriting stdio; returns its exit code. */
  run?: (command: string, args: readonly string[]) => number
  /** Service command seam; defaults to {@link runService}. */
  service?: (args: readonly string[]) => Promise<number> | number
  /** Reachability probe for a URL; defaults to one bounded HTTPS GET. */
  probe?: (url: string) => Promise<boolean>
  stdout?: { write: (chunk: string) => unknown }
  stderr?: { write: (chunk: string) => unknown }
  /** Path override for the macOS app bundle (tests). */
  darwinAppPath?: string
  /** Override the common-prefix probe list (tests). */
  commonBinaries?: readonly string[]
}

/** The macOS Tailscale app binary path when the app is installed. */
const DARWIN_APP_BINARY = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'

/** Candidate locations beyond `$PATH`, in the order they are preferred. */
const COMMON_BINARIES = ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/usr/bin/tailscale', '/usr/sbin/tailscale']

/** Whether a path is an executable regular file. */
function executable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Find the tailscale CLI. `DSH_TAILSCALE_BIN` wins; then `$PATH`; then the
 * macOS app bundle (which is not on a launchd/GUI PATH); then common prefixes.
 * @param deps - environment, platform, and app-path overrides.
 * @returns the executable path, or undefined when Tailscale is not installed.
 */
export function locateTailscale(deps: TailscaleDeps = {}): string | undefined {
  const env = deps.env ?? process.env
  const platform = deps.platform ?? process.platform
  const explicit = env.DSH_TAILSCALE_BIN
  if (explicit !== undefined && explicit !== '' && executable(explicit)) return explicit
  const separator = platform === 'win32' ? ';' : ':'
  for (const dir of (env.PATH ?? '').split(separator)) {
    if (dir === '') continue
    const candidate = join(dir, 'tailscale')
    if (executable(candidate)) return candidate
  }
  const appPath = deps.darwinAppPath ?? DARWIN_APP_BINARY
  if (platform === 'darwin' && executable(appPath)) return appPath
  for (const candidate of deps.commonBinaries ?? COMMON_BINARIES) {
    if (executable(candidate)) return candidate
  }
  return undefined
}

/** The default silent capture: bounded, and undefined on failure. */
function defaultCapture(command: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  const result = spawnSync(command, [...args], { encoding: 'utf8', timeout: 5000, env })
  if (result.error !== undefined || result.status !== 0) return undefined
  return result.stdout
}

/** The default runner: inherit stdio, answer the exit code. */
function defaultRun(command: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): number {
  const result = spawnSync(command, [...args], { stdio: 'inherit', env })
  if (result.error !== undefined) return 1
  return result.status ?? 1
}

/** The capture seam bound to the invocation's environment (tests override it). */
function captureFor(deps: TailscaleDeps): (command: string, args: readonly string[]) => string | undefined {
  const env = deps.env ?? process.env
  return deps.capture ?? ((command, args) => defaultCapture(command, args, env))
}

/** The runner seam bound to the invocation's environment. */
function runFor(deps: TailscaleDeps): (command: string, args: readonly string[]) => number {
  const env = deps.env ?? process.env
  return deps.run ?? ((command, args) => defaultRun(command, args, env))
}

/**
 * Parse `tailscale status --json`.
 * @param json - raw JSON output, when the CLI answered.
 * @returns the projected status, or undefined when the output is not JSON.
 */
export function parseTailscaleStatus(json: string | undefined): TailscaleStatus | undefined {
  if (json === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(json)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const record = parsed as Record<string, unknown>
    const self = typeof record.Self === 'object' && record.Self !== null
      ? record.Self as Record<string, unknown>
      : {}
    const backendState = typeof record.BackendState === 'string' ? record.BackendState : undefined
    const dnsName = typeof self.DNSName === 'string' ? self.DNSName.replace(/\.$/, '') : undefined
    const ips = Array.isArray(self.TailscaleIPs)
      ? self.TailscaleIPs.filter((ip): ip is string => typeof ip === 'string')
      : Array.isArray(record.TailscaleIPs)
        ? record.TailscaleIPs.filter((ip): ip is string => typeof ip === 'string')
        : []
    return {
      backendState,
      dnsName: dnsName === '' || dnsName === '-' ? undefined : dnsName,
      ips,
      online: backendState === 'Running',
    }
  } catch {
    return undefined
  }
}

/** One serve mapping parsed from `tailscale serve status`. */
export interface ServeMapping {
  port?: number | undefined
  /** Advertised tailnet origin, e.g. `https://host.tail.ts.net:8443`. */
  origin?: string | undefined
  /** Forward target, e.g. `http://127.0.0.1:3080`. */
  target?: string | undefined
}

/**
 * Parse `tailscale serve status` text. The human format puts the origin on its
 * own line and the forward target on the next (`|-- proxy http://…`), while a
 * compact form joins them with `->`. Both are recognized; unknown shapes yield
 * no mappings rather than a false conflict.
 * @param text - raw status output.
 * @returns the observed mappings.
 */
export function parseServeStatus(text: string | undefined): ServeMapping[] {
  if (text === undefined || text.trim() === '') return []
  const mappings: ServeMapping[] = []
  const add = (origin: string, target: string | undefined): void => {
    let port: number | undefined
    try {
      const parsed = new URL(origin)
      port = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port)
    } catch {
      port = undefined
    }
    mappings.push({ port, origin, target })
  }
  const inline = /(https?:\/\/[^\s()]+)(?:\s+\([^)]*\))?\s*(?:->|=>)\s*(https?:\/\/[^\s,}]+)/gu
  for (const match of text.matchAll(inline)) {
    if (match[1] !== undefined) add(match[1], match[2])
  }
  if (mappings.length > 0) return mappings
  let pendingOrigin: string | undefined
  for (const line of text.split('\n')) {
    const origin = /(https?:\/\/[^\s()]+)/u.exec(line)?.[1]
    const proxy = /(?:proxy)\s+((?:https?|tcp|unix):\/?\S+)/u.exec(line)?.[1]
    if (proxy !== undefined) {
      if (pendingOrigin !== undefined) {
        add(pendingOrigin, proxy)
        pendingOrigin = undefined
      }
      continue
    }
    if (origin !== undefined) pendingOrigin = origin
  }
  return mappings
}

/** Whether a mapping targets the managed loopback Web endpoint. */
function targetsHarness(mapping: ServeMapping, webPort: number): boolean {
  const target = mapping.target ?? ''
  return new RegExp(`(?:127\\.0\\.0\\.1|localhost):${String(webPort)}(?:/|$)`, 'u').test(target)
}

/** The default HTTPS probe: any 2xx/3xx/401/403 proves the surface answers. */
function defaultProbe(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const parsed = new URL(url)
    const request = parsed.protocol === 'https:' ? httpsRequest : httpRequest
    const call = request({ hostname: parsed.hostname, port: parsed.port, path: '/', method: 'HEAD', timeout: 5000, rejectUnauthorized: false }, (response) => {
      response.resume()
      const code = response.statusCode ?? 0
      resolve(code >= 200 && code < 400 || code === 401 || code === 403)
    })
    call.once('timeout', () => { call.destroy(); resolve(false) })
    call.once('error', () => { resolve(false) })
    call.end()
  })
}

/** Read install state, or undefined when this is not a managed install. */
function stateOrUndefined(deps: TailscaleDeps): InstallState | undefined {
  return readInstallState(deps.statePath)
}

/** Persist (or clear) the tailnet record without disturbing other fields. */
export function writeTailnetState(path: string, tailnet: TailnetState | undefined): boolean {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    if (tailnet === undefined) delete parsed.tailnet
    else parsed.tailnet = tailnet
    writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`)
    return true
  } catch {
    return false
  }
}

/**
 * Rewrite the managed service unit with exactly these trusted hosts, keeping
 * its platform, label, paths, and log destination.
 * @param state - installer state used to resolve the unit.
 * @param hosts - authorities to pass as `--trusted-host`.
 * @param deps - platform/home overrides.
 * @returns the unit path, or undefined when there is no managed unit.
 */
export function writeTrustedHosts(state: InstallState, hosts: readonly string[], deps: TailscaleDeps = {}): string | undefined {
  const unit = resolveUnit(state, { platform: deps.platform ?? process.platform, home: deps.home ?? homedir() })
  if (!existsSync(unit.path)) return undefined
  const content = unit.kind === 'systemd'
    ? renderSystemdUnit({ ...unit.spec, trustedHosts: hosts })
    : renderLaunchdPlist({ ...unit.spec, trustedHosts: hosts })
  mkdirSync(dirname(unit.path), { recursive: true })
  mkdirSync(dirname(unit.spec.logPath), { recursive: true })
  writeFileSync(unit.path, content)
  return unit.path
}

/** The tailnet URL for this exposure. */
export function tailnetUrl(dnsName: string, port: number): string {
  return `https://${dnsName}:${String(port)}`
}

/** A port used by a mapping other than the harness. */
function foreignMapping(mappings: readonly ServeMapping[], port: number, webPort: number): ServeMapping | undefined {
  return mappings.find(mapping => mapping.port === port && !targetsHarness(mapping, webPort))
}

/** Parse `--port N` / `--port=N` from raw arguments. */
export function parsePortArgument(args: readonly string[]): number | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (token === '--port') {
      const next = args[index + 1]
      if (next === undefined || !/^\d+$/u.test(next)) return undefined
      const value = Number(next)
      return value >= 1 && value <= 65535 ? value : undefined
    }
    if (token?.startsWith('--port=')) {
      const raw = token.slice('--port='.length)
      if (!/^\d+$/u.test(raw)) return undefined
      const value = Number(raw)
      return value >= 1 && value <= 65535 ? value : undefined
    }
  }
  return undefined
}

/** Resolve the requested HTTPS port: flag, environment, recorded state, default. */
function resolvePort(args: readonly string[], state: InstallState | undefined, env: NodeJS.ProcessEnv): number {
  const flag = parsePortArgument(args)
  if (flag !== undefined) return flag
  if (args.includes('--port')) throw new UsageError('--port needs a TCP port between 1 and 65535')
  if (state?.tailnet?.httpsPort !== undefined) return state.tailnet.httpsPort
  return tailnetHttpsPort(env.DSH_TAILNET_PORT)
}

/** A user-facing argument error that exits 1 without a stack trace. */
class UsageError extends Error {}

/** One resolved tailnet environment shared by serve/stop/status. */
interface TailnetContext {
  binary?: string | undefined
  status?: TailscaleStatus | undefined
  state?: InstallState | undefined
  stateFile: string
  stdout: { write: (chunk: string) => unknown }
  stderr: { write: (chunk: string) => unknown }
}

/**
 * Resolve the binary, state file, and status once.
 * @param deps - injected seams.
 * @returns the context; fields are absent when the host cannot provide them.
 */
function context(deps: TailscaleDeps): TailnetContext {
  const locate = deps.locate ?? (() => locateTailscale(deps))
  const capture = captureFor(deps)
  const binary = locate()
  return {
    binary,
    status: binary === undefined ? undefined : parseTailscaleStatus(capture(binary, ['status', '--json'])),
    state: stateOrUndefined(deps),
    stateFile: installStatePath(deps.statePath),
    stdout: deps.stdout ?? process.stdout,
    stderr: deps.stderr ?? process.stderr,
  }
}

/** Read `serve status` through the binary; tolerate versions without JSON. */
function serveMappings(binary: string, capture: (command: string, args: readonly string[]) => string | undefined): ServeMapping[] {
  return parseServeStatus(capture(binary, ['serve', 'status']))
}

/** Print the not-installed diagnostic shared by status and serve. */
function reportNotInstalled(stderr: { write: (chunk: string) => unknown }, platform: NodeJS.Platform): void {
  stderr.write('dsh tailscale: the tailscale CLI is not installed\n')
  stderr.write(platform === 'darwin'
    ? '  install the Tailscale app from https://tailscale.com/download/mac (detected at /Applications/Tailscale.app)\n'
    : '  install Tailscale: https://tailscale.com/download/linux (Debian/Ubuntu: sudo apt install tailscale)\n')
}

/** Explain a failed `tailscale serve` claim with the likely remedies. */
function explainServeFailure(stderr: { write: (chunk: string) => unknown }, status: TailscaleStatus | undefined, port: number): void {
  if (status !== undefined && !status.online) {
    if (status.backendState === 'NeedsLogin') {
      stderr.write('dsh tailscale: not logged in; run `tailscale up` (or `sudo tailscale up`) and retry\n')
    } else {
      stderr.write(`dsh tailscale: tailscale is not running (state ${status.backendState ?? 'unknown'}); run \`tailscale up\` and retry\n`)
    }
  }
  stderr.write(`dsh tailscale: could not claim HTTPS :${String(port)}\n`)
  stderr.write('  if the port is used by another serve target, choose one: dsh tailscale serve --port 8444\n')
  stderr.write('  if the CLI is not permitted for this user: sudo tailscale set --operator=$USER\n')
  stderr.write('  if HTTPS certificates are disabled: enable HTTPS in the tailnet admin console (DNS page)\n')
}

/** Run `dsh tailscale status`. */
async function statusCommand(deps: TailscaleDeps): Promise<number> {
  const ctx = context(deps)
  const platform = deps.platform ?? process.platform
  if (ctx.binary === undefined) {
    reportNotInstalled(ctx.stderr, platform)
    return 1
  }
  const capture = captureFor(deps)
  const mappings = serveMappings(ctx.binary, capture)
  const recorded = ctx.state?.tailnet
  const env = deps.env ?? process.env
  const webPort = resolveManagedPort(ctx.state, env)
  const port = recorded?.httpsPort ?? tailnetHttpsPort(env.DSH_TAILNET_PORT)
  const mapping = mappings.find(entry => entry.port === port && targetsHarness(entry, webPort))
  const url = recorded?.enabled === true ? recorded.url : mapping?.origin
  ctx.stdout.write(`dsh tailscale: ${ctx.binary}\n`)
  ctx.stdout.write(`  tailnet:     ${ctx.status?.online === true ? 'Running' : ctx.status?.backendState ?? 'unknown'}\n`)
  if (ctx.status?.dnsName !== undefined) ctx.stdout.write(`  node:        ${ctx.status.dnsName}\n`)
  if (ctx.status !== undefined && ctx.status.ips.length > 0) ctx.stdout.write(`  addresses:   ${ctx.status.ips.join(', ')}\n`)
  if (url !== undefined) {
    ctx.stdout.write(`  serve:       ${url} -> http://127.0.0.1:${String(webPort)}\n`)
  } else {
    ctx.stdout.write('  serve:       not served by dsh\n')
  }
  if (url !== undefined) {
    const alive = await (deps.probe ?? defaultProbe)(url)
    ctx.stdout.write(`  health:      ${alive ? 'reachable' : 'unreachable over the tailnet'}\n`)
  }
  if (url === undefined) ctx.stdout.write('  hint:        run `dsh tailscale serve` to expose the Web UI\n')
  return 0
}

/** Run `dsh tailscale serve`. */
async function serveCommand(args: readonly string[], deps: TailscaleDeps): Promise<number> {
  const ctx = context(deps)
  const platform = deps.platform ?? process.platform
  if (ctx.state === undefined) {
    ctx.stderr.write(`dsh tailscale: no managed install (no install-state.json next to ${installStatePath(deps.statePath)}); run the installer first\n`)
    return 1
  }
  if (ctx.binary === undefined) {
    reportNotInstalled(ctx.stderr, platform)
    return 1
  }
  let port: number
  try {
    port = resolvePort(args, ctx.state, deps.env ?? process.env)
  } catch (error) {
    ctx.stderr.write(`dsh tailscale: ${(error as Error).message}\n`)
    return 1
  }
  if (ctx.status === undefined || !ctx.status.online) {
    explainServeFailure(ctx.stderr, ctx.status, port)
    return 1
  }
  const capture = captureFor(deps)
  const webPort = resolveManagedPort(ctx.state, deps.env ?? process.env)
  const mappings = serveMappings(ctx.binary, capture)
  const foreign = foreignMapping(mappings, port, webPort)
  if (foreign !== undefined) {
    ctx.stderr.write(`dsh tailscale: HTTPS :${String(port)} is already served to ${foreign.target ?? foreign.origin ?? 'another target'}\n`)
    ctx.stderr.write(`  pick another port: dsh tailscale serve --port ${String(port + 1)}\n`)
    return 1
  }
  const ipOutput = capture(ctx.binary, ['ip', '-4'])
  const exposure = parseTailnetExposure(ipOutput, capture(ctx.binary, ['status', '--json']), ctx.status.dnsName ?? '', port, webPort)
  if (exposure === undefined || ctx.status.dnsName === undefined) {
    ctx.stderr.write('dsh tailscale: no tailnet IPv4 address or MagicDNS name; run `tailscale up` and retry\n')
    return 1
  }
  const hosts = exposure.trustedHosts
  if (writeTrustedHosts(ctx.state, hosts, deps) === undefined) {
    ctx.stderr.write('dsh tailscale: no managed service unit; run `dsh service install` first\n')
    return 1
  }
  // Persist enabled=false until the claim succeeds; the unit already trusts
  // the hosts so a retry after a failed claim is safe and idempotent.
  writeTailnetState(ctx.stateFile, {
    enabled: false,
    httpsPort: port,
    ip: exposure.trustedHosts[0],
    dnsName: ctx.status.dnsName,
    trustedHosts: [...hosts],
  })
  const service = deps.service ?? ((serviceArgs: readonly string[]) => runService(serviceArgs, { stdout: ctx.stdout, stderr: ctx.stderr }))
  const reloaded = await service(['restart'])
  if (reloaded !== 0) {
    ctx.stderr.write('dsh tailscale: the service did not reload; fix it with `dsh service status` before serving\n')
    return 1
  }
  const run = runFor(deps)
  capture(ctx.binary, ['serve', `--https=${String(port)}`, 'off'])
  if (run(ctx.binary, ['serve', '--bg', `--https=${String(port)}`, `http://127.0.0.1:${String(webPort)}`]) !== 0) {
    explainServeFailure(ctx.stderr, ctx.status, port)
    return 1
  }
  const url = tailnetUrl(ctx.status.dnsName, port)
  // The restart just bounced the Web process; a single immediate probe races
  // its boot and a successful claim would read as a failure. Retry the real
  // probe for a bounded window (an injected test probe is single-shot).
  const probe = deps.probe ?? defaultProbe
  const attempts = deps.probe === undefined ? 40 : 1
  let alive = false
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    alive = await probe(url)
    if (alive) break
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  writeTailnetState(ctx.stateFile, {
    enabled: true,
    httpsPort: port,
    url,
    ip: exposure.trustedHosts[0],
    dnsName: ctx.status.dnsName,
    trustedHosts: [...hosts],
  })
  ctx.stdout.write(`dsh tailscale: ${url} -> http://127.0.0.1:${String(webPort)}\n`)
  if (!alive) {
    ctx.stderr.write(`dsh tailscale: the mapping is recorded but ${url} did not answer yet; check \`dsh tailscale status\` and the tailnet HTTPS setting\n`)
    return 1
  }
  ctx.stdout.write('dsh tailscale: enabled (recorded in install-state.json; `dsh web` shows this URL)\n')
  return 0
}

/** Run `dsh tailscale stop`. */
async function stopCommand(args: readonly string[], deps: TailscaleDeps): Promise<number> {
  const ctx = context(deps)
  if (ctx.state === undefined) {
    ctx.stderr.write('dsh tailscale: no managed install; nothing to stop\n')
    return 1
  }
  const recorded = ctx.state.tailnet
  const env = deps.env ?? process.env
  let port = recorded?.httpsPort ?? tailnetHttpsPort(env.DSH_TAILNET_PORT)
  const flag = parsePortArgument(args)
  if (flag !== undefined) port = flag
  if (recorded?.enabled !== true) {
    ctx.stdout.write('dsh tailscale: not enabled; nothing to stop\n')
    return 0
  }
  if (ctx.binary === undefined) {
    ctx.stderr.write('dsh tailscale: the tailscale CLI is not installed; removing the recorded state only\n')
  } else {
    const capture = captureFor(deps)
    const run = runFor(deps)
    capture(ctx.binary, ['serve', `--https=${String(port)}`, 'off'])
    run(ctx.binary, ['serve', `--https=${String(port)}`, 'off'])
  }
  // Remove only the trusted hosts this command added; the unit itself stays.
  writeTrustedHosts(ctx.state, [], deps)
  const service = deps.service ?? ((serviceArgs: readonly string[]) => runService(serviceArgs, { stdout: ctx.stdout, stderr: ctx.stderr }))
  await service(['restart'])
  writeTailnetState(ctx.stateFile, { ...recorded, enabled: false })
  ctx.stdout.write(`dsh tailscale: stopped (HTTPS :${String(port)} mapping and harness trusted hosts removed)\n`)
  return 0
}

/** Run `dsh tailscale url`. */
function urlCommand(deps: TailscaleDeps): number {
  const ctx = context(deps)
  const recorded = ctx.state?.tailnet
  if (recorded?.enabled === true && recorded.url !== undefined) {
    ctx.stdout.write(`${recorded.url}\n`)
    return 0
  }
  ctx.stderr.write('dsh tailscale: not enabled; run `dsh tailscale serve`\n')
  return 1
}

/**
 * Run one `dsh tailscale` invocation.
 * @param args - raw arguments after `dsh tailscale`.
 * @param deps - injected seams; every field defaults to production behavior.
 * @returns the process exit code.
 */
export async function runTailscale(args: readonly string[], deps: TailscaleDeps = {}): Promise<number> {
  const command = args[0]
  const stdout = deps.stdout ?? process.stdout
  if (command === undefined || command === 'help' || command === '-h' || command === '--help') {
    stdout.write(TAILSCALE_USAGE)
    return 0
  }
  switch (command) {
    case 'status': return statusCommand(deps)
    case 'serve': return serveCommand(args.slice(1), deps)
    case 'stop': return stopCommand(args.slice(1), deps)
    case 'restart':
    case 'repair': {
      const ctx = context(deps)
      if (ctx.state?.tailnet?.enabled !== true) {
        ctx.stderr.write('dsh tailscale: not enabled; run `dsh tailscale serve` first\n')
        return 1
      }
      return serveCommand([], deps)
    }
    case 'url': return urlCommand(deps)
    default: {
      const stderr = deps.stderr ?? process.stderr
      stderr.write(`dsh tailscale: unknown command ${JSON.stringify(command)}\n`)
      stderr.write(TAILSCALE_USAGE)
      return 1
    }
  }
}
