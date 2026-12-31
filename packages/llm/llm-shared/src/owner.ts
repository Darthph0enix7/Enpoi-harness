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
  encodeLeaseServerMessage,
  encodeModelWireMessage,
  isSharedProviderId,
  MAX_MODEL_IMAGE_MESSAGE_BYTES,
  MAX_MODEL_LINK_BUFFER_BYTES,
  MAX_MODEL_MESSAGE_BYTES,
  MAX_MODEL_LIST_BYTES,
  MAX_MODEL_REQUEST_BYTES,
  MAX_MODEL_RUNNING_REQUESTS,
  MAX_SEARCH_CONTENT_LENGTH,
  MAX_SEARCH_MESSAGE_BYTES,
  MAX_SEARCH_PUBLISHED_AT_LENGTH,
  MAX_SEARCH_RUNNING_PER_STICK,
  MAX_SEARCH_SNIPPET_LENGTH,
  MAX_SEARCH_SOURCES,
  MAX_SEARCH_SUMMARY_LENGTH,
  MAX_SEARCH_TITLE_LENGTH,
  MAX_SEARCH_URL_LENGTH,
  MAX_SEARCHES_PER_MINUTE,
  MODEL_REQUEST_DEADLINE_MS,
  MODEL_STREAM_KIND,
  ModelProtocolError,
  parseLeaseClientMessage,
  parseModelHeader,
  parseModelImageMessage,
  parseModelRequestMessage,
  parseModelSearchMessage,
  publicChunk,
  publicFailure,
  SEARCH_RATE_WINDOW_MS,
  SEARCH_TIMEOUT_MS,
  WireLineReader,
  type LeaseEndReason,
  type LeaseServerMessage,
  type LeaseStateInfo,
  type ModelPermission,
  type ModelWireMessage,
  type OfferableModel,
  type SetModelPermissionInput,
  type SharedModelInfo,
  type SharedModelRequest,
  type SharedSearchRequest,
  type SharedSearchResult,
  type SharedSearchSource,
  type WireBufferBudget,
} from './protocol.ts'
import { ModelPermissionStore, ModelUsageStore, type StoreWrite } from './permissions.ts'
import { LeaseManager, type Lease } from './lease.ts'
import {
  resolveLeaseModels as resolveModelsFromConfig,
  SharingConfigStore,
  SharingPasswordStore,
  SharingTriesStore,
  type ResolvedLeaseModel,
  type SharingDefaultSelector,
  type SharingWrite,
  type SharedModelRef,
} from './sharing.ts'
import type { SharedModelEventView, SharingStatusView } from './remote-types.ts'

/** Owner-side service that serves approved stream kinds. */
export interface ApprovedStreamHost {
  serveApproved(kind: string, handler: (stream: LinkStream, grant: SignedGrant, link: SecureLink) => Promise<void>): () => void
  /** Current grants, when the host can list them. */
  listGrants?(): readonly SignedGrant[]
}

/** Owner-side change event. */
export type SharedModelEvent = SharedModelEventView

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
  /** Sharing password file path; defaults beside the permission file. */
  readonly passwordPath?: string
  /** Sharing try counter file path; defaults beside the permission file. */
  readonly triesPath?: string
  /** Sharing configuration file path; defaults beside the permission file. */
  readonly configPath?: string
  /** Password write seam for tests. */
  readonly passwordWrite?: SharingWrite
  /** Try counter write seam for tests. */
  readonly triesWrite?: SharingWrite
  /** Sharing configuration write seam for tests. */
  readonly configWrite?: SharingWrite
  /** Monotonic clock for lease timeouts; default `performance.now`. */
  readonly monoNow?: () => number
  /** Idle timeout without a request while no task is running. */
  readonly leaseIdleTimeoutMs?: number
  /** Hard limit without any request, even while a task is running. */
  readonly leaseHardIdleLimitMs?: number
  /** Time a lost link may be resumed. */
  readonly leaseLinkLossGraceMs?: number
  /** Lease timer tick; 0 disables the timer. */
  readonly leaseTickMs?: number
  /** Resume key factory for tests. */
  readonly resumeKeyFactory?: () => string
  /** Time allowed for one server-side search, in milliseconds. */
  readonly searchTimeoutMs?: number
  /** Maximum searches running at once for one stick. */
  readonly maxSearchRunningPerStick?: number
  /** Maximum searches accepted for one stick in one rate window. */
  readonly maxSearchesPerMinute?: number
  /** Rate-limit window for searches per stick, in milliseconds. */
  readonly searchRateWindowMs?: number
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
}

interface ActiveRequest {
  readonly permissionId?: string
  readonly leaseId?: string
  readonly route: { readonly provider: string; readonly model: string }
  readonly link: SecureLink
  readonly stream: LinkStream
  readonly abort: AbortController
  readonly writer: StreamWriter
  readonly estimatedInput: number
  cancelCode?: string
  cancelMessage?: string
}

interface ActiveSearch {
  readonly leaseId: string
  readonly stickId: string
  readonly stream: LinkStream
  readonly abort: AbortController
  cancelCode?: string
  cancelMessage?: string
}

interface SearchUsage {
  running: number
  timestamps: number[]
}

/** Minimal shape of the optional server web seam. */
interface ServerWebRuntime {
  searchReady(llmProvider?: string): Promise<boolean>
  listProviders?(): { readonly search: readonly unknown[] }
  search(request: { readonly query: string; readonly maxResults?: number }, signal?: AbortSignal): Promise<{
    readonly content?: string
    readonly sources: readonly {
      readonly url: string
      readonly title?: string
      readonly snippet?: string
      readonly summary?: string
      readonly publishedAt?: string
    }[]
    readonly truncated: boolean
  }>
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function boundedSearchText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, ' ')
  if (cleaned.length === 0) return undefined
  return cleaned.slice(0, max)
}

function sanitizeSearchResult(result: unknown, maxResults: number | undefined): SharedSearchResult {
  const record = result !== null && typeof result === 'object' ? result as Record<string, unknown> : {}
  const limit = Math.min(maxResults ?? MAX_SEARCH_SOURCES, MAX_SEARCH_SOURCES)
  const sources: SharedSearchSource[] = []
  const rawSources = Array.isArray(record.sources) ? record.sources : []
  for (const raw of rawSources) {
    if (sources.length >= limit) break
    if (raw === null || typeof raw !== 'object') continue
    const source = raw as Record<string, unknown>
    const url = source.url
    if (typeof url !== 'string' || url.length === 0 || url.length > MAX_SEARCH_URL_LENGTH) continue
    if (/[\u0000-\u001f\u007f]/u.test(url)) continue
    if (!isHttpUrl(url)) continue
    const title = boundedSearchText(source.title, MAX_SEARCH_TITLE_LENGTH)
    const snippet = boundedSearchText(source.snippet, MAX_SEARCH_SNIPPET_LENGTH)
    const summary = boundedSearchText(source.summary, MAX_SEARCH_SUMMARY_LENGTH)
    const publishedAt = boundedSearchText(source.publishedAt, MAX_SEARCH_PUBLISHED_AT_LENGTH)
    sources.push({
      url,
      ...title === undefined ? {} : { title },
      ...snippet === undefined ? {} : { snippet },
      ...summary === undefined ? {} : { summary },
      ...publishedAt === undefined ? {} : { publishedAt },
    })
  }
  const content = boundedSearchText(record.content, MAX_SEARCH_CONTENT_LENGTH)
  let safe: SharedSearchResult = {
    ...content === undefined ? {} : { content },
    sources,
    truncated: record.truncated === true || sources.length < rawSources.length,
  }
  while (safe.sources.length > 0
    && Buffer.byteLength(JSON.stringify({ type: 'search-result', result: safe }), 'utf8') > MAX_SEARCH_MESSAGE_BYTES) {
    safe = { ...safe, sources: safe.sources.slice(0, -1), truncated: true }
  }
  return safe
}

interface ListSubscriber {
  readonly stream: LinkStream
  readonly grant: SignedGrant
  readonly link: SecureLink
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
    return this.sendBytes(encodeModelWireMessage(message))
  }

  sendLease(message: LeaseServerMessage): Promise<void> {
    return this.sendBytes(encodeLeaseServerMessage(message))
  }

  private sendBytes(bytes: Uint8Array): Promise<void> {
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
  private readonly passwordStore: SharingPasswordStore
  private readonly triesStore: SharingTriesStore
  private readonly configStore: SharingConfigStore
  private readonly leaseManager: LeaseManager
  private readonly stickHashLocks = new Map<string, Promise<void>>()
  private readonly endedReasons = new Map<string, LeaseEndReason>()
  private readonly now: () => number
  private readonly emitEvent: (event: SharedModelEvent) => void
  private readonly requestDeadlineMs: number
  private readonly maxRunningRequests: number
  private readonly maxLinkBufferBytes: number
  private readonly monoNow: () => number
  private readonly searchTimeoutMs: number
  private readonly maxSearchRunningPerStick: number
  private readonly maxSearchesPerMinute: number
  private readonly searchRateWindowMs: number
  private readonly activeRequests = new Set<ActiveRequest>()
  private readonly activeSearches = new Set<ActiveSearch>()
  private readonly searchUsage = new Map<string, SearchUsage>()
  private readonly searchCapableLinks = new WeakMap<SecureLink, boolean>()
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
    this.monoNow = config.monoNow ?? (() => performance.now())
    this.searchTimeoutMs = config.searchTimeoutMs ?? SEARCH_TIMEOUT_MS
    this.maxSearchRunningPerStick = config.maxSearchRunningPerStick ?? MAX_SEARCH_RUNNING_PER_STICK
    this.maxSearchesPerMinute = config.maxSearchesPerMinute ?? MAX_SEARCHES_PER_MINUTE
    this.searchRateWindowMs = config.searchRateWindowMs ?? SEARCH_RATE_WINDOW_MS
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
    const sharingDir = dirname(storePath)
    this.passwordStore = new SharingPasswordStore({
      path: config.passwordPath ?? join(sharingDir, 'sharing-password.json'),
      ...config.passwordWrite === undefined ? {} : { write: config.passwordWrite },
    })
    this.triesStore = new SharingTriesStore({
      path: config.triesPath ?? join(sharingDir, 'sharing-tries.json'),
      ...config.triesWrite === undefined ? {} : { write: config.triesWrite },
    })
    this.configStore = new SharingConfigStore({
      path: config.configPath ?? join(sharingDir, 'sharing-config.json'),
      ...config.configWrite === undefined ? {} : { write: config.configWrite },
    })
    this.leaseManager = new LeaseManager({
      ...config.monoNow === undefined ? {} : { monoNow: config.monoNow },
      ...config.leaseIdleTimeoutMs === undefined ? {} : { idleTimeoutMs: config.leaseIdleTimeoutMs },
      ...config.leaseHardIdleLimitMs === undefined ? {} : { hardIdleLimitMs: config.leaseHardIdleLimitMs },
      ...config.leaseLinkLossGraceMs === undefined ? {} : { linkLossGraceMs: config.leaseLinkLossGraceMs },
      ...config.leaseTickMs === undefined ? {} : { tickMs: config.leaseTickMs },
      ...config.resumeKeyFactory === undefined ? {} : { resumeKeyFactory: config.resumeKeyFactory },
      onEnded: (lease, reason) => { this.handleLeaseEnded(lease, reason) },
      onChanged: () => { this.pushLists() },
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
   * @param only - read just this provider.
   * @returns plain model metadata.
   */
  async listOfferableModels(only?: string): Promise<readonly OfferableModel[]> {
    const llm = this.llm()
    const offerable: OfferableModel[] = []
    for (const provider of llm.listProviders()) {
      if (isSharedProviderId(provider.id) || (only !== undefined && provider.id !== only)) continue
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
    this.leaseManager.endAll('shutdown')
    this.leaseManager.dispose()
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
    for (const active of [...this.activeSearches]) {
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
      await this.handleListStream(stream, grant, link, writer)
      return
    }
    if (header.op === 'image') {
      await this.handleImageStream(stream, link, writer)
      return
    }
    if (header.op === 'lease') {
      await this.handleLeaseStream(stream, grant, link, writer)
      return
    }
    if (header.op === 'search') {
      await this.handleSearchStream(stream, grant, link, writer)
      return
    }
    await this.handleRequestStream(stream, grant, link, writer)
  }

  private async handleListStream(
    stream: LinkStream,
    grant: SignedGrant,
    link: SecureLink,
    writer: StreamWriter,
  ): Promise<void> {
    const subscriber: ListSubscriber = { stream, grant, link, writer, dirty: true, sending: false, closed: false }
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
        const models = await this.sharedModelsFor(subscriber.grant, subscriber.link)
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

  private async sharedModelsFor(grant: SignedGrant, link: SecureLink): Promise<readonly SharedModelInfo[]> {
    let permissions: readonly ModelPermission[]
    try {
      permissions = this.listPermissions()
    } catch {
      permissions = []
    }
    const llm = this.ctx.get('llm')
    if (llm === undefined) return []
    const providers = new Set(llm.listProviders().map(provider => provider.id))
    const models = new Map<string, SharedModelInfo>()
    const lease = this.leaseManager.findForGrant(grant, link)
    if (lease !== undefined) {
      for (const model of lease.models) {
        if (!models.has(model.model)) models.set(model.model, model.info)
      }
    }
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

  private async handleSearchStream(
    stream: LinkStream,
    grant: SignedGrant,
    link: SecureLink,
    writer: StreamWriter,
  ): Promise<void> {
    const state = this.linkState(link)
    let request: SharedSearchRequest
    try {
      const line = await readSingleLine(
        stream,
        MAX_SEARCH_MESSAGE_BYTES,
        MAX_SEARCH_MESSAGE_BYTES,
        state.budget,
        this.requestDeadlineMs,
        'model search',
      )
      request = parseModelSearchMessage(line)
    } catch {
      await this.sendError(writer, { message: 'invalid search request', code: 'INVALID_REQUEST' })
      return
    }
    const lease = this.leaseManager.findForGrant(grant, link)
    if (lease === undefined || lease.runId !== request.runId) {
      await this.sendError(writer, { message: 'sharing lease ended', code: 'LEASE_ENDED' })
      return
    }
    const limitError = this.reserveSearch(grant.stickId)
    if (limitError !== undefined) {
      await this.sendError(writer, limitError)
      return
    }
    const web = this.ctx.get('web') as ServerWebRuntime | undefined
    if (web === undefined) {
      this.releaseSearch(grant.stickId)
      await this.sendError(writer, { message: 'web search is not available', code: 'SEARCH_UNAVAILABLE' })
      return
    }
    const controller = new AbortController()
    const onAbort = (): void => {
      controller.abort(stream.signal.reason ?? new Error('stream cancelled'))
    }
    if (stream.signal.aborted) onAbort()
    else stream.signal.addEventListener('abort', onAbort, { once: true })
    const active: ActiveSearch = {
      leaseId: lease.leaseId,
      stickId: grant.stickId,
      stream,
      abort: controller,
    }
    this.activeSearches.add(active)
    this.leaseManager.beginRequest(lease.leaseId)
    this.leaseManager.touchRequest(grant.stickId)
    const timeoutState = { timedOut: false }
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timeoutState.timedOut = true
        controller.abort(new Error('search timed out'))
        reject(new Error('search timed out'))
      }, this.searchTimeoutMs)
      timer.unref()
    })
    try {
      const result = await Promise.race([
        web.search({
          query: request.query,
          ...request.maxResults === undefined ? {} : { maxResults: request.maxResults },
        }, controller.signal),
        timeout,
      ])
      const cancelled = this.searchCancelMessage(active)
      if (cancelled !== undefined) {
        if (!stream.signal.aborted) {
          await this.sendError(writer, { message: cancelled, code: active.cancelCode ?? 'LEASE_ENDED' })
        }
        return
      }
      if (timeoutState.timedOut) {
        if (!stream.signal.aborted) await this.sendError(writer, { message: 'search timed out', code: 'TIMEOUT' })
        return
      }
      if (stream.signal.aborted) return
      const safe = sanitizeSearchResult(result, request.maxResults)
      await writer.send({ type: 'search-result', result: safe })
    } catch {
      const cancelled = this.searchCancelMessage(active)
      if (cancelled !== undefined) {
        if (!stream.signal.aborted) {
          await this.sendError(writer, { message: cancelled, code: active.cancelCode ?? 'LEASE_ENDED' })
        }
      } else if (timeoutState.timedOut) {
        if (!stream.signal.aborted) await this.sendError(writer, { message: 'search timed out', code: 'TIMEOUT' })
      } else if (!stream.signal.aborted) {
        this.ctx.logger.warn('llm-shared: web search failed')
        await this.sendError(writer, { message: 'web search failed', code: 'SEARCH_FAILED' })
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      stream.signal.removeEventListener('abort', onAbort)
      this.activeSearches.delete(active)
      this.leaseManager.endRequest(lease.leaseId)
      this.releaseSearch(grant.stickId)
      try { stream.end() } catch { /* stream may already be closed */ }
    }
  }

  private searchCancelMessage(active: ActiveSearch): string | undefined {
    return active.cancelMessage
  }

  private reserveSearch(stickId: string): LlmFailure | undefined {
    const now = this.monoNow()
    let usage = this.searchUsage.get(stickId)
    if (usage === undefined) {
      usage = { running: 0, timestamps: [] }
      this.searchUsage.set(stickId, usage)
    }
    usage.timestamps = usage.timestamps.filter(time => now - time < this.searchRateWindowMs)
    if (usage.running >= this.maxSearchRunningPerStick) {
      return { message: 'too many running searches', code: 'RATE_LIMIT', providerRetryAfterMs: 1000 }
    }
    if (usage.timestamps.length >= this.maxSearchesPerMinute) {
      const oldest = usage.timestamps[0] ?? now
      const retryAfterMs = Math.max(1, this.searchRateWindowMs - (now - oldest))
      return { message: 'search rate limit reached', code: 'RATE_LIMIT', providerRetryAfterMs: retryAfterMs }
    }
    usage.running += 1
    usage.timestamps.push(now)
    return undefined
  }

  private releaseSearch(stickId: string): void {
    const usage = this.searchUsage.get(stickId)
    if (usage === undefined) return
    usage.running = Math.max(0, usage.running - 1)
    if (usage.running === 0 && this.leaseManager.get(stickId) === undefined) this.searchUsage.delete(stickId)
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

      const lease = this.leaseManager.findForGrant(grant, link)
      const leaseModel = lease?.models.find(model => model.model === request.model)
      let permission: ModelPermission | undefined
      let route: { readonly provider: string; readonly model: string }
      if (lease !== undefined && leaseModel !== undefined) {
        route = { provider: leaseModel.provider, model: leaseModel.model }
        this.leaseManager.touchRequest(grant.stickId)
      } else {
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
        route = { provider: permission.provider, model: permission.model }
      }
      const estimatedInput = estimateRequestTokens(request)
      if (permission !== undefined) {
        const limitError = this.checkDailyLimit(permission)
        if (limitError !== undefined) {
          await this.sendError(writer, limitError)
          return
        }
      }

      let messages: RequestMessage[]
      try {
        messages = this.prepareMessages(request.messages, route, state)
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
      const leaseId = lease !== undefined && leaseModel !== undefined ? lease.leaseId : undefined
      const active: ActiveRequest = {
        ...permission === undefined ? {} : { permissionId: permission.id },
        ...leaseId === undefined ? {} : { leaseId },
        route,
        link,
        stream,
        abort: controller,
        writer,
        estimatedInput,
      }
      this.activeRequests.add(active)
      if (leaseId !== undefined) this.leaseManager.beginRequest(leaseId)
      let lastUsage: TokenUsage | undefined
      let outputChars = 0
      let finished = false
      let failed = false
      let usageRecorded = false
      const record = async (): Promise<void> => {
        if (usageRecorded) return
        usageRecorded = true
        if (permission === undefined) return
        // A request the provider refused before any output cost nothing.
        const refused = failed && outputChars === 0 && active.cancelMessage === undefined && !stream.signal.aborted
        const tokens = lastUsage !== undefined
          ? usageTokens(lastUsage)
          : refused ? 0 : estimatedInput + Math.ceil(outputChars / 4)
        await this.recordUsage(permission.id, tokens)
      }
      try {
        const options: GenerateOptions = {
          provider: route.provider,
          model: route.model,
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
              this.logFailure(chunk.reason.failure, route)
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
        if (leaseId !== undefined) this.leaseManager.endRequest(leaseId)
        await record()
        try { stream.end() } catch { /* stream may already be closed */ }
      }
    } finally {
      state.runningRequests -= 1
    }
  }

  private prepareMessages(
    messages: readonly RequestMessage[],
    route: { readonly provider: string; readonly model: string },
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
          source: { kind: 'model' as const, provider: route.provider, model: route.model },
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
      if (active.permissionId === undefined || !wanted.has(active.permissionId)) continue
      if (active.cancelMessage !== undefined) continue
      active.cancelCode = code
      active.cancelMessage = message
      active.abort.abort(new Error(message))
    }
  }

  private cancelRequestsForLease(leaseId: string, reason: LeaseEndReason): void {
    const message = `sharing lease ended (${reason})`
    for (const active of this.activeRequests) {
      if (active.leaseId !== leaseId) continue
      if (active.cancelMessage !== undefined) continue
      active.cancelCode = 'LEASE_ENDED'
      active.cancelMessage = message
      active.abort.abort(new Error(message))
    }
    for (const active of this.activeSearches) {
      if (active.leaseId !== leaseId) continue
      if (active.cancelMessage !== undefined) continue
      active.cancelCode = 'LEASE_ENDED'
      active.cancelMessage = message
      active.abort.abort(new Error(message))
    }
  }

  private handleLeaseEnded(lease: Lease, reason: LeaseEndReason): void {
    this.endedReasons.set(lease.stickId, reason)
    this.cancelRequestsForLease(lease.leaseId, reason)
    const usage = this.searchUsage.get(lease.stickId)
    if (usage !== undefined && usage.running === 0) this.searchUsage.delete(lease.stickId)
    this.pushLists()
    this.emitSharingChanged()
  }

  private async handleAccessEvent(event: StickAccessEventView): Promise<void> {
    try {
      if (event.type === 'revoked' || event.type === 'grant-expired') {
        this.leaseManager.endForGrant(event.grant.grantId, 'revoked')
        await this.removePermissionsWhere(permission => permission.grantId === event.grant.grantId)
        return
      }
      if (event.type === 'stick-blocked') {
        this.leaseManager.endForStick(event.stickId, 'revoked')
        await this.removePermissionsWhere(permission => permission.stickId === event.stickId)
        return
      }
      if (event.type === 'approved') {
        this.leaseManager.endWhere(lease =>
          lease.stickId === event.grant.stickId
          && lease.machineId === event.grant.machineId
          && lease.grantId !== event.grant.grantId, 'grant-changed')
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

  private async handleLeaseStream(
    stream: LinkStream,
    grant: SignedGrant,
    link: SecureLink,
    writer: StreamWriter,
  ): Promise<void> {
    const state = this.linkState(link)
    let message
    try {
      const line = await readSingleLine(
        stream,
        MAX_MODEL_MESSAGE_BYTES,
        MAX_MODEL_MESSAGE_BYTES,
        state.budget,
        this.requestDeadlineMs,
        'lease message',
      )
      message = parseLeaseClientMessage(line)
    } catch (error) {
      await this.sendLease(writer, {
        type: 'lease-error',
        code: 'invalid-request',
        message: error instanceof Error ? error.message : 'invalid lease message',
      })
      return
    }
    try {
      switch (message.type) {
        case 'lease-status':
          await this.sendLease(writer, { type: 'lease-state', state: await this.leaseStateFor(grant, link) })
          return
        case 'lease-capabilities':
          this.searchCapableLinks.set(link, message.search)
          await this.sendLease(writer, { type: 'lease-state', state: await this.leaseStateFor(grant, link) })
          return
        case 'lease-signin':
          await this.sendLease(writer, await this.signInLease(grant, link, message.runId, message.password))
          return
        case 'lease-resume':
          await this.sendLease(writer, await this.resumeLease(grant, link, message.runId, message.resumeKey))
          return
        case 'lease-end':
          if (this.leaseManager.findForGrant(grant, link) !== undefined) this.leaseManager.end(grant.stickId, message.reason)
          await this.sendLease(writer, { type: 'lease-ended', reason: message.reason })
          return
        case 'lease-task':
          if (this.leaseManager.findForGrant(grant, link) !== undefined) {
            this.leaseManager.setTaskRunning(grant.stickId, message.running)
          }
          await this.sendLease(writer, { type: 'lease-state', state: await this.leaseStateFor(grant, link) })
          return
      }
    } catch {
      await this.sendLease(writer, { type: 'lease-error', code: 'failed', message: 'lease action failed' })
    }
  }

  private async leaseStateFor(grant: SignedGrant, link: SecureLink): Promise<LeaseStateInfo> {
    const tries = this.triesStore.get(grant.stickId)
    const activeLease = this.leaseManager.findForGrant(grant, link)
    const endedReason = this.endedReasons.get(grant.stickId)
    const search = this.searchCapableLinks.get(link) === true ? await this.serverSearchReady() : undefined
    return {
      configured: this.passwordStore.configured,
      locked: tries.locked,
      triesLeft: tries.triesLeft,
      active: activeLease !== undefined,
      models: activeLease !== undefined ? activeLease.models.map(model => model.info) : [],
      ...endedReason === undefined ? {} : { endedReason },
      ...search === undefined ? {} : { search },
    }
  }

  private async serverSearchReady(): Promise<boolean> {
    const web = this.ctx.get('web') as ServerWebRuntime | undefined
    if (web === undefined) return false
    try {
      const providers = web.listProviders?.().search
      if (providers !== undefined && providers.length === 0) return false
      return await web.searchReady()
    } catch {
      return false
    }
  }

  private async signInLease(
    grant: SignedGrant,
    link: SecureLink,
    runId: string,
    password: string,
  ): Promise<LeaseServerMessage> {
    return await this.withStickHashLock(grant.stickId, async () => {
      const tries = this.triesStore.get(grant.stickId)
      if (tries.locked) {
        return {
          type: 'lease-error',
          code: 'locked',
          message: 'sharing is locked for this stick',
          triesLeft: 0,
          locked: true,
        }
      }
      const snapshot = this.passwordStore.snapshot()
      if (!snapshot.configured) {
        return { type: 'lease-error', code: 'not-configured', message: 'sharing is not set up on the server' }
      }
      const ok = await this.passwordStore.verify(password)
      if (!this.passwordStore.isCurrent(snapshot.generation)) {
        return { type: 'lease-error', code: 'not-configured', message: 'sharing is not set up on the server' }
      }
      if (!ok) {
        const next = await this.triesStore.recordFailure(grant.stickId)
        return {
          type: 'lease-error',
          code: next.locked ? 'locked' : 'wrong-password',
          message: next.locked ? 'sharing is locked for this stick' : 'wrong sharing password',
          triesLeft: next.triesLeft,
          locked: next.locked,
        }
      }
      try { await this.triesStore.reset(grant.stickId) } catch { /* the old count stays, which is the safe side */ }
      const models = await this.resolveSharedModels()
      if (!this.passwordStore.isCurrent(snapshot.generation)) {
        return { type: 'lease-error', code: 'not-configured', message: 'sharing is not set up on the server' }
      }
      if (models.length === 0) {
        return { type: 'lease-error', code: 'not-configured', message: 'no shared models are configured on the server' }
      }
      const lease = this.leaseManager.create({
        stickId: grant.stickId,
        machineId: grant.machineId,
        grantId: grant.grantId,
        runId,
        link,
        models,
      })
      this.endedReasons.delete(grant.stickId)
      this.emitSharingChanged()
      const search = this.searchCapableLinks.get(link) === true ? await this.serverSearchReady() : undefined
      return {
        type: 'lease-granted',
        leaseId: lease.leaseId,
        resumeKey: lease.resumeKey,
        runId,
        models: models.map(model => model.info),
        ...search === undefined ? {} : { search },
      }
    })
  }

  private async resumeLease(
    grant: SignedGrant,
    link: SecureLink,
    runId: string,
    resumeKey: string,
  ): Promise<LeaseServerMessage> {
    const result = this.leaseManager.resume({
      stickId: grant.stickId,
      machineId: grant.machineId,
      grantId: grant.grantId,
      runId,
      resumeKey,
      link,
    })
    if (!result.ok) {
      return { type: 'lease-error', code: 'resume-failed', message: 'the sharing lease could not be resumed' }
    }
    this.endedReasons.delete(grant.stickId)
    this.emitSharingChanged()
    const search = this.searchCapableLinks.get(link) === true ? await this.serverSearchReady() : undefined
    return {
      type: 'lease-granted',
      leaseId: result.lease.leaseId,
      resumeKey: result.lease.resumeKey,
      runId,
      models: result.lease.models.map(model => model.info),
      ...search === undefined ? {} : { search },
    }
  }

  private withStickHashLock<T>(stickId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.stickHashLocks.get(stickId) ?? Promise.resolve()
    const next = previous.then(fn, fn)
    const tail = next.then(() => undefined, () => undefined)
    this.stickHashLocks.set(stickId, tail)
    void tail.finally(() => {
      if (this.stickHashLocks.get(stickId) === tail) this.stickHashLocks.delete(stickId)
    })
    return next
  }

  private async resolveSharedModels(): Promise<readonly ResolvedLeaseModel[]> {
    if (!this.passwordStore.configured) return []
    let offerable: readonly OfferableModel[]
    try {
      offerable = await this.listOfferableModels()
    } catch {
      return []
    }
    return resolveModelsFromConfig(this.configStore.get(), offerable)
  }

  private async applySharingConfigChange(): Promise<void> {
    const models = await this.resolveSharedModels()
    if (models.length === 0) this.leaseManager.endAll('sharing-removed')
    else {
      this.leaseManager.updateAllModels(models)
      const shared = new Set(models.map(model => `${model.provider}\u0000${model.model}`))
      for (const active of this.activeRequests) {
        if (active.leaseId === undefined || active.cancelMessage !== undefined) continue
        if (shared.has(`${active.route.provider}\u0000${active.route.model}`)) continue
        active.cancelCode = 'MODEL_NOT_PERMITTED'
        active.cancelMessage = 'the model is no longer shared'
        active.abort.abort(new Error(active.cancelMessage))
      }
    }
    this.pushLists()
    this.emitSharingChanged()
  }

  /**
   * Safe owner-side sharing status. Never includes the password hash or a resume key.
   * @returns password state, configuration, resolved models, locked sticks, and leases.
   */
  async sharingStatus(): Promise<SharingStatusView> {
    const config = this.configStore.get()
    const passwordSet = this.passwordStore.configured
    let resolved: readonly ResolvedLeaseModel[] = []
    if (passwordSet) {
      try {
        resolved = await this.resolveSharedModels()
      } catch {
        resolved = []
      }
    }
    return {
      passwordSet,
      passwordDamaged: this.passwordStore.isDamaged,
      configDamaged: this.configStore.isDamaged,
      defaultSelector: config.default,
      sharedModels: config.models,
      resolvedModels: resolved.map(model => model.info),
      lockedSticks: this.triesStore.list(),
      leases: this.leaseManager.list(),
    }
  }

  /**
   * Set or replace the sharing password and end every lease.
   * @param password - new password, at least 8 characters.
   * @returns the new safe status.
   */
  async setSharingPassword(password: string): Promise<SharingStatusView> {
    await this.passwordStore.set(password)
    this.leaseManager.endAll('password-changed')
    this.emitSharingChanged()
    return await this.sharingStatus()
  }

  /**
   * Remove the sharing password and end every lease.
   * @returns the new safe status.
   */
  async removeSharingPassword(): Promise<SharingStatusView> {
    // Sharing ends even when the stored hash cannot be deleted.
    try {
      await this.passwordStore.remove()
    } finally {
      this.leaseManager.endAll('sharing-removed')
      this.emitSharingChanged()
    }
    return await this.sharingStatus()
  }

  /**
   * Change the data-driven default shared model.
   * @param selector - family, exact model, or none.
   * @returns the new safe status.
   */
  async setSharingDefault(selector: SharingDefaultSelector): Promise<SharingStatusView> {
    await this.configStore.setDefault(selector)
    await this.applySharingConfigChange()
    return await this.sharingStatus()
  }

  /**
   * Replace the explicit shared-model list.
   * @param models - provider/model pairs.
   * @returns the new safe status.
   */
  async setSharedModels(models: readonly SharedModelRef[]): Promise<SharingStatusView> {
    await this.configStore.setModels(models)
    await this.applySharingConfigChange()
    return await this.sharingStatus()
  }

  /**
   * Unlock sharing for one stick after five wrong tries.
   * @param stickId - stick device id.
   * @returns the new safe status.
   */
  async unlockStickSharing(stickId: string): Promise<SharingStatusView> {
    await this.triesStore.reset(stickId)
    this.emitSharingChanged()
    return await this.sharingStatus()
  }

  private async sendLease(writer: StreamWriter, message: LeaseServerMessage): Promise<void> {
    try {
      await writer.sendLease(message)
    } catch {
      // The stream may already be closed.
    }
  }

  private emitChanged(): void {
    const event: SharedModelEvent = { type: 'permissions-changed' }
    this.emitEvent(event)
    this.ctx.emit('llm-shared/changed', event)
  }

  private emitSharingChanged(): void {
    const event: SharedModelEvent = { type: 'sharing-changed' }
    this.emitEvent(event)
    this.ctx.emit('llm-shared/changed', event)
  }

  private logFailure(failure: LlmFailure, route?: { readonly provider: string; readonly model: string }): void {
    this.ctx.logger.warn(
      'llm-shared: provider failure for %s/%s: %o',
      route?.provider ?? 'unknown',
      route?.model ?? 'unknown',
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
