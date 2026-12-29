/**
 * Address classification and locality rules shared by every Connections
 * surface. The kind of an address is derived from the address itself, never
 * from who supplied it, and a loopback address is only local when the request
 * arrived on a loopback socket without a forwarding header.
 *
 * @module @deepseek-ai/dsh-connections-contract/addresses
 */

import type { ConnectionEndpoint } from './types.ts'

/** Strip IPv6 brackets from a URL hostname. */
function bareHost(hostname: string): string {
  const host = hostname.trim().toLowerCase()
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/** Whether a hostname is loopback (IPv4, IPv6, localhost, or IPv4-mapped). */
export function isLoopbackHostname(hostname: string): boolean {
  let host = bareHost(hostname)
  if (host === 'localhost' || host === '::1') return true
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length)
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(mapped)) host = mapped
    else {
      const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(mapped)
      if (hex !== null) {
        const high = Number.parseInt(hex[1] ?? '0', 16)
        return (high >> 8) === 127
      }
      return false
    }
  }
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(host)
}

/** Whether a hostname is a Tailscale address (MagicDNS name or CGNAT/tailnet IP). */
export function isTailnetHostname(hostname: string): boolean {
  const host = bareHost(hostname)
  if (host.endsWith('.ts.net')) return true
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host)
  if (v4 !== null) {
    const first = Number(v4[1])
    const second = Number(v4[2])
    return first === 100 && second >= 64 && second <= 127
  }
  return host.startsWith('fd7a:115c:a1e0:')
}

/** Whether a URL points at loopback. */
export function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHostname(new URL(url).hostname)
  } catch {
    return false
  }
}

/**
 * Derive an endpoint's failover kind from its address alone.
 * @param url - absolute http(s) URL.
 * @returns `loopback`, `tailnet`, `lan`, or `last-known` for an unusable URL.
 */
export function endpointKindOf(url: string): ConnectionEndpoint['kind'] {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return 'last-known'
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'last-known'
  const host = parsed.hostname.toLowerCase()
  if (isLoopbackHostname(host)) return 'loopback'
  if (isTailnetHostname(host)) return 'tailnet'
  return 'lan'
}

/**
 * Keep only usable endpoints, dropping loopback unless the caller is on the
 * same machine. The returned kind is always derived from the address.
 * @param endpoints - candidate endpoints.
 * @param options - whether loopback is allowed for this peer.
 * @returns a new list with derived kinds.
 */
export function filterEndpoints(
  endpoints: readonly ConnectionEndpoint[],
  options: { readonly allowLoopback: boolean },
): ConnectionEndpoint[] {
  const out: ConnectionEndpoint[] = []
  const seen = new Set<string>()
  for (const endpoint of endpoints) {
    if (endpoint === null || typeof endpoint !== 'object' || typeof endpoint.url !== 'string') continue
    const kind = endpointKindOf(endpoint.url)
    if (kind === 'last-known') continue
    if (kind === 'loopback' && !options.allowLoopback) continue
    if (seen.has(endpoint.url)) continue
    seen.add(endpoint.url)
    out.push({ url: endpoint.url, kind })
  }
  return out
}

/** Read one header from Fetch `Headers` or a node:http header record. */
export function headerValue(headers: unknown, name: string): string | undefined {
  if (headers === null || typeof headers !== 'object') return undefined
  const getter = (headers as { get?: unknown }).get
  if (typeof getter === 'function') {
    const value = (getter as (key: string) => unknown).call(headers, name)
    return typeof value === 'string' ? value : undefined
  }
  const value = (headers as Record<string, unknown>)[name]
  if (typeof value === 'string') return value
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  return undefined
}

/** Whether a request carries a forwarding header (a proxy or Tailscale serve). */
export function hasForwardingHeader(headers: unknown): boolean {
  for (const name of ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded']) {
    const value = headerValue(headers, name)
    if (value !== undefined && value.trim() !== '') return true
  }
  return false
}

/** Whether a socket address is loopback (IPv4, IPv6, or IPv4-mapped). */
export function isLoopbackSocketAddress(address: string | undefined): boolean {
  if (address === undefined) return false
  return isLoopbackHostname(address)
}

/** Minimal request shape needed to decide locality. */
export interface LocalityRequest {
  readonly socket?: { readonly remoteAddress?: string | undefined } | undefined
  readonly headers?: unknown
}

/**
 * Whether a request is local: it arrived on a loopback socket and carries no
 * forwarding header. Tailscale serve connects from loopback but adds one.
 * @param request - incoming request.
 * @returns true only for a direct same-machine request.
 */
export function isLocalRequest(request: LocalityRequest): boolean {
  if (!isLoopbackSocketAddress(request.socket?.remoteAddress)) return false
  return !hasForwardingHeader(request.headers)
}
