/**
 * Stick-side shared model provider.
 *
 * The plugin watches the stick access client, registers one provider named
 * after the owner device while access is approved, keeps its model list in
 * step with the owner device, and removes the provider when access ends.
 *
 * @module @deepseek-ai/dsh-llm-shared/stick
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  LlmAdapter,
  LlmError,
  type AdapterRegistrationHandle,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type ReasoningEffortId,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { JsonObject } from '@deepseek-ai/dsh-api-relay/protocol'
import type { LinkStream } from '@deepseek-ai/dsh-api-relay/link'
import type { StickAccessClient } from '@deepseek-ai/dsh-api-stick-access'
import {
  encodeModelRequestMessage,
  MAX_MODEL_MESSAGE_BYTES,
  MODEL_PROTOCOL_VERSION,
  MODEL_STREAM_KIND,
  ModelProtocolError,
  parseModelWireMessage,
  sanitizeChunk,
  sanitizeFailure,
  sharedProviderId,
  WireLineReader,
  type SharedModelInfo,
  type SharedModelRequest,
} from './protocol.ts'

/** Default Cordis service name of the stick access service. */
export const STICK_SERVICE_NAME = 'stick'

/** Small interface the stick access service exposes to this package. */
export interface StickClientService {
  /** Current stick access client, or undefined without an invite. */
  readonly client: StickAccessClient | undefined
  /** Subscribe to client replacement; optional when the service emits an event instead. */
  onClientChange?(handler: (client: StickAccessClient | undefined) => void): () => void
}

/** Stick-side change event. */
export type SharedModelStickEvent =
  | { readonly type: 'provider-registered'; readonly provider: string; readonly name: string }
  | { readonly type: 'provider-removed'; readonly provider: string }
  | { readonly type: 'models-updated'; readonly provider: string; readonly models: readonly SharedModelInfo[] }

/** Options for {@link SharedModelStick}. */
export interface SharedModelStickOptions {
  /** Service name used for the internal service event; default `stick`. */
  readonly serviceName?: string
  /** Change event sink. */
  readonly emit?: (event: SharedModelStickEvent) => void
}

/** Options for {@link SharedModelAdapter}. */
export interface SharedModelAdapterOptions {
  readonly providerId: string
  readonly providerName: string
  readonly getModels: () => readonly SharedModelInfo[]
  readonly openStream: (header: JsonObject, signal?: AbortSignal) => LinkStream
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
   * @param options - provider identity, model source, and stream opener.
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
    const request: SharedModelRequest = {
      model: options.model,
      messages: options.messages,
      ...options.tools === undefined ? {} : { tools: options.tools },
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
        throw new LlmError(error.message, 'REQUEST_TOO_LARGE')
      }
      throw new LlmError(error instanceof Error ? error.message : String(error), 'INVALID_REQUEST')
    }
    const header: JsonObject = {
      v: MODEL_PROTOCOL_VERSION,
      requestId: randomUUID(),
      op: 'request',
    }
    let stream: LinkStream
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
          throw LlmError.fromFailure(sanitizeFailure(message.failure))
        }
        if (message.type !== 'chunk') {
          throw new LlmError('the owner device sent an unexpected model message', 'INVALID_RESPONSE')
        }
        const chunk = message.chunk
        if (chunk.type === 'finish') {
          yield sanitizeChunk(chunk)
          return
        }
        yielded = true
        yield chunk
      }
    } finally {
      try { stream.cancel('done') } catch { /* stream may already be closed */ }
    }
  }
}

/**
 * Stick-side provider lifecycle: registers one provider while access is
 * approved and removes it when access ends.
 */
export class SharedModelStick {
  private readonly ctx: Context
  private readonly source: StickClientService
  private readonly emitEvent: (event: SharedModelStickEvent) => void
  private readonly serviceName: string
  private client: StickAccessClient | undefined
  private offClientState: (() => void) | undefined
  private offSource: (() => void) | undefined
  private offService: (() => void) | undefined
  private registration: AdapterRegistrationHandle | undefined
  private adapter: SharedModelAdapter | undefined
  private providerId: string | undefined
  private providerName: string | undefined
  private models: readonly SharedModelInfo[] = []
  private listStream: LinkStream | undefined
  private listRetryTimer: NodeJS.Timeout | undefined
  private disposed = false

  /**
   * @param ctx - owning Host context.
   * @param source - stick access service.
   * @param options - service name and event sink.
   */
  constructor(ctx: Context, source: StickClientService, options: SharedModelStickOptions = {}) {
    this.ctx = ctx
    this.source = source
    this.emitEvent = options.emit ?? (() => { /* events are opt-in */ })
    this.serviceName = options.serviceName ?? STICK_SERVICE_NAME
    if (source.onClientChange !== undefined) {
      this.offSource = source.onClientChange(() => { this.refreshClient() })
    }
    this.offService = ctx.on('internal/service', (name) => {
      if (name === this.serviceName) this.refreshClient()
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

  /** Re-read the stick access client and update the provider. */
  refreshClient(): void {
    if (this.disposed) return
    const next = this.source.client
    if (next === this.client) {
      this.onClientState()
      return
    }
    this.offClientState?.()
    this.offClientState = undefined
    this.client = next
    if (next === undefined) {
      this.removeProvider()
      return
    }
    this.offClientState = next.onState(() => { this.onClientState() })
    this.onClientState()
  }

  /** Stop watching and remove the provider. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.offSource?.()
    this.offSource = undefined
    this.offService?.()
    this.offService = undefined
    this.offClientState?.()
    this.offClientState = undefined
    this.clearListRetry()
    this.closeListStream()
    this.removeProvider()
  }

  private onClientState(): void {
    if (this.disposed) return
    const client = this.client
    if (client === undefined) {
      this.removeProvider()
      return
    }
    const status = client.status()
    const link = client.link
    if (status.state !== 'approved' || status.grant === undefined || link === undefined
      || !status.grant.devices.includes(link.peer.deviceId)) {
      this.removeProvider()
      return
    }
    const ownerDeviceId = status.grant.ownerDeviceId
    const ownerName = link.peer.name
    this.ensureProvider(ownerDeviceId, ownerName)
    if (this.listStream === undefined) this.openListStream()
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

  private removeProvider(): void {
    this.clearListRetry()
    this.closeListStream()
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
          this.models = message.models
          const provider = this.providerId
          if (provider !== undefined) {
            this.ctx.emit('llm/models-updated', provider)
            this.emitEvent({ type: 'models-updated', provider, models: message.models })
          }
        }
      }
    } catch {
      // A closed list stream is reopened while access stays approved.
    } finally {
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
    if (this.client?.status().state !== 'approved') return
    this.listRetryTimer = setTimeout(() => {
      this.listRetryTimer = undefined
      if (!this.disposed && this.client?.status().state === 'approved' && this.listStream === undefined) {
        this.openListStream()
      }
    }, 250)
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

/** Plugin config. */
export interface Config {
  /** Cordis service name of the stick access service; default `stick`. */
  readonly stickService?: string
}

/** Validated plugin config. */
export const Config = Schema.object({
  stickService: Schema.string(),
})

/**
 * Install the stick-side shared model provider.
 * @param ctx - owning Host context.
 * @param config - stick service name.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const serviceName = config.stickService ?? STICK_SERVICE_NAME
  ctx.inject([serviceName], (scope) => {
    const service = scope.get(serviceName) as StickClientService | undefined
    if (service === undefined) return
    const stick = new SharedModelStick(scope, service, { serviceName })
    scope.effect(() => () => { stick.dispose() }, 'llm-shared: stick provider')
  })
}
