/**
 * Owner-side shared model broker.
 *
 * The broker stores model permissions, answers the `model` stream kind on
 * links to approved sticks, lists permitted models, and streams one request
 * through the owner device's own LLM service. It never offers or serves a
 * model that the owner device itself receives from another device.
 *
 * @module @deepseek-ai/dsh-llm-shared/owner
 */

import { Context, Service } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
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
import type { LinkStream } from '@deepseek-ai/dsh-api-relay/link'
import type { SignedGrant, StickAccessEvent } from '@deepseek-ai/dsh-api-stick-access'
import {
  encodeModelWireMessage,
  isSharedProviderId,
  MAX_MODEL_REQUEST_BYTES,
  MODEL_STREAM_KIND,
  ModelProtocolError,
  parseModelHeader,
  parseModelRequestMessage,
  sanitizeChunk,
  sanitizeFailure,
  WireLineReader,
  type ModelPermission,
  type ModelWireMessage,
  type OfferableModel,
  type SetModelPermissionInput,
  type SharedModelInfo,
  type SharedModelRequest,
} from './protocol.ts'
import { ModelPermissionStore } from './permissions.ts'

/** Owner-side service that serves approved stream kinds. */
export interface ApprovedStreamHost {
  serveApproved(kind: string, handler: (stream: LinkStream, grant: SignedGrant) => Promise<void>): () => void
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
  /** Clock; default `Date.now`. */
  readonly now?: () => number
  /** Owner service override for tests. */
  readonly owner?: ApprovedStreamHost
  /** Change event sink. */
  readonly emit?: (event: SharedModelEvent) => void
  /** Extra literal secrets to remove from text sent to the stick. */
  readonly redact?: readonly string[]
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
  readonly stream: LinkStream
  readonly abort: AbortController
  readonly writer: StreamWriter
  cancelCode?: string
  cancelMessage?: string
}

interface ListSubscriber {
  readonly stream: LinkStream
  readonly grant: SignedGrant
  readonly writer: StreamWriter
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

function failureFromError(error: unknown): LlmFailure {
  if (error instanceof LlmError) return error.failure
  if (error instanceof ModelProtocolError) {
    return {
      message: error.message,
      code: error.code === 'too-large' ? 'REQUEST_TOO_LARGE' : 'INVALID_REQUEST',
    }
  }
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' && error.code.length > 0
      ? error.code
      : 'UNKNOWN'
    return { message: error.message, code }
  }
  return { message: String(error), code: 'UNKNOWN' }
}

/**
 * Owner-side shared model broker.
 */
export class SharedModelBroker extends Service {
  static Config = Config
  static inject = ['llm']

  private readonly store: ModelPermissionStore
  private readonly now: () => number
  private readonly emitEvent: (event: SharedModelEvent) => void
  private readonly redact: readonly string[]
  private readonly activeRequests = new Set<ActiveRequest>()
  private readonly listSubscribers = new Set<ListSubscriber>()
  private readonly usage = new Map<string, { readonly day: string; tokens: number }>()
  private ownerDisposer: (() => void) | undefined
  private disposed = false

  /**
   * @param ctx - owning Host context.
   * @param config - store path and test seams.
   */
  constructor(ctx: Context, config: SharedModelBrokerOptions = {}) {
    super(ctx, 'llmShared')
    this.now = config.now ?? Date.now
    this.emitEvent = config.emit ?? (() => { /* events are opt-in */ })
    this.redact = config.redact ?? []
    this.store = new ModelPermissionStore({
      path: config.storePath ?? dshHomePath('stick-access', 'model-permissions.json'),
      now: this.now,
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
    return this.store.list()
  }

  /**
   * Create or update one model permission.
   * @param input - stick, machine, provider, model, and optional daily token limit.
   * @returns the stored permission.
   */
  async setPermission(input: SetModelPermissionInput): Promise<ModelPermission> {
    if (isSharedProviderId(input.provider)) {
      throw new Error('a model received from another device cannot be shared again')
    }
    const permission = await this.store.set(input)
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
    const removed = await this.store.remove(id)
    if (!removed) return false
    this.usage.delete(id)
    this.cancelRequestsForPermissions([id], 'MODEL_NOT_PERMITTED', 'model permission was removed')
    this.emitChanged()
    this.pushLists()
    return true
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
    const dispose = owner.serveApproved(MODEL_STREAM_KIND, async (stream, grant) => {
      await this.handleStream(stream, grant)
    })
    this.ownerDisposer = dispose
    return () => {
      if (this.ownerDisposer === dispose) this.ownerDisposer = undefined
      dispose()
    }
  }

  private dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.ownerDisposer?.()
    this.ownerDisposer = undefined
    for (const subscriber of [...this.listSubscribers]) {
      this.listSubscribers.delete(subscriber)
      try { subscriber.stream.cancel('broker-stopped') } catch { /* stream may already be closed */ }
    }
    for (const active of [...this.activeRequests]) {
      active.cancelCode = 'ABORTED'
      active.cancelMessage = 'the shared model broker stopped'
      active.abort.abort(new Error('the shared model broker stopped'))
    }
  }

  private async handleStream(stream: LinkStream, grant: SignedGrant): Promise<void> {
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
    await this.handleRequestStream(stream, grant, writer)
  }

  private async handleListStream(stream: LinkStream, grant: SignedGrant, writer: StreamWriter): Promise<void> {
    const subscriber: ListSubscriber = { stream, grant, writer }
    this.listSubscribers.add(subscriber)
    try {
      await this.sendList(subscriber)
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
      this.listSubscribers.delete(subscriber)
    }
  }

  private async sendList(subscriber: ListSubscriber): Promise<void> {
    const models = await this.sharedModelsFor(subscriber.grant)
    await subscriber.writer.send({ type: 'list', models })
  }

  private pushLists(): void {
    if (this.disposed) return
    for (const subscriber of [...this.listSubscribers]) {
      void this.sendList(subscriber).catch(() => {
        this.listSubscribers.delete(subscriber)
      })
    }
  }

  private async sharedModelsFor(grant: SignedGrant): Promise<readonly SharedModelInfo[]> {
    let permissions: readonly ModelPermission[]
    try {
      permissions = this.store.list()
    } catch {
      return []
    }
    const llm = this.ctx.get('llm')
    if (llm === undefined) return []
    const providers = new Set(llm.listProviders().map(provider => provider.id))
    const models = new Map<string, SharedModelInfo>()
    for (const permission of permissions) {
      if (permission.stickId !== grant.stickId || permission.machineId !== grant.machineId) continue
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

  private async handleRequestStream(stream: LinkStream, grant: SignedGrant, writer: StreamWriter): Promise<void> {
    let request: SharedModelRequest
    try {
      const reader = new WireLineReader(stream, MAX_MODEL_REQUEST_BYTES, MAX_MODEL_REQUEST_BYTES)
      const lines: string[] = []
      for (;;) {
        const line = await reader.nextLine()
        if (line === undefined) break
        lines.push(line)
        if (lines.length > 1) {
          throw new ModelProtocolError('invalid-value', 'only one model request is allowed per stream')
        }
      }
      if (lines.length === 0) throw new ModelProtocolError('missing-field', 'model request is missing')
      request = parseModelRequestMessage(lines[0] ?? '')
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
    const limitError = this.checkDailyLimit(permission)
    if (limitError !== undefined) {
      await this.sendError(writer, limitError)
      return
    }

    const controller = new AbortController()
    const onAbort = (): void => {
      controller.abort(stream.signal.reason ?? new Error('stream cancelled'))
    }
    if (stream.signal.aborted) onAbort()
    else stream.signal.addEventListener('abort', onAbort, { once: true })
    const active: ActiveRequest = { permissionId: permission.id, stream, abort: controller, writer }
    this.activeRequests.add(active)
    let lastUsage: TokenUsage | undefined
    let finished = false
    try {
      const options: GenerateOptions = {
        provider: permission.provider,
        model: permission.model,
        messages: request.messages as RequestMessage[],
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
        await writer.send({ type: 'chunk', chunk: sanitizeChunk(chunk, this.redact) })
        if (chunk.type === 'finish') {
          finished = true
          break
        }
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
      if (lastUsage !== undefined) this.recordUsage(permission.id, lastUsage)
      try { stream.end() } catch { /* stream may already be closed */ }
    }
  }

  private findPermission(grant: SignedGrant, model: string): ModelPermission | undefined {
    return this.store.list().find(permission =>
      permission.stickId === grant.stickId
      && permission.machineId === grant.machineId
      && permission.model === model)
  }

  private checkDailyLimit(permission: ModelPermission): LlmFailure | undefined {
    const limit = permission.dailyTokenLimit
    if (limit === undefined || limit === null) return undefined
    const now = this.now()
    const day = dayKey(now)
    const entry = this.usage.get(permission.id)
    const used = entry?.day === day ? entry.tokens : 0
    if (used < limit) return undefined
    const resetAt = nextDayStart(now)
    const retryAfterMs = Math.max(1, resetAt - now)
    return {
      message: `daily token limit reached; resets at ${new Date(resetAt).toISOString()}`,
      code: 'QUOTA',
      providerRetryAfterMs: retryAfterMs,
      providerRetryAfterSource: 'daily-limit',
    }
  }

  private recordUsage(permissionId: string, usage: TokenUsage): void {
    const tokens = usageTokens(usage)
    if (tokens <= 0) return
    const day = dayKey(this.now())
    const entry = this.usage.get(permissionId)
    if (entry?.day === day) entry.tokens += tokens
    else this.usage.set(permissionId, { day, tokens })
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

  private async handleAccessEvent(event: StickAccessEvent): Promise<void> {
    if (event.type === 'revoked' || event.type === 'grant-expired') {
      await this.removePermissionsWhere(permission =>
        permission.stickId === event.grant.stickId && permission.machineId === event.grant.machineId)
      return
    }
    if (event.type === 'stick-blocked') {
      await this.removePermissionsWhere(permission => permission.stickId === event.stickId)
    }
  }

  private async removePermissionsWhere(predicate: (permission: ModelPermission) => boolean): Promise<void> {
    let permissions: readonly ModelPermission[]
    try {
      permissions = this.store.list()
    } catch {
      return
    }
    const ids = permissions.filter(predicate).map(permission => permission.id)
    if (ids.length === 0) return
    try {
      const removed = await this.store.removeMany(ids)
      for (const permission of removed) this.usage.delete(permission.id)
      this.cancelRequestsForPermissions(ids, 'MODEL_NOT_PERMITTED', 'model permission was removed')
      this.emitChanged()
      this.pushLists()
    } catch {
      // A damaged store stays untouched and fails closed.
    }
  }

  private emitChanged(): void {
    const event: SharedModelEvent = { type: 'permissions-changed' }
    this.emitEvent(event)
    this.ctx.emit('llm-shared/changed', event)
  }

  private async sendError(writer: StreamWriter, failure: LlmFailure): Promise<void> {
    try {
      await writer.send({ type: 'error', failure: sanitizeFailure(failure, this.redact) })
    } catch {
      // The stream may already be closed.
    }
  }
}

export default SharedModelBroker
