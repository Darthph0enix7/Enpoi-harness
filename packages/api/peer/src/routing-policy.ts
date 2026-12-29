/**
 * Pairing routing-policy matching and clamping, shared by the peer host and
 * any consumer that needs to answer "may this alias select that route?".
 *
 * Patterns match `provider/model` with `*` as the only wildcard: it spans any
 * run of characters, `/` included, and the match is anchored at both ends.
 * Every other character is literal, so a pattern is never valid regex syntax
 * and cannot widen a match through metacharacters.
 *
 * @module @deepseek-ai/dsh-api-peer/routing-policy
 */

import type { PeerPairing, PeerRoutingPolicy } from './types.ts'
import { isLocalPeerCall, LOCAL_PEER_ALIAS } from './local-peer.ts'

/** Characters a routing pattern or chain id may contain. */
const PATTERN_CHARS = /^[A-Za-z0-9._:/@*+-]+$/

/**
 * The routing policy a user-owned pair gets when it carries none of its own.
 * It mirrors what the operator can do locally: every routable provider/model,
 * every configured chain (`*` grants all), and mid-session switching while the
 * Session is idle. No token ceiling beyond the deployment defaults is added.
 */
export const DEFAULT_USER_PAIR_ROUTING: PeerRoutingPolicy = {
  allowChains: ['*'],
  allowModels: ['*/*'],
  allowSwitch: 'idle-only',
}

/**
 * Resolve the routing policy governing one pairing. A user-owned pair (the
 * connections-minted shape: it carries `localPairId` *and* `sealKey`, or the
 * in-memory pairing of a USB stick's approved owner) at
 * `debug` exposure with no explicit policy runs as if the operator configured
 * it by hand; fleet/worker rows keep exactly the policy their file declares.
 * The in-process `self` target gets the same default. It requires the local call
 * marker, so a wire caller naming a pairing `self` never receives it.
 * @param pairing - pairing row from this host's table.
 * @returns the authoritative policy, or `undefined` when there is none.
 */
export function effectiveRoutingPolicy(
  pairing: Pick<PeerPairing, 'routing' | 'exposure' | 'localPairId' | 'sealKey' | 'approvedOwner'> & { readonly alias?: string },
): PeerRoutingPolicy | undefined {
  if (pairing.routing !== undefined) return pairing.routing
  if (isLocalPeerCall() && pairing.alias === LOCAL_PEER_ALIAS) return DEFAULT_USER_PAIR_ROUTING
  const userOwned = pairing.approvedOwner === true || (pairing.localPairId !== undefined && pairing.sealKey !== undefined)
  if (pairing.exposure === 'debug' && userOwned) {
    return DEFAULT_USER_PAIR_ROUTING
  }
  return undefined
}

/**
 * Whether one operator-authored routing pattern or chain id is admissible.
 * @param value - pattern text from the pairing file.
 * @returns whether every character is in the routing charset.
 */
export function isRoutingPattern(value: string): boolean {
  return PATTERN_CHARS.test(value)
}

/**
 * Match one `provider/model` glob against a concrete route.
 * @param pattern - anchored glob; `*` spans any run of characters, `/` included.
 * @param provider - concrete provider id.
 * @param model - concrete model id.
 * @returns whether the route is inside the pattern.
 */
export function matchesPattern(pattern: string, provider: string, model: string): boolean {
  const source = pattern
    .split('*')
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
    .join('.*')
  return new RegExp(`^${source}$`, 'u').test(`${provider}/${model}`)
}

/**
 * Whether a chain id is explicitly allowed. Chain ids are exact values, not
 * globs, with one exception: the sentinel `*` grants every configured chain
 * (the default policy for a user-owned debug pair).
 * @param policy - pairing routing policy.
 * @param id - chain id the caller wants to use.
 * @returns whether `allowChains` names the chain or grants all chains.
 */
export function policyAllowsChain(policy: PeerRoutingPolicy, id: string): boolean {
  return policy.allowChains?.includes(id) === true || policy.allowChains?.includes('*') === true
}

/**
 * Whether a concrete provider/model route matches any allowed model pattern.
 * An absent or empty `allowModels` selects no pinned route.
 * @param policy - pairing routing policy.
 * @param provider - concrete provider id.
 * @param model - concrete model id.
 * @returns whether the route is selectable under the policy.
 */
export function policyAllowsModel(policy: PeerRoutingPolicy, provider: string, model: string): boolean {
  const patterns = policy.allowModels
  if (patterns === undefined || patterns.length === 0) return false
  return patterns.some(pattern => matchesPattern(pattern, provider, model))
}

/**
 * Apply the policy's token ceiling to one create request.
 * - no policy ceiling: the requested value (or absence) passes through;
 * - requested above the ceiling: `'over'`, so the host refuses before creating;
 * - absent request: the policy ceiling becomes the session ceiling.
 * @param policy - pairing routing policy, when the pairing has one.
 * @param requested - caller's `maxTotalTokens`, when present.
 * @returns the ceiling to persist, `undefined` for none, or `'over'` to refuse.
 */
export function clampTokenCeiling(
  policy: PeerRoutingPolicy | undefined,
  requested: number | undefined,
): number | undefined | 'over' {
  const ceiling = policy?.maxTotalTokens
  if (ceiling === undefined) return requested
  if (requested === undefined) return ceiling
  return requested > ceiling ? 'over' : requested
}
