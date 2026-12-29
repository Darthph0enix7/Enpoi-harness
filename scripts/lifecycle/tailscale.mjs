/**
 * Tailscale helpers for the lifecycle engine: `tailscale.exe` discovery
 * (PATH + Program Files + LocalAppData), `tailscale serve --bg` command
 * construction against the configured `DSH_WEB_PORT` (no `socat` systemd
 * forwarder on Windows), status parsing, and trusted-host state helpers.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { readInstallState, writeInstallState } from './state.mjs'
import { normalizePlatform } from './adapters/env.mjs'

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
  return target.includes(`127.0.0.1:${String(webPort)}`) || target.includes(`localhost:${String(webPort)}`)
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

/** Parse `tailscale serve status` text into port/origin/target mappings. */
export function parseServeStatus(text) {
  if (typeof text !== 'string' || text.trim() === '') return []
  const mappings = []
  const add = (origin, target) => {
    let port
    try {
      const parsed = new URL(origin)
      port = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port)
    } catch { port = undefined }
    mappings.push({ port, origin, target })
  }
  const inline = /(https?:\/\/[^\s()]+)(?:\s+\([^)]*\))?\s*(?:->|=>)\s*(https?:\/\/[^\s,}]+)/gu
  for (const match of text.matchAll(inline)) {
    if (match[1] !== undefined) add(match[1], match[2])
  }
  if (mappings.length > 0) return mappings
  let pendingOrigin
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

/**
 * Set up the harness's own Tailscale serve entry on any platform. Missing
 * Tailscale is a hint, never a failure. A foreign mapping on the wanted port
 * is reported and left untouched; `serve off`/`reset` are never run blindly.
 */
export function ensureTailscaleExposure(options = {}) {
  const env = options.env ?? process.env
  const state = options.state ?? (options.prefix ? readInstallState(options.prefix) : undefined)
  if (tailnetOptedOut(env, state)) {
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
  const mappings = parseServeStatus(capture(binary, ['serve', 'status']))
  const existing = mappings.find(mapping => mapping.port === httpsPort)
  if (existing !== undefined && !targetsHarness(existing.target, webPort)) {
    return {
      ok: true,
      conflict: true,
      status: 'conflict',
      message: `tailnet: HTTPS :${String(httpsPort)} is already served to ${existing.target ?? existing.origin ?? 'another service'}; not changing it`,
    }
  }
  const url = status.dnsName ? `https://${status.dnsName}${httpsPort === 443 ? '' : `:${String(httpsPort)}`}` : undefined
  if (existing !== undefined) {
    return { ok: true, status: 'already served', url, httpsPort, webPort }
  }
  const plan = servePlan({ binary, httpsPort, webPort })
  const ran = runPlan(plan)
  if (!ran.ok) {
    return {
      ok: true,
      status: 'manual run needed',
      message: `tailnet: could not claim HTTPS :${String(httpsPort)}; run: tailscale serve --bg --https=${String(httpsPort)} http://127.0.0.1:${String(webPort)}`,
    }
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
