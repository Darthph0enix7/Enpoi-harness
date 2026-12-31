/**
 * Tailscale helpers for the lifecycle engine: `tailscale.exe` discovery
 * (PATH + Program Files + LocalAppData), `tailscale serve --bg` command
 * construction against the configured `DSH_WEB_PORT` (no `socat` systemd
 * forwarder on Windows), status parsing, and trusted-host state helpers.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { readInstallState, writeInstallState } from './state.mjs'
import { normalizePlatform } from './adapters/env.mjs'

const requireFromLifecycle = createRequire(import.meta.url)
function loadSharedTailscaleProbe() {
  for (const candidate of [
    '../../packages/util/tailscale-probe/lib/index.js',
    '../../packages/util/tailscale-probe/lib/types/index.js',
  ]) {
    try {
      const probe = requireFromLifecycle(candidate)
      // A leftover older build loads fine but lacks the shared parser.
      if (typeof probe.parseServeStatusResult === 'function') return probe
    } catch { /* try the next build layout */ }
  }
  return undefined
}
const sharedTailscaleProbe = loadSharedTailscaleProbe()

export const WINDOWS_TAILSCALE_CANDIDATES = [
  'Tailscale\\tailscale.exe',
  'Tailscale Corp\\tailscale.exe',
]

export const POSIX_COMMON_BINARIES = [
  '/usr/local/bin/tailscale',
  '/usr/bin/tailscale',
  '/opt/homebrew/bin/tailscale',
  '/snap/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
]

/** Candidate absolute paths for the Tailscale CLI on the target platform. */
export function tailscaleExeCandidates(options = {}) {
  const platform = normalizePlatform(options.platform ?? process.platform)
  const env = options.env ?? process.env
  const candidates = []
  if (env.DSH_TAILSCALE_BIN) candidates.push(env.DSH_TAILSCALE_BIN)
  if (platform === 'win32') {
    for (const root of [env.ProgramFiles ?? env.PROGRAMFILES, env['ProgramFiles(x86)'], env.LOCALAPPDATA]) {
      if (!root) continue
      for (const relative of WINDOWS_TAILSCALE_CANDIDATES) {
        candidates.push(path.win32.join(root, relative))
      }
    }
    candidates.push(path.win32.join(env.USERPROFILE ?? '', 'AppData', 'Local', 'Tailscale', 'tailscale.exe'))
    for (const dir of String(env.PATH ?? '').split(';')) {
      const trimmed = dir.trim().replace(/^"|"$/g, '')
      if (trimmed !== '') candidates.push(path.win32.join(trimmed, 'tailscale.exe'))
    }
  } else {
    candidates.push(...POSIX_COMMON_BINARIES)
    for (const dir of String(env.PATH ?? '').split(':')) {
      if (dir.trim() !== '') candidates.push(path.join(dir.trim(), 'tailscale'))
    }
  }
  return [...new Set(candidates.filter(candidate => candidate !== ''))]
}

/** First existing candidate (or DSH_TAILSCALE_BIN verbatim when provided). */
export function locateTailscaleBinary(options = {}) {
  const env = options.env ?? process.env
  if (env.DSH_TAILSCALE_BIN) return env.DSH_TAILSCALE_BIN
  const exists = options.exists ?? ((candidate) => {
    try { return fs.statSync(candidate).isFile() } catch { return false }
  })
  for (const candidate of tailscaleExeCandidates(options)) {
    if (exists(candidate)) return candidate
  }
  return undefined
}

/** `tailscale serve --bg --https=<httpsPort> http://127.0.0.1:<webPort>`. */
export function serveArgs(options) {
  const webPort = Number.isInteger(options.webPort) ? options.webPort : 3080
  const httpsPort = options.httpsPort
  if (Number.isInteger(httpsPort)) {
    return ['serve', '--bg', `--https=${String(httpsPort)}`, `http://127.0.0.1:${String(webPort)}`]
  }
  return ['serve', '--bg', `http://127.0.0.1:${String(webPort)}`]
}

export function offArgs(options = {}) {
  const httpsPort = options.httpsPort
  if (Number.isInteger(httpsPort)) return ['serve', `--https=${String(httpsPort)}`, 'off']
  return ['serve', 'off']
}

export function statusArgs() {
  return ['status', '--json']
}

/** Command plan for exposing the local web port on the tailnet. */
export function servePlan(options) {
  const binary = options.binary ?? locateTailscaleBinary(options)
  if (binary === undefined) return undefined
  return { via: 'tailscale', command: binary, args: serveArgs(options), webPort: options.webPort }
}

export function stopPlan(options = {}) {
  const binary = options.binary ?? locateTailscaleBinary(options)
  if (binary === undefined) return undefined
  return { via: 'tailscale', command: binary, args: offArgs(options) }
}

/** Parse `tailscale status --json` minimally. */
export function parseTailscaleStatus(raw) {
  let parsed
  try { parsed = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { return undefined }
  if (!parsed || typeof parsed !== 'object') return undefined
  const self = parsed.Self && typeof parsed.Self === 'object' ? parsed.Self : undefined
  const dnsName = typeof self?.DNSName === 'string' ? self.DNSName.replace(/\.$/, '') : undefined
  const ips = Array.isArray(self?.TailscaleIPs) ? self.TailscaleIPs.filter(ip => typeof ip === 'string') : []
  const backendState = typeof parsed.BackendState === 'string' ? parsed.BackendState : undefined
  return {
    backendState,
    online: backendState === 'Running' || self?.Online === true,
    dnsName: dnsName !== '' ? dnsName : undefined,
    ips,
  }
}

/** Whether an existing serve target URL points at this harness web port. */
export function targetsHarness(target, webPort) {
  if (typeof target !== 'string' || !Number.isInteger(webPort)) return false
  return new RegExp(`^(?:(?:https?|tcp):\\/\\/)?(?:127\\.0\\.0\\.1|localhost):${String(webPort)}\\/?$`, 'u').test(target)
}

/** Trusted authorities for an exposure (mirrors apps/cli/src/tailscale.ts). */
export function trustedHostsFor({ ip, dnsName, httpsPort, webPort, shortHost }) {
  const hosts = []
  if (ip) hosts.push(ip, `${ip}:${String(webPort)}`)
  if (shortHost) hosts.push(shortHost, `${shortHost}:${String(webPort)}`)
  if (dnsName) hosts.push(dnsName, `${dnsName}:${String(httpsPort)}`)
  return [...new Set(hosts)]
}

/** Persist (or clear) trusted hosts in install-state.json without clobbering other fields. */
export function updateTrustedHostsState(prefix, hosts, options = {}) {
  const state = readInstallState(prefix, options)
  if (state === undefined) return false
  const tailnet = { ...(state.tailnet && typeof state.tailnet === 'object' ? state.tailnet : {}) }
  tailnet.trustedHosts = [...hosts]
  return writeInstallState(prefix, { ...state, tailnet }, options) !== undefined
}

/** Configured web port: env DSH_WEB_PORT > state.webPort > 3080. */
export function configuredWebPort(state, env = process.env) {
  const raw = env.DSH_WEB_PORT
  if (raw !== undefined && /^\d{1,5}$/.test(raw)) {
    const port = Number(raw)
    if (port >= 1 && port <= 65535) return port
  }
  if (state && Number.isInteger(state.webPort) && state.webPort >= 1 && state.webPort <= 65535) return state.webPort
  return 3080
}

/** Parse serve status through the shared tailscale-probe implementation. */
export function parseServeStatusResult(text) {
  if (sharedTailscaleProbe?.parseServeStatusResult !== undefined) return sharedTailscaleProbe.parseServeStatusResult(text)
  return { ok: false, mappings: [], unknown: true, error: 'shared tailscale probe unavailable' }
}

/** Mapping list compatibility wrapper; new code uses {@link parseServeStatusResult}. */
export function parseServeStatus(text) {
  return [...parseServeStatusResult(text).mappings]
}

/** Read serve status, preferring JSON and falling back to text. */
export function readServeStatus(binary, capture) {
  const json = capture(binary, ['serve', 'status', '--json'])
  if (json !== undefined) {
    const parsed = parseServeStatusResult(json)
    if (!parsed.unknown) return parsed
  }
  return parseServeStatusResult(capture(binary, ['serve', 'status']))
}

/** Whether a mapping is exactly the harness's single-root proxy. */
export function isHarnessMapping(mapping, webPort) {
  if (mapping?.complex === true) return false
  return targetsHarness(mapping?.target, webPort)
}

/** Whether the user explicitly switched Tailscale exposure off. */
export function tailnetOptedOut(env = process.env, state) {
  if (env.DSH_NO_TAILNET === '1' || env.DSH_NO_TAILNET === 'true') return true
  const tailnet = state?.tailnet
  if (!tailnet || typeof tailnet !== 'object') return false
  if (tailnet.auto === false) return true
  if (tailnet.auto === true) return false
  return tailnet.enabled === false
}

/** Configured tailnet HTTPS port: env DSH_TAILNET_PORT > state.tailnet.httpsPort > 8443. */
export function configuredTailnetPort(state, env = process.env) {
  const raw = env.DSH_TAILNET_PORT
  if (raw !== undefined && /^\d{1,5}$/.test(raw)) {
    const port = Number(raw)
    if (port >= 1 && port <= 65535) return port
  }
  const recorded = state?.tailnet?.httpsPort
  if (Number.isInteger(recorded) && recorded >= 1 && recorded <= 65535) return recorded
  return 8443
}

/** Bounded synchronous capture for the short-lived installer CLI. */
export function defaultTailscaleCapture(command, args, env = process.env) {
  const result = spawnSync(command, [...args], { encoding: 'utf8', timeout: 5000, env, windowsHide: true })
  if (result.error !== undefined || result.status !== 0) return undefined
  return result.stdout
}

/** Bounded synchronous command plan runner for the short-lived installer CLI. */
export function defaultTailscaleRun(plan, env = process.env) {
  const result = spawnSync(plan.command, plan.args ?? [], { encoding: 'utf8', timeout: 5000, env, windowsHide: true })
  return {
    ok: result.error === undefined && result.status === 0,
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? (result.error?.message ?? ''),
  }
}

/** Check whether one serve port is free, ours, or owned by another service. */
export function checkTailscalePort(options = {}) {
  const env = options.env ?? process.env
  const binary = options.binary ?? locateTailscaleBinary(options)
  if (binary === undefined) return { ok: false, status: 'not-installed', message: 'tailscale CLI not installed' }
  const port = options.port ?? 3080
  const webPort = options.webPort ?? 3080
  const capture = options.capture ?? ((command, args) => defaultTailscaleCapture(command, args, env))
  const serve = options.serve ?? readServeStatus(binary, capture)
  if (serve.unknown) {
    return { ok: false, status: 'unknown', message: `could not read tailscale serve status; not changing port ${String(port)}` }
  }
  const existing = serve.mappings.find(mapping => mapping.port === port)
  if (existing === undefined) return { ok: true, status: 'free', port }
  if (isHarnessMapping(existing, webPort)) return { ok: true, status: 'ours', port }
  return {
    ok: false,
    conflict: true,
    status: 'conflict',
    message: `port ${String(port)} is already served to ${existing.target ?? existing.origin ?? 'another service'}; not changing it`,
  }
}

/**
 * Claim the harness's serve entry on one port. An unreadable status changes
 * nothing; a foreign mapping is reported and left untouched; `serve reset` is
 * never run.
 */
export function claimTailscaleServe(options = {}) {
  const env = options.env ?? process.env
  const binary = options.binary ?? locateTailscaleBinary(options)
  if (binary === undefined) return { ok: false, status: 'not-installed', message: 'tailscale CLI not installed' }
  const webPort = options.webPort ?? 3080
  const httpsPort = options.httpsPort ?? 8443
  const capture = options.capture ?? ((command, args) => defaultTailscaleCapture(command, args, env))
  const runPlan = options.runPlan ?? ((plan) => defaultTailscaleRun(plan, env))
  const serve = options.serve ?? readServeStatus(binary, capture)
  if (serve.unknown) {
    return {
      ok: false,
      status: 'unknown',
      message: `could not read tailscale serve status; not changing HTTPS :${String(httpsPort)}`,
    }
  }
  const existing = serve.mappings.find(mapping => mapping.port === httpsPort)
  if (existing !== undefined && !isHarnessMapping(existing, webPort)) {
    return {
      ok: false,
      conflict: true,
      status: 'conflict',
      message: `HTTPS :${String(httpsPort)} is already served to ${existing.target ?? existing.origin ?? 'another service'}; not changing it`,
    }
  }
  if (existing !== undefined && options.releaseOwn !== true) {
    return { ok: true, status: 'already served', httpsPort, webPort }
  }
  if (existing !== undefined) {
    const off = stopPlan({ binary, httpsPort })
    if (off) runPlan(off)
  }
  const plan = servePlan({ binary, httpsPort, webPort })
  const ran = runPlan(plan)
  if (!ran.ok) {
    return {
      ok: false,
      status: 'manual run needed',
      message: `could not claim HTTPS :${String(httpsPort)}; run: tailscale serve --bg --https=${String(httpsPort)} http://127.0.0.1:${String(webPort)}`,
    }
  }
  return { ok: true, status: 'claimed', httpsPort, webPort }
}

/**
 * Release the harness's own Tailscale serve mapping recorded in install-state.
 * Only a mapping that targets this harness web port is removed; a foreign
 * mapping or an unreadable serve status is reported and left untouched.
 */
export function releaseTailscaleExposure(options = {}) {
  const env = options.env ?? process.env
  const state = options.state ?? (options.prefix ? readInstallState(options.prefix) : undefined)
  const tailnet = state?.tailnet
  if (!tailnet || typeof tailnet !== 'object' || (tailnet.enabled !== true && !Number.isInteger(tailnet.httpsPort))) {
    return { ok: true, skipped: true, status: 'no recorded tailnet exposure' }
  }
  const binary = options.binary ?? locateTailscaleBinary(options)
  if (binary === undefined) return { ok: true, skipped: true, status: 'tailscale CLI not installed' }
  const webPort = options.webPort ?? configuredWebPort(state, env)
  const httpsPort = options.httpsPort ?? configuredTailnetPort(state, env)
  const capture = options.capture ?? ((command, args) => defaultTailscaleCapture(command, args, env))
  const runPlan = options.runPlan ?? ((plan) => defaultTailscaleRun(plan, env))
  const serve = options.serve ?? readServeStatus(binary, capture)
  if (serve.unknown) {
    return {
      ok: false,
      skipped: true,
      status: 'unknown',
      message: `tailnet: ${serve.error ?? 'could not read tailscale serve status'}; left the serve mapping unchanged`,
    }
  }
  const existing = serve.mappings.find(mapping => mapping.port === httpsPort)
  if (existing === undefined) return { ok: true, skipped: true, status: 'not served' }
  if (!isHarnessMapping(existing, webPort)) {
    return {
      ok: true,
      skipped: true,
      status: 'foreign',
      message: `tailnet: HTTPS :${String(httpsPort)} is served to ${existing.target ?? existing.origin ?? 'another service'}; left it unchanged`,
    }
  }
  const plan = stopPlan({ binary, httpsPort })
  const ran = plan ? runPlan(plan) : { ok: true }
  if (!ran.ok) {
    return { ok: false, status: 'failed', message: `tailnet: could not release HTTPS :${String(httpsPort)}` }
  }
  return { ok: true, released: true, status: 'released', httpsPort, webPort, plan }
}

/**
 * Set up the harness's own Tailscale serve entry on any platform. Missing
 * Tailscale is a hint, never a failure. A foreign mapping on the wanted port
 * is reported and left untouched; `serve off`/`reset` are never run blindly.
 */
export function ensureTailscaleExposure(options = {}) {
  const env = options.env ?? process.env
  const state = options.state ?? (options.prefix ? readInstallState(options.prefix) : undefined)
  if (options.noTailnet === true || tailnetOptedOut(env, state)) {
    return { ok: true, skipped: true, status: 'skipped (tailnet exposure off)' }
  }
  const binary = options.binary ?? locateTailscaleBinary(options)
  if (binary === undefined) {
    return {
      ok: true,
      skipped: true,
      status: 'skipped (tailscale CLI not installed)',
      hint: 'Install Tailscale, run `tailscale up`, then the harness sets up its own serve entry (or run: dsh tailscale serve)',
    }
  }
  const webPort = options.webPort ?? configuredWebPort(state, env)
  const httpsPort = options.httpsPort ?? configuredTailnetPort(state, env)
  const capture = options.capture ?? ((command, args) => defaultTailscaleCapture(command, args, env))
  const runPlan = options.runPlan ?? ((plan) => defaultTailscaleRun(plan, env))
  const status = parseTailscaleStatus(capture(binary, statusArgs()))
  if (status === undefined || !status.online) {
    return {
      ok: true,
      skipped: true,
      status: 'skipped (tailscale not running or not logged in)',
      hint: 'Run `tailscale up`, then the harness sets up its own serve entry',
    }
  }
  const serve = readServeStatus(binary, capture)
  if (serve.unknown) {
    return {
      ok: true,
      skipped: true,
      status: 'unknown',
      message: `tailnet: ${serve.error ?? 'could not read tailscale serve status'}; not changing anything`,
    }
  }
  const claim = claimTailscaleServe({ binary, httpsPort, webPort, capture, runPlan, serve, releaseOwn: false })
  if (!claim.ok) {
    return { ...claim, ok: true, message: `tailnet: ${claim.message}` }
  }
  const url = status.dnsName ? `https://${status.dnsName}${httpsPort === 443 ? '' : `:${String(httpsPort)}`}` : undefined
  if (claim.status === 'already served') {
    return { ok: true, status: 'already served', url, httpsPort, webPort }
  }
  const ip = status.ips.find(candidate => /^100\./.test(candidate)) ?? status.ips[0]
  const trustedHosts = trustedHostsFor({ ip, dnsName: status.dnsName, httpsPort, webPort })
  if (options.prefix) {
    const current = readInstallState(options.prefix) ?? state ?? {}
    writeInstallState(options.prefix, {
      ...current,
      tailnet: { enabled: true, auto: true, httpsPort, url, ip, dnsName: status.dnsName, trustedHosts },
    })
  }
  return { ok: true, status: 'claimed', url, httpsPort, webPort, trustedHosts }
}
