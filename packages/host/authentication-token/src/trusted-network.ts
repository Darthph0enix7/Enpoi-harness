/**
 * Trusted-network authority classification for the Enpoi tailnet bypass.
 *
 * Tailscale/WireGuard already authenticates the network path, so a browser on
 * the operator's tailnet reaches the Harness without a launch token, cookie, or
 * password. Only the request's real `Host` authority is classified here; no
 * forwarded or client-supplied header participates. The classifier is pure so
 * callers and tests inject the machine's own hostnames instead of reading the
 * OS at module scope.
 * @module @deepseek-ai/dsh-host-authentication-token/src/trusted-network
 */

import { createHash } from 'node:crypto'
import { hostname as systemHostname } from 'node:os'
import { isLoopbackHostname } from '@deepseek-ai/dsh-client-connection'
import type { PeerId } from '@deepseek-ai/dsh-typert-protocol'

/** Optional inputs for {@link isTrustedNetworkAuthority}. */
export interface TrustedNetworkOptions {
  /**
   * The machine's own hostnames: the fully qualified name and/or its short
   * form. Omitted, the OS hostname and its short form are read lazily.
   */
  readonly ownHostnames?: readonly string[] | undefined
  /**
   * Classify loopback (`localhost`, 127.0.0.0/8, `[::1]`) as trusted; default
   * true. The browser bypass sets this off to retain the documented loopback
   * launch-token flow unless `trustLoopback` is enabled.
   */
  readonly includeLoopback?: boolean | undefined
}

/** Human-readable rule classes logged when tailnet trust activates. */
export const TRUSTED_NETWORK_RULES: readonly string[] = Object.freeze([
  '*.ts.net',
  '100.64.0.0/10',
  'this machine hostname and its short form',
  'localhost / 127.0.0.0/8 / [::1]',
  'fd7a:115c:a1e0::/48',
])

/** Fixed namespace for the synthetic tailnet operator identity. */
const TAILNET_OPERATOR_NAMESPACE = 'dsh-tailnet-operator'

let defaultOwnHostnames: readonly string[] | undefined

function normalizeOwnHostnames(names: readonly string[]): readonly string[] {
  const normalized = new Set<string>()
  for (const name of names) {
    const qualified = name.trim().toLowerCase()
    if (qualified === '') continue
    normalized.add(qualified)
    const short = qualified.replace(/\..*$/u, '')
    if (short !== '') normalized.add(short)
  }
  return [...normalized]
}

function ownHostnamesFor(options: TrustedNetworkOptions): readonly string[] {
  if (options.ownHostnames !== undefined) return normalizeOwnHostnames(options.ownHostnames)
  if (defaultOwnHostnames === undefined) defaultOwnHostnames = normalizeOwnHostnames([systemHostname()])
  return defaultOwnHostnames
}

/**
 * Strip an optional port and lowercase a `Host` authority. Bracketed IPv6
 * literals keep their brackets (the form `URL.hostname` uses) and an
 * unbracketed value with several colons is treated as a bare IPv6 literal.
 * Values carrying a scheme or path are refused instead of being trimmed.
 */
function bareHostname(authority: string): string | undefined {
  let host = authority.trim().toLowerCase()
  if (host === '' || host.includes('/') || host.includes('@')
    || host.startsWith('http:') || host.startsWith('https:')) return undefined
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    if (end === -1) return undefined
    const rest = host.slice(end + 1)
    if (rest !== '' && !/^:\d{1,5}$/u.test(rest)) return undefined
    return host.slice(0, end + 1)
  }
  const first = host.indexOf(':')
  if (first !== -1 && first === host.lastIndexOf(':')) {
    const port = host.slice(first + 1)
    if (port !== '' && !/^\d{1,5}$/u.test(port)) return undefined
    host = host.slice(0, first)
  }
  return host
}

/** Four canonical dotted-decimal octets in 100.64.0.0/10 (Tailscale CGNAT). */
function isTailnetIpv4(host: string): boolean {
  const parts = host.split('.')
  if (parts.length !== 4) return false
  const octets: number[] = []
  for (const part of parts) {
    // Canonical decimal only: leading zeros would be a lookalike, not the address.
    if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return false
    const octet = Number(part)
    if (octet > 255) return false
    octets.push(octet)
  }
  return octets[0] === 100 && (octets[1] as number) >= 64 && (octets[1] as number) <= 127
}

/** Expand an IPv6 literal to eight 16-bit groups, or undefined when malformed. */
function ipv6Groups(value: string): number[] | undefined {
  const halves = value.split('::')
  if (halves.length > 2) return undefined
  const parse = (text: string): number[] | undefined => {
    if (text === '') return []
    const groups: number[] = []
    for (const group of text.split(':')) {
      if (!/^[0-9a-f]{1,4}$/u.test(group)) return undefined
      groups.push(parseInt(group, 16))
    }
    return groups
  }
  const head = parse(halves[0] ?? '')
  const tail = halves.length === 2 ? parse(halves[1] ?? '') : []
  if (head === undefined || tail === undefined) return undefined
  if (halves.length === 1) return head.length === 8 ? head : undefined
  const missing = 8 - head.length - tail.length
  if (missing < 1) return undefined
  return [...head, ...Array<number>(missing).fill(0), ...tail]
}

/** The Tailscale IPv6 ULA range fd7a:115c:a1e0::/48. */
function isTailnetIpv6(host: string): boolean {
  let value = host
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  const zone = value.indexOf('%')
  if (zone !== -1) value = value.slice(0, zone)
  if (!value.includes(':') || value.includes('.')) return false
  const groups = ipv6Groups(value)
  if (groups === undefined) return false
  return groups[0] === 0xfd7a && groups[1] === 0x115c && groups[2] === 0xa1e0
}

/** The authority names this machine: the whole hostname or a subdomain whose first label is it. */
function isOwnHostname(host: string, ownHostnames: readonly string[]): boolean {
  return ownHostnames.some(name => host === name || host.startsWith(`${name}.`))
}

/**
 * Whether a `Host` authority belongs to the operator's trusted network.
 *
 * Recognized rule classes: a `*.ts.net` MagicDNS name, IPv4 100.64.0.0/10,
 * the machine's own hostname (or a subdomain whose first label is that name),
 * loopback (`localhost`, 127.0.0.0/8, `[::1]`), and the Tailscale IPv6 ULA
 * `fd7a:115c:a1e0::/48`. A port is ignored and comparison is case-insensitive.
 * Lookalikes (`100.64.0.0.evil.com`, `evitts.net`, `100.64.0`) never match.
 * @param authority - a `Host`/`:authority` value (`host`, `host:port`, or a bracketed IPv6 literal).
 * @param options - machine hostnames; omitted, the OS hostname is read lazily.
 * @returns true only for an authority in one of the trusted rule classes.
 */
export function isTrustedNetworkAuthority(
  authority: string,
  options: TrustedNetworkOptions = {},
): boolean {
  const host = bareHostname(authority)
  if (host === undefined || host === '') return false
  if (isLoopbackHostname(host)) return options.includeLoopback !== false
  if (host.endsWith('.ts.net') && host.length > '.ts.net'.length) return true
  if (isTailnetIpv4(host)) return true
  if (isTailnetIpv6(host)) return true
  return isOwnHostname(host, ownHostnamesFor(options))
}

/**
 * Deterministic operator identity for tailnet-authenticated API callers.
 *
 * Derived from a fixed namespace so every process and request reports the same
 * id; it is never minted per request and carries no credential. The Peer the
 * Gateway actually dispatches through remains the provider-owned owner Peer.
 */
export const TAILNET_OPERATOR_ID = formatPeerId(createHash('sha256').update(TAILNET_OPERATOR_NAMESPACE).digest()) as PeerId

function formatPeerId(digest: Buffer): string {
  const hex = digest.subarray(0, 16).toString('hex')
  // UUID-shaped, version 5 / variant 8, stable for the fixed namespace.
  const shaped = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
  return `tailnet-${shaped}`
}
