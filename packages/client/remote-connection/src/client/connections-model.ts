/**
 * Browser-local projection of the Connections status. The wire types live in
 * `@deepseek-ai/dsh-connections-contract`; this copy keeps the client program
 * free of that package's source (the Host Typert pass resolves it to source
 * while the browser build resolves it to declarations).
 */

export type ConnectionsAddressKind = 'loopback' | 'lan' | 'tailnet-dns' | 'tailnet-ip' | 'custom'

export interface ConnectionsListenerView {
  readonly host: string
  readonly port: number
  readonly protocol: 'http' | 'https'
  readonly kind: 'loopback' | 'lan' | 'custom'
  readonly url: string
}

export interface ConnectionsAddressView {
  readonly kind: ConnectionsAddressKind
  readonly label: string
  readonly host: string
  readonly port: number
  readonly url: string
  readonly loginUrl?: string
  readonly reachable: boolean
  readonly rank: number
}

export interface ConnectionsTailscaleView {
  readonly installed: boolean
  readonly running: boolean
  readonly loggedIn: boolean
  readonly dnsName?: string
  readonly ips: readonly string[]
  readonly served: boolean
  readonly url?: string
  readonly target?: string
  readonly httpsPort?: number
  readonly reachable?: boolean
}

export interface ConnectionsStatusView {
  readonly remote: {
    readonly enabled: boolean
    readonly applied: boolean
    readonly restartRequired: boolean
    readonly restarting: boolean
  }
  readonly listeners: readonly ConnectionsListenerView[]
  readonly lan: { readonly addresses: readonly string[] }
  readonly tailscale: ConnectionsTailscaleView
  readonly addresses: readonly ConnectionsAddressView[]
  readonly warning?: 'lan-plain-http'
  readonly updatedAt: number
}
