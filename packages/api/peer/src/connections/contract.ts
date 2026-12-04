/**
 * Cross-lane contract for the Connections surface.
 *
 * Phase 1 owns the remote switch, LAN listener, and Tailscale status; Phase 2
 * owns symmetric pairs. Both publish into the `connections` Remote namespace:
 *
 * - Phase 1: `connections/status` → {@link ConnectionsStatus}
 * - Phase 2: `connections/pairs.list`, `pairs.invite`, `pairs.join`,
 *   `pairs.joinPoll`, `pairs.pending`, `pairs.accept`, `pairs.deny`,
 *   `pairs.remove`, `pairs.rename`, `pairs.rekey`, `pairs.advertise`,
 *   `pairs.watch`
 *
 * The p1 Connections page should render {@link ConnectionsPairsView} rows and
 * call the p2 methods above. The Web slot reserved for that panel is
 * `settings.connections.pairs` (list scope, root owner); the component is
 * registered by the `remote-connection` client plugin so a p1 page only has to
 * declare the slot.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/contract
 */

import type { ConnectionEndpoint, ConnectionsPairView, PendingJoin } from '../types.ts'

/** Remote-access state Phase 1 reports. */
export interface ConnectionsStatus {
  /** Advertised listener addresses, ranked for invite fallback. */
  readonly listeners: readonly ConnectionEndpoint[]
  /** Whether the remote (LAN) listener is on. */
  readonly remote: boolean
  /** Tailscale facts, absent when the CLI is not installed. */
  readonly tailscale?: {
    readonly installed: boolean
    readonly loggedIn: boolean
    readonly served: boolean
    readonly url?: string
  }
}

/** Pair list and pending joins as the p2 methods return them. */
export interface ConnectionsPairsView {
  readonly deviceId: string
  readonly deviceName: string
  readonly fingerprint: string
  readonly endpoints: readonly ConnectionEndpoint[]
  readonly pairs: readonly ConnectionsPairView[]
  readonly pending: readonly PendingJoin[]
}
