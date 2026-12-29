/**
 * The wire contract shared by every Connections surface and by Phase 2's
 * pairing lane. This package is dependency-free on purpose: the Host plugin,
 * the Web client, the TUI, and the CLI import the same types. Phase 1 owns the
 * `connections` namespace; Phase 2's symmetric pairing lives in
 * `connections.pairs`, so a namespace never has two Host providers.
 * @module @deepseek-ai/dsh-connections-contract
 */

/** The Remote namespace name. Distinct from the Host service key. */
export const CONNECTIONS_NAMESPACE = 'connections' as const

/** Event the Host emits whenever {@link ConnectionsStatus} changes. */
export const CONNECTIONS_STATUS_CHANGED = 'connections/status-changed' as const


export type * from './types.ts'
export * from './catalog.ts'
export * from './addresses.ts'
