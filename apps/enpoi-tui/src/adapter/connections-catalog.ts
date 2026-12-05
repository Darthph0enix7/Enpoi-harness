/**
 * Connections vocabulary for the TUI.
 *
 * The TUI is a self-contained nested pnpm project (`rootDir: src`, its own
 * frozen lockfile), so it cannot import the harness
 * `@deepseek-ai/dsh-connections-contract` package at build time. This file is
 * the TUI half of the shared catalog: keep every string byte-identical to
 * `packages/api/connections-contract/src/catalog.ts` so Web, TUI, and CLI name
 * the same states the same way.
 */

export type TransportFamily = 'tailnet-dns' | 'tailnet-ip' | 'lan' | 'loopback' | 'last-known'

export const CONNECTIONS_CATALOG = {
  remoteConnection: 'Remote connection',
  statusLocalOnly: 'Local only',
  statusTailscale: 'Tailscale (UI only)',
  statusLan: 'LAN',
  statusLanTailscale: 'LAN + Tailscale',
  online: 'Online',
  offline: 'Offline',
  transportTailnetDns: 'Tailscale MagicDNS',
  transportTailnetIp: 'Tailscale IP',
  transportLan: 'LAN',
  transportLoopback: 'This device',
  transportLastKnown: 'Last known',
  transportNone: 'No transport yet',
  syncModeOff: 'Off',
  syncModeSend: 'Send',
  syncModeReceive: 'Receive',
  syncModeBoth: 'Both',
} as const

/** Sync category names, keyed by the wire category id. */
export const SYNC_CATEGORY_LABELS: Readonly<Record<string, string>> = {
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
export const SYNC_FLOW_LABELS: Readonly<Record<string, string>> = {
  send: '→ sends',
  receive: '← receives',
  both: '⇄ both',
  off: 'Off',
  'blocked:peer-off': 'blocked: peer off',
  'blocked:keys-off': 'blocked: keys off',
  'blocked:grants-off': 'blocked: grants off',
}

/** Sync direction names, keyed by the wire mode. */
export const SYNC_MODE_LABELS: Readonly<Record<string, string>> = {
  off: CONNECTIONS_CATALOG.syncModeOff,
  send: CONNECTIONS_CATALOG.syncModeSend,
  receive: CONNECTIONS_CATALOG.syncModeReceive,
  both: CONNECTIONS_CATALOG.syncModeBoth,
}

/** Classify an endpoint URL/kind into the four ranked transport families. */
export function transportFamilyOf(endpoint: { readonly url: string; readonly kind: string }): TransportFamily {
  if (endpoint.kind === 'tailnet') {
    try {
      const host = new URL(endpoint.url).hostname.replace(/^\[/u, '').replace(/\]$/u, '')
      const ip = /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host) || (host.includes(':') && /^[0-9a-f:]+$/iu.test(host))
      return ip ? 'tailnet-ip' : 'tailnet-dns'
    } catch {
      return 'tailnet-dns'
    }
  }
  if (endpoint.kind === 'lan' || endpoint.kind === 'loopback' || endpoint.kind === 'last-known') return endpoint.kind
  return 'last-known'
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
