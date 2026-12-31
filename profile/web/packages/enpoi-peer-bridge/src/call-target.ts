/**
 * One seam for resolving a call target: a paired device from the pairing
 * document, or a USB stick whose approved relay link is currently connected.
 *
 * The stick service is read structurally through `ctx.get('stickAccess')` so
 * this profile plugin keeps no compile-time dependency on the harness package.
 * A stick target carries the relay carrier (`fetch`/`webSocket`) and the
 * per-link credential; the shared client builder uses them in every place the
 * bridge constructs a `PeerClient`.
 *
 * @module dsh-enpoi-peer-bridge/call-target
 */

import type { Context } from '@deepseek-ai/cordis'
import { PeerBridgeError, PeerClient, type PeerRepairHole, type PeerWebSocket } from './peer-client.js'
import { endpointKindOf, isLoopbackUrl } from '@deepseek-ai/dsh-api-peer'
import { callerPairings, loadCallerPairing, type DialablePairing, type PairingDocument } from './pairings.js'

/** One stick target as the owner service exposes it in-process. */
export interface StickCallTarget {
  readonly name: string
  readonly deviceId: string
  readonly stickName: string
  readonly ownerName: string
  readonly online: boolean
  readonly alias: string
  readonly endpoint?: string
  readonly credential?: string
  readonly fetch?: typeof fetch
  readonly webSocket?: (url: string, headers?: Readonly<Record<string, string>>) => PeerWebSocket
}

/** Structural view of the owner stick service's call-target seam. */
export interface StickCallTargetService {
  resolveCallTarget?(name: string): StickCallTarget | undefined
  listCallTargets?(): readonly StickCallTarget[]
}

/** Symbol carrying the relay carrier on a synthetic stick pairing. */
const STICK_CARRIER = Symbol('dsh.enpoi.peerBridge.stickCarrier')

/** Symbol carrying the human identity of a synthetic stick pairing. */
const STICK_INFO = Symbol('dsh.enpoi.peerBridge.stickInfo')

interface StickCarrier {
  readonly fetch: typeof fetch
  readonly webSocket: (url: string, headers?: Readonly<Record<string, string>>) => PeerWebSocket
}

/** Human identity of one USB stick target, carried on its synthetic pairing. */
export interface StickPairingInfo {
  /** Bridge-facing unique alias (the target name). */
  readonly name: string
  /** Display name of the stick. */
  readonly stickName: string
  /** Stable stick device id. */
  readonly deviceId: string
  /** Owner device name (the caller identity the stick knows). */
  readonly ownerName: string
}

/**
 * The stick identity carried by a synthetic stick pairing, or undefined for a
 * file pairing or the local self target.
 * @param pairing - resolved caller pairing.
 * @returns the stick identity, when the pairing is a stick target.
 */
export function stickInfoOf(pairing: DialablePairing): StickPairingInfo | undefined {
  return (pairing as unknown as Record<symbol, unknown>)[STICK_INFO] as StickPairingInfo | undefined
}

/**
 * The target's real display name: the stick's display name for a stick, the
 * peer device name otherwise. Never the caller's own device name.
 * @param pairing - resolved caller pairing.
 * @returns the target name to report in listings.
 */
export function targetNameOf(pairing: DialablePairing): string {
  return stickInfoOf(pairing)?.stickName ?? pairing.peer
}

/**
 * A truthful endpoint description for a listing row. A stick's relay URL is a
 * placeholder (`https://relay.invalid`), so it is described as the USB relay
 * instead of echoing a fake address.
 * @param pairing - resolved caller pairing.
 * @returns the endpoint description.
 */
export function endpointDescriptionOf(pairing: DialablePairing): string {
  if (stickInfoOf(pairing) !== undefined) return 'usb-stick relay'
  return pairing.endpoint
}

/** Whether a pairing is the in-process local self target. */
export function isLocalPairing(pairing: DialablePairing): boolean {
  return pairing.endpoint === 'local://self'
}

/** Per-pairings-document resolver, registered by each bridge entry point. */
const resolvers = new Map<string, () => StickCallTargetService | undefined>()

/** Structural view of the running ConnectionsService pair store. */
export interface ConnectionsStoreLike {
  currentEndpoints(): Promise<readonly { readonly url: string; readonly kind: string }[]>
  localPort(): Promise<number | undefined>
  listPairs(): readonly { readonly deviceId: string; readonly endpoints: readonly { readonly url: string; readonly kind: string }[] }[]
  updateEndpoints(
    deviceId: string,
    endpoints: readonly { readonly url: string; readonly kind: string }[],
    remoteAlias?: string,
    options?: { readonly allowLoopback?: boolean },
  ): Promise<void>
}

/** Per-pairings-document resolver for the in-process connections store. */
const storeResolvers = new Map<string, () => ConnectionsStoreLike | undefined>()

/**
 * Register the in-process connections store resolver for one pairing document.
 * @param pairingsPath - pairing document path.
 * @param ctx - bridge context.
 */
export function registerConnectionsStoreResolver(pairingsPath: string, ctx: Context): void {
  storeResolvers.set(pairingsPath, () => {
    try {
      const service = (ctx as unknown as { get?: (key: string) => unknown }).get?.('connectionsService') as
        { readonly store?: ConnectionsStoreLike } | undefined
      return service?.store
    } catch {
      return undefined
    }
  })
}

function storeFor(pairingsPath: string | undefined): ConnectionsStoreLike | undefined {
  if (pairingsPath === undefined) return undefined
  try {
    return storeResolvers.get(pairingsPath)?.()
  } catch {
    return undefined
  }
}

/**
 * Register the stick target resolver for one pairing document path.
 * @param pairingsPath - pairing document path.
 * @param ctx - bridge context.
 */
export function registerStickTargetResolver(pairingsPath: string, ctx: Context): void {
  resolvers.set(pairingsPath, () => stickTargetService(ctx))
}

/** Read the optional stick service structurally from the context. */
function stickTargetService(ctx: Context): StickCallTargetService | undefined {
  const get = (ctx as unknown as { get?: (key: string) => unknown }).get
  if (typeof get !== 'function') return undefined
  const value = get.call(ctx, 'stickAccess') as StickCallTargetService | undefined
  if (value === undefined || typeof value !== 'object') return undefined
  if (typeof value.resolveCallTarget !== 'function' && typeof value.listCallTargets !== 'function') return undefined
  return value
}

function resolverFor(pairingsPath: string): StickCallTargetService | undefined {
  try {
    return resolvers.get(pairingsPath)?.()
  } catch {
    return undefined
  }
}

/**
 * Every stick target known to the owner service (online and offline).
 * @param pairingsPath - pairing document path.
 * @returns stick targets, or an empty list without the stick service.
 */
export function listStickTargets(pairingsPath: string): readonly StickCallTarget[] {
  try {
    return resolverFor(pairingsPath)?.listCallTargets?.() ?? []
  } catch {
    return []
  }
}

/**
 * Resolve one stick target by name, device id, or display name.
 * @param pairingsPath - pairing document path.
 * @param name - requested target name.
 * @returns the target, or undefined when unknown or without the stick service.
 */
export function resolveStickTarget(pairingsPath: string, name: string): StickCallTarget | undefined {
  try {
    return resolverFor(pairingsPath)?.resolveCallTarget?.(name)
  } catch {
    return undefined
  }
}

/**
 * Whether one stick can be called now. `gone` means its approval ended;
 * a stick service that has not started yet counts as `offline`.
 * @param pairingsPath - pairing document path.
 * @param stickId - stick device id.
 * @returns the link state and, while online, the per-link credential.
 */
export function stickTargetLink(pairingsPath: string, stickId: string): {
  readonly state: 'online' | 'offline' | 'gone'
  readonly credential?: string
} {
  if (resolverFor(pairingsPath) === undefined) return { state: 'offline' }
  const target = resolveStickTarget(pairingsPath, stickId)
  if (target === undefined) return { state: 'gone' }
  return target.online && target.credential !== undefined
    ? { state: 'online', credential: target.credential }
    : { state: 'offline' }
}

/** Whether a pairing is a synthetic stick target. */
export function isStickPairing(pairing: DialablePairing): boolean {
  return (pairing as unknown as Record<symbol, unknown>)[STICK_CARRIER] !== undefined
}

/** A lost link fails at once with this clear error. */
export function pcNotConnectedError(endpoint = 'https://relay.invalid'): PeerBridgeError {
  return new PeerBridgeError('peer/target-unreachable', 'PC not connected', endpoint, { reason: 'pc-not-connected' })
}

/** A command whose link was lost while it ran is never retried. */
export function resultUnknownError(endpoint = 'https://relay.invalid'): PeerBridgeError {
  return new PeerBridgeError(
    'peer/result-unknown',
    'The PC connection was lost; the command result is unknown and was not retried.',
    endpoint,
    { reason: 'result-unknown' },
  )
}

/** Whether an error is a transport failure that may have lost a sent request. */
export function isTransportFailure(error: unknown): boolean {
  return error instanceof PeerBridgeError
    && (error.code === 'peer/target-unreachable' || error.code === 'peer/result-unknown')
}

/**
 * Build the synthetic caller pairing for one online stick target.
 * @param target - online stick target.
 * @returns a dialable pairing carrying the relay carrier.
 */
export function stickPairingOf(target: StickCallTarget): DialablePairing {
  if (!target.online || target.endpoint === undefined || target.credential === undefined
    || target.fetch === undefined || target.webSocket === undefined) {
    throw pcNotConnectedError(target.endpoint)
  }
  const pairing = {
    alias: target.name,
    peer: target.deviceId,
    endpoint: target.endpoint,
    outboundToken: target.credential,
    remoteAlias: target.alias,
    exposure: 'debug',
    pairId: target.deviceId,
    create: {},
  } as DialablePairing
  ;(pairing as unknown as Record<symbol, unknown>)[STICK_CARRIER] = {
    fetch: target.fetch,
    webSocket: target.webSocket,
  } satisfies StickCarrier
  ;(pairing as unknown as Record<symbol, unknown>)[STICK_INFO] = {
    name: target.name,
    stickName: target.stickName,
    deviceId: target.deviceId,
    ownerName: target.ownerName,
  } satisfies StickPairingInfo
  return pairing
}

/**
 * Resolve a caller target: an existing pairing always wins a name clash, then
 * a stick target is tried. A known offline stick fails with "PC not connected".
 * @param pairingsPath - pairing document path.
 * @param alias - requested alias or device name.
 * @returns the pairing and its document.
 */
export function resolveCallerTarget(pairingsPath: string, alias: string): { readonly pairing: DialablePairing; readonly document: PairingDocument } {
  let fileError: unknown
  try {
    return loadCallerPairing(pairingsPath, alias)
  } catch (error) {
    fileError = error
  }
  const target = resolveStickTarget(pairingsPath, alias)
  if (target !== undefined) {
    if (!target.online) throw pcNotConnectedError(target.endpoint)
    const pairing = stickPairingOf(target)
    return {
      pairing,
      document: { version: 1, device: target.ownerName, pairings: [pairing] },
    }
  }
  throw fileError
}

/**
 * Every dialable caller pairing: file pairings plus online stick targets.
 * @param pairingsPath - pairing document path.
 * @param document - parsed pairing document.
 * @returns dialable pairings.
 */
export function allCallerPairings(pairingsPath: string, document: PairingDocument): readonly DialablePairing[] {
  const file = callerPairings(document)
  const fileAliases = new Set(file.map(pairing => pairing.alias))
  const sticks = listStickTargets(pairingsPath)
    .filter(target => target.online && !fileAliases.has(target.name))
    .map(target => stickPairingOf(target))
  return [...file, ...sticks]
}

/** Options for the shared `PeerClient` builder. */
export interface BuildPeerClientOptions {
  readonly device?: string
  /** Pairing document path, used to read this device's own advertised endpoints. */
  readonly pairingsPath?: string
  readonly maxReconnects?: number
  readonly fetch?: typeof fetch
  readonly webSocket?: (url: string, headers?: Readonly<Record<string, string>>) => PeerWebSocket
  readonly onWarning?: (hole: PeerRepairHole) => void
  readonly onCompatibilityWarning?: (message: string) => void
  readonly onContact?: () => void
}

/**
 * The device identity the peer authenticates this host by. A paired device
 * stores this host under its connections device id (`localPairId`), never under
 * its display name, so that id wins over every configured or document name.
 * Entries without one (fleet rows, sticks) keep the configured name.
 * @param pairing - resolved caller pairing.
 * @param fallback - configured or document device name.
 * @returns the device identity to send.
 */
export function callerDevice(pairing: DialablePairing, fallback?: string): string {
  if (pairing.localPairId !== undefined && pairing.localPairId !== '') return pairing.localPairId
  if (fallback !== undefined && fallback !== '') return fallback
  return pairing.peer
}

/**
 * Build one `PeerClient` for a resolved pairing. A stick pairing uses its
 * relay carrier and credential; a normal pairing keeps the exact endpoint,
 * seal, and header behavior it had before.
 * @param pairing - resolved caller pairing.
 * @param options - device name, reconnect bound, and carrier seams.
 * @returns the client.
 */
export function buildPeerClient(pairing: DialablePairing, options: BuildPeerClientOptions = {}): PeerClient {
  const carrier = (pairing as unknown as Record<symbol, unknown>)[STICK_CARRIER] as StickCarrier | undefined
  if (carrier !== undefined) {
    const headers: Record<string, string> = pairing.outboundToken === undefined
      ? {}
      : { authorization: `Bearer ${pairing.outboundToken}` }
    return new PeerClient({
      endpoint: pairing.endpoint,
      device: callerDevice(pairing, options.device),
      peerName: pairing.alias,
      headers,
      fetch: carrier.fetch,
      webSocket: carrier.webSocket,
      ...(options.maxReconnects === undefined ? {} : { maxReconnects: options.maxReconnects }),
      ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }),
      ...(options.onCompatibilityWarning === undefined ? {} : { onCompatibilityWarning: options.onCompatibilityWarning }),
      ...(options.onContact === undefined ? {} : { onContact: options.onContact }),
    })
  }
  const headers: Record<string, string> = pairing.outboundToken === undefined
    ? {}
    : { authorization: `Bearer ${pairing.outboundToken}` }
  const store = storeFor(options.pairingsPath)
  const stored = store?.listPairs().find(pair => pair.deviceId === pairing.peer) as unknown as
    | { readonly activeTransport?: { readonly url?: string }; readonly endpoints?: readonly { readonly url: string }[] }
    | undefined
  // Start at the address that answered last: a new client is built per call, so
  // a blocked first address would otherwise cost its connect timeout every time.
  // The periodic probe still tries the preferred order and moves this back.
  const confirmed = stored?.activeTransport?.url
  const storedUrls = stored?.endpoints?.map(entry => entry.url)
  const storedEndpoints = storedUrls !== undefined && confirmed !== undefined && storedUrls.includes(confirmed)
    ? [confirmed, ...storedUrls.filter(url => url !== confirmed)]
    : storedUrls
  const endpoints = storedEndpoints !== undefined && storedEndpoints.length > 0 ? storedEndpoints : pairing.endpoints
  const endpoint = endpoints?.[0] ?? pairing.endpoint
  // Any plain-HTTP address needs the seal, including one only used as fallback.
  const plain = [endpoint, ...endpoints ?? []].some(url => /^http:/u.test(url))
  const seal = plain && pairing.localPairId !== undefined && pairing.sealKey !== undefined
    ? { pairId: pairing.localPairId, sealKey: pairing.sealKey }
    : undefined
  const localEndpoints = store === undefined ? undefined : async () => await store.currentEndpoints()
  const localPort = store === undefined ? undefined : () => store.localPort()
  const onPeerEndpoints = store === undefined
    ? undefined
    : async (learned: readonly { readonly url: string; readonly kind: string }[]) => {
      await store.updateEndpoints(
        pairing.peer,
        learned.map(entry => ({ url: entry.url, kind: endpointKindOf(entry.url) })),
        undefined,
        { allowLoopback: isLoopbackUrl(pairing.endpoint) },
      )
    }
  return new PeerClient({
    endpoint,
    ...(endpoints === undefined ? {} : { endpoints }),
    device: callerDevice(pairing, options.device),
    peerName: pairing.alias,
    headers,
    ...(localEndpoints === undefined ? {} : { localEndpoints }),
    ...(localPort === undefined ? {} : { localPort }),
    ...(onPeerEndpoints === undefined ? {} : { onPeerEndpoints }),
    ...(seal === undefined ? {} : { seal }),
    ...(options.maxReconnects === undefined ? {} : { maxReconnects: options.maxReconnects }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.webSocket === undefined ? {} : { webSocket: options.webSocket }),
    ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }),
    ...(options.onCompatibilityWarning === undefined ? {} : { onCompatibilityWarning: options.onCompatibilityWarning }),
    ...(options.onContact === undefined ? {} : { onContact: options.onContact }),
  })
}
