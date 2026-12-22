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
}

/** Injected seams; production uses the defaults. */
export interface TailscaleProbeOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** Resolve the tailscale executable; undefined when not installed. */
  locate?: () => string | undefined
  /** Capture a command's stdout; undefined when it fails. */
  capture?: (command: string, args: readonly string[]) => string | undefined | Promise<string | undefined>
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
 * Non-blocking capture used by long-lived Hosts: a synchronous spawn inside
 * the server froze every request for up to the 5 s timeout per call.
 */
export function defaultCaptureAsync(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(command, [...args], { encoding: 'utf8', timeout: 5000, env, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      resolve(error === null ? stdout : undefined)
    })
  })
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

/**
 * Parse `tailscale serve status` text. The human format puts the origin on its
 * own line and the forward target on the next (`|-- proxy http://…`), while a
 * compact form joins them with `->`. Both are recognized; unknown shapes yield
 * no mappings rather than a false conflict.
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
export function targetsHarness(mapping: ServeMapping, webPort: number): boolean {
  const target = mapping.target ?? ''
  return new RegExp(`(?:127\\.0\\.0\\.1|localhost):${String(webPort)}(?:/|$)`, 'u').test(target)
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
  const capture = options.capture ?? ((command, args) => defaultCaptureAsync(command, args, options.env ?? process.env))
  const binary = options.locate !== undefined ? options.locate() : locateTailscale(options)
  if (binary === undefined) {
    return { installed: false, running: false, loggedIn: false, ips: [], served: false }
  }
  const status = parseTailscaleStatus(await capture(binary, ['status', '--json']))
  const mappings = parseServeStatus(await capture(binary, ['serve', 'status']))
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
  }
}
