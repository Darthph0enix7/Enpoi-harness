/**
 * Canonical Connections vocabulary shared by Web, TUI, and CLI.
 *
 * The three surfaces used to spell transport names, chip states, pair status,
 * sync modes, and sync categories independently, which let one surface drift
 * from another. This module is dependency-free and holds the single English
 * source of truth: Web derives its base locale from it, and the TUI and CLI
 * import it directly. Locale dictionaries may translate around these values,
 * but the English spelling only lives here.
 *
 * @module @deepseek-ai/dsh-connections-contract/catalog
 */

import type { ConnectionEndpoint, ConnectionsSyncCategory, ConnectionsSyncFlow, ConnectionsSyncMode } from './types.ts'

/** Human transport family derived from an endpoint URL and kind. */
export type TransportFamily = 'tailnet-dns' | 'tailnet-ip' | 'lan' | 'loopback' | 'last-known'

/** English labels every Connections surface renders. */
export const CONNECTIONS_CATALOG = {
  /** The switch formerly known as "LAN access". */
  remoteConnection: 'Remote connection',
  /** One-line explanation of the switch. */
  remoteConnectionHint: 'Turn on to pair this Host with your other devices and sync over LAN or Tailscale. When off, this Host is reachable only from this device.',
  /** Refusal text when device-to-device traffic is gated. */
  remoteOff: 'Remote connection is off',
  /** The four reachability chips. */
  statusLocalOnly: 'Local only',
  statusTailscale: 'Tailscale (UI only)',
  statusLan: 'LAN',
  statusLanTailscale: 'LAN + Tailscale',
  /** Pair liveness words. */
  online: 'Online',
  offline: 'Offline',
  /** One-time sync setup. */
  setupTitle: 'Set up sync',
  setupAdoptTheirs: "Use that device's settings here",
  setupSendMine: "Send this device's settings",
  setupMerge: 'Merge',
  setupNotNow: 'Not now',
  setupNeeded: 'Set up sync with {device}',
  setupWaiting: 'Waiting for {device}',
  setupDone: 'Sync set up',
  setupPeerPending: 'Waiting for {device} to receive the setup',
  /** Transport names used in rows, logs, and CLI output. */
  transportTailnetDns: 'Tailscale MagicDNS',
  transportTailnetIp: 'Tailscale IP',
  transportLan: 'LAN',
  transportLoopback: 'This device',
  transportLastKnown: 'Last known',
  transportNone: 'No transport yet',
  /** Selective-sync directions. */
  syncModeOff: 'Off',
  syncModeSend: 'Send',
  syncModeReceive: 'Receive',
  syncModeBoth: 'Both',
  /** Section names. */
  syncTitle: 'Sync',
  activity: 'Activity',
  /** Success and error notices, kept here so CLI and Web say the same thing. */
  joined: 'Asked {host} ({fingerprint}) to pair. Accept it on that device.',
  accepted: 'Device accepted.',
  denied: 'Request denied.',
  removed: 'Device removed locally.',
  renamed: 'Device renamed.',
  rekeyed: 'Key rotated and sent to the peer.',
} as const

/** Sync category names, keyed by the wire category id. */
export const SYNC_CATEGORY_LABELS: Readonly<Record<ConnectionsSyncCategory, string>> = {
  providers: 'Providers & models',
  'provider-keys': 'Provider keys',
  search: 'Search & fetch',
  groups: 'Model groups',
  catalog: 'Catalog rules',
  'default-model': 'Default model',
  skills: 'Skills',
  plugins: 'Plugins & bundles',
  mcp: 'MCP servers',
  roles: 'Roles & personas',
  councils: 'Councils',
  presets: 'Agent presets',
  'tool-groups': 'Tool groups',
  permissions: 'Permissions',
  settings: 'General settings',
}

/** Effective-flow labels, keyed by the computed flow. */
export const SYNC_FLOW_LABELS: Readonly<Record<ConnectionsSyncFlow, string>> = {
  send: '→ sends',
  receive: '← receives',
  both: '⇄ both',
  off: 'Off',
  'blocked:peer-off': 'blocked: peer off',
  'blocked:keys-off': 'blocked: keys off',
  'blocked:grants-off': 'blocked: grants off',
  'paused-incompatible': 'paused: incompatible',
}

/** Sync direction names, keyed by the wire mode. */
export const SYNC_MODE_LABELS: Readonly<Record<ConnectionsSyncMode, string>> = {
  off: CONNECTIONS_CATALOG.syncModeOff,
  send: CONNECTIONS_CATALOG.syncModeSend,
  receive: CONNECTIONS_CATALOG.syncModeReceive,
  both: CONNECTIONS_CATALOG.syncModeBoth,
}


/** One-time setup strategy names, keyed by the wire strategy. */
export const SYNC_SETUP_LABELS: Readonly<Record<'adopt-theirs' | 'send-mine' | 'merge', string>> = {
  'adopt-theirs': CONNECTIONS_CATALOG.setupAdoptTheirs,
  'send-mine': CONNECTIONS_CATALOG.setupSendMine,
  merge: CONNECTIONS_CATALOG.setupMerge,
}

/** Whether a URL hostname is an IP literal (as opposed to a MagicDNS name). */
function isIpHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[/u, '').replace(/\]$/u, '')
  return /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(bare) || /^[0-9a-f:]+$/iu.test(bare) && bare.includes(':')
}

/**
 * Classify an endpoint into the four ranked transport families.
 * @param endpoint - the advertised endpoint.
 * @returns the transport family; MagicDNS and tailnet-IP split the `tailnet` kind.
 */
export function transportFamilyOf(endpoint: { readonly url: string; readonly kind: string }): TransportFamily {
  if (endpoint.kind === 'tailnet') {
    try {
      const host = new URL(endpoint.url).hostname
      return isIpHost(host) ? 'tailnet-ip' : 'tailnet-dns'
    } catch {
      return 'tailnet-dns'
    }
  }
  if (endpoint.kind === 'lan' || endpoint.kind === 'loopback' || endpoint.kind === 'last-known') return endpoint.kind
  return 'last-known'
}

/** Rank within one reachability bucket: MagicDNS → tailnet IP → LAN → loopback. */
export function transportFamilyRank(family: TransportFamily): number {
  switch (family) {
    case 'tailnet-dns': return 0
    case 'tailnet-ip': return 1
    case 'lan': return 2
    case 'last-known': return 3
    case 'loopback': return 4
  }
}

/** English label for one transport family. */
export function transportLabel(family: TransportFamily): string {
  switch (family) {
    case 'tailnet-dns': return CONNECTIONS_CATALOG.transportTailnetDns
    case 'tailnet-ip': return CONNECTIONS_CATALOG.transportTailnetIp
    case 'lan': return CONNECTIONS_CATALOG.transportLan
    case 'loopback': return CONNECTIONS_CATALOG.transportLoopback
    case 'last-known': return CONNECTIONS_CATALOG.transportLastKnown
  }
}

/**
 * Order endpoints by recent reachability, then by transport family.
 * Reachable rows lead, but an unreachable row is kept as a fallback so a stale
 * probe never removes the only route.
 * @param endpoints - advertised endpoints.
 * @param reachable - last probe snapshot by URL.
 * @returns a stable, de-duplicated copy.
 */
export function rankConnectionEndpoints(
  endpoints: readonly ConnectionEndpoint[],
  reachable: Readonly<Record<string, boolean>> = {},
): readonly ConnectionEndpoint[] {
  const seen = new Set<string>()
  return endpoints
    .filter((endpoint) => {
      if (typeof endpoint.url !== 'string' || !/^https?:\/\//u.test(endpoint.url)) return false
      if (seen.has(endpoint.url)) return false
      seen.add(endpoint.url)
      return true
    })
    .map((endpoint, index) => ({
      endpoint,
      index,
      up: reachable[endpoint.url] === true,
      rank: transportFamilyRank(transportFamilyOf(endpoint)),
    }))
    .sort((left, right) => Number(right.up) - Number(left.up) || left.rank - right.rank || left.index - right.index)
    .map(entry => entry.endpoint)
}
