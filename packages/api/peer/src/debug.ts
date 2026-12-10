/**
 * The peer debug read surface (doc 69 §9.1).
 *
 * Debug exposure means a general agent may see everything a normal user sees:
 * the one-call Session digest, what the model was actually sent, the target's
 * incident store, and a descendant's own stream. Every read here is gated on
 * the pairing's full-control scope *and* its per-pair `debug` transparency
 * flag, and are read-only. Captured request bodies are the one secret-bearing
 * payload, so they require `includeBodies` on a user-owned debug pair and are
 * redacted unconditionally before crossing the wire.
 *
 * This module holds the bounded logic; `host.ts` registers thin `peer.debug*`
 * methods that authenticate the target and delegate here, so its method table
 * changes by a handful of additive lines.
 *
 * @module @deepseek-ai/dsh-api-peer/debug
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session'
import type {
  SessionDigestValue,
  SessionRequestSnapshotValue,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ResolvedPeerPairing } from './pairings.ts'
import type {
  PeerDebugBodiesPolicy,
  PeerDebugDiagnosticsRequest,
  PeerDebugDigestRequest,
  PeerDebugSnapshotRequest,
  PeerDebugTargetRequest,
  PeerTarget,
} from './types.ts'

/** Default incident rows and the hard cap mirroring the diagnostics store bounds. */
const DIAGNOSTICS_DEFAULT_LIMIT = 50
const DIAGNOSTICS_MAX_LIMIT = 500

/**
 * Refuse unless the pair is full-control *and* the owner enabled debug access.
 *
 * The two refusals stay distinct: an `answer-only` control pairing reports
 * `reason: 'exposure'` exactly as before, while a full-control pair whose
 * transparency flag is off reports `reason: 'debug-disabled'` with the exact
 * instruction the owner's UI and the `peer_debug` tool surface to the model.
 * @param resolved - the authenticated pairing, its control scope, and debug flag.
 * @throws {@link RemoteError} `peer/forbidden` when either gate is closed.
 */
export function requireDebugExposure(resolved: ResolvedPeerPairing): void {
  if (resolved.exposure !== 'debug') {
    throw new RemoteError(
      'peer/forbidden',
      `pairing ${JSON.stringify(resolved.pairing.alias)} is ${resolved.exposure}; the debug surface requires full-control exposure`,
      { reason: 'exposure' },
    )
  }
  if (resolved.debug !== true) {
    throw new RemoteError(
      'peer/forbidden',
      `debug access is off on ${JSON.stringify(resolved.device)}; enable it under Connections → ${resolved.device} → Advanced`,
      { reason: 'debug-disabled' },
    )
  }
}

/**
 * Resolve the address a debug request names. `sessionId` is shorthand for a
 * session-kind target so a caller may address either way; naming both is
 * rejected instead of silently preferring one.
 * @param request - target and/or bare session id.
 * @returns the peer target to authenticate.
 * @throws {@link RemoteError} `gateway/bad-request` when neither or both are named.
 */
export function debugTargetOf(request: PeerDebugTargetRequest | undefined): PeerTarget {
  if (request === null || typeof request !== 'object') {
    throw new RemoteError('gateway/bad-request', 'debug request requires a target or sessionId', {})
  }
  const hasTarget = request.target !== undefined
  const hasSession = typeof request.sessionId === 'string' && request.sessionId.length > 0
  if (hasTarget === hasSession) {
    throw new RemoteError('gateway/bad-request', 'debug request requires exactly one of target or sessionId', {})
  }
  if (hasTarget) return request.target as PeerTarget
  return { kind: 'session', sessionId: request.sessionId as SessionId }
}

/**
 * Read the one-call Session digest for a resolved `debug` target.
 * @param ctx - host context with the Session Controller.
 * @param request - target (already resolved by the caller) and tool budget.
 * @param sessionId - resolved session the request addressed.
 * @returns the digest, secret-redacted defensively.
 */
export async function serveDebugDigest(
  ctx: Context,
  sessionId: SessionId,
  request: PeerDebugDigestRequest,
): Promise<redacted<SessionDigestValue>> {
  const digest = await ctx.sessionController.digest({
    sessionId,
    ...(request.recentTools === undefined ? {} : { recentTools: request.recentTools }),
  })
  return redactSecrets(digest)
}

/**
 * Read what the model was last sent for a resolved debug target.
 *
 * The body policy is decided here, not by the caller: `includeBodies` is
 * honored only for a user-owned pair (`localPairId`, minted by the device
 * pairing flow) with debug access enabled; every other pair gets the summary
 * alone. Bodies are redacted even when included.
 *
 * @param ctx - host context with the Session Controller.
 * @param resolved - the authenticated pairing and its exposure.
 * @param sessionId - resolved session the request addressed.
 * @param request - `includeBodies` opt-in.
 * @returns the snapshot and the policy applied to its bodies.
 */
export async function serveDebugSnapshot(
  ctx: Context,
  resolved: ResolvedPeerPairing,
  sessionId: SessionId,
  request: PeerDebugSnapshotRequest,
  signal: AbortSignal,
): Promise<{ readonly snapshot: redacted<SessionRequestSnapshotValue>; readonly bodiesPolicy: PeerDebugBodiesPolicy }> {
  const requested = request.includeBodies === true
  const userOwned = resolved.pairing.localPairId !== undefined
  const allowed = requested && userOwned && resolved.debug === true
  const snapshot = await ctx.sessionController.requestSnapshot({
    sessionId,
    ...(allowed ? { includeBodies: true as const } : {}),
  }, signal)
  return {
    snapshot: redactSecrets(snapshot),
    bodiesPolicy: allowed ? 'included' : requested ? 'forbidden' : 'summary',
  }
}

/** Structural incident reader this process exposes, or undefined when absent. */
interface DiagnosticsReader {
  list?(request: { readonly since?: number; readonly limit?: number }): unknown
  patterns?(request: { readonly limit?: number; readonly minCount?: number }): unknown
}

/**
 * Read the target's incident store for a resolved `debug` target.
 * @param ctx - host context that may provide the `diagnostics` service.
 * @param request - `since` (epoch ms) and a bounded `limit`.
 * @returns incident rows and pattern rollups, secret-redacted.
 * @throws {@link RemoteError} `peer/unavailable` when this host has no incident store.
 */
export async function serveDebugDiagnostics(
  ctx: Context,
  request: PeerDebugDiagnosticsRequest,
): Promise<{ readonly generatedAt: number; readonly incidents: JsonValue; readonly patterns: JsonValue }> {
  const diagnostics = ctx.get('diagnostics') as DiagnosticsReader | undefined
  const list = typeof diagnostics?.list === 'function' ? diagnostics.list.bind(diagnostics) : undefined
  if (diagnostics === undefined || list === undefined) {
    throw new RemoteError('peer/unavailable', 'the target has no incident store mounted', { reason: 'diagnostics-unavailable' })
  }
  const patterns = typeof diagnostics.patterns === 'function' ? diagnostics.patterns.bind(diagnostics) : undefined
  const limit = clampLimit(request.limit)
  const incidents = await Promise.resolve(list({
    ...(request.since === undefined ? {} : { since: request.since }),
    limit,
  }))
  const rolled = patterns === undefined ? { items: [] } : await Promise.resolve(patterns({ limit }))
  return {
    generatedAt: Date.now(),
    incidents: redactSecrets(incidents) as JsonValue,
    patterns: redactSecrets(rolled) as JsonValue,
  }
}

/**
 * Prove a child Session is a descendant of the resolved parent before its
 * stream is served. Debug exposure is full transparency, not ambient access:
 * an unrelated or unaddressable Session is refused exactly like an unpaired one.
 * @param ctx - host context with the Session/Agent registries.
 * @param parentId - the authenticated session a caller addressed.
 * @param childId - the child whose stream the caller asked to follow.
 * @throws {@link RemoteError} `peer/not-found` with reason `not-a-descendant`
 *   when the child is not reachable below the parent.
 */
export function requireDescendant(ctx: Context, parentId: SessionId, childId: SessionId): void {
  if (childId === parentId) {
    throw new RemoteError('peer/not-found', 'followChild requires a child Session, not the parent itself', { reason: 'not-a-descendant' })
  }
  let current: SessionId | undefined = childId
  const seen = new Set<SessionId>()
  while (current !== undefined) {
    if (seen.has(current)) break
    seen.add(current)
    const header: { readonly parentSession?: SessionId } | undefined =
      ctx.agents.get(current)?.session.header ?? ctx.sessions.get(current)?.header
    if (header === undefined) break
    const parent: SessionId | undefined = header.parentSession
    if (parent === undefined) break
    if (parent === parentId) return
    current = parent
  }
  throw new RemoteError(
    'peer/not-found',
    `session ${JSON.stringify(childId)} is not a descendant of ${JSON.stringify(parentId)}`,
    { reason: 'not-a-descendant' },
  )
}

/** Clamp the diagnostics limit into the store-supported window. */
function clampLimit(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return DIAGNOSTICS_DEFAULT_LIMIT
  return Math.max(1, Math.min(DIAGNOSTICS_MAX_LIMIT, Math.trunc(requested)))
}

/** Recursive redaction that never throws and preserves the value's shape. */
type redacted<T> = T

/** Object keys whose value is a credential regardless of its shape. */
// oxlint-disable-next-line @stylistic/max-len -- one readable credential-key pattern
const SECRET_KEY = /^(api[-_]?key|access[-_]?key|secret|password|passwd|authorization|credential|private[-_]?key|cookie|token|tokenhash|[a-z0-9]+token)$/iu

/** Value shapes that are credentials wherever they appear. */
// oxlint-disable-next-line @stylistic/max-len -- one readable credential-value pattern
const SECRET_VALUE = /(?:\bsk-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{8,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----)/u

/** The visible replacement; it keeps the fact that a secret was elided. */
const REDACTED = '[redacted]'

/**
 * Redact credential-shaped keys and values from an arbitrary JSON-ish value.
 * @param value - any value read from a session or incident store.
 * @returns the same shape with credentials replaced by `[redacted]`.
 */
export function redactSecrets<T>(value: T): T {
  return redactValue(value) as T
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return SECRET_VALUE.test(value) ? REDACTED : value
  if (Array.isArray(value)) return value.map(redactValue)
  if (value === null || typeof value !== 'object') return value
  const source = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(source)) {
    out[key] = SECRET_KEY.test(key) ? REDACTED : redactValue(entry)
  }
  return out
}
