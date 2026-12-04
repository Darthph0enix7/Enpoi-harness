/**
 * Connections wire types. Kept in their own subpath so Typert can export
 * every Remote boundary type from a public non-root type entry.
 * @module @deepseek-ai/dsh-connections-contract/types
 */

/** Where one listener address came from. */
export type ConnectionsAddressKind = 'loopback' | 'lan' | 'tailnet-dns' | 'tailnet-ip' | 'custom'

/** One TCP listener the Web server actually bound. */
export interface ConnectionsListener {
  /** Concrete bind literal (never a wildcard). */
  readonly host: string
  readonly port: number
  /** `http` unless the listener serves TLS. */
  readonly protocol: 'http' | 'https'
  readonly kind: 'loopback' | 'lan' | 'custom'
  /** Root URL without credentials. */
  readonly url: string
}

/** One advertised address a phone/browser or peer can use. */
export interface ConnectionsAddress {
  readonly kind: ConnectionsAddressKind
  /** Human label, e.g. `This device`, `LAN`, `Tailscale MagicDNS`, `Tailscale IP`. */
  readonly label: string
  readonly host: string
  readonly port: number
  /** Root URL without credentials. */
  readonly url: string
  /**
   * Token sign-in URL for this exact authority when the Host can mint one.
   * It carries a credential: never log, persist, or sync it.
   */
  readonly loginUrl?: string
  /** Whether the listener answers on this authority (deep link probe). */
  readonly reachable: boolean
  /** Rank in the advertised list (0 = best). */
  readonly rank: number
}

/** One read of the Tailscale CLI, as the shared probe projects it. */
export interface ConnectionsTailscale {
  readonly installed: boolean
  readonly running: boolean
  readonly loggedIn: boolean
  readonly dnsName?: string
  readonly ips: readonly string[]
  /** Whether a `tailscale serve` mapping targets this Web port. */
  readonly served: boolean
  /** Tailnet HTTPS URL when served. */
  readonly url?: string
  /** Forward target of the mapping, e.g. `http://127.0.0.1:3080`. */
  readonly target?: string
  readonly httpsPort?: number
  /** Whether the served URL answered a HEAD probe. */
  readonly reachable?: boolean
}

/** The remote switch's desired and applied state. */
export interface ConnectionsRemoteState {
  /** The persisted setting (`connections.remote.enabled`). */
  readonly enabled: boolean
  /** Whether a LAN listener is actually bound right now. */
  readonly applied: boolean
  /** True while the desired value and the bound listeners disagree. */
  readonly restartRequired: boolean
  /** True after `setRemote` until the listener matches (UI shows "restarting…"). */
  readonly restarting: boolean
}

/** The complete status record Web, TUI, CLI, and summaries read. */
export interface ConnectionsStatus {
  readonly remote: ConnectionsRemoteState
  /** Every bound listener, loopback first. */
  readonly listeners: readonly ConnectionsListener[]
  /** Concrete LAN addresses of the default-route interface(s). */
  readonly lan: { readonly addresses: readonly string[] }
  readonly tailscale: ConnectionsTailscale
  /** Reachable addresses ranked: tailnet first when served, then LAN, then loopback. */
  readonly addresses: readonly ConnectionsAddress[]
  /** Non-fatal condition the UI shows as a hint. */
  readonly warning?: 'lan-plain-http'
  /** Epoch milliseconds of the underlying probe. */
  readonly updatedAt: number
}

/**
 * The `connections` Remote namespace. Phase 2 adds `pairs.*` methods beside
 * these; existing methods never change shape.
 */
export interface ConnectionsRemote {
  /** Read the live status; the Host probes Tailscale every 30 s and on demand. */
  status(): Promise<ConnectionsStatus>
  /** Persist `connections.remote.enabled` and request a managed Host restart. */
  setRemote(enabled: boolean): Promise<ConnectionsStatus>
}

/**
 * Phase 2 placeholder shape. It is intentionally optional so Phase 1 clients
 * feature-detect `connections.pairs` and render a "coming" state when absent.
 */
export interface ConnectionsPairsContract {
  readonly devices: readonly {
    readonly id: string
    readonly name: string
    readonly endpoints: readonly string[]
    readonly lastSeen?: number
  }[]
}

// ── Symmetric pairing (Phase 2) ────────────────────────────────────────────

/** One advertised device address used for failover. */
export interface ConnectionEndpoint {
  /** Absolute HTTP(S) base URL. */
  readonly url: string
  /** Failover class: tailnet, LAN, loopback, or last-known. */
  readonly kind: 'tailnet' | 'lan' | 'loopback' | 'last-known'
}

/** One paired device as projected to clients; never carries secrets. */
export interface ConnectionsPairView {
  readonly deviceId: string
  readonly name: string
  readonly alias: string
  readonly fingerprint: string
  readonly endpoints: readonly ConnectionEndpoint[]
  readonly lastSeen?: number
  readonly reachability?: Readonly<Record<string, boolean>>
  readonly createdAt: number
  readonly rekeyedAt?: number
}

/** One event pushed to Connections observers. */
export interface ConnectionsEvent {
  readonly type: string
  readonly deviceId?: string
  readonly requestId?: string
}

/** One join request awaiting local confirmation. */
export interface PendingJoin {
  readonly requestId: string
  readonly inviteNonce: string
  readonly deviceId: string
  readonly deviceName: string
  readonly fingerprint: string
  readonly publicKeys: { readonly x25519: string; readonly ed25519: string }
  readonly endpoints: readonly ConnectionEndpoint[]
  readonly pollToken: string
  readonly createdAt: number
  readonly expiresAt: number
  status: 'pending' | 'accepted' | 'denied' | 'expired'
  accepted?: {
    readonly deviceId: string
    readonly deviceName: string
    readonly endpoints: readonly ConnectionEndpoint[]
    readonly nonce: string
  }
}

/** Pair list and pending joins as the `connections.pairs/*` methods return them. */
export interface ConnectionsPairsView {
  readonly deviceId: string
  readonly deviceName: string
  readonly fingerprint: string
  readonly endpoints: readonly ConnectionEndpoint[]
  readonly pairs: readonly ConnectionsPairView[]
  readonly pending: readonly PendingJoin[]
}

/**
 * Phase 1's `connections` Remote namespace. Phase 2's pair methods live in
 * the separate `connections.pairs` namespace so each namespace has one Host
 * provider.
 */
export interface ConnectionsRemoteNamespace {
  status(): Promise<ConnectionsStatus>
  setRemote(enabled: boolean): Promise<ConnectionsStatus>
}
