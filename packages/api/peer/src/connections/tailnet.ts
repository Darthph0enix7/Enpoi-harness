/**
 * Tailnet discovery and caller verification for the one device list.
 *
 * Discovery reads `tailscale status --json` and offers only online peers that
 * belong to the same Tailscale user, carry no tags, and are not shared-in
 * nodes. Being on the tailnet never grants access: the accepting device runs
 * `tailscale whois --json` on the real socket address and accepts automatically
 * only when the caller is the same user, untagged, and not shared. A request
 * that arrived through `tailscale serve` (loopback socket plus a forwarding
 * header) is never treated as proof, because a local process can forge those
 * headers; it falls back to the normal pending pairing request.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/tailnet
 */

import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'

/** One bounded Tailscale command result. */
export interface TailnetRunResult {
  readonly ok: boolean
  readonly stdout?: string
  readonly stderr?: string
  readonly error?: string
}

/** One peer row projected from `tailscale status --json`. */
export interface TailnetPeer {
  readonly id?: string
  readonly hostName: string
  readonly dnsName?: string
  readonly userId?: string
  readonly tags: readonly string[]
  readonly shareeNode: boolean
  readonly online: boolean
  readonly ipv4?: string
  readonly ipv6?: string
  readonly os?: string
}

/** The self and peer facts discovery and verification need. */
export interface TailnetStatusFacts {
  readonly selfId?: string
  readonly selfUserId?: string
  readonly selfTags: readonly string[]
  readonly selfHostName?: string
  readonly peers: readonly TailnetPeer[]
}

/** One `tailscale whois --json` projection. */
export interface TailnetWhois {
  readonly userId?: string
  readonly loginName?: string
  readonly tags: readonly string[]
  readonly addresses: readonly string[]
  readonly name?: string
  readonly shareeNode: boolean
}

/** One harness found on the user's own tailnet. */
export interface TailnetCandidate {
  readonly name: string
  readonly hostName?: string
  readonly dnsName?: string
  readonly address: string
  readonly port: number
  readonly endpoint: string
  readonly deviceId?: string
  readonly fingerprint?: string
}

/** Discovery result; `available` is false when Tailscale is missing or fails. */
export interface TailnetDiscoveryResult {
  readonly available: boolean
  readonly devices: readonly TailnetCandidate[]
}

/** Caller verification result. */
export interface TailnetVerification {
  readonly verified: boolean
  readonly reason?: string
  readonly name?: string
}

/** Injected seams; production uses the real CLI and fetch. */
export interface TailnetDiscoveryDeps {
  readonly env?: NodeJS.ProcessEnv
  readonly locate?: () => string | undefined
  readonly run?: (command: string, args: readonly string[]) => Promise<TailnetRunResult>
  readonly fetch?: typeof fetch
  readonly now?: () => number
  readonly statusTtlMs?: number
  readonly discoverTtlMs?: number
  readonly probeTimeoutMs?: number
}

/** Default harness port probed on a tailnet peer. */
const DEFAULT_HARNESS_PORT = 3080
/** How long a `tailscale status --json` read is reused. */
const STATUS_TTL_MS = 15_000
/** How long a discovery result is reused. */
const DISCOVER_TTL_MS = 15_000
/** Per-probe timeout for a candidate harness. */
const PROBE_TIMEOUT_MS = 1_500

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value !== '') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry !== '') : []
}

/** Strip an IPv4-mapped prefix and any zone suffix from a socket address. */
export function normalizeAddress(address: string | undefined): string | undefined {
  if (address === undefined) return undefined
  let value = address.trim().toLowerCase()
  const zone = value.indexOf('%')
  if (zone !== -1) value = value.slice(0, zone)
  if (value.startsWith('::ffff:')) {
    const mapped = value.slice('::ffff:'.length)
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(mapped)) value = mapped
  }
  return value === '' ? undefined : value
}

/** Whether an address is a Tailscale CGNAT or IPv6 tailnet address. */
export function isTailnetAddress(address: string | undefined): boolean {
  const value = normalizeAddress(address)
  if (value === undefined) return false
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(value)
  if (v4 !== null) {
    const first = Number(v4[1])
    const second = Number(v4[2])
    return first === 100 && second >= 64 && second <= 127
  }
  return value.startsWith('fd7a:115c:a1e0:')
}

function isIpv4(value: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(value)
}

function isIpv6(value: string): boolean {
  return value.includes(':')
}

/**
 * Parse `tailscale status --json` into self and peer facts. Returns undefined
 * for malformed input; a missing binary is handled by the caller.
 * @param json - raw stdout.
 * @returns the projected facts.
 */
export function parseTailnetStatus(json: string | undefined): TailnetStatusFacts | undefined {
  if (json === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const self = isRecord(parsed.Self) ? parsed.Self : {}
  const selfId = stringOf(self.ID)
  const selfUserId = stringOf(self.UserID)
  const selfTags = stringList(self.Tags)
  const selfHostName = stringOf(self.HostName)
  const peers: TailnetPeer[] = []
  if (isRecord(parsed.Peer)) {
    for (const raw of Object.values(parsed.Peer)) {
      if (!isRecord(raw)) continue
      const ips = stringList(raw.TailscaleIPs)
      const ipv4 = ips.find(isIpv4)
      const ipv6 = ips.find(isIpv6)
      const dnsName = stringOf(raw.DNSName)?.replace(/\.$/u, '')
      const hostName = stringOf(raw.HostName) ?? dnsName?.split('.', 1)[0] ?? ipv4 ?? ipv6 ?? ''
      const id = stringOf(raw.ID)
      const userId = stringOf(raw.UserID)
      const os = stringOf(raw.OS)
      peers.push({
        ...(id === undefined ? {} : { id }),
        hostName,
        ...(dnsName === undefined || dnsName === '' ? {} : { dnsName }),
        ...(userId === undefined ? {} : { userId }),
        tags: stringList(raw.Tags),
        shareeNode: raw.ShareeNode === true,
        online: raw.Online === true,
        ...(ipv4 === undefined ? {} : { ipv4 }),
        ...(ipv6 === undefined ? {} : { ipv6 }),
        ...(os === undefined ? {} : { os }),
      })
    }
  }
  return {
    ...(selfId === undefined ? {} : { selfId }),
    ...(selfUserId === undefined ? {} : { selfUserId }),
    selfTags,
    ...(selfHostName === undefined ? {} : { selfHostName }),
    peers,
  }
}

/**
 * Parse `tailscale whois --json` into the fields verification checks.
 * @param json - raw stdout.
 * @returns the projection, or undefined when malformed.
 */
export function parseTailnetWhois(json: string | undefined): TailnetWhois | undefined {
  if (json === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const node = isRecord(parsed.Node) ? parsed.Node : undefined
  if (node === undefined) return undefined
  const profile = isRecord(parsed.UserProfile) ? parsed.UserProfile : undefined
  const userId = stringOf(node.User) ?? stringOf(node.UserID) ?? stringOf(profile?.ID)
  const loginName = stringOf(profile?.LoginName)
  const name = stringOf(node.Name)
  const addresses = stringList(node.Addresses).map(entry => normalizeAddress(entry.split('/', 1)[0]) ?? entry)
  return {
    ...(userId === undefined ? {} : { userId }),
    ...(loginName === undefined ? {} : { loginName }),
    tags: stringList(node.Tags),
    addresses,
    ...(name === undefined ? {} : { name }),
    shareeNode: node.ShareeNode === true,
  }
}

/** Whether a peer row belongs to the same user and is eligible to be offered. */
export function isSameUserPeer(peer: TailnetPeer, facts: TailnetStatusFacts): boolean {
  if (facts.selfUserId === undefined || facts.selfTags.length > 0) return false
  if (!peer.online || peer.shareeNode || peer.tags.length > 0) return false
  if (peer.userId !== facts.selfUserId) return false
  if (peer.id !== undefined && facts.selfId !== undefined && peer.id === facts.selfId) return false
  return peer.ipv4 !== undefined
}

function executable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Locate the tailscale CLI without spawning it. */
export function locateTailscaleBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.DSH_TAILSCALE_BIN
  if (explicit !== undefined && explicit !== '' && executable(explicit)) return explicit
  const separator = process.platform === 'win32' ? ';' : ':'
  const binaryName = process.platform === 'win32' ? 'tailscale.exe' : 'tailscale'
  const pathValue = env.PATH ?? (process.platform === 'win32' ? env.Path : undefined) ?? ''
  for (const rawDir of pathValue.split(separator)) {
    const dir = rawDir.trim().replace(/^"|"$/gu, '')
    if (dir === '') continue
    const candidate = join(dir, binaryName)
    if (executable(candidate)) return candidate
  }
  if (process.platform === 'darwin' && executable('/Applications/Tailscale.app/Contents/MacOS/Tailscale')) {
    return '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
  }
  const candidates = process.platform === 'win32'
    ? [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]
      .filter((root): root is string => typeof root === 'string' && root !== '')
      .map(root => join(root, 'Tailscale', 'tailscale.exe'))
    : ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/usr/bin/tailscale', '/usr/sbin/tailscale']
  for (const candidate of candidates) {
    if (executable(candidate)) return candidate
  }
  return undefined
}

function defaultRun(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<TailnetRunResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { encoding: 'utf8', timeout: 5_000, env, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error === null) resolve({ ok: true, stdout, stderr })
        else resolve({ ok: false, stdout, stderr, error: error.message })
      },
    )
  })
}

/** Tailnet discovery and caller verification with injectable seams. */
export class TailnetDiscovery {
  private readonly env: NodeJS.ProcessEnv
  private readonly now: () => number
  private readonly fetchImpl: typeof fetch
  private readonly statusTtlMs: number
  private readonly discoverTtlMs: number
  private readonly probeTimeoutMs: number
  private statusCache: { facts: TailnetStatusFacts | undefined; at: number } | undefined
  private discovering: Promise<TailnetDiscoveryResult> | undefined
  private discoverCache: { result: TailnetDiscoveryResult; at: number } | undefined

  constructor(private readonly deps: TailnetDiscoveryDeps = {}) {
    this.env = deps.env ?? process.env
    this.now = deps.now ?? Date.now
    this.fetchImpl = deps.fetch ?? globalThis.fetch
    this.statusTtlMs = deps.statusTtlMs ?? STATUS_TTL_MS
    this.discoverTtlMs = deps.discoverTtlMs ?? DISCOVER_TTL_MS
    this.probeTimeoutMs = deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS
  }

  private binary(): string | undefined {
    return this.deps.locate !== undefined ? this.deps.locate() : locateTailscaleBinary(this.env)
  }

  private async run(args: readonly string[]): Promise<TailnetRunResult> {
    const binary = this.binary()
    if (binary === undefined) return { ok: false, error: 'tailscale not installed' }
    if (this.deps.run !== undefined) return await this.deps.run(binary, args)
    return await defaultRun(binary, args, this.env)
  }

  /** Read `tailscale status --json`, cached briefly. */
  async status(): Promise<TailnetStatusFacts | undefined> {
    const now = this.now()
    if (this.statusCache !== undefined && now - this.statusCache.at < this.statusTtlMs) return this.statusCache.facts
    const result = await this.run(['status', '--json'])
    const facts = result.ok ? parseTailnetStatus(result.stdout) : undefined
    this.statusCache = { facts, at: now }
    return facts
  }

  /**
   * Find harnesses on the user's own tailnet. Only online, same-user,
   * untagged, non-shared peers are probed; a peer that does not answer as a
   * harness is not offered.
   * @param options - local web port to probe beside the default harness port.
   * @returns available=false when Tailscale is missing or fails.
   */
  async discover(options: { readonly localPort?: number } = {}): Promise<TailnetDiscoveryResult> {
    if (this.discovering !== undefined) return await this.discovering
    const search = this.search(options)
    this.discovering = search
    try {
      return await search
    } finally {
      this.discovering = undefined
    }
  }

  private async search(options: { readonly localPort?: number }): Promise<TailnetDiscoveryResult> {
    const now = this.now()
    if (this.discoverCache !== undefined && now - this.discoverCache.at < this.discoverTtlMs) {
      return this.discoverCache.result
    }
    const facts = await this.status()
    if (facts === undefined || facts.selfUserId === undefined || facts.selfTags.length > 0) {
      const result = { available: false, devices: [] }
      this.discoverCache = { result, at: now }
      return result
    }
    const ports = [...new Set([
      DEFAULT_HARNESS_PORT,
      ...(typeof options.localPort === 'number' && options.localPort > 0 && options.localPort < 65536 ? [options.localPort] : []),
    ])]
    const found = await Promise.all(facts.peers
      .filter(peer => isSameUserPeer(peer, facts))
      .map(async peer => await this.probePeer(peer, ports)))
    const devices = found.filter(device => device !== undefined)
    const result = { available: true, devices }
    this.discoverCache = { result, at: now }
    return result
  }

  private async probePeer(peer: TailnetPeer, ports: readonly number[]): Promise<TailnetCandidate | undefined> {
    for (const port of ports) {
      const base = `http://${peer.ipv4 ?? ''}:${String(port)}`
      const identified = await this.probeIdentify(base)
      if (identified !== undefined) {
        return {
          name: identified.deviceName ?? peer.hostName,
          hostName: peer.hostName,
          ...(peer.dnsName === undefined ? {} : { dnsName: peer.dnsName }),
          address: peer.ipv4 ?? '',
          port,
          endpoint: base,
          ...(identified.deviceId === undefined ? {} : { deviceId: identified.deviceId }),
          ...(identified.fingerprint === undefined ? {} : { fingerprint: identified.fingerprint }),
        }
      }
      if (await this.probePing(base)) {
        return {
          name: peer.hostName,
          hostName: peer.hostName,
          ...(peer.dnsName === undefined ? {} : { dnsName: peer.dnsName }),
          address: peer.ipv4 ?? '',
          port,
          endpoint: base,
        }
      }
    }
    return undefined
  }

  private async probeIdentify(base: string): Promise<{ deviceId?: string; deviceName?: string; fingerprint?: string } | undefined> {
    try {
      const response = await this.fetchImpl(`${base}/api/connections/pair/identify`, {
        method: 'GET',
        signal: AbortSignal.timeout(this.probeTimeoutMs),
      })
      if (!response.ok) return undefined
      const body = await response.json().catch(() => undefined) as unknown
      if (!isRecord(body) || body.ok !== true) return undefined
      const deviceId = stringOf(body.deviceId)
      const deviceName = stringOf(body.deviceName)
      const fingerprint = stringOf(body.fingerprint)
      return {
        ...(deviceId === undefined ? {} : { deviceId }),
        ...(deviceName === undefined ? {} : { deviceName }),
        ...(fingerprint === undefined ? {} : { fingerprint }),
      }
    } catch {
      return undefined
    }
  }

  private async probePing(base: string): Promise<boolean> {
    try {
      const response = await this.fetchImpl(`${base}/api/connections/pair/ping`, {
        method: 'GET',
        signal: AbortSignal.timeout(this.probeTimeoutMs),
      })
      return response.ok
    } catch {
      return false
    }
  }

  /**
   * Verify a caller from the real socket address. Only a direct tailnet socket
   * can be verified; loopback (including `tailscale serve`) and LAN addresses
   * are never proof.
   * @param address - `req.socket.remoteAddress`.
   * @returns verified=true only for the same user, untagged, non-shared node.
   */
  async verifyCaller(address: string | undefined): Promise<TailnetVerification> {
    const normalized = normalizeAddress(address)
    if (normalized === undefined || !isTailnetAddress(normalized)) {
      return { verified: false, reason: 'not-tailnet' }
    }
    const facts = await this.status()
    if (facts === undefined || facts.selfUserId === undefined || facts.selfTags.length > 0) {
      return { verified: false, reason: 'tailscale-unavailable' }
    }
    const statusPeer = facts.peers.find(peer => peer.ipv4 === normalized || peer.ipv6 === normalized)
    if (statusPeer !== undefined && (!isSameUserPeer(statusPeer, facts) || !statusPeer.online)) {
      return { verified: false, reason: 'not-same-user' }
    }
    const whoisResult = await this.run(['whois', '--json', normalized])
    if (whoisResult.ok) {
      const whois = parseTailnetWhois(whoisResult.stdout)
      if (whois !== undefined) {
        if (whois.userId === undefined || whois.userId !== facts.selfUserId) return { verified: false, reason: 'not-same-user' }
        if (whois.tags.length > 0) return { verified: false, reason: 'tagged' }
        if (whois.shareeNode) return { verified: false, reason: 'shared' }
        if (whois.addresses.length > 0 && !whois.addresses.includes(normalized)) return { verified: false, reason: 'address-mismatch' }
        return { verified: true, ...(whois.name === undefined ? {} : { name: whois.name }) }
      }
    }
    // Fall back to the status peer list when whois is unavailable: the same
    // user/untagged/non-shared checks still apply.
    if (statusPeer !== undefined && isSameUserPeer(statusPeer, facts)) {
      return { verified: true, name: statusPeer.hostName }
    }
    return { verified: false, reason: 'whois-failed' }
  }
}
