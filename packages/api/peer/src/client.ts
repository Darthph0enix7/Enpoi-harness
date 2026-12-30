/**
 * The calling side of the peer API: a thin HTTP/WS bridge over `peer.*`.
 *
 * `TargetUnreachable` failures are raised here (doc 69 §12.4): the caller owns
 * backoff, and `follow` reconnects with exponential backoff, repairs any
 * durable hole through `peer.page`, and re-follows. There is no cross-device
 * queue — fail-fast is the contract.
 *
 * @module @deepseek-ai/dsh-api-peer/client
 */

import { brandNumber } from '@deepseek-ai/dsh-brand'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { RemoteError, remoteErrorOf, type RemoteErrorCode } from '@deepseek-ai/dsh-typert-protocol'
import { HARNESS_VERSION } from './version.ts'
import { PEER_SCHEMA_DIGEST, WIRE_PROTOCOL_VERSION } from './wire-schema.ts'
import { MIN_WIRE_PROTOCOL_VERSION } from './connections/sync/formats.ts'
import { followCursor, followDefaults, followGapError } from './follow.ts'
import { buildSealedRequest, isSealedFollowFrame, openFollowFrame, openSealedResponse } from './connections/transport.ts'
import { requestAad, seal as sealEnvelope } from './connections/crypto.ts'
import { transportFailureNeverSent } from './connections/transport-error.ts'
import { isLoopbackHostname, isTailnetHostname } from '@deepseek-ai/dsh-connections-contract'
import type {
  PeerCreateRequest,
  PeerCreateValue,
  PeerDeviceName,
  PeerExportFetchRequest,
  PeerExportFetchValue,
  PeerExportListRequest,
  PeerExportListValue,
  PeerFollowFrame,
  PeerFollowGapFrame,
  PeerFollowRequest,
  PeerHandshakeRequest,
  PeerHandshakeValue,
  PeerJobUpdateRequest,
  PeerJobUpdateValue,
  PeerListRequest,
  PeerListValue,
  PeerModelsRequest,
  PeerModelsValue,
  PeerPageRequest,
  PeerPageValue,
  PeerTranscriptRequest,
  PeerTranscriptValue,
  PeerArchiveRequest,
  PeerArchiveValue,
  PeerPromptRequest,
  PeerPromptValue,
  PeerReadyRequest,
  PeerReadyValue,
  PeerSessionsRequest,
  PeerSessionsValue,
  PeerReceiptRequest,
  PeerReceiptValue,
  PeerAnswerRequest,
  PeerAnswerValue,
  PeerAsksRequest,
  PeerAsksValue,
  PeerCancelRequest,
  PeerCancelValue,
  PeerSelectModelRequest,
  PeerSelectModelValue,
  PeerSettingsGetRequest,
  PeerSettingsSetRequest,
  PeerSettingsSetValue,
  PeerSettingsView,
  PeerStateRequest,
  PeerStateValue,
  PeerTarget,
  PeerWaitQuiescentRequest,
  PeerWaitQuiescentValue,
} from './types.ts'

/** Minimal endpoint shape carried inside a seal. */
export interface PeerEndpointLike {
  readonly url: string
  readonly kind: string
}

/** Minimal WebSocket surface `follow` needs; injectable for tests and custom carriers. */
export interface PeerWebSocket {
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void
  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void
}

/** Reconnect pacing for `follow`; exponential with a ceiling. */
export interface PeerBackoff {
  readonly initialMs: number
  readonly maxMs: number
  readonly factor: number
}

/** Caller configuration: one target host and its carrier details. */
export interface PeerClientOptions {
  /** Base URL of the target's HTTP surface, e.g. `https://host.tailnet.ts.net:8443`. */
  readonly endpoint: string
  /**
   * Additional failover endpoints, tried in the given order after `endpoint`.
   * Device-to-device callers pass the peer's reachability-ranked list so a
   * dead first address cannot block sync.
   */
  readonly endpoints?: readonly string[]
  /** Called with the endpoint that answered each call (transport labelling). */
  readonly onTransport?: (endpoint: string) => void
  /** Caller device name reported in the handshake. */
  readonly device: PeerDeviceName
  /** Optional outbound pairing bearer token sent as `Authorization: Bearer <outboundToken>`. */
  readonly outboundToken?: string
  /** Alias for `outboundToken` kept for callers passing `token`. */
  readonly token?: string
  /** Extra HTTP headers (loopback launch-token cookie, or a pairing bearer token). */
  readonly headers?: Readonly<Record<string, string>>
  /** Seal plain-HTTP peer bodies with the pair key (LAN transport). */
  readonly seal?: { readonly pairId: string; readonly sealKey: string }
  /** This host's current advertised endpoints, carried inside every seal. */
  readonly localEndpoints?: () => readonly PeerEndpointLike[] | Promise<readonly PeerEndpointLike[]>
  /** This host's listening port, carried inside every seal for candidate learning. */
  readonly localPort?: number | (() => number | undefined | Promise<number | undefined>)
  /** Called with the peer's advertised endpoints learned from a sealed reply. */
  readonly onPeerEndpoints?: (endpoints: readonly PeerEndpointLike[]) => void | Promise<void>
  /** Human name of the peer, used in rule 7 messages. */
  readonly peerName?: string
  /** Harness version reported in the handshake; defaults to the running package manifest version. */
  readonly harnessVersion?: string
  /** Schema digest reported in the handshake; defaults to the caller's protocol digest. */
  readonly schemaDigest?: string
  /** `fetch` replacement for tests. */
  readonly fetch?: typeof fetch
  /** WebSocket factory; defaults to `globalThis.WebSocket`. Receives outbound headers as an optional second argument. */
  readonly webSocket?: (url: string, headers?: Readonly<Record<string, string>>) => PeerWebSocket
  /** Reconnect pacing; defaults to 250 ms doubling to 4 s. */
  readonly backoff?: PeerBackoff
  /** Maximum consecutive reconnect attempts before `peer/target-unreachable`; omitted retries forever. */
  readonly maxReconnects?: number
  /** Payload cap raised to the server; defaults to the host's own window. */
  readonly pageSize?: number
  /** Local socket and opening-frame deadline; default 10 s. */
  readonly followOpenMs?: number
  /** Local silence/consumption deadline; default 30 s. */
  readonly followIdleMs?: number
  /** Local socket lifetime; default 15 minutes. */
  readonly followLifetimeMs?: number
  /** Local queued wire envelope item cap; default 16,384. */
  readonly followQueueMaxItems?: number
  /** Local queued wire envelope byte cap; default 8 MiB. */
  readonly followQueueMaxBytes?: number
  /**
   * Capabilities the peer advertised at handshake. When omitted, the client
   * performs one lazy handshake before a LAN follow to learn whether the peer
   * can seal follow frames. Callers that already handshook pass this to avoid
   * a second round-trip.
   */
  readonly peerCapabilities?: readonly string[]
  /**
   * Force sealed follow even on a loopback plain-HTTP endpoint. Production
   * turns sealing on automatically for a non-loopback plain-HTTP endpoint;
   * this exists for tests and same-host proofs.
   */
  readonly requireSealedFollow?: boolean
}

const DEFAULT_BACKOFF: PeerBackoff = { initialMs: 250, maxMs: 4_000, factor: 2 }
const REPAIR_PAGE_LIMIT = 20

/**
 * Methods that are safe to retry on another path after a transport failure.
 * Everything else may already have had an effect and is never sent twice.
 */
const READ_ONLY_METHODS: ReadonlySet<string> = new Set([
  'handshake', 'state', 'list', 'sessions', 'models', 'receipt', 'ready',
  'exportList', 'exportFetch', 'asks', 'waitQuiescent', 'page', 'transcript',
  'debugDigest', 'debugSnapshot', 'debugDiagnostics', 'settingsGet',
  'syncManifest', 'syncPull', 'health', 'result', 'resultFetch', 'progress', 'echo',
])

const READ_ONLY_BY_NAMESPACE: Readonly<Record<string, ReadonlySet<string>>> = {
  peer: READ_ONLY_METHODS,
  'peer.admin': new Set(['info']),
  'peer.exec': new Set(['handshake', 'pending', 'result', 'fsRead', 'fsList', 'fsStat', 'fsGlob', 'fsGrep', 'sysinfo']),
}

/** Whether a call may have had an effect and must not be retried. */
function isEffectfulCall(namespace: string, method: string): boolean {
  const readOnly = READ_ONLY_BY_NAMESPACE[namespace]
  if (readOnly === undefined) return true
  return !readOnly.has(method)
}

/** One peer follow generation's terminal shape. */
type WireFrame = { readonly type: 'item' | 'error' | 'end'; readonly value: unknown; readonly bytes: number }

/**
 * Client bridge one device uses to drive, observe, and answer a peer's Session.
 * One instance is cheap; `follow` owns its socket per generation.
 */
export class PeerClient {
  private endpoint: string
  private readonly candidates: readonly string[]
  private readonly headers: Readonly<Record<string, string>>
  private readonly bearer: string | undefined
  private readonly fetchImpl: typeof fetch
  private readonly webSocketFactory: (url: string, headers?: Readonly<Record<string, string>>) => PeerWebSocket
  private readonly backoff: PeerBackoff
  private readonly maxReconnects: number | undefined
  private readonly pageSize: number
  private handshakeCapabilities: readonly string[] | undefined
  private capabilityLoad: Promise<readonly string[]> | undefined

  /**
   * @param options - target endpoint, identity, and carrier replacements.
   */
  constructor(private readonly options: PeerClientOptions) {
    const primary = options.endpoint.replace(/\/+$/, '')
    const seen = new Set<string>()
    this.candidates = [primary, ...(options.endpoints ?? []).map(value => value.replace(/\/+$/, ''))]
      .filter((endpoint) => {
        if (endpoint === '' || seen.has(endpoint)) return false
        seen.add(endpoint)
        return true
      })
    this.endpoint = this.candidates[0] ?? primary
    const baseHeaders = options.headers ?? {}
    const hasAuthorization = baseHeaders.authorization !== undefined || baseHeaders.Authorization !== undefined
    const explicit = options.outboundToken ?? options.token
    const headerAuth = baseHeaders.authorization ?? baseHeaders.Authorization
    const headerBearer = typeof headerAuth === 'string' && /^Bearer\s+/iu.test(headerAuth)
      ? headerAuth.replace(/^Bearer\s+/iu, '')
      : undefined
    const bearer = explicit ?? headerBearer
    this.bearer = bearer !== undefined && bearer.length > 0 ? bearer : undefined
    this.headers = bearer !== undefined && bearer.length > 0 && !hasAuthorization
      ? { ...baseHeaders, authorization: `Bearer ${bearer}` }
      : baseHeaders
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.webSocketFactory = options.webSocket ?? defaultWebSocket
    this.backoff = options.backoff ?? DEFAULT_BACKOFF
    this.maxReconnects = options.maxReconnects
    this.pageSize = options.pageSize ?? 50
  }

  /** Negotiate against the target; a protocol mismatch surfaces `peer/version-skew`. */
  async handshake(): Promise<PeerHandshakeValue> {
    const request: PeerHandshakeRequest = {
      protocolVersion: WIRE_PROTOCOL_VERSION,
      minProtocolVersion: MIN_WIRE_PROTOCOL_VERSION,
      maxProtocolVersion: WIRE_PROTOCOL_VERSION,
      harnessVersion: this.options.harnessVersion ?? HARNESS_VERSION,
      schemaDigest: this.options.schemaDigest ?? PEER_SCHEMA_DIGEST,
      device: this.options.device,
    }
    const value = await this.rpc<PeerHandshakeValue>('handshake', request)
    const peerMin = typeof value.minProtocolVersion === 'number' ? value.minProtocolVersion : value.protocolVersion
    const peerMax = typeof value.maxProtocolVersion === 'number' ? value.maxProtocolVersion : value.protocolVersion
    if (peerMax < MIN_WIRE_PROTOCOL_VERSION || peerMin > WIRE_PROTOCOL_VERSION) {
      const updateDevice = peerMax < MIN_WIRE_PROTOCOL_VERSION
        ? this.deviceLabel(this.endpoint)
        : this.options.device
      throw new RemoteError('peer/version-skew', `Update ${updateDevice}`, {
        expected: WIRE_PROTOCOL_VERSION,
        received: value.protocolVersion,
        min: MIN_WIRE_PROTOCOL_VERSION,
        max: WIRE_PROTOCOL_VERSION,
        peerMin,
        peerMax,
        device: updateDevice,
      })
    }
    this.handshakeCapabilities = value.capabilities
    return value
  }

  /**
   * Capabilities the peer advertised. Uses the caller-supplied set when given
   * (a bridge that already handshook), otherwise performs and caches one
   * handshake so a LAN follow can negotiate sealed frames without the caller
   * threading the capability list through.
   */
  private async peerCapabilities(): Promise<readonly string[]> {
    if (this.options.peerCapabilities !== undefined) return this.options.peerCapabilities
    if (this.handshakeCapabilities !== undefined) return this.handshakeCapabilities
    this.capabilityLoad ??= this.handshake()
      .then(value => value.capabilities)
      .catch((error: unknown) => {
        this.capabilityLoad = undefined
        throw error
      })
    return this.capabilityLoad
  }

  /** Read the latch for one target. */
  state(target: PeerTarget): Promise<PeerStateValue> {
    return this.rpc('state', { target } satisfies PeerStateRequest)
  }

  /**
   * List retained ask records for one alias.
   * @param request - authenticated alias and optional Session id.
   * @returns retained ask records.
   */
  asks(request: PeerAsksRequest): Promise<PeerAsksValue> {
    return this.rpc('asks', request)
  }

  /**
   * Poll one session until it looks quiescent or the budget ends.
   * @param request - authenticated alias and polling budget.
   * @returns an observation, not termination proof.
   */
  waitQuiescent(request: PeerWaitQuiescentRequest): Promise<PeerWaitQuiescentValue> {
    return this.rpc('waitQuiescent', request)
  }

  /** List the pairings the host exposes, optionally narrowed to one resolved target. */
  list(request: PeerListRequest = {}): Promise<PeerListValue> {
    return this.rpc('list', request)
  }

  /**
   * List the Sessions one alias may discover on the target host.
   * @param request - alias plus optional query, cursor, and page limit.
   * @returns one policy-scoped page of Session rows.
   */
  sessions(request: PeerSessionsRequest): Promise<PeerSessionsValue> {
    return this.rpc('sessions', request)
  }

  /**
   * Read the policy-filtered chains and models one alias may select.
   * @param request - alias, participant, optional filter, cursor, and page limit.
   * @returns selectable chains/models with the policy echoed for the controller.
   */
  models(request: PeerModelsRequest): Promise<PeerModelsValue> {
    return this.rpc('models', request)
  }

  /** Create or adopt a Session under a pairing alias. */
  create(request: PeerCreateRequest): Promise<PeerCreateValue> {
    return this.rpc('create', request)
  }

  /** Admit a queued peer turn. */
  prompt(request: PeerPromptRequest): Promise<PeerPromptValue> {
    return this.rpc('prompt', request)
  }

  /**
   * Look up a persisted create or prompt receipt and its host-derived disposition.
   * @param request - pairing alias, caller request id, and optional kind filter.
   * @returns receipt metadata, restart indicator, and derived disposition.
   */
  receipt(request: PeerReceiptRequest): Promise<PeerReceiptValue> {
    return this.rpc('receipt', request)
  }

  /**
   * Update a bound worker job's fence, expiration timestamp, or revocation state.
   * @param request - pairing alias, request id, job id, and requested updates.
   * @returns updated binding record and payload-bound receipt metadata.
   */
  jobUpdate(request: PeerJobUpdateRequest): Promise<PeerJobUpdateValue> {
    return this.rpc('jobUpdate', request)
  }

  /**
   * Probe authenticated host and pairing readiness before dispatching work.
   * @param request - pairing alias to check.
   * @returns readiness status, missing capability list, capabilities, optional profile, and runtime identity.
   */
  ready(request: PeerReadyRequest): Promise<PeerReadyValue> {
    return this.rpc('ready', request)
  }

  /**
   * List regular files inside the bound worker session's export root.
   * @param request - pairing alias owning the worker session.
   * @returns bounded relative regular file list and truncation indicator.
   */
  exportList(request: PeerExportListRequest): Promise<PeerExportListValue> {
    return this.rpc('exportList', request)
  }

  /**
   * Fetch one bounded regular file from the bound worker session's export root.
   * @param request - pairing alias, relative path, and optional byte cap.
   * @returns relative path, byte length, SHA-256 over returned bytes, and base64 payload.
   */
  exportFetch(request: PeerExportFetchRequest): Promise<PeerExportFetchValue> {
    return this.rpc('exportFetch', request)
  }

  /**
   * Request a stop and optionally discard the pairing's pending prompts.
   * @param request - target, participant, and optional queue removal intent.
   * @returns stop acknowledgement and the number of queued prompts actually removed.
   */
  cancel(request: PeerCancelRequest): Promise<PeerCancelValue> {
    return this.rpc('cancel', request)
  }

  /** Settle a pending ask. */
  answer(request: PeerAnswerRequest): Promise<PeerAnswerValue> {
    return this.rpc('answer', request)
  }

  /**
   * Switch one idle Session's routing for its next turn.
   * @param request - alias, participant, request id, target route or chain, and optional effort.
   * @returns the applied selection, any previous one, and whether this was a replay.
   */
  selectModel(request: PeerSelectModelRequest): Promise<PeerSelectModelValue> {
    return this.rpc('selectModel', request)
  }

  /** Read the deployment settings this pair may control. */
  settingsGet(request: PeerSettingsGetRequest): Promise<PeerSettingsView> {
    return this.rpc('settingsGet', request)
  }

  /** Apply closed-set settings changes through the ordinary settings seam. */
  settingsSet(request: PeerSettingsSetRequest): Promise<PeerSettingsSetValue> {
    return this.rpc('settingsSet', request)
  }

  /** Read one backwards history window for repair. */
  page(request: PeerPageRequest): Promise<PeerPageValue> {
    return this.rpc('page', request)
  }

  /**
   * Read a bounded transcript tail plus the normalized session status.
   * @param request - resolved target and bounded window options.
   * @returns status, last assistant text, pending question, and the tail.
   */
  transcript(request: PeerTranscriptRequest): Promise<PeerTranscriptValue> {
    return this.rpc('transcript', request)
  }

  /**
   * Archive one resolved Session in the target's Workspace registry.
   * @param request - resolved target, participant, and stop option.
   * @returns the archived target and whether activity was stopped.
   */
  archive(request: PeerArchiveRequest): Promise<PeerArchiveValue> {
    return this.rpc('archive', request)
  }

  /**
   * Open one follow generation without reconnect handling.
   * @param request - target and window/stream options.
   * @param signal - caller cancellation closing the socket.
   * @returns frames exactly as the host sends them.
   */
  async *followOnce(request: PeerFollowRequest, signal: AbortSignal): AsyncGenerator<PeerFollowFrame> {
    if (signal.aborted) return
    // Follow frames carry session text over the mux WebSocket. A plain-HTTP
    // LAN pair seals no transport, so each frame is sealed with the pair key
    // (AAD binds pair+stream+seq). If the peer cannot do that, refuse with a
    // clear upgrade message instead of putting model output on the wire.
    const seal = this.options.seal
    const plain = this.endpoint.startsWith('http:')
    const trustedPlain = isTrustedPlainEndpoint(this.endpoint)
    let sealing = false
    let wsHeaders: Readonly<Record<string, string>> = this.headers
    if (plain) {
      if (seal !== undefined) {
        const capabilities = await this.peerCapabilities()
        const hasProof = capabilities.includes('ws-proof')
        const hasSealedFollow = capabilities.includes('sealed-follow')
        if (hasProof) {
          if (!hasSealedFollow) {
            throw new RemoteError('peer/follow-needs-update', `Update ${this.deviceLabel(this.endpoint)}`, {
              endpoint: this.endpoint, device: this.deviceLabel(this.endpoint),
            })
          }
          const proof = await this.wsProof('/api/remote.mux', signal)
          wsHeaders = { 'x-enpoi-pair-id': seal.pairId, 'x-enpoi-pair-proof': proof }
          sealing = true
        } else if (trustedPlain) {
          // 2.80 over Tailscale (WireGuard) or loopback: the bearer header works
          // as it does today; seal frames only when the peer supports it.
          if (this.options.requireSealedFollow === true && !hasSealedFollow) {
            throw new RemoteError('peer/follow-needs-update', `Update ${this.deviceLabel(this.endpoint)}`, {
              endpoint: this.endpoint, device: this.deviceLabel(this.endpoint),
            })
          }
          wsHeaders = this.headers
          sealing = hasSealedFollow
        } else {
          // Plain LAN: never send the bearer, and never fall back on a 404.
          throw new RemoteError('peer/follow-needs-update', `Update ${this.deviceLabel(this.endpoint)}`, {
            endpoint: this.endpoint, device: this.deviceLabel(this.endpoint),
          })
        }
      } else if (this.bearer !== undefined) {
        if (!trustedPlain) {
          throw new RemoteError('peer/follow-needs-update', `Update ${this.deviceLabel(this.endpoint)}`, {
            endpoint: this.endpoint, device: this.deviceLabel(this.endpoint),
          })
        }
        wsHeaders = this.headers
        sealing = false
      } else {
        wsHeaders = {}
        sealing = false
      }
    } else {
      sealing = seal !== undefined && this.options.requireSealedFollow === true
      if (sealing) {
        const capabilities = await this.peerCapabilities()
        if (!capabilities.includes('sealed-follow')) {
          throw new RemoteError('peer/follow-needs-update', `Update ${this.deviceLabel(this.endpoint)}`, {
            endpoint: this.endpoint, device: this.deviceLabel(this.endpoint),
          })
        }
      }
    }
    const socket = this.webSocketFactory(this.muxUrl(), wsHeaders)
    const streamId = `peer-${randomToken()}`
    const queue: WireFrame[] = []
    let wake: (() => void) | undefined
    let closed = false
    let socketOpen = false
    const isClosed = (): boolean => closed
    const didOpenSocket = (): boolean => socketOpen
    let opened = false
    let frameNumber = 0
    let bytes = 0
    let cursor: SessionSeq | undefined
    let gap: PeerFollowGapFrame | undefined
    let idle: ReturnType<typeof setTimeout> | undefined
    // Sealed-follow ordering: the first item is seq 1, then strictly +1. A
    // duplicate, reorder, drop, or replay fails before the tags are even tried;
    // a tampered ciphertext fails the GCM tag. Either is a hard integrity error.
    let sealedSeq = 0
    let integrity: RemoteError | undefined
    const notify = (): void => {
      wake?.()
      wake = undefined
    }
    const close = (): void => {
      if (closed) return
      closed = true
      notify()
      socket.close()
    }
    const lose = (reason: PeerFollowGapFrame['reason']): void => {
      if (closed) return
      gap = { type: 'gap', fromSeq: cursor === undefined ? null : brandNumber<SessionSeq>(cursor + 1), toSeq: null,
        reason, resync: 'refollow-and-page' }
      queue.length = 0
      close()
    }
    const armIdle = (): void => {
      clearTimeout(idle)
      idle = setTimeout(() => { lose('idle-timeout') }, this.options.followIdleMs ?? followDefaults.followIdleMs)
    }
    const open = setTimeout(() => { lose('open-timeout') }, this.options.followOpenMs ?? followDefaults.followOpenMs)
    const lifetime = setTimeout(() => { lose('lifetime-limit') }, this.options.followLifetimeMs ?? followDefaults.followLifetimeMs)
    const onMessage = (event: unknown): void => {
      if (closed) return
      const text = messageText(event)
      if (text === undefined) return
      const size = new TextEncoder().encode(text).byteLength
      if (size + bytes > (this.options.followQueueMaxBytes ?? followDefaults.followQueueMaxBytes)
        || queue.length >= (this.options.followQueueMaxItems ?? followDefaults.followQueueMaxItems)) {
        lose('queue-overflow')
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return
      }
      if (typeof parsed !== 'object' || parsed === null) return
      const frame = parsed as Record<string, unknown>
      if (frame.streamId !== streamId || (frame.type !== 'item' && frame.type !== 'error' && frame.type !== 'end')) return
      let value: unknown = frame.type === 'error' ? frame.error ?? frame.value : frame.value
      if (sealing && frame.type === 'item') {
        const decoded = decodeSealedFollow(value)
        if ('error' in decoded) {
          integrity = decoded.error
          queue.length = 0
          close()
          return
        }
        value = decoded.frame
      }
      queue.push({ type: frame.type, value, bytes: size })
      bytes += size
      notify()
    }
    /** Verify ordering then open one sealed item; return the frame or an integrity error. */
    const decodeSealedFollow = (value: unknown): { frame: PeerFollowFrame } | { error: RemoteError } => {
      if (!isSealedFollowFrame(value)) {
        return { error: new RemoteError('peer/follow-integrity', 'sealed follow frame expected', { streamId, reason: 'missing-seal' }) }
      }
      if (value.seq !== sealedSeq + 1) {
        return { error: new RemoteError('peer/follow-integrity', 'sealed follow frame is out of order or replayed',
          { streamId, seq: value.seq, reason: 'sequence' }) }
      }
      if (seal === undefined) {
        return { error: new RemoteError('peer/follow-integrity', 'sealed follow frame has no pair key',
          { streamId, seq: value.seq, reason: 'no-key' }) }
      }
      try {
        const decoded = openFollowFrame<PeerFollowFrame>(seal.pairId, seal.sealKey, streamId, value)
        sealedSeq = value.seq
        return { frame: decoded }
      } catch {
        return { error: new RemoteError('peer/follow-integrity', 'sealed follow frame failed authentication',
          { streamId, seq: value.seq, reason: 'tag' }) }
      }
    }
    const onClose = (): void => {
      closed = true
      notify()
    }
    const onOpen = (): void => {
      if (closed) return
      socketOpen = true
      try {
        const framed = sealing ? { ...request, sealed: true as const, sealStreamId: streamId } : request
        socket.send(JSON.stringify({ type: 'open', streamId, endpoint: 'peer/follow', payload: { args: { request: framed } } }))
      } catch (error) {
        void error
        close()
      }
    }
    const onError = (): void => { close() }
    socket.addEventListener('message', onMessage)
    socket.addEventListener('close', onClose)
    socket.addEventListener('open', onOpen)
    socket.addEventListener('error', onError)
    signal.addEventListener('abort', close, { once: true })
    try {
      while (!signal.aborted) {
        if (integrity !== undefined) throw integrity
        const lost = gap
        if (lost !== undefined) {
          yield lost
          throw followGapError(lost)
        }
        const frame = queue.shift()
        if (frame === undefined) {
          if (isClosed()) {
            if (!didOpenSocket()) throw this.unreachable(this.endpoint)
            const lost: PeerFollowGapFrame = { type: 'gap', reason: 'upstream-closed', resync: 'refollow-and-page',
              fromSeq: cursor === undefined ? null : brandNumber<SessionSeq>(cursor + 1), toSeq: null }
            yield lost
            throw followGapError(lost)
          }
          await new Promise<void>((resolve) => { wake = resolve })
          continue
        }
        bytes -= frame.bytes
        if (frame.type === 'item') {
          if (typeof frame.value !== 'object' || frame.value === null || !('type' in frame.value)) throw this.unreachable(this.endpoint)
          const value = frame.value as PeerFollowFrame
          if (value.type === 'gap') {
            yield value
            throw followGapError(value)
          }
          if (value.type === 'end') {
            yield value
            return
          }
          if (!opened) {
            opened = true
            clearTimeout(open)
            armIdle()
          }
          cursor = followCursor(value) ?? cursor
          yield value
          if (!isClosed() && !isAborted(signal)) {
            socket.send(JSON.stringify({ type: 'item', streamId, value: { type: 'ack', frame: ++frameNumber } }))
            armIdle()
          }
          continue
        }
        if (frame.type === 'error') {
          throw decodeFailure(frame.value, this.endpoint, this.deviceLabel(this.endpoint))
        }
        const missing: PeerFollowGapFrame = { type: 'gap', fromSeq: cursor === undefined ? null : brandNumber<SessionSeq>(cursor + 1),
          toSeq: null, reason: 'upstream-closed', resync: 'refollow-and-page' }
        yield missing
        throw followGapError(missing)
      }
    } finally {
      clearTimeout(open)
      clearTimeout(idle)
      clearTimeout(lifetime)
      signal.removeEventListener('abort', close)
      socket.removeEventListener('message', onMessage)
      socket.removeEventListener('close', onClose)
      socket.removeEventListener('open', onOpen)
      socket.removeEventListener('error', onError)
      socket.close()
      if (queue.length > 0) queue.length = 0
    }
  }

  /**
   * Stream frames with automatic reconnect and durable-hole repair.
   * @param request - target and stream options.
   * @param signal - caller cancellation; the only way to stop a healthy stream.
   * @returns follow frames across reconnects; replayed repair records precede the new snapshot.
   */
  async *follow(request: PeerFollowRequest, signal: AbortSignal): AsyncGenerator<PeerFollowFrame> {
    let lastCursor: number | undefined
    let attempt = 0
    let candidateIndex = Math.max(0, this.candidates.indexOf(this.endpoint))
    while (!signal.aborted) {
      let progressed = false
      let reportedGap = false
      try {
        for await (const frame of this.followOnce(request, signal)) {
          if (frame.type === 'snapshot') {
            const oldest = frame.records[0]?.seq ?? frame.cursor + 1
            if (lastCursor !== undefined && oldest > lastCursor + 1) {
              yield* this.repairForward(request.target, lastCursor, oldest, signal)
            }
            lastCursor = Math.max(lastCursor ?? -1, frame.cursor)
          } else if (frame.type === 'event') {
            lastCursor = Math.max(lastCursor ?? -1, frame.record.seq)
          } else if (frame.type === 'state') {
            lastCursor = Math.max(lastCursor ?? -1, frame.cursor)
          } else if (frame.type === 'gap') {
            reportedGap = true
          }
          progressed ||= frame.type === 'snapshot' || frame.type === 'event' || frame.type === 'state'
          yield frame
        }
      } catch (error) {
        if (isAborted(signal)) return
        const failure = remoteErrorOf(error)
        if (failure?.code === 'peer/version-skew') throw error
        // A peer that cannot seal LAN follow, or a frame that failed its seal,
        // will not heal by reconnecting: surface it instead of looping.
        if (failure !== undefined && (failure.code === 'peer/follow-needs-update'
          || failure.code === 'peer/follow-integrity' || failure.code === 'peer/follow-unsealed-lan'
          || failure.code === 'peer/remote-off')) throw error
        if (!reportedGap && error instanceof RemoteError && error.code === 'peer/gap') {
          const gap = (error.details as { readonly gap?: PeerFollowGapFrame }).gap
          if (gap !== undefined) yield gap
        }
        // A dead transport rotates to the next ranked address before the
        // backoff, so a follow stream survives the same failover as unary
        // calls instead of re-dialling a dead first endpoint forever. A live
        // generation that closes (upstream-closed) or times out is also a
        // transport loss even though it already yielded frames.
        const gapReason = failure?.code === 'peer/gap'
          ? (failure.details as { readonly gap?: PeerFollowGapFrame }).gap?.reason
          : undefined
        const transportGap = gapReason === 'upstream-closed' || gapReason === 'idle-timeout' || gapReason === 'open-timeout'
        if ((failure?.code === 'peer/target-unreachable' || failure?.code === 'peer/target-error' || transportGap)
          && this.candidates.length > 1) {
          candidateIndex = (candidateIndex + 1) % this.candidates.length
          const next = this.candidates[candidateIndex]
          if (next !== undefined) this.endpoint = next
        }
      }
      if (isAborted(signal)) return
      attempt = progressed ? 1 : attempt + 1
      if (this.maxReconnects !== undefined && attempt > this.maxReconnects) {
        throw this.unreachable(this.endpoint)
      }
      await delay(backoffDelay(this.backoff, attempt), signal)
    }
  }

  /**
   * Fill a durable hole between two cursors by paging backwards from the newer cut.
   * @param target - resolved peer target.
   * @param fromExclusive - last durable seq the caller already folded.
   * @param toExclusive - first durable seq the caller is about to receive.
   * @param signal - caller cancellation.
   * @returns the missing records in ascending seq order.
   */
  async *repairForward(
    target: PeerTarget,
    fromExclusive: number,
    toExclusive: number,
    signal: AbortSignal,
  ): AsyncGenerator<PeerFollowFrame> {
    const collected: PeerFollowFrame[] = []
    let bytes = 0
    let throughSeq = brandNumber<SessionSeq>(toExclusive - 1)
    let complete = throughSeq <= fromExclusive
    const incomplete = (): RemoteError<'peer/gap'> => followGapError({
      type: 'gap', reason: 'sequence-discontinuity', resync: 'refollow-and-page',
      fromSeq: brandNumber<SessionSeq>(fromExclusive + 1), toSeq: brandNumber<SessionSeq>(toExclusive - 1),
    })
    for (let page = 0; page < REPAIR_PAGE_LIMIT; page += 1) {
      if (signal.aborted || complete) break
      const value = await this.page({ target, throughSeq, maxMessages: this.pageSize })
      for (const record of value.records) {
        if (record.seq > fromExclusive && record.seq < toExclusive) {
          const frame: PeerFollowFrame = { type: 'event', record, cursor: record.seq }
          bytes += new TextEncoder().encode(JSON.stringify(frame)).byteLength
          if (collected.length >= (this.options.followQueueMaxItems ?? followDefaults.followQueueMaxItems)
            || bytes > (this.options.followQueueMaxBytes ?? followDefaults.followQueueMaxBytes)) throw incomplete()
          collected.push(frame)
        }
      }
      const oldest = value.records[0]?.seq
      if (!value.hasMore || (oldest !== undefined && oldest <= fromExclusive + 1)) {
        complete = true
        break
      }
      if (oldest === undefined || oldest > throughSeq) throw incomplete()
      throughSeq = brandNumber<SessionSeq>(oldest - 1)
    }
    if (signal.aborted) return
    if (!complete) throw incomplete()
    collected.sort((left, right) => {
      const a = left.type === 'event' ? left.record.seq : 0
      const b = right.type === 'event' ? right.record.seq : 0
      return a - b
    })
    for (const frame of collected) yield frame
  }

  /**
   * Call one unary peer method by name.
   * @param method - method name below `peer.`.
   * @param args - method argument object.
   * @returns the host's value.
   */
  async invoke<T>(method: string, args: unknown): Promise<T> {
    return await this.rpc<T>(method, args)
  }

  /**
   * Call one unary method on another Typert namespace over the same carrier
   * (e.g. `peer.admin` device administration). The bearer, seal, and endpoint
   * failover are identical to the `peer.*` calls so a pairing authenticates one
   * way for every device-management namespace.
   * @param namespace - wire namespace, e.g. `peer.admin`.
   * @param method - method export name.
   * @param args - request object (wrapped under `{ request }` on the wire).
   * @returns the host's value.
   */
  async invokeNamespace<T>(namespace: string, method: string, args: unknown, signal?: AbortSignal): Promise<T> {
    return await this.rpc<T>(method, args, namespace, signal)
  }

  private async rpc<T>(method: string, args: unknown, namespace = 'peer', signal?: AbortSignal): Promise<T> {
    let last: unknown
    for (const candidate of this.candidates) {
      if (signal !== undefined && isAborted(signal)) break
      try {
        const value = await this.rpcAt<T>(candidate, method, args, namespace, signal)
        // Remember the route that answered so a follow stream and later calls
        // keep using a reachable transport instead of the dead first address.
        this.endpoint = candidate
        this.options.onTransport?.(candidate)
        return value
      } catch (error) {
        last = error
        if ((signal !== undefined && isAborted(signal)) || !isTransportFailure(error)) throw error
        if (isEffectfulCall(namespace, method) && !transportFailureNeverSent(error)) {
          throw new RemoteError(
            'peer/result-unknown',
            `${this.deviceLabel(candidate)} may have received ${method}; the result is unknown and the call was not retried`,
            { endpoint: candidate, device: this.deviceLabel(candidate), method },
            { cause: error },
          )
        }
      }
    }
    throw last instanceof Error ? last : this.unreachable(this.endpoint)
  }

  /** The endpoint that last answered; the initial candidate before any call. */
  get activeEndpoint(): string {
    return this.endpoint
  }

  private async rpcAt<T>(target: string, method: string, args: unknown, namespace = 'peer', signal?: AbortSignal): Promise<T> {
    const endpoint = `${target}/api/${namespace}/${method}`
    const envelope = {
      type: 'client-request',
      rpcId: `peer-${randomToken()}`,
      method: `${namespace}/${method}`,
      // SRC-derived descriptors name the business parameter `request`, so the
      // wire args object wraps the payload under that name. A parameterless
      // method (`syncManifest`) takes no wrapper at all.
      payload: { args: args === undefined ? {} : { request: args } },
    }
    const seal = this.options.seal
    if (seal === undefined) {
      const authorization = this.headers.authorization ?? this.headers.Authorization
      if (authorization !== undefined && target.startsWith('http:') && !isTrustedPlainEndpoint(target)) {
        const device = this.deviceLabel(target)
        throw new RemoteError(
          'peer/unsealed-lan',
          `${device} needs the pair seal for plain-HTTP calls; update the peer or use HTTPS`,
          { endpoint: target, device },
        )
      }
    }
    let response: Response
    try {
      if (seal !== undefined) {
        const path = new URL(endpoint).pathname
        const localEndpoints = this.options.localEndpoints === undefined ? undefined : await this.options.localEndpoints()
        const localPort = await this.resolveLocalPort()
        const sealed = buildSealedRequest({
          pairId: seal.pairId,
          sealKey: seal.sealKey,
          ...(this.bearer === undefined ? {} : { authorization: `Bearer ${this.bearer}` }),
          envelope,
          method: 'POST',
          path,
          ...(localEndpoints === undefined ? {} : { endpoints: localEndpoints }),
          ...(localPort === undefined ? {} : { port: localPort }),
        })
        const headers = { ...this.headers }
        // The bearer travels inside the seal; a clear duplicate would either
        // leak it on the LAN or make the receiver reject the exchange.
        delete headers.authorization
        delete headers.Authorization
        response = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: { ...headers, ...sealed.headers },
          body: sealed.body,
          ...(signal === undefined ? {} : { signal }),
        })
      } else {
        response = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...this.headers },
          body: JSON.stringify(envelope),
          ...(signal === undefined ? {} : { signal }),
        })
      }
    } catch (error) {
      throw this.unreachable(target, error)
    }
    if (!response.ok) {
      // A live listener that answers with a refusal is not an unreachable
      // target. The Remote-switch refusal is always written as a plain JSON
      // body (the seal is never opened for a gated request), so read it here
      // even on a sealed transport and surface its structured code/message
      // instead of collapsing every status into `peer/target-unreachable`.
      let refusal: Record<string, unknown> | undefined
      try {
        const parsed = await response.json() as unknown
        refusal = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
      } catch {
        refusal = undefined
      }
      const device = typeof refusal?.device === 'string' ? refusal.device : this.deviceLabel(target)
      if (refusal?.code === 'peer/remote-off') {
        throw new RemoteError('peer/remote-off', `Remote connection is off on ${device}`, { device })
      }
      if (response.status >= 500) {
        throw new RemoteError('peer/target-error', `${device} answered with an error`, {
          endpoint: target, device, status: response.status,
        })
      }
      if (response.status === 401 || refusal?.code === 'peer/wrong-key') {
        throw new RemoteError('peer/wrong-key', `${device} does not accept this device's key. Pair again.`, {
          endpoint: target, device,
        })
      }
      if (response.status >= 400 && response.status < 500) {
        const code = typeof refusal?.code === 'string' ? refusal.code : 'gateway/bad-request'
        const message = typeof refusal?.error === 'string'
          ? refusal.error
          : `peer ${method} failed over HTTP ${String(response.status)}`
        throw new RemoteError(code as RemoteErrorCode, message, { status: response.status, endpoint: target })
      }
      throw new RemoteError('peer/target-unreachable', `${device} is offline or not reachable`, {
        endpoint: target, device,
      })
    }
    let rawBody: unknown
    try {
      rawBody = await response.json()
    } catch (error) {
      throw this.unreachable(target, error)
    }
    const path = new URL(endpoint).pathname
    const body = (seal !== undefined
      ? openSealedResponse(seal.pairId, seal.sealKey, 'POST', path, rawBody)
      : rawBody) as {
      readonly result?: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }
      readonly endpoints?: unknown
    }
    if (this.options.onPeerEndpoints !== undefined && Array.isArray(body.endpoints)) {
      const learned = body.endpoints
        .filter((entry): entry is { readonly url: string; readonly kind?: string } =>
          entry !== null && typeof entry === 'object' && typeof (entry as { url?: unknown }).url === 'string')
        .map(entry => ({ url: entry.url, kind: typeof entry.kind === 'string' ? entry.kind : 'lan' }))
      if (learned.length > 0) {
        try { await this.options.onPeerEndpoints(learned) } catch { /* learning must not fail a call */ }
      }
    }
    const result = body.result
    if (result === undefined) {
      throw new RemoteError('gateway/internal', `peer ${method} returned no result envelope`, {})
    }
    if (result.ok) return result.value
    throw decodeFailure(result.error, target, this.deviceLabel(target))
  }

  /** Resolve the plain listener port, whether given as a number or a provider. */
  private async resolveLocalPort(): Promise<number | undefined> {
    const port = this.options.localPort
    if (typeof port === 'function') return await port()
    return port
  }

  /** Obtain one sealed, single-use, time-limited WebSocket upgrade proof. */
  private async wsProof(path: string, signal: AbortSignal): Promise<string> {
    const seal = this.options.seal
    if (seal === undefined) {
      throw new RemoteError('peer/follow-unsealed-lan', 'plain-HTTP follow needs the pair seal; update the peer or use HTTPS', { endpoint: this.endpoint })
    }
    const device = this.deviceLabel(this.endpoint)
    const localEndpoints = this.options.localEndpoints === undefined ? undefined : await this.options.localEndpoints()
    const localPort = await this.resolveLocalPort()
    const payload = {
      path,
      ...(localEndpoints === undefined ? {} : { endpoints: localEndpoints }),
      ...(localPort === undefined ? {} : { port: localPort }),
    }
    const envelope = sealEnvelope(
      seal.sealKey,
      JSON.stringify(payload),
      requestAad('POST', '/api/connections/pair/ws-proof', seal.pairId),
    )
    let response: Response
    try {
      response = await this.fetchImpl(`${this.endpoint.replace(/\/+$/u, '')}/api/connections/pair/ws-proof`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-enpoi-pair-id': seal.pairId,
          'x-enpoi-pair-sealed': '1',
        },
        body: JSON.stringify(envelope),
        signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
      })
    } catch (error) {
      throw this.unreachable(this.endpoint, error)
    }
    if (!response.ok) {
      const refusal = await response.json().catch(() => undefined) as { code?: unknown; device?: unknown } | undefined
      if (response.status === 401) {
        throw new RemoteError('peer/wrong-key', `${device} does not accept this device's key. Pair again.`, {
          endpoint: this.endpoint, device,
        })
      }
      if (response.status === 403) {
        if (refusal?.code === 'peer/remote-off') {
          const named = typeof refusal.device === 'string' ? refusal.device : device
          throw new RemoteError('peer/remote-off', `Remote connection is off on ${named}`, { device: named })
        }
        throw new RemoteError('peer/forbidden', `Action not permitted: ${path}`, { denied: path })
      }
      if (response.status === 404) {
        throw new RemoteError('peer/follow-needs-update', `Update ${device}`, { endpoint: this.endpoint, device })
      }
      if (response.status >= 500) {
        throw new RemoteError('peer/target-error', `${device} answered with an error`, {
          endpoint: this.endpoint, device, status: response.status,
        })
      }
      throw new RemoteError('gateway/bad-request', `peer ws-proof failed over HTTP ${String(response.status)}`, {})
    }
    const parsed = await response.json().catch(() => undefined) as { ok?: unknown; proof?: unknown } | undefined
    if (parsed?.ok !== true || typeof parsed.proof !== 'string') {
      throw new RemoteError('peer/follow-needs-update', `Update ${device}`, { endpoint: this.endpoint, device })
    }
    return parsed.proof
  }

  /** Human label for the peer used in rule 7 messages. */
  private deviceLabel(target: string): string {
    return this.options.peerName ?? target
  }

  /** Raise the caller-side unreachable failure with its transport cause. */
  private unreachable(target: string, cause?: unknown): RemoteError<'peer/target-unreachable'> {
    const device = this.deviceLabel(target)
    return new RemoteError('peer/target-unreachable', `${device} is offline or not reachable`, { endpoint: target, device }, { cause })
  }

  private muxUrl(): string {
    const url = new URL(this.endpoint)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.pathname = '/api/remote.mux'
    url.search = ''
    return url.toString()
  }
}

/** Whether a plain-HTTP endpoint is already encrypted (Tailscale) or local (loopback). */
function isTrustedPlainEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint)
    if (url.protocol !== 'http:') return false
    const host = url.hostname.toLowerCase()
    return isLoopbackHostname(host) || isTailnetHostname(host)
  } catch {
    return false
  }
}

/** Whether a failure means the address did not answer and another should be tried. */
function isTransportFailure(error: unknown): boolean {
  return error instanceof RemoteError && error.code === 'peer/target-unreachable'
}

/** Restore one structured peer failure from the wire envelope. */
function decodeFailure(value: unknown, endpoint: string, device: string): RemoteError {
  if (typeof value !== 'object' || value === null) {
    return new RemoteError('peer/target-unreachable', `${device} is offline or not reachable`, { endpoint, device })
  }
  const record = value as Record<string, unknown>
  const rawCode = typeof record.code === 'string' ? record.code : 'gateway/internal'
  const rawMessage = typeof record.message === 'string' ? record.message : 'peer call failed'
  const details = typeof record.details === 'object' && record.details !== null
    ? record.details as Readonly<Record<string, unknown>>
    : {}
  const code = rawCode === 'remote-access/denied' ? 'peer/forbidden' : rawCode
  const message = rule7Message(code, rawMessage, details, device)
  return new RemoteError(code as RemoteErrorCode, message, details)
}

/** Rule 7 user-facing text for the closed peer failure vocabulary. */
function rule7Message(code: string, raw: string, details: Readonly<Record<string, unknown>>, device: string): string {
  switch (code) {
    case 'peer/target-unreachable': return `${device} is offline or not reachable`
    case 'peer/target-error': return `${device} answered with an error`
    case 'peer/wrong-key': return `${device} does not accept this device's key. Pair again.`
    case 'peer/not-paired': return `${device} no longer has this pairing`
    case 'peer/version-skew': return raw.startsWith('Update ') ? raw : `Update ${device}`
    case 'peer/remote-off': return `Remote connection is off on ${device}`
    case 'peer/forbidden': {
      const permission = typeof details.denied === 'string' ? details.denied
        : typeof details.action === 'string' ? details.action
          : typeof details.reason === 'string' ? details.reason : undefined
      if (raw !== '' && raw !== 'peer call failed' && raw !== 'forbidden' && !raw.startsWith('remote access:')) return raw
      return permission === undefined ? 'Action not permitted' : `Action not permitted: ${permission}`
    }
    default: return raw
  }
}

function defaultWebSocket(url: string, headers?: Readonly<Record<string, string>>): PeerWebSocket {
  const ctor = Reflect.get(globalThis, 'WebSocket') as
    | (new (url: string, options?: { headers?: Readonly<Record<string, string>> }) => PeerWebSocket)
    | undefined
  if (ctor === undefined) throw new Error('peer client: no global WebSocket; inject one through PeerClientOptions.webSocket')
  // Node's built-in WebSocket accepts per-connection headers as its second
  // argument; a browser WebSocket ignores an options object it cannot honor.
  // The sealed LAN follow carries its single-use ws-proof in these headers, so
  // dropping them makes every real-process follow fail the upgrade.
  return headers === undefined || Object.keys(headers).length === 0 ? new ctor(url) : new ctor(url, { headers })
}

function messageText(event: unknown): string | undefined {
  if (typeof event === 'string') return event
  if (typeof event !== 'object' || event === null) return undefined
  const data = Reflect.get(event, 'data') as unknown
  if (typeof data === 'string') return data
  if (data instanceof Uint8Array) return new TextDecoder().decode(data)
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data))
  return undefined
}

function randomToken(): string {
  return globalThis.crypto.randomUUID()
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

function backoffDelay(backoff: PeerBackoff, attempt: number): number {
  const scaled = backoff.initialMs * backoff.factor ** Math.max(0, attempt - 1)
  return Math.min(backoff.maxMs, Math.round(scaled))
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
