/**
 * Tailscale helpers for the lifecycle engine: `tailscale.exe` discovery
 * (PATH + Program Files + LocalAppData), `tailscale serve --bg` command
 * construction against the configured `DSH_WEB_PORT` (no `socat` systemd
 * forwarder on Windows), status parsing, and trusted-host state helpers.
 */
import fs from 'node:fs'
import path from 'node:path'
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
