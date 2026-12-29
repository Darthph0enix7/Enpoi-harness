/**
 * Pairing authentication for `peer.exec.*`.
 *
 * The HTTP carrier already binds the request's `Authorization` header to the
 * async context (the same `connection/request` waterfall the session API
 * uses). This module verifies that credential against the same pairing
 * document and returns the resolved pair whose `exec` block is the caller's
 * policy. A bearer token selects the pairing; an alias hint is only used to
 * disambiguate when one credential could match several entries.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/auth
 */

import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { PeerPairing } from '../types.ts'
import { readAuthorizationHeader, readRelayProofHeader, readSealedPairId } from '../host.ts'
import {
  dummyVerifyToken,
  parseBearerAuthorization,
  verifyPairingToken,
  verifyRelayProof,
  type PeerPairingsStore,
} from '../pairings.ts'
import type { PeerExecCaller } from './types.ts'

/** Authenticated caller plus the pair entry that authorizes it. */
export interface AuthenticatedExecCaller {
  readonly caller: PeerExecCaller
  readonly pairing: PeerPairing
}

/** Structured unauthorized failure (matches the session API's code). */
function unauthorized(): RemoteError {
  return new RemoteError('peer/forbidden', 'peer.exec credentials are not authorized', { reason: 'unauthorized' })
}

/** Candidate inbound hashes for one pairing, honoring the re-key grace window. */
function tokenHashes(pairing: PeerPairing, now: number): string[] {
  const hashes: string[] = []
  if (pairing.tokenHash !== undefined) hashes.push(pairing.tokenHash)
  if (pairing.previousTokenHash !== undefined && (pairing.previousExpiresAt ?? 0) > now) {
    hashes.push(pairing.previousTokenHash)
  }
  return hashes
}

/**
 * Verify the caller's credential and resolve its pairing.
 * @param store - the serving host's pairing store.
 * @param aliasHint - optional alias to disambiguate.
 * @returns the authenticated caller and pairing.
 * @throws {@link RemoteError} `peer/forbidden` (`reason: 'unauthorized'`).
 */
export function authenticateExecCaller(store: PeerPairingsStore, aliasHint?: string): AuthenticatedExecCaller {
  const loaded = store.load()
  const sealedPairId = readSealedPairId()
  if (sealedPairId !== undefined) {
    // A proof-admitted stream names its pair exactly; never fall back to an
    // insecure pairing and never resolve a stick entry.
    const matches = loaded.pairings.filter(pairing => pairing.stick !== true && pairing.peer === sealedPairId)
    const pairing = (aliasHint === undefined ? undefined : matches.find(candidate => candidate.alias === aliasHint))
      ?? matches[0]
    if (pairing === undefined) throw unauthorized()
    return { pairing, caller: callerOf(pairing) }
  }
  const rawAuth = readAuthorizationHeader()
  if (rawAuth !== undefined) {
    const bearer = parseBearerAuthorization(rawAuth)
    if (bearer === undefined) throw unauthorized()
    const now = Date.now()
    let ranScrypt = false
    const matches: PeerPairing[] = []
    for (const pairing of loaded.pairings) {
      const proof = store.ephemeralProof(pairing.alias)
      if (proof !== undefined && !verifyRelayProof(proof, readRelayProofHeader())) continue
      const hashes = tokenHashes(pairing, now)
      if (hashes.length === 0) continue
      for (const hash of hashes) {
        if (hash.startsWith('scrypt$')) ranScrypt = true
        if (verifyPairingToken(bearer, hash)) { matches.push(pairing); break }
      }
    }
    if (matches.length === 0) {
      if (!ranScrypt) dummyVerifyToken(bearer)
      throw unauthorized()
    }
    const pairing = (aliasHint === undefined ? undefined : matches.find(candidate => candidate.alias === aliasHint))
      ?? matches[0]
    if (pairing === undefined) throw unauthorized()
    return { pairing, caller: callerOf(pairing) }
  }
  const insecure = loaded.pairings.filter(pairing => pairing.insecure === true && pairing.tokenHash === undefined
    && (store.ephemeralProof(pairing.alias) === undefined || verifyRelayProof(store.ephemeralProof(pairing.alias), readRelayProofHeader())))
  const pairing = (aliasHint === undefined ? undefined : insecure.find(candidate => candidate.alias === aliasHint))
    ?? insecure[0]
  if (pairing === undefined) throw unauthorized()
  return { pairing, caller: callerOf(pairing) }
}

function callerOf(pairing: PeerPairing): PeerExecCaller {
  return {
    alias: pairing.alias,
    device: pairing.peer,
    name: pairing.alias,
    ...(pairing.pairId === undefined ? {} : { peerId: pairing.pairId }),
  }
}
