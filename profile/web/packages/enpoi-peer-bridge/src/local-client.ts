/**
 * In-process local target for the peer bridge (`device: "self"` / `"local"`).
 *
 * The same peer tools that address a paired device also address this host's
 * own harness: `LocalPeerClient` implements the client surface the tools call
 * by invoking the mounted `PeerService` methods directly inside
 * `withLocalPeer(...)` — the same handlers a remote peer hits, with the
 * synthetic local `self` pairing and no network hop or pairing file. The
 * host's own permission policy (approvals, questions, tool guards) still runs
 * exactly as it does for a remote caller.
 *
 * @module dsh-enpoi-peer-bridge/local-client
 */
import { PEER_SCHEMA_DIGEST, WIRE_PROTOCOL_VERSION, withLocalPeer } from '@deepseek-ai/dsh-api-peer'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { PeerBridgeError } from './peer-client.ts'
import type { PeerFollowFrame, PeerInputReceiptKind, PeerPendingAsk, PeerQuestionAnswer, PeerStopIntent } from './peer-client.ts'

/** Structural view of the mounted peer host service (methods called in-process). */
export interface LocalPeerService {
  readonly pairings?: { readonly device?: () => string }
  [method: string]: unknown
}

/** Lazy accessor for the local peer host service and this device's identity. */
export interface LocalTarget {
  readonly endpoint: string
  /** Resolves the mounted `PeerService`, or undefined when this host mounts none. */
  readonly service: () => LocalPeerService | undefined
  /** Local device name the host reports (falls back to the caller's own). */
  readonly device: () => string
  /** Resolves another Host Remote namespace (e.g. `sideChat`) in-process. */
  readonly namespace?: (namespace: string) => Record<string, unknown> | undefined
}

/** Resolve the local target's service or fail with a structured error. */
function serviceOf(target: LocalTarget): LocalPeerService {
  const service = target.service()
  if (service === undefined) {
    throw new PeerBridgeError('peer/unavailable', 'this host mounts no local peer service', target.endpoint, { reason: 'local-unavailable' })
  }
  return service
}

/** Map a thrown host error to the caller-side bridge error vocabulary. */
function localError(error: unknown, endpoint: string): PeerBridgeError {
  if (error instanceof PeerBridgeError) return error
  const record = typeof error === 'object' && error !== null ? error as Record<string, unknown> : {}
  const code = typeof record.code === 'string' ? record.code : 'gateway/internal'
  const message = typeof record.message === 'string' ? record.message : String(error)
  const rawDetails = record.details
  const details = typeof rawDetails === 'object' && rawDetails !== null
    ? rawDetails as Readonly<Record<string, unknown>>
    : {}
  return new PeerBridgeError(code, message, endpoint, details)
}

/**
 * Caller client that routes every method through the mounted `PeerService`
 * in-process under the local `self` identity.
 */
export class LocalPeerClient {
  /** Endpoint identity shown in structured failures. */
  readonly endpoint: string

  /**
   * @param target - lazy accessor for the mounted peer service.
   * @param device - caller device identity sent on the handshake.
   */
  constructor(private readonly target: LocalTarget, private readonly device: string) {
    this.endpoint = target.endpoint
  }

  private async invoke<T>(method: string, args: readonly unknown[], signal?: AbortSignal): Promise<T> {
    // Host handlers are `(request, signal)` and several (prompt, waitQuiescent,
    // result, page) dereference the signal unconditionally — the HTTP carrier
    // always supplies one. In-process calls must do the same.
    if (args.length === 1) args = [args[0], signal ?? new AbortController().signal]
    const service = serviceOf(this.target)
    const fn = service[method]
    if (typeof fn !== 'function') {
      throw new PeerBridgeError('peer/unavailable', `local peer service has no ${method}`, this.endpoint, { reason: 'local-unsupported' })
    }
    try {
      return await withLocalPeer(() => Promise.resolve((fn as (...input: unknown[]) => unknown).apply(service, [...args]))) as T
    } catch (error) {
      throw localError(error, this.endpoint)
    }
  }

  /** Negotiate against the local host through the same handshake handler. */
  handshake(): Promise<unknown> {
    return this.invoke('handshake', [{
      protocolVersion: WIRE_PROTOCOL_VERSION,
      harnessVersion: 'local',
      schemaDigest: PEER_SCHEMA_DIGEST,
      device: this.device,
    }])
  }

  state(target: unknown): Promise<unknown> {
    return this.invoke('state', [{ target }])
  }

  list(request: unknown = {}, signal?: AbortSignal): Promise<unknown> {
    return this.invoke('list', [request], signal)
  }

  sessions(request: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.invoke('sessions', [request], signal)
  }

  attach(request: unknown): Promise<unknown> {
    return this.invoke('attach', [request])
  }

  share(request: unknown): Promise<unknown> {
    return this.invoke('share', [request])
  }

  models(request: unknown): Promise<unknown> {
    return this.invoke('models', [request])
  }

  create(request: unknown): Promise<unknown> {
    return this.invoke('create', [request])
  }

  prompt(request: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.invoke('prompt', [request], signal)
  }

  receipt(request: { readonly alias: string; readonly requestId: string; readonly kind?: PeerInputReceiptKind }, signal?: AbortSignal): Promise<unknown> {
    return this.invoke('receipt', [request], signal)
  }

  cancel(request: unknown, signal?: AbortSignal): Promise<{ readonly accepted: boolean; readonly cancelled: boolean; readonly stopIntent?: PeerStopIntent }> {
    return this.invoke('cancel', [request], signal)
  }

  asks(request: unknown, signal?: AbortSignal): Promise<{ readonly instanceId: string; readonly asks: readonly unknown[] }> {
    return this.invoke('asks', [request], signal)
  }

  waitQuiescent(request: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.invoke('waitQuiescent', [request], signal)
  }

  answer(request: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.invoke('answer', [request], signal)
  }

  selectModel(request: unknown): Promise<unknown> {
    return this.invoke('selectModel', [request])
  }

  settingsGet(request: unknown): Promise<unknown> {
    return this.invoke('settingsGet', [request])
  }

  settingsSet(request: unknown): Promise<unknown> {
    return this.invoke('settingsSet', [request])
  }

  page(request: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.invoke('page', [request], signal)
  }

  transcript(request: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.invoke('transcript', [request], signal)
  }

  archive(request: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.invoke('archive', [request], signal)
  }

  /**
   * Call one method on another Host Remote namespace in-process (for example
   * `sideChat.ask`). A namespace the host does not mount fails with
   * `peer/unavailable` reason `namespace-unavailable`, which callers treat as
   * "not offered here".
   */
  async callNamespace<T>(namespace: string, method: string, request: unknown): Promise<T> {
    const target = this.target.namespace?.(namespace)
    const fn = target?.[method]
    if (typeof fn !== 'function') {
      throw new PeerBridgeError('peer/unavailable', `local host has no ${namespace}.${method}`, this.endpoint, { reason: 'namespace-unavailable' })
    }
    try {
      return await withLocalPeer(() => Promise.resolve((fn as (...args: unknown[]) => unknown).apply(target, [request]))) as T
    } catch (error) {
      throw localError(error, this.endpoint)
    }
  }

  /**
   * Cheap reachability probe: the local host always answers unless it lacks
   * the peer service; mirror the remote probe's boolean contract.
   */
  async probe(target: unknown, options: { readonly timeoutMs: number; readonly signal?: AbortSignal }): Promise<boolean> {
    void options
    try {
      await this.state(target)
      return true
    } catch (error) {
      return !(error instanceof PeerBridgeError && error.code === 'peer/target-unreachable')
    }
  }

  /**
   * Follow one target through the local host's own follow handler.
   * @param request - target and window options.
   * @param signal - caller cancellation.
   * @returns frames exactly as the host handler produces them.
   */
  async *follow(request: { readonly target: unknown; readonly maxMessages?: number }, signal: AbortSignal): AsyncGenerator<PeerFollowFrame> {
    const service = serviceOf(this.target)
    const fn = service.follow
    if (typeof fn !== 'function') {
      throw new PeerBridgeError('peer/unavailable', 'local peer service has no follow', this.endpoint, { reason: 'local-unsupported' })
    }
    let iterator: AsyncIterator<PeerFollowFrame>
    try {
      const stream = withLocalPeer(() => (fn as (input: unknown, cancel: AbortSignal) => AsyncIterable<PeerFollowFrame>).call(service, request, signal))
      iterator = stream[Symbol.asyncIterator]()
    } catch (error) {
      throw localError(error, this.endpoint)
    }
    try {
      for (;;) {
        const next = await withLocalPeer(() => iterator.next())
        if (next.done === true) return
        yield next.value
      }
    } catch (error) {
      if (signal.aborted) return
      throw localError(error, this.endpoint)
    }
  }
}

/** Type used by the bridge where a remote PeerClient is expected. */
export type LocalClientLike = LocalPeerClient & {
  callNamespace?: (namespace: string, method: string, request: unknown) => Promise<unknown>
}

/** Re-exported marker for callers that only need the pending-ask shape. */
export type LocalPendingAsk = PeerPendingAsk
/** Re-exported marker for question answer payloads. */
export type LocalQuestionAnswer = PeerQuestionAnswer
/** Re-exported marker for an agent-shaped callback. */
export type LocalAgent = Agent
