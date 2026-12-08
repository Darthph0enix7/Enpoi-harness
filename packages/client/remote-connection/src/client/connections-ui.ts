/** Pure presentation helpers shared by the Connections page components. */
import { transportFamilyOf, type TransportFamily } from './contract-catalog.ts'
import type {
  ConnectionsAddressView,
  ConnectionsStatusView,
} from './connections-model.ts'
import type { ConnectionsPair } from './connections-controller.ts'

/** Status chip tone; maps to the read-only `Tag` palette. */
export type ConnectionStatusTone = 'neutral' | 'info' | 'success'

/** How this Host is currently reachable, in the page's compact vocabulary. */
export type ConnectionReach = 'local' | 'lan' | 'tailscale' | 'lan-tailscale'

/** The best-ranked reachable address, falling back to the first advertised one. */
export function bestAddress(status: ConnectionsStatusView): ConnectionsAddressView | undefined {
  // A served tailnet owns the primary row: the MagicDNS HTTPS URL is the
  // address the operator should share, even when a local HEAD probe cannot
  // confirm it (the fake/edge serve origin has no route from this process).
  const magicDns = status.tailscale.served
    ? status.addresses.find(address => address.kind === 'tailnet-dns')
    : undefined
  if (magicDns !== undefined) return magicDns
  const reachable = status.addresses.filter(address => address.reachable)
  const pool = reachable.length > 0 ? reachable : status.addresses
  return [...pool].sort((left, right) => left.rank - right.rank)[0]
}

/** Human label for one address in compact lists and the QR selector. */
export function addressLabel(address: ConnectionsAddressView, thisDevice: string): string {
  if (address.kind === 'loopback') return thisDevice
  if (address.kind === 'tailnet-ip' && address.host.includes(':')) return `${address.label} v6`
  return address.label
}

/** Whether a concrete LAN listener is bound right now (regardless of the switch). */
export function hasLanAddress(status: ConnectionsStatusView): boolean {
  return status.listeners.some(listener => listener.kind === 'lan')
    || status.addresses.some(address => address.kind === 'lan' && address.reachable)
}

/**
 * Reachability family the status chip names, from the Remote switch and
 * whether Tailscale serve is up. The four chips match the product model:
 * local only / Tailscale (UI only) / LAN / LAN + Tailscale.
 */
export function connectionReach(status: ConnectionsStatusView): ConnectionReach {
  const served = status.tailscale.served === true
  const remote = status.remote.enabled === true
  if (served && remote) return 'lan-tailscale'
  if (served) return 'tailscale'
  if (remote) return 'lan'
  return 'local'
}

/** Tone for the status chip. */
export function reachTone(reach: ConnectionReach): ConnectionStatusTone {
  if (reach === 'tailscale' || reach === 'lan-tailscale') return 'success'
  if (reach === 'lan') return 'info'
  return 'neutral'
}

/** Whether a URL carries a one-use credential that should stay masked. */
export function isTokenBearing(raw: string): boolean {
  try {
    const url = new URL(raw)
    for (const key of url.searchParams.keys()) {
      if (/token|secret|code|login|key/i.test(key)) return true
    }
    return /token|secret|code|login|key/i.test(url.hash)
  } catch {
    return /[?&#](token|secret|code|login|key)=/i.test(raw)
  }
}

/** Mask every credential-looking query value and the fragment. */
export function maskUrl(raw: string): string {
  try {
    const url = new URL(raw)
    const query = [...url.searchParams].map(([key, value]) => {
      const secret = /token|secret|code|login|key/i.test(key)
      return `${encodeURIComponent(key)}=${secret ? '••••••' : encodeURIComponent(value)}`
    }).join('&')
    return `${url.origin}${url.pathname}${query === '' ? '' : `?${query}`}${url.hash === '' ? '' : '#••••••'}`
  } catch {
    return raw.replace(/[?&#].*$/u, '…')
  }
}

/**
 * Render any server-supplied error as a string. A Host that serializes a thrown
 * error object (a FileLockError, for example) would otherwise reach a React
 * child and crash the render with "Objects are not valid as a React child".
 */
export function errorText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (typeof value === 'object') {
    const record = value as { message?: unknown; code?: unknown }
    if (typeof record.message === 'string') {
      return typeof record.code === 'string' ? `${record.code}: ${record.message}` : record.message
    }
    try {
      return JSON.stringify(value)
    } catch {
      return 'unknown error'
    }
  }
  return String(value)
}

/** Short, human-scannable fingerprint: the first 12 significant characters. */
export function shortFingerprint(fingerprint: string): string {
  const compact = fingerprint.replace(/[^0-9a-zA-Z]/gu, '')
  const head = compact.slice(0, 12)
  return head.replace(/(.{4})(?=.)/gu, '$1 ')
}

/** Whether a paired device looks reachable right now. */
export function pairOnline(pair: ConnectionsPair, now = Date.now()): boolean {
  // A 2.8+ Host decides from verified contact only; trust it over any guess.
  if (pair.online !== undefined) return pair.online
  const probes = Object.values(pair.reachability ?? {})
  if (probes.some(Boolean)) return true
  if (probes.length > 0) return false
  return pair.lastSeen !== undefined && now - pair.lastSeen < 10 * 60_000
}

/** Transport family of one endpoint URL, normalized for the pair row. */
export type PairTransportKind = TransportFamily | 'none'

/**
 * The endpoint the pair currently uses. The Host records the transport that
 * actually carried the last outbound call; before any call (or when the peer
 * re-advertised) fall back to the first reachable, then the best-ranked row.
 */
export function activeTransport(pair: ConnectionsPair): { kind: PairTransportKind; url: string } | undefined {
  if (pair.activeTransport !== undefined) {
    return { kind: transportFamilyOf(pair.activeTransport), url: pair.activeTransport.url }
  }
  const reach = pair.reachability ?? {}
  const reachable = pair.endpoints.find(endpoint => reach[endpoint.url] === true)
  const chosen = reachable ?? pair.endpoints[0]
  return chosen === undefined ? undefined : { kind: transportFamilyOf(chosen), url: chosen.url }
}

/** Locale key naming one transport family. */
export function transportKey(kind: PairTransportKind):
  'transportTailnetDns' | 'transportTailnetIp' | 'transportLan' | 'transportLoopback' | 'transportLastKnown' | 'transportNone' {
  if (kind === 'tailnet-dns') return 'transportTailnetDns'
  if (kind === 'tailnet-ip') return 'transportTailnetIp'
  if (kind === 'lan') return 'transportLan'
  if (kind === 'loopback') return 'transportLoopback'
  if (kind === 'last-known') return 'transportLastKnown'
  return 'transportNone'
}

/** Locale key for an arbitrary endpoint's transport family. */
export function transportKeyOf(endpoint: { url: string; kind: string }):
  'transportTailnetDns' | 'transportTailnetIp' | 'transportLan' | 'transportLoopback' | 'transportLastKnown' | 'transportNone' {
  return transportKey(transportFamilyOf(endpoint))
}

/** `m:ss` countdown for a future epoch, clamped at zero. */
export function countdown(expiresAt: number, now = Date.now()): string {
  const total = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${String(minutes)}:${String(seconds).padStart(2, '0')}`
}

/** Safe origin of a URL, or `''` when it cannot be parsed. */
function safeOrigin(raw: string): string {
  try { return new URL(raw).origin } catch { return '' }
}

/**
 * When the operator is viewing the Host from a LAN URL that the off switch is
 * about to remove, pick a reachable replacement (Tailscale first, then
 * loopback) so the page can reconnect instead of dead-ending. Returns
 * `undefined` when the current origin is not a LAN address (nothing to do).
 * @param status - the post-toggle status.
 * @param currentOrigin - the browser's current origin.
 * @returns a replacement URL, or `undefined`.
 */
export function reconnectAddress(status: ConnectionsStatusView, currentOrigin: string): string | undefined {
  const current = safeOrigin(currentOrigin)
  if (current === '') return undefined
  const lanOrigins = new Set(
    status.addresses.filter(address => address.kind === 'lan').map(address => safeOrigin(address.url)),
  )
  if (!lanOrigins.has(current)) return undefined
  const rank = (kind: string): number =>
    kind === 'tailnet-dns' ? 0 : kind === 'tailnet-ip' ? 1 : kind === 'loopback' ? 2 : 3
  const candidates = [...status.addresses]
    .filter(address => address.reachable !== false && address.kind !== 'lan')
    .sort((left, right) => rank(left.kind) - rank(right.kind) || left.rank - right.rank)
  for (const address of candidates) {
    const url = address.loginUrl ?? address.url
    if (safeOrigin(url) !== current && safeOrigin(url) !== '') return url
  }
  return undefined
}
