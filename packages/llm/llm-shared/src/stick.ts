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
import type { Context } from '@deepseek-ai/cordis'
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
import type { JsonObject } from '@deepseek-ai/dsh-api-relay/protocol'
import type { LinkStream, SecureLink } from '@deepseek-ai/dsh-api-relay/link'
import type { StickAccessClient } from '@deepseek-ai/dsh-api-stick-access'
import {
  encodeModelImageMessage,
  encodeModelRequestMessage,
  MAX_MODEL_IMAGE_BYTES,
  MAX_MODEL_MESSAGE_BYTES,
  MODEL_PROTOCOL_VERSION,
  MODEL_STREAM_KIND,
  ModelProtocolError,
  parseModelWireMessage,
  publicChunk,
  publicFailure,
  sharedProviderId,
  WireLineReader,
  type SharedModelInfo,
  type SharedModelRequest,
} from './protocol.ts'

/** The part of the stick access service this package reads; `stick-access/client-changed` announces a replacement. */
export interface StickClientService {
  /** Current stick access client, or undefined without an invite. */
  readonly client: StickAccessClient | undefined
}

/** Stick-side change event. */
export type SharedModelStickEvent =
  | { readonly type: 'provider-registered'; readonly provider: string; readonly name: string }
  | { readonly type: 'provider-removed'; readonly provider: string }
  | { readonly type: 'models-updated'; readonly provider: string; readonly models: readonly SharedModelInfo[] }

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
}

/** Options for {@link SharedModelAdapter}. */
export interface SharedModelAdapterOptions {
  readonly providerId: string
  readonly providerName: string
  readonly getModels: () => readonly SharedModelInfo[]
  readonly openStream: (header: JsonObject, signal?: AbortSignal) => LinkStream
  readonly resolveImage: (ref: ImageAttachmentRef, signal?: AbortSignal) => Promise<ImageAttachmentRef>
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
export class SharedModelStick {
  private readonly ctx: Context
  private readonly source: StickClientService
  private readonly emitEvent: (event: SharedModelStickEvent) => void
  private readonly listRetryInitialMs: number
  private readonly listRetryMaxMs: number
  private readonly listRetryJitter: number
  private readonly imageCache = new WeakMap<SecureLink, Map<string, Promise<ImageAttachmentRef>>>()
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
  private disposed = false

  /**
   * @param ctx - owning Host context.
   * @param source - stick access service.
   * @param options - event sink and list retry pacing.
   */
  constructor(ctx: Context, source: StickClientService, options: SharedModelStickOptions = {}) {
    this.ctx = ctx
    this.source = source
    this.emitEvent = options.emit ?? (() => { /* events are opt-in */ })
    this.listRetryInitialMs = options.listRetryInitialMs ?? 250
    this.listRetryMaxMs = options.listRetryMaxMs ?? 30_000
    this.listRetryJitter = options.listRetryJitter ?? 0.5
    this.offSource = ctx.on('stick-access/client-changed', () => { this.refreshClient() })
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
    this.disposed = true
    this.offSource?.()
    this.offSource = undefined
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
    if (status.state === 'revoked' || status.state === 'refused') {
      this.removeProvider()
      return
    }
    const link = client.link
    if (status.state === 'approved' && status.grant !== undefined && link !== undefined
      && status.grant.devices.includes(link.peer.deviceId)) {
      this.ensureProvider(status.grant.ownerDeviceId, link.peer.name)
      if (this.listStream === undefined) this.openListStream()
      return
    }
    // Waiting or disconnected: access may come back, so keep the provider and
    // its last model list. Requests fail with a retryable error until then.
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
    scope.effect(() => () => { stick.dispose() }, 'llm-shared: stick provider')
  })
}
