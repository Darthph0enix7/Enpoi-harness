/**
 * Bounded, persisted idempotency receipts for `peer.selectModel`.
 *
 * A receipt maps one `(session, requestId)` to the canonical payload hash and
 * the value the host returned, so a caller retry replays the original answer
 * instead of appending a second selection. The document is machine-written
 * (`~/.dsh/peer-receipts.json`, 0600, atomic replacement) and bounded by an
 * LRU order, so an old host restart keeps exactly the receipts that still fit
 * the deployment limit.
 *
 * @module @deepseek-ai/dsh-api-peer/receipts
 */

import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { brandString } from '@deepseek-ai/dsh-brand'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  PeerAlias,
  PeerCreateRequest,
  PeerInputReceiptKind,
  PeerInputReceiptPhase,
  PeerModelSelection,
  PeerProfileSummary,
  PeerReadyDiagnostics,
  PeerPromptContentPart,
  PeerRequestId,
  PeerSelectModelValue,
} from './types.ts'
import { canonicalCreateJobTuple } from './job-bindings.ts'
import { PeerConfigError } from './pairings.ts'

/** Default machine-written idempotency receipt document for `peer.selectModel`. */
export const DEFAULT_RECEIPTS_PATH = dshHomePath('peer-receipts.json')

/** Default machine-written write-ahead receipt document for `peer.create` and `peer.prompt`. */
export const DEFAULT_INPUT_RECEIPTS_PATH = dshHomePath('peer-input-receipts.json')

const PRIVATE_MODE = 0o600
const DETERMINISTIC_SESSION_HEX_CHARS = 32
type ReceiptLoad = { readonly ok: true } | { readonly ok: false; readonly error: unknown }

function openReceiptFile(path: string): number | undefined {
  const windows = process.platform === 'win32'
  if (windows && lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
    throw new PeerConfigError(`peer receipt file ${path} must not be a symbolic link`)
  }
  let fd: number
  try {
    fd = openSync(path, windows ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (windows) {
    // Do not read through a link swapped into place between lstat and open.
    try {
      const link = lstatSync(path, { bigint: true })
      const file = fstatSync(fd, { bigint: true })
      if (!link.isFile() || link.dev !== file.dev || link.ino !== file.ino) {
        throw new PeerConfigError(`peer receipt file ${path} changed during open`)
      }
    } catch (error) {
      closeSync(fd)
      throw error
    }
  }
  return fd
}

/** One stored receipt: the request hash and the value the host returned. */
export interface PeerReceipt {
  /** Session id and caller request id, joined by {@link receiptKey}. */
  readonly key: string
  /** SHA-256 of the canonical request payload. */
  readonly hash: string
  /** The original successful `peer.selectModel` value. */
  readonly value: PeerSelectModelValue
  /** Epoch milliseconds the receipt was written. */
  readonly at: number
}

/**
 * Join a session id and request id into one receipt key.
 * @param sessionId - target session.
 * @param requestId - caller-minted request identity.
 * @returns the composite key the store persists.
 */
export function receiptKey(sessionId: string, requestId: string): string {
  return `${sessionId}\u0000${requestId}`
}

/**
 * Read-and-replay store for `peer.selectModel`, bounded and restart-safe.
 * Reads are in-memory; every write replaces the document atomically.
 */
export class PeerReceiptStore {
  private readonly entries = new Map<string, PeerReceipt>()
  private readonly unpersisted = new Set<string>()
  private loadResult: ReceiptLoad | undefined
  private writeChain: Promise<void> = Promise.resolve()

  /**
   * @param path - receipt document path; defaults to `~/.dsh/peer-receipts.json`.
   * @param limit - maximum retained receipts; the oldest entry is evicted first.
   */
  constructor(
    readonly path: string = DEFAULT_RECEIPTS_PATH,
    private readonly limit: number = 512,
  ) {}

  /**
   * Read one receipt and mark it most recently used.
   * @param key - composite key from {@link receiptKey}.
   * @returns the stored receipt, or `undefined` when this id was never seen.
   */
  get(key: string): PeerReceipt | undefined {
    this.ensureLoaded()
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry
  }

  /**
   * Whether a retained receipt has been durably flushed to disk.
   * @param key - composite key from {@link receiptKey}.
   * @returns true when the receipt is present and its atomic disk write succeeded.
   */
  isPersisted(key: string): boolean {
    this.ensureLoaded()
    return this.entries.has(key) && !this.unpersisted.has(key)
  }

  /**
   * Record one successful selection, evicting the least recently used entry
   * beyond the limit, then atomically rewrite the document.
   * @param key - composite key from {@link receiptKey}.
   * @param hash - canonical request payload hash.
   * @param value - the value the host returned for the original call.
   * @returns completion of the atomic rewrite.
   */
  async put(key: string, hash: string, value: PeerSelectModelValue): Promise<void> {
    this.ensureLoaded()
    this.entries.set(key, { key, hash, value, at: Date.now() })
    this.unpersisted.add(key)
    this.evictBeyondLimit()
    const snapshot: readonly PeerReceipt[] = [...this.entries.values()]
    const snapshotKeys = snapshot.map(entry => entry.key)
    const run = async (): Promise<void> => {
      await writeFileAtomic(
        this.path,
        `${JSON.stringify({ version: 1, receipts: snapshot }, undefined, 2)}\n`,
        { mode: PRIVATE_MODE, dirMode: 0o700 },
      )
      for (const writtenKey of snapshotKeys) this.unpersisted.delete(writtenKey)
    }
    const chained = this.writeChain.then(run, run)
    this.writeChain = chained.catch(() => undefined)
    return chained
  }

  private ensureLoaded(): void {
    if (this.loadResult === undefined) {
      try {
        this.load()
        this.loadResult = { ok: true }
      } catch (error) {
        this.loadResult = { ok: false, error }
      }
    }
    if (!this.loadResult.ok) throw this.loadResult.error
  }

  private load(): void {
    const fd = openReceiptFile(this.path)
    if (fd === undefined) return
    let raw: string
    try {
      if (!fstatSync(fd).isFile()) throw new PeerConfigError(`peer receipts ${this.path} must be a regular file`)
      raw = readFileSync(fd, 'utf8')
    } finally {
      closeSync(fd)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new PeerConfigError(`peer receipts ${this.path} must be JSON`)
    }
    let document: { readonly version?: unknown; readonly receipts?: unknown }
    if (typeof parsed === 'object' && parsed !== null) {
      document = parsed
    } else {
      throw new PeerConfigError(`peer receipts ${this.path} must be {version: 1, receipts: [...]}`)
    }
    if (document.version !== 1 || !Array.isArray(document.receipts)) {
      throw new PeerConfigError(`peer receipts ${this.path} must be {version: 1, receipts: [...]}`)
    }
    const entries = new Map<string, PeerReceipt>()
    for (const [index, entry] of document.receipts.entries()) {
      const receipt = readReceipt(entry, `${this.path}#receipts[${index}]`)
      if (entries.has(receipt.key)) throw new PeerConfigError(`peer receipts ${this.path} has a duplicate receipt key`)
      entries.set(receipt.key, receipt)
    }
    for (const [key, entry] of entries) this.entries.set(key, entry)
    // A document written by a higher limit keeps its newest entries only.
    this.evictBeyondLimit()
  }

  /** Drop least-recently-used entries until the document fits the limit. */
  private evictBeyondLimit(): void {
    for (const key of this.entries.keys()) {
      if (this.entries.size <= this.limit) break
      this.entries.delete(key)
      this.unpersisted.delete(key)
    }
  }
}

/** Validate one persisted receipt entry; a malformed entry fails host load. */
function readReceipt(value: unknown, subject: string): PeerReceipt {
  if (typeof value !== 'object' || value === null) {
    throw new PeerConfigError(`${subject} must be an object`)
  }
  const record = value as Record<string, unknown>
  const { key, hash, value: stored, at } = record
  if (typeof key !== 'string' || key.length === 0
    || typeof hash !== 'string' || hash.length === 0
    || typeof at !== 'number' || !Number.isSafeInteger(at)) {
    throw new PeerConfigError(`${subject} must carry key, hash, value, and at`)
  }
  if (typeof stored !== 'object' || stored === null) throw new PeerConfigError(`${subject}.value must be an object`)
  const { accepted, selected, previous, replayed, receiptPersisted } = stored as Record<string, unknown>
  if (accepted !== true || !isModelSelection(selected) || typeof replayed !== 'boolean'
    || (previous !== undefined && !isModelSelection(previous))
    || (receiptPersisted !== undefined && typeof receiptPersisted !== 'boolean')) {
    throw new PeerConfigError(`${subject}.value must carry a valid model selection receipt`)
  }
  return { key, hash, value: stored as PeerSelectModelValue, at }
}

function isModelSelection(value: unknown): value is PeerModelSelection {
  if (typeof value !== 'object' || value === null) return false
  const { provider, model, chain, reasoningEffort } = value as Record<string, unknown>
  return typeof provider === 'string' && typeof model === 'string'
    && (chain === undefined || typeof chain === 'string')
    && (reasoningEffort === undefined || typeof reasoningEffort === 'string')
}

/** One persisted write-ahead receipt for `peer.create` or `peer.prompt`. */
export interface PeerInputReceipt {
  /** Composite key from {@link inputReceiptKey}. */
  readonly key: string
  readonly kind: PeerInputReceiptKind
  readonly alias: PeerAlias
  readonly requestId: PeerRequestId
  /** SHA-256 of the canonical JSON of semantically relevant request fields; never carries prompt content. */
  readonly payloadHash: string
  /** Fresh boot identity of the host instance that accepted this request. */
  readonly instanceId: string
  readonly sessionId: SessionId
  readonly phase: PeerInputReceiptPhase
  readonly acceptedAt: number
  readonly finalizedAt?: number
  /** Recorded for `kind: 'create'` once finalized. */
  readonly created?: boolean
  /** Attested when a worker create finalized. */
  readonly profile?: PeerProfileSummary
  /** Bounded W10 snapshot captured at create acceptance. */
  readonly diagnostics?: PeerReadyDiagnostics
  /** Recorded for `kind: 'prompt'`. */
  readonly queued?: boolean
  /** Recorded for `kind: 'prompt'`; absent is legacy queue. */
  readonly mode?: 'queue' | 'steer'
  /** Recorded for `kind: 'prompt'`. */
  readonly hopCount?: number
  /** Job tuple observed when the prompt was accepted. */
  readonly job?: { readonly jobId: string, readonly fence: number, readonly expiresAt: number }
  /** True when `job` was observed at acceptance; false for an unbound prompt. */
  readonly jobObserved?: boolean
}

/** Input fields required to persist a write-ahead `'prepared'` input receipt. */
export interface PreparePeerInputReceipt {
  readonly kind: PeerInputReceiptKind
  readonly alias: PeerAlias
  readonly requestId: PeerRequestId
  readonly payloadHash: string
  readonly instanceId: string
  readonly sessionId: SessionId
  readonly acceptedAt: number
  readonly queued?: boolean
  readonly mode?: 'queue' | 'steer'
  readonly hopCount?: number
  readonly job?: { readonly jobId: string, readonly fence: number, readonly expiresAt: number }
  readonly jobObserved?: boolean
}

/** Input fields required to finalize a persisted input receipt after the side effect succeeds. */
export interface FinalizePeerInputReceipt {
  readonly kind: PeerInputReceiptKind
  readonly alias: PeerAlias
  readonly requestId: PeerRequestId
  readonly payloadHash: string
  readonly instanceId: string
  readonly sessionId: SessionId
  readonly finalizedAt: number
  readonly created?: boolean
  readonly profile?: PeerProfileSummary
  readonly diagnostics?: PeerReadyDiagnostics
  readonly queued?: boolean
  readonly mode?: 'queue' | 'steer'
  readonly hopCount?: number
  readonly job?: { readonly jobId: string, readonly fence: number, readonly expiresAt: number }
  readonly jobObserved?: boolean
}

/**
 * Join kind, pairing alias, and caller request id into one receipt store key.
 * @param kind - `'create'` or `'prompt'`.
 * @param alias - resolved pairing alias.
 * @param requestId - caller-minted request identity.
 * @returns the composite key persisted in `peer-input-receipts.json`.
 */
export function inputReceiptKey(kind: PeerInputReceiptKind, alias: string, requestId: string): string {
  return `${kind}\u0000${alias}\u0000${requestId}`
}

/**
 * Derive a deterministic Session id from `(alias, requestId)` so a `peer.create`
 * retry after a lost reply or crash resolves to the same Session.
 * @param alias - pairing alias owning the created Session.
 * @param requestId - caller-minted request identity.
 * @returns deterministic branded `SessionId` prefixed with `peer-`.
 */
export function deterministicCreateSessionId(alias: string, requestId: string): SessionId {
  const hex = createHash('sha256')
    .update(JSON.stringify([alias, requestId]))
    .digest('hex')
    .slice(0, DETERMINISTIC_SESSION_HEX_CHARS)
  return brandString<SessionId>(`peer-${hex}`)
}

/**
 * Canonical SHA-256 of the semantically relevant `peer.create` request fields.
 * @param alias - resolved pairing alias.
 * @param request - create request payload.
 * @returns lowercase hex SHA-256 digest.
 */
export function createPayloadHash(alias: string, request: PeerCreateRequest): string {
  return createHash('sha256')
    .update(JSON.stringify([
      'create',
      alias,
      request.sessionId ?? null,
      request.workspaceId ?? null,
      request.cwd ?? null,
      request.agentPreset ?? null,
      request.provider ?? null,
      request.model ?? null,
      request.chain ?? null,
      request.reasoningEffort ?? null,
      request.toolGroups === undefined ? null : {
        attach: request.toolGroups.attach ?? null,
        detach: request.toolGroups.detach ?? null,
      },
      request.systemAppend ?? null,
      request.persona ?? null,
      request.planMode ?? null,
      request.maxTotalTokens ?? null,
      ...(request.job === undefined ? [] : [canonicalCreateJobTuple(request.job)]),
    ]))
    .digest('hex')
}

/**
 * Canonical SHA-256 of a `peer.prompt` target session id and normalized content
 * parts. Never persists the prompt text itself.
 * @param sessionId - resolved target session id.
 * @param content - validated prompt parts.
 * @returns lowercase hex SHA-256 digest.
 */
export function promptPayloadHash(
  sessionId: string,
  content: readonly PeerPromptContentPart[],
  mode: 'queue' | 'steer' = 'queue',
): string {
  return createHash('sha256')
    .update(JSON.stringify([
      'prompt',
      sessionId,
      content.map(part => [part.type, part.text]),
      // Legacy/default queue keeps the historical hash; only steer is additive.
      ...(mode === 'steer' ? ['steer'] : []),
    ]))
    .digest('hex')
}

/**
 * Bounded, restart-safe write-ahead receipt store for `peer.create` and
 * `peer.prompt` (`~/.dsh/peer-input-receipts.json`, 0600, atomic replacement).
 */
export class PeerInputReceiptStore {
  private entries = new Map<string, PeerInputReceipt>()
  private loadResult: ReceiptLoad | undefined
  private writeChain: Promise<void> = Promise.resolve()

  /**
   * @param path - input receipt document path; defaults to `~/.dsh/peer-input-receipts.json`.
   * @param maxCount - maximum retained receipts; least recently used finalized receipt evicted first.
   * @param maxBytes - maximum serialized UTF-8 document size in bytes; prepared receipts are never evicted.
   */
  constructor(
    readonly path: string = DEFAULT_INPUT_RECEIPTS_PATH,
    private readonly maxCount: number = 1024,
    private readonly maxBytes: number = 1_048_576,
  ) {}

  /**
   * Attempt to open and validate the receipt document without throwing.
   * Used at host startup so a corrupt or unreadable store withholds the
   * dependent capabilities instead of crashing unrelated surfaces.
   * @returns `{ ok: true }` on success or `{ ok: false, error }` on failure.
   */
  tryOpen(): ReceiptLoad {
    if (this.loadResult !== undefined) return this.loadResult
    try {
      this.load()
      this.loadResult = { ok: true }
    } catch (error) {
      this.loadResult = { ok: false, error }
    }
    return this.loadResult
  }

  /**
   * Whether the store opened cleanly at host startup.
   * @returns true when the receipt store can serve and persist receipts.
   */
  isAvailable(): boolean {
    return this.loadResult?.ok !== false
  }

  /**
   * Read one receipt by `(kind, alias, requestId)` and promote it in LRU order.
   * @param kind - `'create'` or `'prompt'`.
   * @param alias - pairing alias.
   * @param requestId - caller-minted request identity.
   * @returns the retained receipt, or `undefined` when absent.
   */
  get(kind: PeerInputReceiptKind, alias: string, requestId: string): PeerInputReceipt | undefined {
    this.ensureLoaded()
    const key = inputReceiptKey(kind, alias, requestId)
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry
  }

  /**
   * Look up one receipt by `(alias, requestId)` with an optional `kind` filter.
   * @param alias - pairing alias.
   * @param requestId - caller-minted request identity.
   * @param kind - optional `'create' | 'prompt'` disambiguator.
   * @returns `{ receipt, ambiguous }` where `ambiguous` is true when both kinds exist and `kind` was omitted.
   */
  find(
    alias: string,
    requestId: string,
    kind?: PeerInputReceiptKind,
  ): { readonly receipt?: PeerInputReceipt; readonly ambiguous: boolean } {
    this.ensureLoaded()
    if (kind !== undefined) {
      const receipt = this.get(kind, alias, requestId)
      return { ...(receipt === undefined ? {} : { receipt }), ambiguous: false }
    }
    const promptEntry = this.entries.get(inputReceiptKey('prompt', alias, requestId))
    const createEntry = this.entries.get(inputReceiptKey('create', alias, requestId))
    if (promptEntry !== undefined && createEntry !== undefined) {
      return { ambiguous: true }
    }
    const matched = promptEntry ?? createEntry
    if (matched === undefined) return { ambiguous: false }
    this.entries.delete(matched.key)
    this.entries.set(matched.key, matched)
    return { receipt: matched, ambiguous: false }
  }

  /**
   * Persist a `'prepared'` write-ahead receipt before executing the side effect.
   * Publishes only after persistence succeeds. Refuses if the new entry
   * cannot fit without evicting another prepared receipt.
   * @param input - write-ahead receipt fields.
   * @returns the persisted `'prepared'` receipt.
   */
  async prepare(input: PreparePeerInputReceipt): Promise<PeerInputReceipt> {
    return this.enqueueWrite(async () => {
      this.ensureLoaded()
      const key = inputReceiptKey(input.kind, input.alias, input.requestId)
      const entry: PeerInputReceipt = {
        key,
        kind: input.kind,
        alias: input.alias,
        requestId: input.requestId,
        payloadHash: input.payloadHash,
        instanceId: input.instanceId,
        sessionId: input.sessionId,
        phase: 'prepared',
        acceptedAt: input.acceptedAt,
        ...(input.queued === undefined ? {} : { queued: input.queued }),
        ...(input.mode === undefined ? {} : { mode: input.mode }),
        ...(input.hopCount === undefined ? {} : { hopCount: input.hopCount }),
        ...(input.job === undefined ? {} : { job: input.job }),
        ...(input.jobObserved === undefined ? {} : { jobObserved: input.jobObserved }),
      }
      await this.commitEntry(entry)
      return entry
    })
  }

  /**
   * Transition an existing `'prepared'` receipt (or insert a reconciled one) to `'finalized'`.
   * Preserves original `acceptedAt` when a `'prepared'` record already exists.
   * @param input - finalization fields after the side effect succeeded.
   * @returns the persisted `'finalized'` receipt.
   */
  async finalize(input: FinalizePeerInputReceipt): Promise<PeerInputReceipt> {
    return this.enqueueWrite(async () => {
      this.ensureLoaded()
      const key = inputReceiptKey(input.kind, input.alias, input.requestId)
      const previous = this.entries.get(key)
      const entry: PeerInputReceipt = {
        key,
        kind: input.kind,
        alias: input.alias,
        requestId: input.requestId,
        payloadHash: input.payloadHash,
        instanceId: input.instanceId,
        sessionId: input.sessionId,
        phase: 'finalized',
        acceptedAt: previous?.acceptedAt ?? input.finalizedAt,
        finalizedAt: input.finalizedAt,
        ...(input.created === undefined ? {} : { created: input.created }),
        ...(input.profile === undefined ? {} : { profile: input.profile }),
        ...(input.diagnostics === undefined ? {} : { diagnostics: input.diagnostics }),
        ...(input.queued === undefined ? {} : { queued: input.queued }),
        ...(input.mode === undefined ? {} : { mode: input.mode }),
        ...(input.hopCount === undefined ? {} : { hopCount: input.hopCount }),
        ...(input.job === undefined ? {} : { job: input.job }),
        ...(input.jobObserved === undefined ? {} : { jobObserved: input.jobObserved }),
      }
      await this.commitEntry(entry)
      return entry
    })
  }

  /**
   * Remove a `'prepared'` receipt when the side effect cleanly rejected before
   * creating a Session or queueing a prompt.
   * @param kind - `'create'` or `'prompt'`.
   * @param alias - pairing alias.
   * @param requestId - caller-minted request identity.
   */
  async abortPrepared(kind: PeerInputReceiptKind, alias: string, requestId: string): Promise<void> {
    return this.enqueueWrite(async () => {
      this.ensureLoaded()
      const key = inputReceiptKey(kind, alias, requestId)
      const existing = this.entries.get(key)
      if (existing?.phase !== 'prepared') return
      const next = new Map(this.entries)
      next.delete(key)
      await this.commit(next)
    })
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = (): Promise<T> => task()
    const chained = this.writeChain.then(run, run)
    this.writeChain = chained.then(() => undefined, () => undefined)
    return chained
  }

  private ensureLoaded(): void {
    const result = this.tryOpen()
    if (!result.ok) throw result.error
  }

  private load(): void {
    const fd = openReceiptFile(this.path)
    if (fd === undefined) return
    let raw: string
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile()) throw new PeerConfigError(`peer input receipts ${this.path} must be a regular file`)
      if (stat.size > this.maxBytes) throw new PeerConfigError(`peer input receipts ${this.path} exceeds maxBytes (${String(this.maxBytes)})`)
      const bytes = Buffer.alloc(stat.size + 1)
      let offset = 0
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null)
        if (count === 0) break
        offset += count
      }
      if (offset !== stat.size) throw new PeerConfigError(`peer input receipts ${this.path} changed during read`)
      raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, offset))
    } finally {
      closeSync(fd)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new PeerConfigError(`peer input receipts ${this.path} must be JSON`)
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw new PeerConfigError(`peer input receipts ${this.path} must be {version: 1, receipts: [...]}`)
    }
    const document = parsed as { readonly version?: unknown; readonly receipts?: unknown }
    if (document.version !== 1 || !Array.isArray(document.receipts)) {
      throw new PeerConfigError(`peer input receipts ${this.path} must be {version: 1, receipts: [...]}`)
    }
    if (document.receipts.length > this.maxCount) {
      throw new PeerConfigError(`peer input receipts ${this.path} exceeds maxCount (${String(this.maxCount)})`)
    }
    const entries = new Map<string, PeerInputReceipt>()
    for (const [index, entry] of document.receipts.entries()) {
      const receipt = readInputReceipt(entry, `${this.path}#receipts[${index}]`)
      if (entries.has(receipt.key)) throw new PeerConfigError(`peer input receipts ${this.path} has a duplicate receipt key`)
      entries.set(receipt.key, receipt)
    }
    this.entries = entries
  }

  private commitEntry(entry: PeerInputReceipt): Promise<void> {
    const next = new Map(this.entries)
    next.delete(entry.key)
    next.set(entry.key, entry)
    return this.commit(next, entry.key)
  }

  private async commit(next: Map<string, PeerInputReceipt>, protectedKey?: string): Promise<void> {
    let serialized = encodeInputReceipts([...next.values()])
    const initialBytes = Buffer.byteLength(serialized, 'utf8')
    let bytes = initialBytes
    for (const entry of next.values()) {
      if (next.size <= this.maxCount && bytes <= this.maxBytes) break
      if (entry.key === protectedKey || entry.phase === 'prepared') continue
      bytes -= Buffer.byteLength(JSON.stringify(entry), 'utf8') + (next.size > 1 ? 1 : 0)
      next.delete(entry.key)
    }
    if (next.size > this.maxCount) throw new Error(`peer input receipt exceeds maxCount (${String(this.maxCount)})`)
    if (bytes > this.maxBytes) {
      throw new Error(`peer input receipt exceeds maxBytes (${String(this.maxBytes)})`)
    }
    if (bytes !== initialBytes) serialized = encodeInputReceipts([...next.values()])
    await writeFileAtomic(this.path, serialized, { mode: PRIVATE_MODE, dirMode: 0o700 })
    this.entries = next
  }
}

function encodeInputReceipts(receipts: readonly PeerInputReceipt[]): string {
  return `${JSON.stringify({ version: 1, receipts })}\n`
}

function readInputReceipt(value: unknown, subject: string): PeerInputReceipt {
  if (typeof value !== 'object' || value === null) {
    throw new PeerConfigError(`${subject} must be an object`)
  }
  const r = value as Record<string, unknown>
  const {
    key,
    kind,
    alias,
    requestId,
    payloadHash,
    instanceId,
    sessionId,
    phase,
    acceptedAt,
    finalizedAt,
    created,
    profile,
    diagnostics,
    queued,
    mode,
    hopCount,
    job,
    jobObserved,
  } = r
  if (typeof key !== 'string' || key.length === 0
    || (kind !== 'create' && kind !== 'prompt')
    || typeof alias !== 'string' || alias.length === 0
    || typeof requestId !== 'string' || requestId.length === 0
    || typeof payloadHash !== 'string' || payloadHash.length === 0
    || typeof instanceId !== 'string' || instanceId.length === 0
    || typeof sessionId !== 'string' || sessionId.length === 0
    || (phase !== 'prepared' && phase !== 'finalized')
    || typeof acceptedAt !== 'number' || !Number.isSafeInteger(acceptedAt)) {
    throw new PeerConfigError(`${subject} must carry valid input receipt fields`)
  }
  if (finalizedAt !== undefined && (typeof finalizedAt !== 'number' || !Number.isSafeInteger(finalizedAt))) {
    throw new PeerConfigError(`${subject}.finalizedAt must be a safe integer`)
  }
  if (created !== undefined && typeof created !== 'boolean') {
    throw new PeerConfigError(`${subject}.created must be a boolean`)
  }
  const profileFields = readProfileSummary(profile)
  if (profile !== undefined && profileFields === undefined) {
    throw new PeerConfigError(`${subject}.profile must carry hash and presetId`)
  }
  if (diagnostics !== undefined && (typeof diagnostics !== 'object' || diagnostics === null || Array.isArray(diagnostics))) {
    throw new PeerConfigError(`${subject}.diagnostics must be an object`)
  }
  if (queued !== undefined && typeof queued !== 'boolean') {
    throw new PeerConfigError(`${subject}.queued must be a boolean`)
  }
  if (mode !== undefined && mode !== 'queue' && mode !== 'steer') {
    throw new PeerConfigError(`${subject}.mode must be queue or steer`)
  }
  if (hopCount !== undefined && (typeof hopCount !== 'number' || !Number.isSafeInteger(hopCount))) {
    throw new PeerConfigError(`${subject}.hopCount must be a safe integer`)
  }
  if (jobObserved !== undefined && typeof jobObserved !== 'boolean') {
    throw new PeerConfigError(`${subject}.jobObserved must be a boolean`)
  }
  if (job !== undefined) {
    if (typeof job !== 'object' || job === null) throw new PeerConfigError(`${subject}.job must be an object`)
    const tuple = job as Record<string, unknown>
    if (typeof tuple.jobId !== 'string' || tuple.jobId.length === 0
      || typeof tuple.fence !== 'number' || !Number.isSafeInteger(tuple.fence) || tuple.fence <= 0
      || typeof tuple.expiresAt !== 'number' || !Number.isSafeInteger(tuple.expiresAt)) {
      throw new PeerConfigError(`${subject}.job must carry a valid job tuple`)
    }
  }
  if (key !== inputReceiptKey(kind, alias, requestId)) throw new PeerConfigError(`${subject}.key does not match the receipt identity`)
  return {
    key,
    kind,
    alias: brandString<PeerAlias>(alias),
    requestId: brandString<PeerRequestId>(requestId),
    payloadHash,
    instanceId,
    sessionId: brandString<SessionId>(sessionId),
    phase,
    acceptedAt,
    ...(finalizedAt === undefined ? {} : { finalizedAt }),
    ...(created === undefined ? {} : { created }),
    ...(profileFields === undefined ? {} : { profile: profileFields }),
    ...(queued === undefined ? {} : { queued }),
    ...(mode === undefined ? {} : { mode }),
    ...(hopCount === undefined ? {} : { hopCount }),
    ...(job === undefined ? {} : { job: job as { jobId: string, fence: number, expiresAt: number } }),
    ...(jobObserved === undefined ? {} : { jobObserved }),
  }
}

function readProfileSummary(value: unknown): PeerProfileSummary | undefined {
  if (typeof value !== 'object' || value === null || !('hash' in value) || !('presetId' in value)
    || typeof value.hash !== 'string' || typeof value.presetId !== 'string') return undefined
  return { hash: value.hash, presetId: value.presetId }
}
