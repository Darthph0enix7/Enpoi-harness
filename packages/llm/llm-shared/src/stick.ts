/**
 * Stick-side shared model provider.
 *
 * The plugin watches the stick access client, registers one provider named
 * after the owner device while access is approved or may come back, keeps its
 * model list in step with the owner device, uploads images once per link, and
 * removes the provider when access ends for good.
 *
 * @module @deepseek-ai/dsh-llm-shared/stick
 */

import { randomUUID } from 'node:crypto'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  LlmAdapter,
  LlmError,
  type AdapterRegistrationHandle,
  type ContentBlock,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type ReasoningEffortId,
  type RequestMessage,
  type StreamChunk,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent'
import type { JsonObject } from '@deepseek-ai/dsh-api-relay/protocol'
import type { LinkStream, SecureLink } from '@deepseek-ai/dsh-api-relay/link'
import type { StickAccessClient } from '@deepseek-ai/dsh-api-stick-access'
import {
  encodeLeaseClientMessage,
  encodeModelImageMessage,
  encodeModelRequestMessage,
  encodeModelSearchMessage,
  MAX_MODEL_IMAGE_BYTES,
  MAX_MODEL_MESSAGE_BYTES,
  MAX_SEARCH_MESSAGE_BYTES,
  MODEL_PROTOCOL_VERSION,
  MODEL_STREAM_KIND,
  ModelProtocolError,
  normalizeLeaseEndReason,
  parseLeaseServerMessage,
  parseModelWireMessage,
  publicChunk,
  publicFailure,
  sharedProviderId,
  WireLineReader,
  type LeaseClientMessage,
  type LeaseEndReason,
  type LeaseServerMessage,
  type SharedModelInfo,
  type SharedModelRequest,
  type SharedSearchResult,
} from './protocol.ts'
import type { SharingStickStateView } from './remote-types.ts'
import { SharedModelStickRemoteService } from './stick-remote-service.ts'

/** The part of the stick access service this package reads; `stick-access/client-changed` announces a replacement. */
export interface StickClientService {
  /** Current stick access client, or undefined without an invite. */
  readonly client: StickAccessClient | undefined
}

/** Minimal shape of the optional stick web seam. */
interface StickWebSearchRequest {
  readonly query: string
  readonly maxResults?: number
  readonly llmProvider?: string
}

interface StickWebSearchProvider {
  readonly id: string
  readonly title?: string
  available(): boolean
  ready?(llmProvider: string | undefined): Promise<boolean>
  search(request: StickWebSearchRequest, signal?: AbortSignal): Promise<SharedSearchResult>
}

interface StickWebRuntime {
  registerSearchProvider(provider: StickWebSearchProvider): () => void
}

/** Provider id registered on the stick for searches served by the owner device. */
export const SHARED_SEARCH_PROVIDER_ID = 'shared-owner'

function searchErrorMessage(code: string, fallback: string): string {
  switch (code) {
    case 'LEASE_ENDED': return 'sharing ended'
    case 'STREAM_CLOSED': return 'the shared search link was lost'
    case 'RATE_LIMIT': return 'search limit reached'
    case 'TIMEOUT': return 'search timed out'
    case 'SEARCH_FAILED': return 'search failed'
    case 'SEARCH_UNAVAILABLE': return 'search is not available'
    case 'INVALID_REQUEST': return 'search request was refused'
    default: return fallback.length > 0 ? fallback : 'search failed'
  }
}

/** Stick-side change event. */
export type SharedModelStickEvent =
  | { readonly type: 'provider-registered'; readonly provider: string; readonly name: string }
  | { readonly type: 'provider-removed'; readonly provider: string }
  | { readonly type: 'models-updated'; readonly provider: string; readonly models: readonly SharedModelInfo[] }
  | { readonly type: 'sharing-changed' }

/** Options for {@link SharedModelStick}. */
export interface SharedModelStickOptions {
  /** Change event sink. */
  readonly emit?: (event: SharedModelStickEvent) => void
  /** Initial list retry delay, in milliseconds; default 250. */
  readonly listRetryInitialMs?: number
  /** Maximum list retry delay, in milliseconds; default 30000. */
  readonly listRetryMaxMs?: number
  /** Fraction of the list retry delay removed at random; default 0.5. */
  readonly listRetryJitter?: number
  /** Monotonic clock for the 60 s link-loss rule; default `performance.now`. */
  readonly monoNow?: () => number
  /** Time a lost link may be resumed; default 60 s. */
  readonly linkLossGraceMs?: number
  /** How often to re-read the lease state while a lease is active; 0 disables. */
  readonly leaseRefreshMs?: number
}

/** Options for {@link SharedModelAdapter}. */
export interface SharedModelAdapterOptions {
  readonly providerId: string
  readonly providerName: string
  readonly getModels: () => readonly SharedModelInfo[]
  readonly openStream: (header: JsonObject, signal?: AbortSignal) => LinkStream
  readonly resolveImage: (ref: ImageAttachmentRef, signal?: AbortSignal) => Promise<ImageAttachmentRef>
  readonly onRequestStart?: () => void
  readonly onRequestEnd?: () => void
  readonly onStreamOpen?: (stream: LinkStream) => void
  readonly onStreamClose?: (stream: LinkStream) => void
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function modelInfo(provider: string, model: SharedModelInfo): LlmModelInfo {
  return {
    provider,
    id: model.id,
    name: model.name,
    inputModalities: model.images === true ? ['text', 'image'] : ['text'],
    tools: model.tools !== false,
  }
}

function resolvedModelInfo(provider: string, model: SharedModelInfo): LlmResolvedModelInfo {
  const efforts = model.reasoningEfforts?.map(effort => ({
    id: brandString<ReasoningEffortId>(effort.id),
    name: effort.name,
  }))
  const defaultEffort = model.defaultReasoningEffort === undefined
    ? undefined
    : brandString<ReasoningEffortId>(model.defaultReasoningEffort)
  return {
    ...modelInfo(provider, model),
    ...model.contextWindow === undefined
      ? {}
      : { context: { contextWindow: model.contextWindow, source: 'configured' as const } },
    ...model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens },
    ...efforts === undefined || efforts.length === 0
      ? {}
      : {
        reasoning: {
          efforts,
          ...defaultEffort === undefined ? {} : { defaultEffort },
        },
      },
  }
}

/**
 * Stick-side LLM adapter that forwards one request to the owner device.
 */
export class SharedModelAdapter extends LlmAdapter {
  private providerName: string

  /**
   * @param options - provider identity, model source, stream opener, and image resolver.
   */
  constructor(private readonly options: SharedModelAdapterOptions) {
    super()
    this.providerName = options.providerName
  }

  /** Update the display name after the owner device name changes. */
  setProviderName(name: string): void {
    this.providerName = name
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.providerName }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(this.options.getModels().map(model => modelInfo(provider, model)))
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const found = this.options.getModels().find(entry => entry.id === model)
    if (found === undefined) return Promise.resolve({ provider, id: model, name: model })
    return Promise.resolve(resolvedModelInfo(provider, found))
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (isAborted(options.signal)) throw new LlmError('request aborted', 'ABORTED')
    this.options.onRequestStart?.()
    let stream: LinkStream | undefined
    try {
      let messages
      try {
        messages = await this.prepareMessages(options)
      } catch (error) {
        if (error instanceof LlmError) throw error
        if (isAborted(options.signal)) throw new LlmError('request aborted', 'ABORTED')
        throw new LlmError(error instanceof Error ? error.message : String(error), 'TRANSPORT')
      }
      const request: SharedModelRequest = {
        model: options.model,
        messages,
        ...options.system === undefined ? {} : { system: options.system },
        ...options.tools === undefined ? {} : { tools: options.tools.map(wireTool) },
        ...options.reasoningEffort === undefined ? {} : { reasoningEffort: String(options.reasoningEffort) },
        ...options.temperature === undefined ? {} : { temperature: options.temperature },
        ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens },
        ...options.stop === undefined ? {} : { stop: options.stop },
      }
      let bytes: Uint8Array
      try {
        bytes = encodeModelRequestMessage(request)
      } catch (error) {
        if (error instanceof ModelProtocolError && error.code === 'too-large') {
          throw new LlmError(error.message, 'CONTEXT_WINDOW_EXCEEDED')
        }
        throw new LlmError(error instanceof Error ? error.message : String(error), 'INVALID_REQUEST')
      }
      const header: JsonObject = {
        v: MODEL_PROTOCOL_VERSION,
        requestId: randomUUID(),
        op: 'request',
      }
      try {
        stream = this.options.openStream(header, options.signal)
      } catch (error) {
        if (isAborted(options.signal)) throw new LlmError('request aborted', 'ABORTED')
        const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? error.code
          : undefined
        if (code === 'no-link') throw new LlmError('the shared model link is closed', 'STREAM_CLOSED')
        throw new LlmError('shared model access is not approved', 'TRANSPORT')
      }
      this.options.onStreamOpen?.(stream)
      try {
        await stream.send(bytes)
        stream.end()
      } catch {
        try { stream.cancel('send-failed') } catch { /* stream may already be closed */ }
        if (isAborted(options.signal)) throw new LlmError('request aborted', 'ABORTED')
        throw new LlmError('the shared model link closed before the request was sent', 'STREAM_CLOSED')
      }
      const reader = new WireLineReader(stream, MAX_MODEL_MESSAGE_BYTES)
      let yielded = false
      try {
        for (;;) {
          let line: string | undefined
          try {
            line = await reader.nextLine()
          } catch {
            if (isAborted(options.signal)) throw new LlmError('request aborted', 'ABORTED')
            if (yielded) {
              yield {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: { message: 'the shared model link closed before the answer finished', code: 'STREAM_CLOSED' },
                },
              }
              return
            }
            throw new LlmError('the shared model link closed before the first chunk', 'STREAM_CLOSED')
          }
          if (line === undefined) {
            if (isAborted(options.signal)) throw new LlmError('request aborted', 'ABORTED')
            if (yielded) {
              yield {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: { message: 'the shared model stream ended before the answer finished', code: 'STREAM_CLOSED' },
                },
              }
              return
            }
            throw new LlmError('the shared model stream ended before the first chunk', 'STREAM_CLOSED')
          }
          let message
          try {
            message = parseModelWireMessage(line)
          } catch (error) {
            throw new LlmError(error instanceof Error ? error.message : String(error), 'INVALID_RESPONSE')
          }
          if (message.type === 'error') {
            throw LlmError.fromFailure(publicFailure(message.failure))
          }
          if (message.type !== 'chunk') {
            throw new LlmError('the owner device sent an unexpected model message', 'INVALID_RESPONSE')
          }
          const chunk = message.chunk
          if (chunk.type === 'finish') {
            yield publicChunk(chunk)
            return
          }
          yielded = true
          yield chunk
        }
      } finally {
        try { stream.cancel('done') } catch { /* stream may already be closed */ }
      }
    } finally {
      if (stream !== undefined) this.options.onStreamClose?.(stream)
      this.options.onRequestEnd?.()
    }
  }

  /** Build the wire messages: images uploaded, and only the fields a provider route needs. */
  private async prepareMessages(options: GenerateOptions): Promise<SharedModelRequest['messages']> {
    return await Promise.all(options.messages.map(async (message) => {
      const content = await Promise.all(message.content.map(block => this.prepareBlock(block, options.signal)))
      return wireMessage(message, content)
    }))
  }

  private async prepareBlock(block: ContentBlock, signal: AbortSignal | undefined): Promise<ContentBlock> {
    switch (block.type) {
      case 'text': return { type: 'text', text: block.text }
      case 'reasoning': return { type: 'reasoning', text: block.text }
      case 'tool-call': return { type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments }
      case 'tool-addition': return { type: 'tool-addition', toolName: block.toolName }
      case 'tool-removal': return { type: 'tool-removal', toolName: block.toolName }
      case 'image': {
        const attachment = await this.options.resolveImage(block.attachment, signal)
        return { type: 'image', attachment, ...block.offloaded === true ? { offloaded: true as const } : {} }
      }
      case 'file':
        throw new LlmError('file blocks must be converted to text before sending', 'INVALID_REQUEST')
    }
  }
}

/**
 * Reduce one message to its wire form. Producers attach their own source
 * fields (request ids, time zones, instruction file paths, display names); a
 * provider never reads them, so they stay on the stick.
 */
function wireMessage(message: RequestMessage, content: readonly ContentBlock[]): RequestMessage {
  switch (message.role) {
    case 'system':
      return { role: 'system', id: message.id, content, source: { kind: 'system-prompt' } }
    case 'assistant':
      return {
        role: 'assistant',
        id: message.id,
        content,
        source: { kind: 'model', provider: message.source.provider, model: message.source.model },
      }
    case 'tool':
      return {
        role: 'tool',
        id: message.id,
        content,
        source: { kind: 'tool', callId: message.toolCallId },
        toolCallId: message.toolCallId,
        ...message.isError === undefined ? {} : { isError: message.isError },
      }
    case 'developer':
      return { role: 'developer', id: message.id, content, source: { kind: 'user' } }
    case 'user':
      return 'id' in message
        ? { role: 'user', id: message.id, content, source: { kind: 'user' } }
        : { role: 'user', content }
  }
}

function wireTool(tool: ToolSchema): ToolSchema {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    ...tool.deferLoading === true ? { deferLoading: true as const } : {},
  }
}

/**
 * Stick-side provider lifecycle: registers one provider while access is
 * approved or may come back, and removes it when access ends for good.
 */
interface StickLease {
  readonly leaseId: string
  resumeKey: string
  readonly runId: string
  models: readonly SharedModelInfo[]
  search: boolean
  link: SecureLink | undefined
  linkLostAt: number | undefined
}

export class SharedModelStick {
  private readonly ctx: Context
  private readonly source: StickClientService
  private readonly emitEvent: (event: SharedModelStickEvent) => void
  private readonly listRetryInitialMs: number
  private readonly listRetryMaxMs: number
  private readonly listRetryJitter: number
  private readonly monoNow: () => number
  private readonly linkLossGraceMs: number
  private readonly leaseRefreshMs: number
  private readonly runId = randomUUID()
  private readonly imageCache = new WeakMap<SecureLink, Map<string, Promise<ImageAttachmentRef>>>()
  private readonly activeStreams = new Set<LinkStream>()
  private readonly capabilityLinks = new WeakMap<SecureLink, boolean>()
  private capabilityProbe: { readonly link: SecureLink; readonly done: Promise<void> } | undefined
  private webFiber: Fiber | undefined
  private client: StickAccessClient | undefined
  private offClientState: (() => void) | undefined
  private offSource: (() => void) | undefined
  private registration: AdapterRegistrationHandle | undefined
  private adapter: SharedModelAdapter | undefined
  private providerId: string | undefined
  private providerName: string | undefined
  private models: readonly SharedModelInfo[] = []
  private listStream: LinkStream | undefined
  private listRetryTimer: NodeJS.Timeout | undefined
  private listRetryAttempt = 0
  private lease: StickLease | undefined
  private leaseLinkLostTimer: NodeJS.Timeout | undefined
  private leaseRefreshTimer: NodeJS.Timeout | undefined
  private activeRequests = 0
  private externalTaskRunning = false
  private leaseBusy = false
  private resuming: { readonly link: SecureLink; readonly done: Promise<void> } | undefined
  private reportedTask: boolean | undefined
  /** Link to an older server that does not know lease streams. */
  private leaseUnsupported: SecureLink | undefined
  private sharing: SharingStickStateView = {
    configured: false,
    locked: false,
    triesLeft: 5,
    active: false,
    models: [],
    hasLink: false,
    busy: false,
  }
  private disposed = false

  /**
   * @param ctx - owning Host context.
   * @param source - stick access service.
   * @param options - event sink, list retry pacing, and lease clock.
   */
  constructor(ctx: Context, source: StickClientService, options: SharedModelStickOptions = {}) {
    this.ctx = ctx
    this.source = source
    this.emitEvent = options.emit ?? (() => { /* events are opt-in */ })
    this.listRetryInitialMs = options.listRetryInitialMs ?? 250
    this.listRetryMaxMs = options.listRetryMaxMs ?? 30_000
    this.listRetryJitter = options.listRetryJitter ?? 0.5
    this.monoNow = options.monoNow ?? (() => performance.now())
    this.linkLossGraceMs = options.linkLossGraceMs ?? 60_000
    this.leaseRefreshMs = options.leaseRefreshMs ?? 5_000
    this.offSource = ctx.on('stick-access/client-changed', () => { this.refreshClient() })
    this.webFiber = ctx.inject(['web'], (scope) => {
      const web = scope.get('web') as StickWebRuntime | undefined
      if (web === undefined) return
      const dispose = this.registerSearchProvider(web)
      scope.effect(() => dispose, 'llm-shared: stick search provider')
    })
    this.refreshClient()
  }

  /** Current provider id, when registered. */
  get provider(): string | undefined {
    return this.providerId
  }

  /** Current permitted models. */
  get currentModels(): readonly SharedModelInfo[] {
    return this.models
  }

  /** Whether a sharing lease is active in this run. */
  get leaseActive(): boolean {
    return this.lease !== undefined
  }

  /** Whether the owner device can run web searches for the active lease. */
  get searchReady(): boolean {
    const lease = this.lease
    if (lease === undefined || !lease.search || lease.linkLostAt !== undefined) return false
    const client = this.client
    return client !== undefined && client.status().state === 'approved' && client.link !== undefined
  }

  /** Safe sharing state for the stick page and the terminal UI. */
  get sharingState(): SharingStickStateView {
    const client = this.client
    const hasLink = client !== undefined && client.status().state === 'approved' && client.link !== undefined
    return {
      ...this.sharing,
      hasLink,
      busy: this.leaseBusy,
      models: [...this.sharing.models],
      ...(this.sharing.lastError === undefined ? {} : { lastError: { ...this.sharing.lastError } }),
    }
  }

  /** Re-read the stick access client and update the provider. */
  refreshClient(): void {
    if (this.disposed) return
    const next = this.source.client
    if (next === this.client) {
      this.onClientState()
      return
    }
    if (this.lease !== undefined) this.endLease('ended')
    this.removeProvider()
    this.offClientState?.()
    this.offClientState = undefined
    this.client = next
    this.listRetryAttempt = 0
    if (next === undefined) return
    this.offClientState = next.onState(() => { this.onClientState() })
    this.onClientState()
  }

  /** Stop watching and remove the provider. */
  dispose(): void {
    if (this.disposed) return
    this.endLease('shutdown')
    this.clearLeaseRefreshTimer()
    this.disposed = true
    this.offSource?.()
    this.offSource = undefined
    this.offClientState?.()
    this.offClientState = undefined
    this.clearListRetry()
    this.closeListStream()
    this.removeProvider()
    const webFiber = this.webFiber
    this.webFiber = undefined
    if (webFiber !== undefined) void webFiber.dispose()
  }

  /**
   * End the sharing lease synchronously. Safe without a link; the launcher
   * calls this from its finish and removal path.
   * @param reason - why the lease ended.
   */
  endLease(reason: string): void {
    const normalized = normalizeLeaseEndReason(reason)
    const lease = this.lease
    this.clearLeaseLinkTimer()
    this.lease = undefined
    const { lastError: _lastError, ...sharingWithoutError } = this.sharing
    this.sharing = {
      ...sharingWithoutError,
      active: false,
      models: [],
      endedReason: normalized,
    }
    for (const stream of [...this.activeStreams]) {
      try { stream.cancel('lease-ended') } catch { /* stream may already be closed */ }
    }
    this.activeStreams.clear()
    this.removeProvider()
    if (lease !== undefined) {
      const client = this.client
      if (client !== undefined && client.status().state === 'approved') {
        void this.sendLeaseEnd(normalized).catch(() => { /* the link may already be closed */ }).then(() => {
          // Named permissions outlive the lease unless this run is ending.
          if (this.disposed || normalized === 'finish' || normalized === 'unplug') return
          this.onClientState()
        })
      }
    }
    this.emitSharingChanged()
  }

  /**
   * Report whether an agent turn is running on the stick. The server uses this
   * for the idle timeout but still enforces its own hard limit.
   * @param running - true while an agent turn is running.
   */
  setTaskRunning(running: boolean): void {
    this.externalTaskRunning = running
    this.reportTaskRunning()
  }

  /**
   * Sign in with the sharing password. The password travels only inside the
   * encrypted link and is never stored or logged.
   * @param password - sharing password.
   * @returns the new safe sharing state.
   */
  async signIn(password: string): Promise<SharingStickStateView> {
    if (this.disposed || this.leaseBusy) return this.sharingState
    const client = this.client
    if (client === undefined || client.status().state !== 'approved' || client.link === undefined) {
      this.setLastError({ code: 'no-link' })
      return this.sharingState
    }
    this.leaseBusy = true
    this.emitSharingChanged()
    try {
      await this.ensureCapabilities(client.link)
      const linkNow = (): SecureLink | undefined => client.link
      if (this.client !== client || client.status().state !== 'approved' || linkNow() === undefined) {
        this.setLastError({ code: 'no-link' })
        return this.sharingState
      }
      const response = await this.leaseRequest({ type: 'lease-signin', password, runId: this.runId })
      if (response.type === 'lease-granted') {
        this.applyLeaseGranted(response, client.link)
      } else if (response.type === 'lease-error') {
        this.applyLeaseError(response)
      } else {
        this.setLastError({ code: 'failed' })
      }
    } catch (error) {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
      this.setLastError({ code: code === 'no-link' || code === 'not-approved' ? 'no-link' : 'failed' })
    } finally {
      this.leaseBusy = false
      this.emitSharingChanged()
    }
    return this.sharingState
  }

  /**
   * Read the sharing state from the server. Keeps legacy named permissions
   * working when the other side does not support leases.
   * @returns the new safe sharing state.
   */
  async refreshSharing(): Promise<SharingStickStateView> {
    const client = this.client
    if (client === undefined || client.status().state !== 'approved' || client.link === undefined) {
      return this.sharingState
    }
    const link = client.link
    const lease = this.lease
    // The server knows this lease on the new link only after the resume.
    if (this.leaseBusy || (lease !== undefined && (lease.link !== link || lease.linkLostAt !== undefined))) return this.sharingState
    try {
      await this.ensureCapabilities(link)
      if (!this.statusStillApplies(lease, link)) return this.sharingState
      const response = await this.leaseRequest({ type: 'lease-status' })
      // An answer from before a sign-in, end, or new link says nothing about now.
      if (!this.statusStillApplies(lease, link)) return this.sharingState
      if (response.type === 'lease-state') {
        const state = response.state
        this.sharing = {
          ...this.sharing,
          configured: state.configured,
          locked: state.locked,
          triesLeft: state.triesLeft,
          active: state.active,
          models: state.models,
          ...(state.endedReason === undefined ? {} : { endedReason: state.endedReason }),
        }
        if (!state.active && this.lease !== undefined) {
          this.endLease(state.endedReason ?? 'ended')
        } else if (state.active && this.lease === undefined) {
          this.sharing = { ...this.sharing, active: false, models: [] }
        } else if (state.active && this.lease !== undefined) {
          const search = state.search === true
          if (this.lease.search !== search) {
            this.lease.search = search
            this.emitSharingChanged()
          }
        }
        this.emitSharingChanged()
      } else if (response.type === 'error') {
        // An older server does not know lease streams; named permissions still work.
        this.leaseUnsupported = link
        this.sharing = { ...this.sharing, configured: false, lastError: { code: 'not-configured' } }
        this.emitSharingChanged()
      }
    } catch {
      // An older server or a closed link; keep legacy behavior.
    }
    return this.sharingState
  }

  private statusStillApplies(lease: StickLease | undefined, link: SecureLink): boolean {
    return !this.disposed && !this.leaseBusy && this.lease === lease && this.client?.link === link
  }

  private onClientState(): void {
    if (this.disposed) return
    const client = this.client
    if (client === undefined) {
      this.clearLeaseRefreshTimer()
      if (this.lease !== undefined) this.endLease('ended')
      this.removeProvider()
      return
    }
    const status = client.status()
    if (status.state === 'revoked' || status.state === 'refused') {
      this.clearLeaseRefreshTimer()
      if (this.lease !== undefined) this.endLease('revoked')
      this.removeProvider()
      return
    }
    const link = client.link
    if (status.state === 'approved' && status.grant !== undefined && link !== undefined
      && status.grant.devices.includes(link.peer.deviceId)) {
      this.clearLeaseLinkTimer()
      this.ensureProvider(status.grant.ownerDeviceId, link.peer.name)
      this.startLeaseRefreshTimer()
      if (this.lease !== undefined) {
        if (this.lease.link !== link || this.lease.linkLostAt !== undefined) void this.resumeLease(link)
      } else {
        void this.refreshSharing()
      }
      if (this.listStream === undefined) this.openListStream()
      return
    }
    // Waiting or disconnected: access may come back, so keep the provider and
    // its last model list. A lease follows the 60 s rule instead.
    if (this.lease !== undefined) this.noteLinkLost()
  }

  private ensureProvider(ownerDeviceId: string, ownerName: string): void {
    const providerId = sharedProviderId(ownerDeviceId)
    const providerName = `via ${ownerName}`
    if (this.registration !== undefined && this.providerId === providerId) {
      if (this.providerName !== providerName) {
        this.providerName = providerName
        this.adapter?.setProviderName(providerName)
        try { this.registration.replace([providerId]) } catch { /* registration may be disposed */ }
      }
      return
    }
    this.removeProvider()
    const llm = this.ctx.get('llm')
    if (llm === undefined) return
    const adapter = new SharedModelAdapter({
      providerId,
      providerName,
      getModels: () => this.models,
      openStream: (header, signal) => {
        const client = this.client
        if (client === undefined) throw new Error('stick access is not approved')
        return client.openApproved(MODEL_STREAM_KIND, header, signal)
      },
      resolveImage: (ref, signal) => this.resolveImage(ref, signal),
      onRequestStart: () => {
        this.activeRequests += 1
        this.reportTaskRunning()
      },
      onRequestEnd: () => {
        this.activeRequests = Math.max(0, this.activeRequests - 1)
        this.reportTaskRunning()
      },
      onStreamOpen: (stream) => { this.activeStreams.add(stream) },
      onStreamClose: (stream) => { this.activeStreams.delete(stream) },
    })
    try {
      const registration = llm.registerAdapter([providerId], adapter)
      this.registration = registration
      this.adapter = adapter
      this.providerId = providerId
      this.providerName = providerName
      this.emitEvent({ type: 'provider-registered', provider: providerId, name: providerName })
    } catch {
      // Another provider already owns the id; leave the stick without one.
    }
  }

  private ensureProviderForCurrentLink(): void {
    const client = this.client
    const status = client?.status()
    const link = client?.link
    if (client === undefined || status?.state !== 'approved' || status.grant === undefined || link === undefined) return
    if (!status.grant.devices.includes(link.peer.deviceId)) return
    this.ensureProvider(status.grant.ownerDeviceId, link.peer.name)
  }

  private removeProvider(): void {
    this.clearListRetry()
    this.closeListStream()
    for (const stream of [...this.activeStreams]) {
      try { stream.cancel('provider-removed') } catch { /* stream may already be closed */ }
    }
    this.activeStreams.clear()
    if (this.registration !== undefined) {
      const provider = this.providerId
      try { this.registration() } catch { /* registration may already be disposed */ }
      this.registration = undefined
      this.adapter = undefined
      this.providerId = undefined
      this.providerName = undefined
      this.models = []
      if (provider !== undefined) this.emitEvent({ type: 'provider-removed', provider })
    }
  }

  private applyLeaseGranted(
    response: Extract<LeaseServerMessage, { readonly type: 'lease-granted' }>,
    link: SecureLink,
  ): void {
    this.lease = {
      leaseId: response.leaseId,
      resumeKey: response.resumeKey,
      runId: response.runId,
      models: response.models,
      search: response.search === true,
      link,
      linkLostAt: undefined,
    }
    const { lastError: _lastError, endedReason: _endedReason, ...sharingWithoutEnd } = this.sharing
    this.sharing = {
      ...sharingWithoutEnd,
      configured: true,
      locked: false,
      triesLeft: 5,
      active: true,
      models: response.models,
    }
    this.models = response.models
    const provider = this.providerId
    if (provider !== undefined) {
      this.ctx.emit('llm/models-updated', provider)
      this.emitEvent({ type: 'models-updated', provider, models: response.models })
    }
    this.ensureProviderForCurrentLink()
    if (this.listStream === undefined) this.openListStream()
    this.startLeaseRefreshTimer()
    this.reportedTask = undefined
    this.reportTaskRunning()
    this.emitSharingChanged()
  }

  private applyLeaseError(response: Extract<LeaseServerMessage, { readonly type: 'lease-error' }>): void {
    if (response.code === 'wrong-password') {
      const triesLeft = response.triesLeft ?? this.sharing.triesLeft
      this.sharing = {
        ...this.sharing,
        locked: false,
        triesLeft,
        lastError: { code: 'wrong-password', triesLeft },
      }
    } else if (response.code === 'locked') {
      this.sharing = {
        ...this.sharing,
        locked: true,
        triesLeft: 0,
        lastError: { code: 'locked', locked: true, triesLeft: 0 },
      }
    } else if (response.code === 'not-configured') {
      this.sharing = { ...this.sharing, configured: false, lastError: { code: 'not-configured' } }
    } else {
      this.sharing = { ...this.sharing, lastError: { code: 'failed' } }
    }
    this.emitSharingChanged()
  }

  private setLastError(error: SharingStickStateView['lastError']): void {
    if (error === undefined) {
      const { lastError: _lastError, ...rest } = this.sharing
      this.sharing = rest
    } else {
      this.sharing = { ...this.sharing, lastError: error }
    }
    this.emitSharingChanged()
  }

  private emitSharingChanged(): void {
    this.emitEvent({ type: 'sharing-changed' })
  }

  private resumeLease(link: SecureLink): Promise<void> {
    if (this.resuming?.link === link) return this.resuming.done
    const done = this.resumeLeaseOnce(link).finally(() => {
      if (this.resuming?.done === done) this.resuming = undefined
    })
    this.resuming = { link, done }
    return done
  }

  private async resumeLeaseOnce(link: SecureLink): Promise<void> {
    const lease = this.lease
    if (lease === undefined) return
    if (lease.link === link && lease.linkLostAt === undefined) return
    this.clearLeaseLinkTimer()
    try {
      await this.ensureCapabilities(link)
      if (this.lease !== lease) return
      const response = await this.leaseRequest({ type: 'lease-resume', runId: lease.runId, resumeKey: lease.resumeKey })
      if (this.lease !== lease) return
      if (response.type === 'lease-granted') {
        this.applyLeaseGranted(response, link)
      } else if (response.type === 'lease-error') {
        this.endLease(response.code === 'resume-failed' ? 'link-lost' : 'ended')
      } else {
        this.endLease('link-lost')
      }
    } catch {
      if (this.lease !== lease) return
      // Lost again while asking: the 60 s since the first loss still count.
      if (this.client?.link !== link || this.client.status().state !== 'approved') this.noteLinkLost()
      else this.endLease('link-lost')
    }
  }

  private noteLinkLost(): void {
    const lease = this.lease
    if (lease === undefined) return
    if (lease.linkLostAt === undefined) lease.linkLostAt = this.monoNow()
    if (this.leaseLinkLostTimer !== undefined) return
    const remaining = Math.max(0, this.linkLossGraceMs - (this.monoNow() - lease.linkLostAt))
    this.leaseLinkLostTimer = setTimeout(() => {
      this.leaseLinkLostTimer = undefined
      const current = this.lease
      if (current === undefined) return
      if (current.linkLostAt !== undefined && this.monoNow() - current.linkLostAt >= this.linkLossGraceMs) {
        this.endLease('link-lost')
      } else {
        this.noteLinkLost()
      }
    }, remaining)
    this.leaseLinkLostTimer.unref()
  }

  private clearLeaseLinkTimer(): void {
    if (this.leaseLinkLostTimer !== undefined) {
      clearTimeout(this.leaseLinkLostTimer)
      this.leaseLinkLostTimer = undefined
    }
  }

  private startLeaseRefreshTimer(): void {
    if (this.leaseRefreshMs <= 0 || this.leaseRefreshTimer !== undefined) return
    this.leaseRefreshTimer = setInterval(() => {
      if (this.leaseUnsupported !== undefined && this.leaseUnsupported === this.client?.link) return
      void this.refreshSharing()
    }, this.leaseRefreshMs)
    this.leaseRefreshTimer.unref()
  }

  private clearLeaseRefreshTimer(): void {
    if (this.leaseRefreshTimer !== undefined) {
      clearInterval(this.leaseRefreshTimer)
      this.leaseRefreshTimer = undefined
    }
  }

  private reportTaskRunning(): void {
    const lease = this.lease
    if (lease === undefined) return
    const client = this.client
    if (client === undefined || client.status().state !== 'approved') return
    const running = this.activeRequests > 0 || this.externalTaskRunning
    if (this.reportedTask === running) return
    this.reportedTask = running
    void this.leaseRequest({ type: 'lease-task', running }).catch(() => { this.reportedTask = undefined })
  }

  private async sendLeaseEnd(reason: LeaseEndReason): Promise<void> {
    await this.leaseRequest({ type: 'lease-end', reason })
  }

  private async leaseRequest(message: LeaseClientMessage, signal?: AbortSignal): Promise<LeaseServerMessage> {
    const client = this.client
    if (client === undefined) throw new Error('stick access is not approved')
    const header: JsonObject = {
      v: MODEL_PROTOCOL_VERSION,
      requestId: randomUUID(),
      op: 'lease',
    }
    const stream = client.openApproved(MODEL_STREAM_KIND, header, signal)
    try {
      await stream.send(encodeLeaseClientMessage(message))
      stream.end()
      const reader = new WireLineReader(stream, MAX_MODEL_MESSAGE_BYTES)
      let line: string | undefined
      try {
        line = await reader.nextLine()
      } finally {
        reader.release()
      }
      if (line === undefined) throw new Error('lease stream ended')
      return parseLeaseServerMessage(line)
    } finally {
      try { stream.cancel('done') } catch { /* stream may already be closed */ }
    }
  }

  private registerSearchProvider(web: StickWebRuntime): () => void {
    const provider: StickWebSearchProvider = {
      id: SHARED_SEARCH_PROVIDER_ID,
      title: 'Shared owner search',
      available: () => true,
      ready: () => Promise.resolve(this.searchReady),
      search: async (request, signal) => await this.searchOnServer(request, signal),
    }
    try {
      return web.registerSearchProvider(provider)
    } catch {
      return () => { /* another provider already owns the id */ }
    }
  }

  private async searchOnServer(request: StickWebSearchRequest, signal?: AbortSignal): Promise<SharedSearchResult> {
    const lease = this.lease
    if (lease === undefined || !lease.search) {
      throw new Error('web search is not available without an active sharing lease')
    }
    const client = this.client
    if (client === undefined || client.status().state !== 'approved' || client.link === undefined) {
      throw new Error('the shared search link is closed')
    }
    if (isAborted(signal)) throw new Error('search aborted')
    const header: JsonObject = {
      v: MODEL_PROTOCOL_VERSION,
      requestId: randomUUID(),
      op: 'search',
    }
    let stream: LinkStream
    try {
      stream = client.openApproved(MODEL_STREAM_KIND, header, signal)
    } catch (error) {
      if (isAborted(signal)) throw new Error('search aborted')
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined
      if (code === 'no-link') throw new Error('the shared search link is closed')
      throw new Error('shared search access is not approved')
    }
    this.activeStreams.add(stream)
    this.activeRequests += 1
    this.reportTaskRunning()
    try {
      let bytes: Uint8Array
      try {
        bytes = encodeModelSearchMessage({
          query: request.query,
          runId: lease.runId,
          ...request.maxResults === undefined ? {} : { maxResults: request.maxResults },
        })
      } catch {
        throw new Error('search request was refused')
      }
      try {
        await stream.send(bytes)
        stream.end()
      } catch {
        if (isAborted(signal)) throw new Error('search aborted')
        if (this.lease !== lease) throw new Error('sharing ended')
        throw new Error('the shared search link was lost')
      }
      const reader = new WireLineReader(stream, MAX_SEARCH_MESSAGE_BYTES)
      let line: string | undefined
      try {
        line = await reader.nextLine()
      } catch {
        if (isAborted(signal)) throw new Error('search aborted')
        if (this.lease !== lease) throw new Error('sharing ended')
        throw new Error('the shared search link was lost')
      } finally {
        reader.release()
      }
      if (line === undefined) {
        if (isAborted(signal)) throw new Error('search aborted')
        if (this.lease !== lease) throw new Error('sharing ended')
        throw new Error('the shared search link was lost')
      }
      let message
      try {
        message = parseModelWireMessage(line)
      } catch {
        throw new Error('the owner device sent an unexpected search response')
      }
      if (message.type === 'error') {
        throw new Error(searchErrorMessage(message.failure.code, message.failure.message))
      }
      if (message.type !== 'search-result') {
        throw new Error('the owner device sent an unexpected search response')
      }
      return message.result
    } finally {
      this.activeStreams.delete(stream)
      this.activeRequests = Math.max(0, this.activeRequests - 1)
      this.reportTaskRunning()
      try { stream.cancel('done') } catch { /* stream may already be closed */ }
    }
  }

  private async ensureCapabilities(link: SecureLink): Promise<void> {
    if (this.capabilityLinks.has(link)) return
    if (this.capabilityProbe?.link === link) {
      await this.capabilityProbe.done
      return
    }
    const done = this.probeCapabilities(link).finally(() => {
      if (this.capabilityProbe?.done === done) this.capabilityProbe = undefined
    })
    this.capabilityProbe = { link, done }
    await done
  }

  private async probeCapabilities(link: SecureLink): Promise<void> {
    try {
      const response = await this.leaseRequest({ type: 'lease-capabilities', search: true })
      if (response.type === 'lease-state') {
        this.capabilityLinks.set(link, true)
        const lease = this.lease
        if (lease !== undefined && lease.link === link) {
          const search = response.state.search === true
          if (lease.search !== search) {
            lease.search = search
            this.emitSharingChanged()
          }
        }
      } else {
        this.capabilityLinks.set(link, false)
      }
    } catch {
      // A lost or late answer says nothing about the server; the next refresh asks again.
    }
  }

  private async resolveImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<ImageAttachmentRef> {
    const client = this.client
    const link = client?.link
    if (client === undefined || link === undefined) {
      throw new LlmError('the shared model link is closed', 'STREAM_CLOSED')
    }
    let cache = this.imageCache.get(link)
    if (cache === undefined) {
      cache = new Map()
      this.imageCache.set(link, cache)
    }
    const uploads = cache
    const key = String(ref.attachmentId)
    const existing = uploads.get(key)
    if (existing !== undefined) {
      try {
        return await existing
      } catch (error) {
        // The request that started this upload was cancelled; this one was not.
        if (isAborted(signal) || !(error instanceof LlmError) || error.failure.code !== 'ABORTED') throw error
        return await this.resolveImage(ref, signal)
      }
    }
    const upload = this.uploadImage(client, ref, signal).catch((error: unknown) => {
      uploads.delete(key)
      throw error
    })
    uploads.set(key, upload)
    return await upload
  }

  private async uploadImage(
    client: StickAccessClient,
    ref: ImageAttachmentRef,
    signal?: AbortSignal,
  ): Promise<ImageAttachmentRef> {
    const attachments = this.ctx.get('attachments')
    if (attachments === undefined) {
      throw new LlmError('attachments are not available', 'UNSUPPORTED_CONTENT')
    }
    const stored = await attachments.readImage(ref, signal)
    if (stored.data.byteLength > MAX_MODEL_IMAGE_BYTES) {
      throw new LlmError('image exceeds the shared model image limit', 'INVALID_REQUEST')
    }
    const header: JsonObject = {
      v: MODEL_PROTOCOL_VERSION,
      requestId: randomUUID(),
      op: 'image',
    }
    let stream: LinkStream
    try {
      stream = client.openApproved(MODEL_STREAM_KIND, header, signal)
    } catch (error) {
      if (isAborted(signal)) throw new LlmError('request aborted', 'ABORTED')
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined
      if (code === 'no-link') throw new LlmError('the shared model link is closed', 'STREAM_CLOSED')
      throw new LlmError('shared model access is not approved', 'TRANSPORT')
    }
    try {
      const bytes = encodeModelImageMessage({
        mediaType: ref.mediaType,
        ...ref.name === undefined ? {} : { name: ref.name },
        data: Buffer.from(stored.data).toString('base64url'),
      })
      await stream.send(bytes)
      stream.end()
      const reader = new WireLineReader(stream, MAX_MODEL_MESSAGE_BYTES)
      let line: string | undefined
      try {
        line = await reader.nextLine()
      } catch {
        if (isAborted(signal)) throw new LlmError('request aborted', 'ABORTED')
        throw new LlmError('the shared model link closed during image upload', 'STREAM_CLOSED')
      } finally {
        reader.release()
      }
      if (line === undefined) {
        if (isAborted(signal)) throw new LlmError('request aborted', 'ABORTED')
        throw new LlmError('the shared model link closed during image upload', 'STREAM_CLOSED')
      }
      const message = parseModelWireMessage(line)
      if (message.type === 'error') throw LlmError.fromFailure(publicFailure(message.failure))
      if (message.type !== 'image-ref') {
        throw new LlmError('the owner device sent an unexpected image response', 'INVALID_RESPONSE')
      }
      return message.ref
    } finally {
      try { stream.cancel('done') } catch { /* stream may already be closed */ }
    }
  }

  private openListStream(): void {
    const client = this.client
    if (client === undefined || this.disposed) return
    const header: JsonObject = {
      v: MODEL_PROTOCOL_VERSION,
      requestId: randomUUID(),
      op: 'list',
    }
    let stream: LinkStream
    try {
      stream = client.openApproved(MODEL_STREAM_KIND, header)
    } catch {
      this.scheduleListRetry()
      return
    }
    this.listStream = stream
    void this.readList(stream)
  }

  private async readList(stream: LinkStream): Promise<void> {
    const reader = new WireLineReader(stream, MAX_MODEL_MESSAGE_BYTES)
    try {
      for (;;) {
        const line = await reader.nextLine()
        if (line === undefined) break
        const message = parseModelWireMessage(line)
        if (message.type === 'list') {
          this.listRetryAttempt = 0
          this.models = message.models
          const provider = this.providerId
          if (provider !== undefined) {
            this.ctx.emit('llm/models-updated', provider)
            this.emitEvent({ type: 'models-updated', provider, models: message.models })
          }
          if (message.models.length === 0 && this.lease !== undefined) void this.refreshSharing()
        } else if (message.type === 'error') {
          this.models = []
          const provider = this.providerId
          if (provider !== undefined) {
            this.ctx.emit('llm/models-updated', provider)
            this.emitEvent({ type: 'models-updated', provider, models: [] })
          }
        }
      }
    } catch {
      // A closed list stream is reopened while access stays approved.
    } finally {
      reader.release()
      if (this.listStream === stream) {
        this.listStream = undefined
        if (!this.disposed && this.client?.status().state === 'approved') this.scheduleListRetry()
      }
    }
  }

  private closeListStream(): void {
    const stream = this.listStream
    this.listStream = undefined
    if (stream !== undefined) {
      try { stream.cancel('provider-removed') } catch { /* stream may already be closed */ }
    }
  }

  private scheduleListRetry(): void {
    if (this.disposed || this.listRetryTimer !== undefined) return
    if (this.registration === undefined) return
    if (this.client?.status().state !== 'approved') return
    const base = Math.min(this.listRetryMaxMs, this.listRetryInitialMs * 2 ** Math.max(0, this.listRetryAttempt))
    const delay = Math.max(0, Math.round(base * (1 - this.listRetryJitter * Math.random())))
    this.listRetryAttempt += 1
    this.listRetryTimer = setTimeout(() => {
      this.listRetryTimer = undefined
      if (!this.disposed && this.client?.status().state === 'approved' && this.listStream === undefined) {
        this.openListStream()
      }
    }, delay)
    this.listRetryTimer.unref()
  }

  private clearListRetry(): void {
    if (this.listRetryTimer !== undefined) {
      clearTimeout(this.listRetryTimer)
      this.listRetryTimer = undefined
    }
  }
}

/** Plugin name. */
export const name = 'llm-shared-stick'

/** Required services. */
export const inject = ['llm']

/**
 * Install the stick-side shared model provider.
 * @param ctx - owning Host context.
 */
export function apply(ctx: Context): void {
  ctx.inject(['stickAccessStick'], (scope) => {
    const stick = new SharedModelStick(scope, scope.stickAccessStick)
    new SharedModelStickRemoteService(scope, stick)
    // Tool work between two model requests also keeps the lease in use.
    const running = new Set<string>()
    const track = (id: string, active: boolean): void => {
      if (active) running.add(id)
      else running.delete(id)
      stick.setTaskRunning(running.size > 0)
    }
    scope.on('agent/status', ({ agent, status }) => { track(agent.id, status === 'running') }, { global: true })
    scope.on('agent/disposed', ({ agent }) => { track(agent.id, false) }, { global: true })
    scope.effect(() => () => { stick.dispose() }, 'llm-shared: stick provider')
  })
}
