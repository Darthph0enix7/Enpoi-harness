/**
 * In-process "self" target for the peer API.
 *
 * The caller bridge (and any in-process consumer) can address this host's own
 * harness through the same `peer.*` handlers a paired device calls, with no
 * network hop and no pairing entry: an AsyncLocalStorage marker lets
 * `PeerService` authenticate the caller as the synthetic local `self` pairing
 * for the duration of the call only. A remote HTTP caller can never set the
 * marker, so the local target cannot be reached over the wire.
 *
 * @module @deepseek-ai/dsh-api-peer/local-peer
 */
import { AsyncLocalStorage } from 'node:async_hooks'

/** Built-in alias that addresses this host's own harness in-process. */
export const LOCAL_PEER_ALIAS = 'self'

/** Aliases that resolve to the local host target (`self` and `local`). */
export const LOCAL_PEER_ALIASES: readonly string[] = Object.freeze(['self', 'local'])

const localPeerStorage = new AsyncLocalStorage<true>()

/**
 * Whether the current async call is an in-process local peer call.
 * @returns true only inside {@link withLocalPeer}.
 */
export function isLocalPeerCall(): boolean {
  return localPeerStorage.getStore() === true
}

/**
 * Run one in-process peer operation with the local `self` identity.
 * @param fn - callback invoking `PeerService` methods directly.
 * @returns the callback's return value.
 */
export function withLocalPeer<T>(fn: () => T): T {
  return localPeerStorage.run(true, fn)
}

/**
 * Whether an alias names the local host target rather than a paired device.
 * @param alias - caller-supplied alias or device name.
 * @returns true for `self` or `local` (case-insensitive).
 */
export function isLocalPeerAlias(alias: string): boolean {
  return LOCAL_PEER_ALIASES.includes(alias.toLowerCase())
}
