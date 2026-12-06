/**
 * Client-local mirror of the Connections vocabulary values.
 *
 * The shared `@deepseek-ai/dsh-connections-contract` remains the source of
 * truth for Host/TUI/CLI. The browser module loader does not materialize that
 * package as a client module, so the remote-connection client keeps a
 * byte-aligned copy of the value helpers it renders; type imports still come
 * from the contract and are erased at build time.
 */
export type TransportFamily = 'tailnet-dns' | 'tailnet-ip' | 'lan' | 'loopback' | 'last-known'

export const CONNECTIONS_CATALOG = {
  remoteConnection: 'Remote connection',
  remoteConnectionHint: 'Turn on to pair this Host with your other devices and sync over LAN or Tailscale. When off, this Host is reachable only from this device.',
  remoteOff: 'Remote connection is off',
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
  syncTitle: 'Sync',
  activity: 'Activity',
  joined: 'Asked {host} ({fingerprint}) to pair. Accept it on that device.',
  accepted: 'Device accepted.',
  denied: 'Request denied.',
  removed: 'Device removed locally.',
  renamed: 'Device renamed.',
  rekeyed: 'Key rotated and sent to the peer.',
} as const

export const SYNC_CATEGORY_LABELS = {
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
} as const

export const SYNC_FLOW_LABELS = {
  send: '→ sends',
  receive: '← receives',
  both: '⇄ both',
  off: 'Off',
  'blocked:peer-off': 'blocked: peer off',
  'blocked:keys-off': 'blocked: keys off',
  'blocked:grants-off': 'blocked: grants off',
} as const

export const SYNC_MODE_LABELS = {
  off: CONNECTIONS_CATALOG.syncModeOff,
  send: CONNECTIONS_CATALOG.syncModeSend,
  receive: CONNECTIONS_CATALOG.syncModeReceive,
  both: CONNECTIONS_CATALOG.syncModeBoth,
} as const

function isIpHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[/u, '').replace(/\]$/u, '')
  return /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(bare) || /^[0-9a-f:]+$/iu.test(bare) && bare.includes(':')
}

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

export function transportLabel(family: TransportFamily): string {
  switch (family) {
    case 'tailnet-dns': return CONNECTIONS_CATALOG.transportTailnetDns
    case 'tailnet-ip': return CONNECTIONS_CATALOG.transportTailnetIp
    case 'lan': return CONNECTIONS_CATALOG.transportLan
    case 'loopback': return CONNECTIONS_CATALOG.transportLoopback
    case 'last-known': return CONNECTIONS_CATALOG.transportLastKnown
  }
}
