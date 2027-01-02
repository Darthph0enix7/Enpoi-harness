/**
 * One shared outbound transport for every device-to-device call.
 *
 * Pairing state stores an endpoint list per peer; earlier code dialled only
 * `endpoints[0]` for sync while control messages ranked by reachability. This
 * module is the single path all outbound traffic uses: it orders the peer's
 * endpoints by recent reachability (Tailscale MagicDNS → tailnet IP → LAN →
 * loopback), tries the next after a transport failure, and records the route
 * that actually answered so Web, TUI, and CLI can show it.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/device-transport
 */

import { requestAad, seal } from './crypto.ts'
import { PeerClient } from '../client.ts'
import {
  endpointKindOf,
  filterEndpoints,
  rankConnectionEndpoints,
  transportFamilyOf,
  transportLabel,
  type TransportFamily,
} from '@deepseek-ai/dsh-connections-contract'
import type { ConnectionEndpoint, ConnectionTransport, PeerDeviceName } from '../types.ts'
import type { PairStore, PairView } from './store.ts'
import { localCompatDescriptor, normalizeCompatDescriptor } from './sync/formats.ts'

/** One successful transport, annotated with its human family and label. */
export interface UsedTransport extends ConnectionTransport {
  readonly family: TransportFamily
  readonly label: string
}

/** Result of one ranked outbound call. */
export interface TransportCallResult<T> {
  readonly value: T
  readonly transport: UsedTransport
}

/**
 * Peer codes a live listener returns when the call itself is refused. A second
 * credential or endpoint cannot change them, so the transport loop stops and
 * surfaces the structured refusal instead of hammering the peer.
 */
const DEFINITIVE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'peer/remote-off',
  'peer/forbidden',
  'peer/not-paired',
  'peer/not-found',
  'peer/version-skew',
  'peer/version-incompatible',
  'gateway/bad-request',
  'peer/follow-needs-update',
  'peer/result-unknown',
  'peer/wrong-key',
  'peer/target-error',
])

function isDefinitiveRefusal(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && DEFINITIVE_REFUSAL_CODES.has(code)
}

/** Dependencies: the pair store, an injectable fetch, and the clock. */
/** Sealed ping path: a 200 with the receiver's own device id proves the pair. */
export const VERIFY_PATH = '/api/connections/pair/verify'

export interface DeviceTransportDeps {
  readonly store: PairStore
  readonly fetch?: typeof fetch
  readonly now?: () => number
}

/**
 * Rank a pair's endpoints for failover and probe the recorded reachability.
 * @param pair - the peer's pair view.
 * @returns endpoints reachable-first, then by transport family.
 */
export function rankPairEndpoints(pair: PairView): readonly ConnectionEndpoint[] {
  return rankConnectionEndpoints(pair.endpoints, pair.reachability ?? {})
}

/** Shared client used by sync, control messages, and peer calls. */
export class DeviceTransport {
  constructor(private readonly deps: DeviceTransportDeps) {}

  /** The ordered candidate list for one pair. */
  ranked(pair: PairView): readonly ConnectionEndpoint[] {
    return rankPairEndpoints(pair)
  }

  /**
   * Invoke one peer method, trying each ranked endpoint until one answers.
   * @param pair - the peer's pair view.
   * @param method - peer method name below `peer.`.
   * @param args - method argument object.
   * @returns the value and the transport that answered.
   */
  async invoke<T>(pair: PairView, method: string, args: unknown): Promise<TransportCallResult<T>> {
    const endpoints = this.ranked(pair)
    if (endpoints.length === 0) throw new Error(`pair ${pair.deviceId} has no usable endpoint`)
    // Current credentials first, then an unexpired re-key grace set. A peer
    // that stored a re-key whose acknowledgement was lost still authenticates
    // this side's previous bearer, and this side falls back to the previous one
    // while the peer presents its old bearer.
    const credentials = this.deps.store.outboundCredentials(pair.deviceId)
    if (credentials.length === 0) throw new Error(`pair ${pair.deviceId} has no usable secret`)
    const identity = this.deps.store.identity()
    const urls = endpoints.map(endpoint => endpoint.url)
    const first = urls[0]
    if (first === undefined) throw new Error(`pair ${pair.deviceId} has no usable endpoint`)
    const advertised = await this.advertisedFor(pair)
    const port = await this.localPort()
    let lastError: unknown
    for (const credential of credentials) {
      try {
        const plain = first.startsWith('http:')
        const client = new PeerClient({
          endpoint: first,
          endpoints: urls,
          device: identity.deviceId as PeerDeviceName,
          peerName: pair.name,
          outboundToken: credential.outboundToken,
          ...plain ? { seal: { pairId: identity.deviceId, sealKey: credential.sealKey } } : {},
          ...this.deps.fetch === undefined ? {} : { fetch: this.deps.fetch },
          localEndpoints: () => advertised,
          ...(port === undefined ? {} : { localPort: port }),
          onPeerEndpoints: async (learned) => {
            await this.deps.store.updateEndpoints(
              pair.deviceId,
              learned.map(entry => ({ url: entry.url, kind: endpointKindOf(entry.url) })),
              undefined,
              { allowLoopback: endpointKindOf(first) === 'loopback' },
            )
          },
        })
        const value = await client.invoke<T>(method, args)
        const used = this.resolveUsed(endpoints, client.activeEndpoint)
        await this.record(pair, used)
        // A call that authenticated with the current set has settled the
        // re-key; the grace set is no longer needed.
        if (credential.current) await this.deps.store.clearPreviousRekey(pair.deviceId, { force: true }).catch(() => {})
        return { value, transport: used }
      } catch (error) {
        lastError = error
        // A live listener refused this call (e.g. Remote is off, exposure,
        // bad request). Another credential/endpoint reaches the same peer, so
        // stop here and surface the structured failure.
        if (isDefinitiveRefusal(error)) break
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`pair ${pair.deviceId} call failed`)
  }

  /**
   * POST one sealed control message (endpoint announce, re-key, revoke) over
   * the ranked endpoint list.
   * @param view - the peer's pair view.
   * @param path - control route below `/api/connections/pair`.
   * @param identityId - this device's id (the peer resolves the sender by it).
   * @param sealKey - the shared sealing key.
   * @param payload - JSON payload to seal.
   * @returns whether one transport answered and which one.
   */
  async postSealed(
    view: PairView | undefined,
    path: string,
    identityId: string,
    sealKey: string,
    payload: unknown,
    options: { readonly timeoutMs?: number; readonly record?: boolean } = {},
  ): Promise<{ ok: boolean; transport?: UsedTransport; data?: unknown; status?: number; code?: string }> {
    if (view === undefined) return { ok: false }
    const endpoints = this.ranked(view)
    if (endpoints.length === 0) return { ok: false }
    // The last structured refusal a live Host answered with (404 = older build
    // without the route, 403 = pairing refused the control). Callers use it to
    // tell "peer is offline" from "peer will never accept this".
    let refusalStatus: number | undefined
    let refusalCode: string | undefined
    const advertised = await this.advertisedFor(view)
    const port = await this.localPort()
    const withCompat = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? {
        ...payload,
        compat: localCompatDescriptor(),
        endpoints: advertised,
        ...(port === undefined ? {} : { port }),
      }
      : payload
    // Try the current seal key, then a re-key grace key. A peer that stored a
    // re-key whose acknowledgement was lost only accepts the previous key.
    const graceKeys = this.deps.store.sealKeysForOpening(view.deviceId)
    const keys = graceKeys.includes(sealKey) ? graceKeys : [sealKey, ...graceKeys]
    const fetchImpl = this.deps.fetch ?? globalThis.fetch
    const deadline = options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs
    for (const key of keys) {
      const body = JSON.stringify(seal(key, JSON.stringify(withCompat), requestAad('POST', path, identityId)))
      for (let index = 0; index < endpoints.length; index += 1) {
        const endpoint = endpoints[index]
        if (endpoint === undefined) continue
        if (deadline !== undefined && Date.now() >= deadline) return { ok: false }
        // Split the remaining budget across the endpoints still to try: one
        // blackholed address (a stale LAN IP on a device that moved to
        // Tailscale) must not consume the whole timeout and starve the path
        // that works. A revoke or announce has to reach the peer promptly.
        const remaining = deadline === undefined ? undefined : deadline - Date.now()
        const attemptMs = remaining === undefined
          ? undefined
          : Math.max(1, Math.floor(remaining / (endpoints.length - index)))
        try {
          const response = await fetchImpl(`${endpoint.url.replace(/\/$/u, '')}${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-enpoi-pair-id': identityId,
              'x-enpoi-pair-sealed': '1',
            },
            body,
            ...(attemptMs === undefined ? {} : { signal: AbortSignal.timeout(attemptMs) }),
          })
          if (response.ok) {
            const used = this.describe(endpoint)
            // The reply is optional; callers that ignore it are unaffected.
            const data = await response.json().catch(() => undefined) as unknown
            if (options.record !== false) {
              await this.record(view, used)
              const learned = endpointsOf(data)
              if (learned.length > 0) {
                await this.deps.store.updateEndpoints(view.deviceId, learned, undefined, {
                  allowLoopback: endpoint.kind === 'loopback',
                }).catch(() => undefined)
              }
            }
            return { ok: true, transport: used, ...data === undefined ? {} : { data } }
          }
          // A live Host answered but refused the control message (wrong peer,
          // stale key). That is not a transport failure; try the next address so
          // a same-host decoy on an earlier port cannot block the real peer.
          if (response.status >= 500) continue
          refusalStatus = response.status
          const refusalBody = await response.json().catch(() => undefined) as { code?: unknown } | undefined
          if (typeof refusalBody?.code === 'string') refusalCode = refusalBody.code
        } catch {
          // Try the next transport.
        }
      }
    }
    return {
      ok: false,
      ...refusalStatus === undefined ? {} : { status: refusalStatus },
      ...refusalCode === undefined ? {} : { code: refusalCode },
    }
  }

  /**
   * Verify that one pair's advertised endpoint really is that peer. Sends a
   * sealed control message and requires a successful response whose `deviceId`
   * is the paired device's id. An unauthenticated `/ping` (or a same-host
   * decoy on a loopback/port collision) can never satisfy this.
   * @param view - the peer's pair view.
   * @param identityId - this device's id (the peer resolves the sender by it).
   * @param sealKey - the shared sealing key.
   * @returns ok plus the transport that answered, or the last failure.
   */
  async probe(
    view: PairView,
    identityId: string,
    sealKey: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; error?: string; remoteOff?: boolean; remoteAlias?: string; transport?: UsedTransport }> {
    const candidatesFor = (this.deps.store as { candidatesFor?: (id: string) => readonly ConnectionEndpoint[] }).candidatesFor
    const candidates = (typeof candidatesFor === 'function' ? candidatesFor.call(this.deps.store, view.deviceId) : [])
      .map(endpoint => ({ url: endpoint.url, kind: endpointKindOf(endpoint.url) }))
      .filter(endpoint => endpoint.kind !== 'last-known')
    const endpoints = [...this.ranked(view), ...candidates]
    if (endpoints.length === 0) return { ok: false, error: 'no usable endpoint' }
    const advertised = await this.advertisedFor(view)
    const port = await this.localPort()
    const graceKeys = this.deps.store.sealKeysForOpening(view.deviceId)
    const keys = graceKeys.includes(sealKey) ? graceKeys : [sealKey, ...graceKeys]
    const fetchImpl = this.deps.fetch ?? globalThis.fetch
    let error = 'unreachable'
    for (const key of keys) {
      const payload = {
        endpoints: advertised,
        ...(port === undefined ? {} : { port }),
      }
      const body = JSON.stringify(seal(key, JSON.stringify(payload), requestAad('POST', VERIFY_PATH, identityId)))
      for (const endpoint of endpoints) {
        try {
          const response = await fetchImpl(`${endpoint.url.replace(/\/$/u, '')}${VERIFY_PATH}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-enpoi-pair-id': identityId,
              'x-enpoi-pair-sealed': '1',
            },
            body,
            signal: signal === undefined
              ? AbortSignal.timeout(4_000)
              : AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
          })
          if (!response.ok) {
            // A structured remote-off refusal is definitive: the device is up
            // but has remote access switched off, which the UI shows as its own
            // state rather than "offline". Stop instead of trying more keys or
            // endpoints (they cannot answer differently).
            const refusal = await response.json().catch(() => undefined) as
              | { code?: unknown; device?: unknown; error?: unknown }
              | undefined
            if (refusal?.code === 'peer/remote-off') {
              const device = typeof refusal.device === 'string' ? refusal.device : view.name
              return {
                ok: false,
                remoteOff: true,
                error: typeof refusal.error === 'string' ? refusal.error : `Remote connection is off on ${device}`,
              }
            }
            error = `HTTP ${String(response.status)}`
            continue
          }
          const parsed = await response.json().catch(() => undefined) as {
            ok?: unknown
            deviceId?: unknown
            compat?: unknown
            alias?: unknown
            endpoints?: unknown
          } | undefined
          if (parsed?.ok === true && parsed.deviceId === view.deviceId) {
            const compat = normalizeCompatDescriptor(parsed.compat)
            if (compat !== undefined) await this.deps.store.recordPeerCompat(view.deviceId, compat)
            const used = this.describe(endpoint)
            await this.record(view, used)
            const learned = endpointsOf(parsed)
            if (learned.length > 0) {
              await this.deps.store.updateEndpoints(view.deviceId, learned, undefined, {
                allowLoopback: endpoint.kind === 'loopback',
              }).catch(() => undefined)
            }
            if (candidates.some(candidate => candidate.url === endpoint.url)) {
              const promote = (this.deps.store as { promoteCandidate?: (id: string, url: string) => Promise<void> }).promoteCandidate
              if (typeof promote === 'function') await promote.call(this.deps.store, view.deviceId, endpoint.url).catch(() => undefined)
            }
            return {
              ok: true,
              transport: used,
              // The receiver's alias for this device: the caller identity an
              // outbound `peer.*` call must present on a symmetric pair.
              ...(typeof parsed.alias === 'string' && parsed.alias !== '' ? { remoteAlias: parsed.alias } : {}),
            }
          }
          error = parsed?.ok === true ? 'peer id mismatch' : 'unexpected verify response'
        } catch (cause) {
          error = cause instanceof Error ? cause.message : String(cause)
        }
      }
    }
    return { ok: false, error }
  }

  /** Real plain-listener port, or undefined when unknown. */
  private async localPort(): Promise<number | undefined> {
    const localPort = (this.deps.store as { localPort?: () => Promise<number | undefined> }).localPort
    if (typeof localPort !== 'function') return undefined
    return await localPort.call(this.deps.store)
  }

  /** This host's advertised endpoints, filtered for the peer's locality. */
  private async advertisedFor(pair: PairView): Promise<readonly ConnectionEndpoint[]> {
    const current = typeof this.deps.store.currentEndpoints === 'function'
      ? await this.deps.store.currentEndpoints()
      : []
    const peerRemote = pair.endpoints.some(endpoint => endpointKindOf(endpoint.url) !== 'loopback')
    return filterEndpoints(current, { allowLoopback: !peerRemote })
  }

  private resolveUsed(endpoints: readonly ConnectionEndpoint[], active: string): UsedTransport {
    const match = endpoints.find(endpoint => endpoint.url.replace(/\/$/u, '') === active.replace(/\/$/u, ''))
    const chosen = match ?? endpoints[0]
    if (chosen === undefined) throw new Error('device transport has no endpoint to attribute')
    return this.describe(chosen)
  }

  private describe(endpoint: ConnectionEndpoint): UsedTransport {
    const family = transportFamilyOf(endpoint)
    return { url: endpoint.url, kind: endpoint.kind, at: (this.deps.now ?? Date.now)(), family, label: transportLabel(family) }
  }

  private async record(pair: PairView, used: UsedTransport): Promise<void> {
    await this.deps.store.recordActiveTransport(pair.deviceId, used)
    // A response on a sealed/authenticated call is the only success that
    // proves this exact peer answered, so it is the only thing that advances
    // last-seen.
    await this.deps.store.recordVerifiedContact(pair.deviceId, used.at)
  }
}

/** Extract a usable endpoint list from a sealed reply or payload. */
function endpointsOf(value: unknown): readonly ConnectionEndpoint[] {
  if (value === null || typeof value !== 'object') return []
  const raw = (value as { readonly endpoints?: unknown }).endpoints
  if (!Array.isArray(raw)) return []
  return raw
    .filter((entry): entry is { readonly url: string } => entry !== null && typeof entry === 'object' && typeof (entry as { url?: unknown }).url === 'string')
    .map(entry => ({ url: entry.url, kind: endpointKindOf(entry.url) }))
    .filter(entry => entry.kind !== 'last-known')
}
