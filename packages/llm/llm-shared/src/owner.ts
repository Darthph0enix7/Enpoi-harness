/**
 * Owner-side shared model broker.
 *
 * The broker stores model permissions bound to a grant, stick, and machine id,
 * answers the `model` stream kind on links to approved sticks, lists permitted
 * models, uploads images into the owner's attachment store, and streams one
 * request through the owner device's own LLM service. It never offers or
 * serves a model that the owner device itself receives from another device.
 *
 * @module @deepseek-ai/dsh-llm-shared/owner
 */

import { dirname, join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  LlmError,
  type GenerateOptions,
  type LlmFailure,
  type LlmRuntime,
  type ReasoningEffortId,
  type RequestMessage,
  type TokenUsage,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type { LinkStream, SecureLink } from '@deepseek-ai/dsh-api-relay/link'
import type { SignedGrant, StickAccessEventView } from '@deepseek-ai/dsh-api-stick-access'
import {
  encodeModelWireMessage,
  isSharedProviderId,
  MAX_MODEL_IMAGE_MESSAGE_BYTES,
  MAX_MODEL_LINK_BUFFER_BYTES,
  MAX_MODEL_LIST_BYTES,
  MAX_MODEL_REQUEST_BYTES,
  MAX_MODEL_RUNNING_REQUESTS,
  MODEL_REQUEST_DEADLINE_MS,
  MODEL_STREAM_KIND,
  ModelProtocolError,
  parseModelHeader,
  parseModelImageMessage,
  parseModelRequestMessage,
  publicChunk,
  publicFailure,
  WireLineReader,
  type ModelPermission,
  type ModelWireMessage,
  type OfferableModel,
  type SetModelPermissionInput,
  type SharedModelInfo,
  type SharedModelRequest,
  type WireBufferBudget,
} from './protocol.ts'
import { ModelPermissionStore, ModelUsageStore, type StoreWrite } from './permissions.ts'

/** Owner-side service that serves approved stream kinds. */
export interface ApprovedStreamHost {
  serveApproved(kind: string, handler: (stream: LinkStream, grant: SignedGrant, link: SecureLink) => Promise<void>): () => void
  /** Current grants, when the host can list them. */
  listGrants?(): readonly SignedGrant[]
}

/** Owner-side change event. */
export type SharedModelEvent = { readonly type: 'permissions-changed' }

/** Broker configuration. */
export interface SharedModelBrokerConfig {
  /** Permission file path; defaults to `$DSH_HOME/stick-access/model-permissions.json`. */
  readonly storePath?: string
}

/** Broker options, including test seams. */
export interface SharedModelBrokerOptions extends SharedModelBrokerConfig {
  /** Daily usage file path; defaults to `model-usage.json` beside the permission file. */
  readonly usagePath?: string
  /** Clock; default `Date.now`. */
  readonly now?: () => number
  /** Owner service override for tests. */
  readonly owner?: ApprovedStreamHost
  /** Change event sink. */
  readonly emit?: (event: SharedModelEvent) => void
  /** Permission write seam for tests. */
  readonly permissionWrite?: StoreWrite
  /** Usage write seam for tests. */
  readonly usageWrite?: StoreWrite
  /** Time allowed to receive one request or image message, in milliseconds. */
  readonly requestDeadlineMs?: number
  /** Maximum model request streams running at once on one link. */
  readonly maxRunningRequests?: number
  /** Maximum bytes buffered for model streams on one link. */
  readonly maxLinkBufferBytes?: number
}

/** Validated broker config. */
export const Config = Schema.object({
  storePath: Schema.string(),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Owner-side shared model broker. */
    llmShared: SharedModelBroker
  }
  interface Events {
    /**
     * Shared model permissions changed.
     * @param event - the change.
     * @mode emit
     */
    'llm-shared/changed'(event: SharedModelEvent): void
  }
}

interface ActiveRequest {
  readonly permissionId: string
  readonly link: SecureLink
  readonly stream: LinkStream
  readonly abort: AbortController
  readonly writer: StreamWriter
  readonly estimatedInput: number
  cancelCode?: string
  cancelMessage?: string
}

interface ListSubscriber {
  readonly stream: LinkStream
  readonly grant: SignedGrant
  readonly writer: StreamWriter
  dirty: boolean
  sending: boolean
  closed: boolean
}

interface LinkState {
  readonly budget: LinkBudget
  readonly images: Map<string, ImageAttachmentRef>
  runningRequests: number
}

/** Both flags can change while a list is being sent. */
function hasListToSend(subscriber: ListSubscriber): boolean {
  return subscriber.dirty && !subscriber.closed
}

class LinkBudget implements WireBufferBudget {
  private used = 0

  constructor(private readonly limit: number) {}

  add(bytes: number): void {
    if (this.used + bytes > this.limit) {
      throw new ModelProtocolError('too-large', `link model buffer exceeds ${String(this.limit)} bytes`)
    }
    this.used += bytes
  }

  remove(bytes: number): void {
    this.used = Math.max(0, this.used - bytes)
  }
}

class StreamWriter {
  private chain: Promise<void> = Promise.resolve()

  constructor(private readonly stream: LinkStream) {}

  send(message: ModelWireMessage): Promise<void> {
    const bytes = encodeModelWireMessage(message)
    const run = async (): Promise<void> => { await this.stream.send(bytes) }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }
}

function dayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}

function nextDayStart(now: number): number {
  const date = new Date(now)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1)
}

function usageTokens(usage: TokenUsage): number {
  if (usage.totalTokens !== undefined && Number.isSafeInteger(usage.totalTokens) && usage.totalTokens >= 0) {
    return usage.totalTokens
  }
  const total = usage.inputTokens + usage.outputTokens
    + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  return Number.isSafeInteger(total) && total > 0 ? total : 0
}

function estimateRequestTokens(request: SharedModelRequest): number {
  const text = JSON.stringify({ system: request.system, messages: request.messages, tools: request.tools })
  return Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 4))
}

function failureFromError(error: unknown): LlmFailure {
  if (error instanceof LlmError) return error.failure
  if (error instanceof ModelProtocolError) {
    const code = error.code === 'too-large'
      ? 'CONTEXT_WINDOW_EXCEEDED'
      : error.code === 'timeout'
        ? 'TIMEOUT'
        : 'INVALID_REQUEST'
    return { message: error.message, code }
  }
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' && error.code.length > 0
      ? error.code
      : 'UNKNOWN'
    return { message: error.message, code }
  }
  return { message: String(error), code: 'UNKNOWN' }
}

function imageFailureFromError(error: unknown): LlmFailure {
  if (error instanceof ModelProtocolError) {
    return { message: error.message, code: 'INVALID_REQUEST' }
  }
  return failureFromError(error)
}

function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ModelProtocolError('timeout', `${label} timed out`))
    }, ms)
    timer.unref()
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))) },
    )
  })
}

async function readSingleLine(
  stream: LinkStream,
  maxLineBytes: number,
  maxTotalBytes: number,
  budget: WireBufferBudget,
  deadlineMs: number,
  label: string,
): Promise<string> {
  const reader = new WireLineReader(stream, maxLineBytes, maxTotalBytes, budget)
  try {
    const read = (async (): Promise<string> => {
      const lines: string[] = []
      for (;;) {
        const line = await reader.nextLine()
        if (line === undefined) break
        lines.push(line)
        if (lines.length > 1) {
          throw new ModelProtocolError('invalid-value', 'only one message is allowed per stream')
        }
      }
      if (lines.length === 0) throw new ModelProtocolError('missing-field', 'message is missing')
      return lines[0] ?? ''
    })()
    return await withDeadline(read, deadlineMs, label)
  } finally {
    reader.release()
  }
}

/**
 * Owner-side shared model broker.
 */
export class SharedModelBroker extends Service {
  static Config = Config
  static inject = ['llm']

  private readonly store: ModelPermissionStore
  private readonly usageStore: ModelUsageStore
  private readonly now: () => number
  private readonly emitEvent: (event: SharedModelEvent) => void
  private readonly requestDeadlineMs: number
  private readonly maxRunningRequests: number
  private readonly maxLinkBufferBytes: number
  private readonly activeRequests = new Set<ActiveRequest>()
  private readonly listSubscribers = new Set<ListSubscriber>()
  private readonly linkStates = new WeakMap<SecureLink, LinkState>()
  /** Removed permissions; they stay unusable here even when saving the removal fails. */
  private readonly withdrawn = new Set<string>()
  private ownerDisposer: (() => void) | undefined
  private disposed = false

  /**
   * @param ctx - owning Host context.
   * @param config - store paths and test seams.
   */
  constructor(ctx: Context, config: SharedModelBrokerOptions = {}) {
    super(ctx, 'llmShared')
    this.now = config.now ?? Date.now
    this.emitEvent = config.emit ?? (() => { /* events are opt-in */ })
    this.requestDeadlineMs = config.requestDeadlineMs ?? MODEL_REQUEST_DEADLINE_MS
    this.maxRunningRequests = config.maxRunningRequests ?? MAX_MODEL_RUNNING_REQUESTS
    this.maxLinkBufferBytes = config.maxLinkBufferBytes ?? MAX_MODEL_LINK_BUFFER_BYTES
    const storePath = config.storePath ?? dshHomePath('stick-access', 'model-permissions.json')
    this.store = new ModelPermissionStore({
      path: storePath,
      now: this.now,
      ...config.permissionWrite === undefined ? {} : { write: config.permissionWrite },
    })
    this.usageStore = new ModelUsageStore({
      path: config.usagePath ?? join(dirname(storePath), 'model-usage.json'),
      ...config.usageWrite === undefined ? {} : { write: config.usageWrite },
    })
    if (config.owner !== undefined) {
      this.attachOwner(config.owner)
    } else {
      ctx.inject(['stickAccess'], (scope) => {
        const service = scope.get('stickAccess') as { owner?: ApprovedStreamHost } | undefined
        const owner = service?.owner
        if (owner === undefined) return
        const dispose = this.attachOwner(owner)
        scope.effect(() => dispose, 'llm-shared: serveApproved')
      })
    }
    ctx.on('stick-access/changed', (event) => { void this.handleAccessEvent(event) })
    ctx.on('llm/adapters-updated', () => { this.pushLists() })
    ctx.on('llm/models-updated', () => { this.pushLists() })
    ctx.effect(() => () => { this.dispose() }, 'llm-shared: broker')
  }

  /**
   * Stored model permissions. Throws when the permission file is damaged.
   * @returns detached permissions.
   */
  listPermissions(): readonly ModelPermission[] {
    return this.store.list().filter(permission => !this.withdrawn.has(permission.id))
  }

  /**
   * Create or update one model permission.
   * @param input - grant, stick, machine, provider, model, and optional daily token limit.
   * @returns the stored permission.
   */
  async setPermission(input: SetModelPermissionInput): Promise<ModelPermission> {
    if (isSharedProviderId(input.provider)) {
      throw new Error('a model received from another device cannot be shared again')
    }
    const withdrawnBefore = new Set(this.withdrawn)
    const permission = await this.store.set(input)
    // Permitting a model again overrules an earlier removal, not one made meanwhile.
    if (withdrawnBefore.has(permission.id)) this.withdrawn.delete(permission.id)
    this.emitChanged()
    this.pushLists()
    return permission
  }

  /**
   * Remove one model permission and stop its running requests.
   * @param id - permission id.
   * @returns true when a permission was removed.
   */
  async removePermission(id: string): Promise<boolean> {
    const existing = this.store.list().find(permission => permission.id === id)
    if (existing === undefined) return false
    this.withdrawn.add(id)
    this.cancelRequestsForPermissions([id], 'MODEL_NOT_PERMITTED', 'model permission was removed')
    this.emitChanged()
    this.pushLists()
    try {
      const removed = await this.store.remove(id)
      if (removed) {
        this.withdrawn.delete(id)
        try { await this.usageStore.remove(id) } catch { /* the usage store may be damaged */ }
      }
      return removed
    } finally {
      this.pushLists()
    }
  }

  /**
   * Models the owner device can offer to a screen. Models received from
   * another device are excluded.
   * @returns plain model metadata.
   */
  async listOfferableModels(): Promise<readonly OfferableModel[]> {
    const llm = this.llm()
    const offerable: OfferableModel[] = []
    for (const provider of llm.listProviders()) {
      if (isSharedProviderId(provider.id)) continue
      let models
      try {
        models = await llm.listModels(provider.id)
      } catch {
        continue
      }
      for (const model of models) {
        let info
        try {
          info = await llm.resolveModelInfo(provider.id, model.id)
        } catch {
          info = undefined
        }
        const reasoningEfforts = info?.reasoning?.efforts.map(effort => ({
          id: String(effort.id),
          name: effort.name,
        }))
        const defaultReasoningEffort = info?.reasoning?.defaultEffort === undefined
          ? undefined
          : String(info.reasoning.defaultEffort)
        offerable.push({
          provider: provider.id,
          model: model.id,
          name: info?.name ?? model.name,
          ...info?.context?.contextWindow === undefined ? {} : { contextWindow: info.context.contextWindow },
          ...info?.maxOutputTokens === undefined ? {} : { maxOutputTokens: info.maxOutputTokens },
          ...info?.reasoning === undefined ? {} : { reasoning: true },
          images: (info?.inputModalities ?? model.inputModalities)?.includes('image') ?? false,
          tools: info?.tools !== false && model.tools !== false,
          ...reasoningEfforts === undefined || reasoningEfforts.length === 0 ? {} : { reasoningEfforts },
          ...defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort },
        })
      }
    }
    return offerable
  }

  private llm(): LlmRuntime {
    const llm = this.ctx.get('llm')
    if (llm === undefined) throw new LlmError('the llm service is not available', 'NO_ADAPTER')
    return llm
  }

  private attachOwner(owner: ApprovedStreamHost): () => void {
    this.ownerDisposer?.()
    const dispose = owner.serveApproved(MODEL_STREAM_KIND, async (stream, grant, link) => {
      await this.handleStream(stream, grant, link)
    })
    this.ownerDisposer = dispose
    void this.pruneMissingGrants(owner)
    return () => {
      if (this.ownerDisposer === dispose) this.ownerDisposer = undefined
      dispose()
    }
  }

  private async pruneMissingGrants(owner: ApprovedStreamHost): Promise<void> {
    if (owner.listGrants === undefined) return
    try {
      const grants = owner.listGrants()
      const ids = new Set(grants.map(grant => grant.grantId))
      await this.removePermissionsWhere(permission => !ids.has(permission.grantId))
    } catch {
      // A damaged store stays untouched and fails closed.
    }
  }

  private dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.ownerDisposer?.()
    this.ownerDisposer = undefined
    for (const subscriber of [...this.listSubscribers]) {
      subscriber.closed = true
      this.listSubscribers.delete(subscriber)
      try { subscriber.stream.cancel('broker-stopped') } catch { /* stream may already be closed */ }
    }
    for (const active of [...this.activeRequests]) {
      active.cancelCode = 'STREAM_CLOSED'
      active.cancelMessage = 'the shared model broker stopped'
      active.abort.abort(new Error('the shared model broker stopped'))
    }
  }

  private linkState(link: SecureLink): LinkState {
    let state = this.linkStates.get(link)
    if (state === undefined) {
      state = {
        budget: new LinkBudget(this.maxLinkBufferBytes),
        images: new Map(),
        runningRequests: 0,
      }
      this.linkStates.set(link, state)
    }
    return state
  }

  private async handleStream(stream: LinkStream, grant: SignedGrant, link: SecureLink): Promise<void> {
    const writer = new StreamWriter(stream)
    let header
    try {
      header = parseModelHeader(stream.header)
    } catch (error) {
      await this.sendError(writer, failureFromError(error))
      return
    }
    if (header.op === 'list') {
      await this.handleListStream(stream, grant, writer)
      return
    }
    if (header.op === 'image') {
      await this.handleImageStream(stream, link, writer)
      return
    }
    await this.handleRequestStream(stream, grant, link, writer)
  }

  private async handleListStream(stream: LinkStream, grant: SignedGrant, writer: StreamWriter): Promise<void> {
    const subscriber: ListSubscriber = { stream, grant, writer, dirty: true, sending: false, closed: false }
    this.listSubscribers.add(subscriber)
    try {
      await this.flushList(subscriber)
      await new Promise<void>((resolve) => {
        if (stream.signal.aborted) {
          resolve()
          return
        }
        stream.signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    } catch {
      // A closed stream simply leaves the subscriber set.
    } finally {
      subscriber.closed = true
      this.listSubscribers.delete(subscriber)
    }
  }

  private async flushList(subscriber: ListSubscriber): Promise<void> {
    if (subscriber.sending || subscriber.closed) return
    subscriber.sending = true
    try {
      while (hasListToSend(subscriber)) {
        subscriber.dirty = false
        const models = await this.sharedModelsFor(subscriber.grant)
        const message: ModelWireMessage = { type: 'list', models }
        const bytes = encodeModelWireMessage(message)
        if (bytes.byteLength > MAX_MODEL_LIST_BYTES) {
          await subscriber.writer.send({
            type: 'error',
            failure: publicFailure({ message: 'model list too large', code: 'INVALID_RESPONSE' }),
          })
          continue
        }
        await subscriber.writer.send(message)
      }
    } catch {
      subscriber.closed = true
      this.listSubscribers.delete(subscriber)
    } finally {
      subscriber.sending = false
    }
  }

  private pushLists(): void {
    if (this.disposed) return
    for (const subscriber of [...this.listSubscribers]) {
      subscriber.dirty = true
      void this.flushList(subscriber)
    }
  }

  private async sharedModelsFor(grant: SignedGrant): Promise<readonly SharedModelInfo[]> {
    let permissions: readonly ModelPermission[]
    try {
      permissions = this.listPermissions()
    } catch {
      return []
    }
    const llm = this.ctx.get('llm')
    if (llm === undefined) return []
    const providers = new Set(llm.listProviders().map(provider => provider.id))
    const models = new Map<string, SharedModelInfo>()
    for (const permission of permissions) {
      if (permission.grantId !== grant.grantId || permission.stickId !== grant.stickId
        || permission.machineId !== grant.machineId) continue
      if (isSharedProviderId(permission.provider)) continue
      if (!providers.has(permission.provider)) continue
      let info
      try {
        info = await llm.resolveModelInfo(permission.provider, permission.model)
      } catch {
        continue
      }
      if (models.has(permission.model)) continue
      const reasoningEfforts = info.reasoning?.efforts.map(effort => ({
        id: String(effort.id),
        name: effort.name,
      }))
      const defaultReasoningEffort = info.reasoning?.defaultEffort === undefined
        ? undefined
        : String(info.reasoning.defaultEffort)
      models.set(permission.model, {
        id: permission.model,
        name: info.name,
        ...info.context?.contextWindow === undefined ? {} : { contextWindow: info.context.contextWindow },
        ...info.maxOutputTokens === undefined ? {} : { maxOutputTokens: info.maxOutputTokens },
        ...info.reasoning === undefined ? {} : { reasoning: true },
        images: info.inputModalities?.includes('image') ?? false,
        tools: info.tools !== false,
        ...reasoningEfforts === undefined || reasoningEfforts.length === 0 ? {} : { reasoningEfforts },
        ...defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort },
      })
    }
    return [...models.values()].sort((left, right) => left.id.localeCompare(right.id))
  }

  private async handleImageStream(
    stream: LinkStream,
    link: SecureLink,
    writer: StreamWriter,
  ): Promise<void> {
    const state = this.linkState(link)
    try {
      const line = await readSingleLine(
        stream,
        MAX_MODEL_IMAGE_MESSAGE_BYTES,
        MAX_MODEL_IMAGE_MESSAGE_BYTES,
        state.budget,
        this.requestDeadlineMs,
        'model image',
      )
      const upload = parseModelImageMessage(line)
      const attachments = this.ctx.get('attachments')
      if (attachments === undefined) {
        await this.sendError(writer, { message: 'attachments are not available', code: 'UNSUPPORTED_CONTENT' })
        return
      }
      const data = new Uint8Array(Buffer.from(upload.data, 'base64url'))
      const ref = await attachments.saveImage({
        data,
        mediaType: upload.mediaType,
        ...upload.name === undefined ? {} : { name: upload.name },
      })
      state.images.set(String(ref.attachmentId), ref)
      await writer.send({ type: 'image-ref', ref })
    } catch (error) {
      await this.sendError(writer, imageFailureFromError(error))
    }
  }

  private async handleRequestStream(
    stream: LinkStream,
    grant: SignedGrant,
    link: SecureLink,
    writer: StreamWriter,
  ): Promise<void> {
    const state = this.linkState(link)
    if (state.runningRequests >= this.maxRunningRequests) {
      await this.sendError(writer, {
        message: 'too many running requests',
        code: 'RATE_LIMIT',
        providerRetryAfterMs: 1000,
      })
      return
    }
    state.runningRequests += 1
    try {
      let request: SharedModelRequest
      try {
        const line = await readSingleLine(
          stream,
          MAX_MODEL_REQUEST_BYTES,
          MAX_MODEL_REQUEST_BYTES,
          state.budget,
          this.requestDeadlineMs,
          'model request',
        )
        request = parseModelRequestMessage(line)
      } catch (error) {
        await this.sendError(writer, failureFromError(error))
        return
      }

      let permission: ModelPermission | undefined
      try {
        permission = this.findPermission(grant, request.model)
      } catch {
        await this.sendError(writer, { message: 'model permissions could not be read', code: 'MODEL_NOT_PERMITTED' })
        return
      }
      if (permission === undefined) {
        await this.sendError(writer, { message: `model "${request.model}" is not permitted`, code: 'MODEL_NOT_PERMITTED' })
        return
      }
      if (isSharedProviderId(permission.provider)) {
        await this.sendError(writer, { message: 'a model received from another device cannot be served', code: 'MODEL_NOT_PERMITTED' })
        return
      }
      const estimatedInput = estimateRequestTokens(request)
      const limitError = this.checkDailyLimit(permission)
      if (limitError !== undefined) {
        await this.sendError(writer, limitError)
        return
      }

      let messages: RequestMessage[]
      try {
        messages = this.prepareMessages(request.messages, permission, state)
      } catch (error) {
        await this.sendError(writer, failureFromError(error))
        return
      }

      const controller = new AbortController()
      const onAbort = (): void => {
        controller.abort(stream.signal.reason ?? new Error('stream cancelled'))
      }
      if (stream.signal.aborted) onAbort()
      else stream.signal.addEventListener('abort', onAbort, { once: true })
      const active: ActiveRequest = {
        permissionId: permission.id,
        link,
        stream,
        abort: controller,
        writer,
        estimatedInput,
      }
      this.activeRequests.add(active)
      let lastUsage: TokenUsage | undefined
      let outputChars = 0
      let finished = false
      let failed = false
      let usageRecorded = false
      const record = async (): Promise<void> => {
        if (usageRecorded) return
        usageRecorded = true
        // A request the provider refused before any output cost nothing.
        const refused = failed && outputChars === 0 && active.cancelMessage === undefined && !stream.signal.aborted
        const tokens = lastUsage !== undefined
          ? usageTokens(lastUsage)
          : refused ? 0 : estimatedInput + Math.ceil(outputChars / 4)
        await this.recordUsage(permission.id, tokens)
      }
      try {
        const options: GenerateOptions = {
          provider: permission.provider,
          model: permission.model,
          messages,
          ...request.system === undefined ? {} : { system: request.system },
          ...request.tools === undefined ? {} : { tools: request.tools as ToolSchema[] },
          ...request.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: brandString<ReasoningEffortId>(request.reasoningEffort) },
          ...request.temperature === undefined ? {} : { temperature: request.temperature },
          ...request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens },
          ...request.stop === undefined ? {} : { stop: [...request.stop] },
          signal: controller.signal,
        }
        for await (const chunk of this.llm().stream(options)) {
          if (active.cancelMessage !== undefined) break
          if (chunk.type === 'usage') lastUsage = chunk.usage
          if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') outputChars += chunk.text.length
          if (chunk.type === 'tool-call-delta') outputChars += chunk.argumentsDelta.length
          if (chunk.type === 'finish') {
            if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
              failed = true
              this.logFailure(chunk.reason.failure, permission)
            }
            await record()
            await writer.send({ type: 'chunk', chunk: publicChunk(chunk) })
            finished = true
            break
          }
          await writer.send({ type: 'chunk', chunk: publicChunk(chunk) })
        }
        if (active.cancelMessage !== undefined) {
          if (!stream.signal.aborted) {
            await this.sendError(writer, {
              message: active.cancelMessage,
              code: active.cancelCode ?? 'MODEL_NOT_PERMITTED',
            })
          }
        } else if (!finished && !stream.signal.aborted) {
          await this.sendError(writer, {
            message: 'the model stream ended without a terminal finish',
            code: 'STREAM_CLOSED',
          })
        }
      } catch (error) {
        failed = true
        if (active.cancelMessage !== undefined) {
          if (!stream.signal.aborted) {
            await this.sendError(writer, {
              message: active.cancelMessage,
              code: active.cancelCode ?? 'MODEL_NOT_PERMITTED',
            })
          }
        } else if (!stream.signal.aborted) {
          await this.sendError(writer, failureFromError(error))
        }
      } finally {
        stream.signal.removeEventListener('abort', onAbort)
        this.activeRequests.delete(active)
        await record()
        try { stream.end() } catch { /* stream may already be closed */ }
      }
    } finally {
      state.runningRequests -= 1
    }
  }

  private prepareMessages(
    messages: readonly RequestMessage[],
    permission: ModelPermission,
    state: LinkState,
  ): RequestMessage[] {
    return messages.map((message) => {
      const content = message.content.map((block) => {
        if (block.type !== 'image') return block
        const stored = state.images.get(String(block.attachment.attachmentId))
        if (stored === undefined) {
          throw new ModelProtocolError('invalid-value', 'image was not uploaded over this link')
        }
        return {
          ...block,
          attachment: stored,
        }
      })
      if (message.role === 'assistant') {
        return {
          ...message,
          content,
          source: { kind: 'model' as const, provider: permission.provider, model: permission.model },
        }
      }
      return { ...message, content }
    })
  }

  private findPermission(grant: SignedGrant, model: string): ModelPermission | undefined {
    return this.listPermissions().find(permission =>
      permission.grantId === grant.grantId
      && permission.stickId === grant.stickId
      && permission.machineId === grant.machineId
      && permission.model === model)
  }

  private checkDailyLimit(permission: ModelPermission): LlmFailure | undefined {
    const limit = permission.dailyTokenLimit
    if (limit === undefined || limit === null) return undefined
    const now = this.now()
    const day = dayKey(now)
    const resetAt = nextDayStart(now)
    const retryAfterMs = Math.max(1, resetAt - now)
    let used: number
    try {
      used = this.usageStore.get(permission.id, day)
    } catch (error) {
      this.ctx.logger.warn('llm-shared: daily usage could not be read: %o', error)
      return {
        message: 'daily usage could not be read',
        code: 'QUOTA',
        providerRetryAfterMs: retryAfterMs,
      }
    }
    const running = this.runningEstimatedFor(permission.id)
    if (used + running >= limit) {
      return {
        message: `daily token limit reached; resets at ${new Date(resetAt).toISOString()}`,
        code: 'QUOTA',
        providerRetryAfterMs: retryAfterMs,
      }
    }
    return undefined
  }

  private runningEstimatedFor(permissionId: string): number {
    let total = 0
    for (const active of this.activeRequests) {
      if (active.permissionId === permissionId) total += active.estimatedInput
    }
    return total
  }

  private async recordUsage(permissionId: string, tokens: number): Promise<void> {
    if (tokens <= 0) return
    try {
      await this.usageStore.add(permissionId, dayKey(this.now()), tokens)
    } catch (error) {
      this.ctx.logger.warn('llm-shared: daily usage could not be saved: %o', error)
    }
  }

  private cancelRequestsForPermissions(ids: readonly string[], code: string, message: string): void {
    const wanted = new Set(ids)
    for (const active of this.activeRequests) {
      if (!wanted.has(active.permissionId)) continue
      if (active.cancelMessage !== undefined) continue
      active.cancelCode = code
      active.cancelMessage = message
      active.abort.abort(new Error(message))
    }
  }

  private async handleAccessEvent(event: StickAccessEventView): Promise<void> {
    try {
      if (event.type === 'revoked' || event.type === 'grant-expired') {
        await this.removePermissionsWhere(permission => permission.grantId === event.grant.grantId)
        return
      }
      if (event.type === 'stick-blocked') {
        await this.removePermissionsWhere(permission => permission.stickId === event.stickId)
        return
      }
      if (event.type === 'approved') {
        await this.removePermissionsWhere(permission =>
          permission.stickId === event.grant.stickId
          && permission.machineId === event.grant.machineId
          && permission.grantId !== event.grant.grantId)
      }
    } catch (error) {
      this.ctx.logger.warn('llm-shared: permission cleanup failed: %o', error)
    }
  }

  private async removePermissionsWhere(predicate: (permission: ModelPermission) => boolean): Promise<void> {
    const permissions = this.store.list()
    const ids = permissions.filter(predicate).map(permission => permission.id)
    if (ids.length === 0) return
    for (const id of ids) this.withdrawn.add(id)
    this.cancelRequestsForPermissions(ids, 'MODEL_NOT_PERMITTED', 'model permission was removed')
    this.emitChanged()
    this.pushLists()
    try {
      const removed = await this.store.removeMany(ids)
      for (const permission of removed) {
        this.withdrawn.delete(permission.id)
        try { await this.usageStore.remove(permission.id) } catch { /* the usage store may be damaged */ }
      }
    } finally {
      this.pushLists()
    }
  }

  private emitChanged(): void {
    const event: SharedModelEvent = { type: 'permissions-changed' }
    this.emitEvent(event)
    this.ctx.emit('llm-shared/changed', event)
  }

  private logFailure(failure: LlmFailure, permission?: ModelPermission): void {
    this.ctx.logger.warn(
      'llm-shared: provider failure for %s/%s: %o',
      permission?.provider ?? 'unknown',
      permission?.model ?? 'unknown',
      failure,
    )
  }

  private async sendError(writer: StreamWriter, failure: LlmFailure): Promise<void> {
    this.logFailure(failure)
    try {
      await writer.send({ type: 'error', failure: publicFailure(failure) })
    } catch {
      // The stream may already be closed.
    }
  }
}

export default SharedModelBroker
