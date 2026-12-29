/**
 * Shared Tailscale probing extracted from `apps/cli/src/tailscale.ts`.
 *
 * The CLI, the Host `connections` plugin, and (Phase 2) pairing all need the
 * same answer to "is Tailscale installed, running, logged in, what is my node,
 * and does `serve` expose this Web port?". Keeping one implementation here
 * means the CLI's `dsh tailscale status`, the Host status record, and the
 * installer summary cannot disagree.
 *
 * The probe is a pure projection of `tailscale status --json`,
 * `tailscale serve status`, and (for reachability) one bounded HEAD request.
 * Every side effect is injectable so tests never touch a real tailnet.
 * @module @deepseek-ai/dsh-tailscale-probe
 */

import { accessSync, constants, statSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { execFile, spawnSync } from 'node:child_process'

/** The macOS Tailscale app binary path when the app is installed. */
export const DARWIN_APP_BINARY = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'

/** Candidate locations beyond `$PATH`, in the order they are preferred. */
export const COMMON_BINARIES = ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/usr/bin/tailscale', '/usr/sbin/tailscale']

/**
 * Windows candidate locations beyond `$PATH`, in preference order.
 * @param env - environment carrying the Windows install roots.
 * @returns candidate executable paths.
 */
export function windowsCommonBinaries(env: NodeJS.ProcessEnv): string[] {
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]
  return roots
    .filter((root): root is string => typeof root === 'string' && root !== '')
    .map(root => join(root, 'Tailscale', 'tailscale.exe'))
}

/** One `tailscale status --json` projection. */
export interface TailscaleStatus {
  backendState?: string | undefined
  dnsName?: string | undefined
  ips: string[]
  online: boolean
}

/** One serve mapping parsed from `tailscale serve status`. */
export interface ServeMapping {
  port?: number | undefined
  /** Advertised tailnet origin, e.g. `https://host.tail.ts.net:8443`. */
  origin?: string | undefined
  /** Forward target, e.g. `http://127.0.0.1:3080`. */
  target?: string | undefined
  /** True when the entry has handlers/paths that are not a single proxy to target. */
  complex?: boolean | undefined
}

/** One parsed serve-status read; `unknown` means change nothing. */
export interface ServeStatusRead {
  readonly ok: boolean
  readonly mappings: readonly ServeMapping[]
  readonly unknown: boolean
  readonly error?: string
}

/** The probe's public shape, mirrored by the Connections contract. */
export interface TailscaleProbeRecord {
  readonly installed: boolean
  readonly running: boolean
  readonly loggedIn: boolean
  readonly dnsName?: string
  readonly ips: readonly string[]
  readonly served: boolean
  readonly url?: string
  readonly target?: string
  readonly httpsPort?: number
  readonly reachable?: boolean
  /** Located CLI path when installed. */
  readonly binary?: string
  /** Every serve mapping read from `tailscale serve status`. */
  readonly mappings?: readonly ServeMapping[]
  /** One clear message when a Tailscale command failed. */
  readonly error?: string
  /** True when the CLI refused the command for lack of permission. */
  readonly permissionDenied?: boolean
  /** True when `tailscale serve status` could not be read or understood. */
  readonly serveStatusUnknown?: boolean
}

/** One bounded command result, including stderr for error classification. */
export interface CaptureResult {
  readonly ok: boolean
  readonly stdout?: string
  readonly stderr?: string
  readonly error?: string
}

/** Injected seams; production uses the defaults. */
export interface TailscaleProbeOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** Resolve the tailscale executable; undefined when not installed. */
  locate?: () => string | undefined
  /** Capture a command's stdout; undefined when it fails. */
  capture?: (command: string, args: readonly string[]) => string | undefined | Promise<string | undefined>
  /** Capture a command's stdout and stderr; preferred over {@link capture}. */
  captureResult?: (command: string, args: readonly string[]) => CaptureResult | Promise<CaptureResult>
  /** Per-command time limit in milliseconds. @default 5000 */
  timeoutMs?: number
  /** Reachability probe for a URL; defaults to one bounded HEAD/GET. */
  probe?: (url: string) => Promise<boolean>
  /** Web port whose `serve` mapping counts as "ours". */
  webPort?: number
  /** Path override for the macOS app bundle (tests). */
  darwinAppPath?: string
  /** Override the common-prefix probe list (tests). */
  commonBinaries?: readonly string[]
  /** Skip the reachability probe (status-only reads). */
  skipReachable?: boolean
}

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
 */
export function locateTailscale(options: TailscaleProbeOptions = {}): string | undefined {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const explicit = env.DSH_TAILSCALE_BIN
  if (explicit !== undefined && explicit !== '' && executable(explicit)) return explicit
  const separator = platform === 'win32' ? ';' : ':'
  const binaryName = platform === 'win32' ? 'tailscale.exe' : 'tailscale'
  const pathValue = env.PATH ?? (platform === 'win32' ? env.Path : undefined) ?? ''
  for (const rawDir of pathValue.split(separator)) {
    const dir = rawDir.trim().replace(/^"|"$/gu, '')
    if (dir === '') continue
    const candidate = join(dir, binaryName)
    if (executable(candidate)) return candidate
  }
  const appPath = options.darwinAppPath ?? DARWIN_APP_BINARY
  if (platform === 'darwin' && executable(appPath)) return appPath
  const candidates = options.commonBinaries ?? (platform === 'win32' ? windowsCommonBinaries(env) : COMMON_BINARIES)
  for (const candidate of candidates) {
    if (executable(candidate)) return candidate
  }
  return undefined
}

/** The default silent capture: bounded, and undefined on failure. */
export function defaultCapture(command: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  const result = spawnSync(command, [...args], { encoding: 'utf8', timeout: 5000, env })
  if (result.error !== undefined || result.status !== 0) return undefined
  return result.stdout
}

/**
 * Non-blocking bounded capture used by long-lived Hosts: a synchronous spawn
 * inside the server froze every request for up to the timeout per call.
 * @param command - executable to run.
 * @param args - arguments.
 * @param env - environment for the child.
 * @param timeoutMs - hard time limit; the child is killed when it expires.
 * @returns stdout and stderr, or the failure detail.
 */
export function defaultCaptureResultAsync(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 5000,
): Promise<CaptureResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { encoding: 'utf8', timeout: timeoutMs, env, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error === null) resolve({ ok: true, stdout, stderr })
        else resolve({ ok: false, stdout, stderr, error: error.message })
      },
    )
  })
}

/** Non-blocking capture returning only stdout; undefined on failure. */
export async function defaultCaptureAsync(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 5000,
): Promise<string | undefined> {
  const result = await defaultCaptureResultAsync(command, args, env, timeoutMs)
  return result.ok ? result.stdout : undefined
}

/** One clear message for a CLI permission refusal on any platform. */
export const TAILSCALE_PERMISSION_MESSAGE = 'Tailscale CLI permission denied; allow this user to run tailscale '
  + '(Linux: sudo tailscale set --operator=$USER; Windows: run as administrator; macOS: use the Tailscale app CLI)'

/** Whether a failed command's output names a permission refusal. */
const PERMISSION_PATTERNS = [
  'access denied', 'permission denied', 'not permitted', 'operation not permitted',
  'must be root', 'requires.*operator', 'operator.*required', 'access is denied',
  'not authorized', 'run as administrator',
]

export function isTailscalePermissionError(text: string | undefined): boolean {
  if (text === undefined || text === '') return false
  return new RegExp(PERMISSION_PATTERNS.join('|'), 'i').test(text)
}

/** Parse `tailscale status --json`. */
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

/** Port from a `Web` key such as `host:8443` or `[fd7a::1]:8443`. */
function portFromWebKey(key: string): number | undefined {
  if (key.trim() === '') return undefined
  const colon = key.lastIndexOf(':')
  if (colon === -1) return 443
  if (key.slice(0, colon).trim() === '') return undefined
  const port = Number(key.slice(colon + 1))
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
}

/** Parse `tailscale serve status --json`; unknown shapes are reported, never guessed. */
export function parseServeStatusJson(json: string | undefined): ServeStatusRead {
  if (json === undefined) return { ok: false, mappings: [], unknown: true, error: 'serve status unavailable' }
  const trimmed = json.trim()
  if (trimmed === '') return { ok: true, mappings: [], unknown: false }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, mappings: [], unknown: true, error: 'serve status is not JSON' }
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { ok: false, mappings: [], unknown: true, error: 'serve status JSON is not an object' }
  }
  const record = parsed as Record<string, unknown>
  const web = record.Web
  const tcp = record.TCP
  if ((web === undefined || web === null) && (tcp === undefined || tcp === null)) {
    if (Object.keys(record).length === 0) return { ok: true, mappings: [], unknown: false }
    return { ok: false, mappings: [], unknown: true, error: 'serve status JSON has no Web or TCP table' }
  }
  const mappings: ServeMapping[] = []
  const webPorts = new Set<number>()
  const tcpEntries = new Map<number, Record<string, unknown>>()
  if (typeof tcp === 'object' && tcp !== null) {
    for (const [key, value] of Object.entries(tcp as Record<string, unknown>)) {
      const port = Number(key)
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { ok: false, mappings: [], unknown: true, error: `serve status TCP key ${JSON.stringify(key)} has no usable port` }
      }
      tcpEntries.set(port, typeof value === 'object' && value !== null ? value as Record<string, unknown> : {})
    }
  }
  if (typeof web === 'object' && web !== null) {
    for (const [key, value] of Object.entries(web as Record<string, unknown>)) {
      const port = portFromWebKey(key)
      if (port === undefined) {
        return { ok: false, mappings: [], unknown: true, error: `serve status Web key ${JSON.stringify(key)} has no usable port` }
      }
      webPorts.add(port)
      const tcpEntry = tcpEntries.get(port)
      const scheme = tcpEntry !== undefined && tcpEntry.HTTP === true && tcpEntry.HTTPS !== true ? 'http' : 'https'
      const origin = `${scheme}://${key}`
      const handlers = typeof value === 'object' && value !== null
        ? (value as Record<string, unknown>).Handlers
        : undefined
      const entries = typeof handlers === 'object' && handlers !== null
        ? Object.entries(handlers as Record<string, unknown>)
        : []
      if (entries.length === 1 && entries[0]?.[0] === '/') {
        const handler = entries[0][1]
        const proxy = typeof handler === 'object' && handler !== null
          ? (handler as Record<string, unknown>).Proxy
          : undefined
        if (typeof proxy === 'string') {
          mappings.push({ port, origin, target: proxy })
          continue
        }
      }
      mappings.push({ port, origin, complex: true })
    }
  }
  for (const [port, entry] of tcpEntries) {
    if (webPorts.has(port)) continue
    const forward = [entry.TCPForward, entry.Proxy, entry.Target, entry.Forward]
      .find((candidate): candidate is string => typeof candidate === 'string')
    if (forward !== undefined) mappings.push({ port, target: `tcp://${forward}` })
    else mappings.push({ port, complex: true })
  }
  return { ok: true, mappings, unknown: false }
}

/** Parse `tailscale serve status` text; non-empty unrecognized text is unknown. */
export function parseServeStatusText(text: string | undefined): ServeStatusRead {
  if (text === undefined) return { ok: false, mappings: [], unknown: true, error: 'serve status unavailable' }
  const trimmed = text.trim()
  if (trimmed === '') return { ok: true, mappings: [], unknown: false }
  if (/^(?:No serve config\.?|Serve is not enabled\.?)$/imu.test(trimmed)) {
    return { ok: true, mappings: [], unknown: false }
  }
  const mappings: ServeMapping[] = []
  const add = (origin: string, target: string | undefined, complex = false): ServeMapping => {
    let port: number | undefined
    try {
      const parsed = new URL(origin)
      port = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port)
    } catch {
      port = undefined
    }
    const mapping: ServeMapping = { port, origin, ...(target === undefined ? {} : { target }), ...(complex ? { complex: true } : {}) }
    mappings.push(mapping)
    return mapping
  }
  const inline = /(https?:\/\/[^\s()]+)(?:\s+\([^)]*\))?\s*(?:->|=>)\s*(https?:\/\/[^\s,}]+)/gu
  for (const match of text.matchAll(inline)) {
    if (match[1] !== undefined) add(match[1], match[2])
  }
  if (mappings.length > 0) return { ok: true, mappings, unknown: false }
  let pendingOrigin: string | undefined
  let lastMapping: ServeMapping | undefined
  let sawEntry = false
  for (const line of text.split('\n')) {
    const origin = /(https?:\/\/[^\s()]+)/u.exec(line)?.[1]
    const proxy = /(?:proxy)\s+((?:https?|tcp|unix):\/?\S+)/u.exec(line)?.[1]
    if (proxy !== undefined) {
      if (pendingOrigin !== undefined) {
        lastMapping = add(pendingOrigin, proxy)
        pendingOrigin = undefined
        sawEntry = true
      } else if (lastMapping !== undefined) {
        // A second path on the same origin: the entry is not exactly ours.
        lastMapping.complex = true
        delete lastMapping.target
      }
      continue
    }
    if (origin !== undefined) {
      if (pendingOrigin !== undefined) {
        add(pendingOrigin, undefined, true)
        sawEntry = true
      }
      pendingOrigin = origin
      continue
    }
    if (/\b(?:tcp|file|text|path|proxy)\b/iu.test(line) && !/^(?:Available within your tailnet:?|https?:\/\/)/iu.test(line.trim())) {
      if (pendingOrigin !== undefined) {
        add(pendingOrigin, undefined, true)
        pendingOrigin = undefined
        sawEntry = true
      } else {
        return { ok: false, mappings: [], unknown: true, error: 'unrecognized serve status entry' }
      }
    }
  }
  if (pendingOrigin !== undefined) {
    add(pendingOrigin, undefined, true)
    sawEntry = true
  }
  if (!sawEntry) {
    const lines = trimmed.split('\n').map(line => line.trim()).filter(line => line !== '')
    const knownHeader = lines.every(line => /^(?:Available within your tailnet:?|No serve config\.?|Serve is not enabled\.?)$/iu.test(line))
    if (knownHeader) return { ok: true, mappings: [], unknown: false }
    return { ok: false, mappings: [], unknown: true, error: 'unrecognized serve status text' }
  }
  return { ok: true, mappings, unknown: false }
}

/** Parse either JSON or text serve status; unknown shapes mean change nothing. */
export function parseServeStatusResult(text: string | undefined): ServeStatusRead {
  if (text === undefined) return { ok: false, mappings: [], unknown: true, error: 'serve status unavailable' }
  const trimmed = text.trim()
  if (trimmed === '') return { ok: true, mappings: [], unknown: false }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return parseServeStatusJson(trimmed)
  return parseServeStatusText(text)
}

/**
 * Parse `tailscale serve status` text. Kept for callers that only need the
 * mapping list; new code should use {@link parseServeStatusResult} so an
 * unreadable or unrecognized status is not mistaken for "no entries".
 */
export function parseServeStatus(text: string | undefined): ServeMapping[] {
  return [...parseServeStatusResult(text).mappings]
}

/** Whether a mapping targets the managed loopback Web endpoint. */
export function targetsHarness(mapping: ServeMapping, webPort: number): boolean {
  if (mapping.complex === true) return false
  const target = mapping.target ?? ''
  return new RegExp(`^(?:https?:\\/\\/)?(?:127\\.0\\.0\\.1|localhost):${String(webPort)}\\/?$`, 'u').test(target)
}

/** The default reachability probe: any 2xx/3xx/401/403 proves the surface answers. */
export function defaultProbe(url: string): Promise<boolean> {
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

/** The tailnet URL for a serve exposure. */
export function tailnetUrl(dnsName: string, port: number): string {
  return `https://${dnsName}:${String(port)}`
}

/**
 * Project one live read of the Tailscale CLI. A missing binary is a complete
 * record with `installed: false`; a binary that answers is projected through
 * the parsed status and the serve mapping for `webPort`.
 */
export async function probeTailscale(options: TailscaleProbeOptions = {}): Promise<TailscaleProbeRecord> {
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? 5000
  const capture = options.capture
  const captureResult: (command: string, args: readonly string[]) => CaptureResult | Promise<CaptureResult> =
    options.captureResult
    ?? (capture !== undefined
      ? async (command, args) => {
        const stdout = await capture(command, args)
        return stdout === undefined ? { ok: false } : { ok: true, stdout }
      }
      : (command, args) => defaultCaptureResultAsync(command, args, env, timeoutMs))
  const binary = options.locate !== undefined ? options.locate() : locateTailscale(options)
  if (binary === undefined) {
    return { installed: false, running: false, loggedIn: false, ips: [], served: false }
  }
  const statusResult = await captureResult(binary, ['status', '--json'])
  const jsonResult = await captureResult(binary, ['serve', 'status', '--json'])
  let serveRead: ServeStatusRead
  if (jsonResult.ok) {
    serveRead = parseServeStatusResult(jsonResult.stdout)
    if (serveRead.unknown) {
      const textResult = await captureResult(binary, ['serve', 'status'])
      serveRead = textResult.ok
        ? parseServeStatusResult(textResult.stdout)
        : { ok: false, mappings: [], unknown: true, error: textResult.stderr ?? textResult.error ?? 'serve status unavailable' }
    }
  } else {
    const textResult = await captureResult(binary, ['serve', 'status'])
    serveRead = textResult.ok
      ? parseServeStatusResult(textResult.stdout)
      : { ok: false, mappings: [], unknown: true, error: textResult.stderr ?? textResult.error ?? 'serve status unavailable' }
  }
  const status = statusResult.ok ? parseTailscaleStatus(statusResult.stdout) : undefined
  const mappings = serveRead.mappings
  const failureText = [
    statusResult.ok ? undefined : statusResult.stderr ?? statusResult.error,
    serveRead.unknown ? serveRead.error : undefined,
  ].filter((text): text is string => text !== undefined && text.trim() !== '').join('\n')
  const permissionDenied = isTailscalePermissionError(failureText)
  const error = permissionDenied
    ? TAILSCALE_PERMISSION_MESSAGE
    : failureText.trim() === '' ? undefined : failureText.trim().split('\n')[0]
  const webPort = options.webPort
  const mapping = webPort === undefined
    ? undefined
    : mappings.find(entry => targetsHarness(entry, webPort))
  const url = mapping?.origin
  const reachable = url !== undefined && options.skipReachable !== true
    ? await (options.probe ?? defaultProbe)(url)
    : undefined
  return {
    installed: true,
    running: status?.online === true,
    loggedIn: status?.online === true && status.backendState === 'Running',
    ...status?.dnsName === undefined ? {} : { dnsName: status.dnsName },
    ips: status?.ips ?? [],
    served: url !== undefined,
    ...url === undefined ? {} : { url },
    ...mapping?.target === undefined ? {} : { target: mapping.target },
    ...mapping?.port === undefined ? {} : { httpsPort: mapping.port },
    ...reachable === undefined ? {} : { reachable },
    binary,
    mappings,
    ...serveRead.unknown ? { serveStatusUnknown: true } : {},
    ...error === undefined ? {} : { error },
    ...permissionDenied ? { permissionDenied: true } : {},
  }
}
