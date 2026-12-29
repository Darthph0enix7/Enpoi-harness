/**
 * JSONL durable session-persistence backend. It stores a header and contiguous
 * events in immutable generation files under one directory per session and serves the handle-based
 * `SessionPersistence` API: `create`/`open` return per-session handles, and
 * every read validates the same fail-closed storage contract.
 * @module @deepseek-ai/dsh-session-persistence-jsonl
 */

import { Context, type Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  createSessionFormatCatalogWithChildren,
  SessionFormatUnsupportedMigrationError,
  sessionFormatCatalog,
} from '@deepseek-ai/dsh-session-format-catalog'
import { assertV4RowAdmission } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, type Dirent } from 'node:fs'
import { deserialize as deserializeV8, serialize as serializeV8 } from 'node:v8'
import { copyFile, open, mkdir, readdir, readFile, realpath, rename, rm, stat, truncate } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'
import { createHash, randomBytes } from 'node:crypto'
import pLimit, { type LimitFunction } from 'p-limit'
import {
  SessionPersistence, SessionFormatUnsupportedError,
  SessionPersistenceCorruptionError,
  SessionAlreadyExistsError, SessionPersistenceNotFoundError,
  assertStoredId, materializeCreateHeader, sessionFormatVersionRefusal, validateStoredEvents,
  type SessionAccess, type SessionHandle,
  type SessionHandleReadResult,
  type SessionLocation, type SessionPersistenceCreateOptions,
  type SessionPersistenceListOptions, type SessionPersistenceOpenOptions,
  type SessionPersistenceSnapshot, type SessionPersistenceStatOptions,
  type SessionPersistenceTail, type SessionPersistenceTailOptions,
  type SessionPersistenceRevision as PersistenceRevision,
} from '@deepseek-ai/dsh-session-persistence'
import { JsonlBackendTracker, JsonlSessionHandle, type StorageHandleState } from './storage.ts'
import { SessionWriteLease } from './lease.ts'
import { publishNewFile } from '@deepseek-ai/dsh-atomic-write'
import { brandString } from '@deepseek-ai/dsh-brand'
import { KNOWN_SESSION_EVENT_TYPES, SESSION_FORMAT_VERSION, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId, SessionHeader, SessionLogOffset as SessionLogOffsetType } from '@deepseek-ai/dsh-session'
import {
  assertNoRetiredHeaderFields, encodeSegment, eventLines, generationLogFilename, generationLogPath, logPath, logSuffix,
  parseGenerationLogFilename, parseHeaderRecord, projectDir, scanLog, sessionDir, SessionLogScanner, toHeaderLine,
  type JsonlCompression,
} from './format.ts'
import {
  compressZstdFrame, createZstdFrameDecoder, decompressZstdFrame, decompressZstdPrefix, scanZstdFrames,
  type ZstdFrameRange,
} from './zstd.ts'
import {
  readTailCache, splitJsonlLines, tailPrefixHash, writeTailCache, type TailCacheRecord,
} from './tail-cache.ts'
import { ensureDurableDirectoryWin32, publishNewFileWin32 } from './win32.ts'
import { verifyCurrentGenerationInWorker } from './migration-verifier.ts'
import { repairSessionLogBytes, repairSessionLogPrefix, type SessionRepairNotice } from './repair.ts'
import { prepareCatalogFacts } from './catalog-migration.ts'
import {
  JsonlGenerationSourceChangedError,
  JsonlGenerationUnsupportedMigrationError,
  prepareJsonlMigration,
  readStableJsonlFile,
  type JsonlGenerationFormatAdapter,
  type JsonlPhysicalIdentity,
  type PreparedJsonlMigration,
} from './generation.ts'

/** Logical JSONL history retained until its destination commits under write ownership. */
interface LegacySessionSnapshot {
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffsetType
  readonly events: readonly SessionEvent[]
}

/** Prepared legacy history whose related sources are checked before destination publication. */
interface PreparedLegacySession {
  commit(publish: (snapshot: LegacySessionSnapshot) => Promise<void>): Promise<void>
}

export type { JsonlCompression } from './format.ts'

/**
 * Internal handoff-reuse policy, not deployment configuration: a cold
 * observation and the resume that immediately follows it reuse one parsed
 * log, so the memo only needs the sessions in flight between those steps.
 */
const COLD_LOG_MEMO_MAX_ENTRIES = 2

/**
 * Internal memory bound for the cold-log handoff memo. A decoded log keeps
 * every event object alive; memoizing a multi-hundred-megabyte history (the
 * largest operator Sessions carry tens of thousands of events) would pin it in
 * the heap across unrelated requests, so a larger log stays only for the
 * {@link LARGE_LOG_HANDOFF_MS} handoff window, one at a time.
 */
const COLD_LOG_MEMO_MAX_EVENTS = 4_096

/** How long one large decoded log waits for the resume that follows its observation. */
const LARGE_LOG_HANDOFF_MS = 60_000

/** Bound on new frames one trusted tail read validates before falling back to a full read. */
const TAIL_NEW_FRAME_LIMIT = 512

/** Bound on new events one trusted tail read validates before falling back to a full read. */
const TAIL_NEW_EVENT_LIMIT = 8_192

/** Frames one synchronous tail window decodes before the async fallback reads further back. */
const TAIL_SYNC_FRAME_WINDOW = 2_048

/** Damaged logs whose load verdict is remembered. */
const DAMAGED_LOG_MEMO_MAX_ENTRIES = 256

/** Where a damaged log stops being readable. */
interface DamageCut {
  readonly seq: number
  readonly reason: string | undefined
}

/** One file state's load verdict: a readable prefix, or a full refusal. */
type DamagedLog =
  | { readonly revision: PersistenceRevision; readonly cut: DamageCut; readonly refusal?: undefined }
  | { readonly revision: PersistenceRevision; readonly refusal: Error }

/** The innermost error in one cause chain that names the refused event. */
function locatedRefusal(error: unknown): { readonly seq: number; readonly message: string } | undefined {
  let found: { readonly seq: number; readonly message: string } | undefined
  for (let current = error, depth = 0; current instanceof Error && depth < 8; current = current.cause, depth += 1) {
    const seq = (current as { readonly eventSeq?: unknown }).eventSeq
    if (typeof seq === 'number') found = { seq, message: current.message }
  }
  return found
}

function refusedEventSeq(error: unknown): number | undefined {
  return locatedRefusal(error)?.seq
}

function refusalReason(error: unknown): string | undefined {
  return locatedRefusal(error)?.message
}

/**
 * Session-directory sidecar naming a routed live batch whose final drain
 * failed. It lives beside the log until the next write open (or re-create)
 * re-appends it, and is removed with the session directory on delete.
 */
const PENDING_FLUSH_FILENAME = 'pending-flush.jsonl'

const DEFAULT_COMPRESSION: JsonlCompression = 'zstd'
/**
 * Internal scheduling constant, not deployment configuration: balance
 * frame-boundary event-loop yields against `setImmediate` overhead. One frame
 * remains an indivisible synchronous decode.
 */
const ZSTD_DECODE_YIELD_INTERVAL_MS = 500

/** Assert that the independently decodable first frame contains only the header record. */
function assertZstdHeaderFrame(plaintext: Buffer): void {
  if (plaintext.length === 0 || plaintext.indexOf(0x0A) !== plaintext.length - 1) {
    throw new Error('corrupt Zstandard session log: first frame is not exactly one header line')
  }
}

/** Loader schema for the JSONL artifact's physical encoding. */
export const JsonlCompressionSchema: z<JsonlCompression> = z.union([
  z.const('zstd'),
  z.const('none'),
]).default(DEFAULT_COMPRESSION)

/** Default maximum listing filesystem operations in flight per backend. */
const DEFAULT_LIST_CONCURRENCY = 3

/** Plugin config for the JSONL backend's root, physical encoding, and listing concurrency. */
export interface Config {
  /**
   * Root directory for all session files. Required (no default): a default of
   * `process.cwd()` would scatter session files as the process's cwd changes
   * (bash calls, subprocesses). Sessions group under human-readable project
   * directories, then per-session directories. An existing root must be a
   * readable directory; an absent root is created on first materialization.
   */
  root: string
  /** Physical encoding; defaults to checksummed Zstandard frames. */
  compression?: JsonlCompression
  /**
   * Maximum directory, header, and stat reads in flight across all concurrent
   * listings of this backend (`list()`, the root encoding check, and historical
   * fingerprints). Defaults to 3.
   */
  listConcurrency?: number
}

/** Logical header paired with the catalog's selected physical-generation classification. */
interface GenerationHeader {
  readonly header: SessionHeader
  readonly formatStatus: NonNullable<SessionPersistenceSnapshot['formatStatus']>
}

/** One stored event graph whose producer has established immutable sharing. */
interface FrozenStoredEvents extends SessionHandleReadResult {
  readonly eventState: 'shared-frozen'
}

/** State shared by prepared historical and published current logs. */
interface StoredLogBase extends FrozenStoredEvents {
  readonly meta: SessionHeader
  readonly tornTruncateTo: number | undefined
  /** Complete events recovered from the torn final frame; the write path rewrites them durably. */
  readonly recoveredTail: SessionEvent[]
  /** Exact fork-inherited prefix length stored in the header line. */
  readonly inheritedEventCount: SessionLogOffsetType
  readonly revision: PersistenceRevision
  /** Set when this load mechanically repaired the stored log. */
  readonly repairNotice?: SessionRepairNotice
  /** Set when unknown damage forced a read-only valid-prefix open; writes refuse. */
  readonly readOnlyPrefix?: boolean
}

/** A decoded current generation that is already durable. */
interface CurrentStoredLog extends StoredLogBase {
  readonly status: 'current'
}

/** A migrated historical generation retained until an explicit write open publishes it. */
interface PreparedStoredLog extends StoredLogBase {
  readonly status: 'prepared'
  readonly validateRelatedSources: () => Promise<void>
  readonly publication: {
    readonly source: ResolvedJsonlGeneration
    readonly value: PreparedJsonlMigration
  }
}

/** A validated logical log, either durable current state or prepared historical state. */
type StoredLog = CurrentStoredLog | PreparedStoredLog

/** Deep-freeze acyclic stored JSON; its arrays contain only indexed JSON values. */
function freezeStoredEvent(event: SessionEvent): void {
  const pending: object[] = [event]
  while (pending.length > 0) {
    // The non-empty check proves an object remains to visit.
    // oxlint-disable-next-line typescript/no-non-null-assertion
    const current = pending.pop()!
    Object.freeze(current)
    if (Array.isArray(current)) {
      for (let index = 0; index < current.length; index += 1) {
        const child: unknown = current[index]
        if (child !== null && typeof child === 'object') pending.push(child)
      }
    } else {
      for (const key in current) {
        const child = (current as Record<string, unknown>)[key]
        if (child !== null && typeof child === 'object') pending.push(child)
      }
    }
  }
}

/** Establish immutable sharing for one decoded event graph and report that state. */
function freezeStoredEvents(events: SessionEvent[]): FrozenStoredEvents {
  for (const event of events) freezeStoredEvent(event)
  Object.freeze(events)
  return { eventState: 'shared-frozen', events }
}

/** One authoritative immutable generation selected from a Session directory. */
interface ResolvedJsonlGeneration {
  readonly sourcePath: string
  readonly sourceVersion: number
  readonly currentPath: string
}

/** One listed generation header and the file revision it was read from. */
interface ListedHeader {
  readonly revision: PersistenceRevision
  /** `undefined` when the log is unreadable as a listed Session. */
  readonly metadata: GenerationHeader | undefined
}

/** One backend-owned historical preparation shared by its current callers. */
interface MigrationPreparation {
  readonly sourcePath: string
  readonly sourceRevision: PersistenceRevision
  readonly controller: AbortController
  readonly promise: Promise<PreparedStoredLog>
  settled: boolean
  waiters: number
}

/** On-disk format version of the listed-header cache; bump when ListedHeader changes. */
const LISTED_HEADERS_CACHE_VERSION = 1

/**
 * Path of the persistent listed-header cache for one backend root, or
 * `undefined` when caching is disabled (no explicit `DSH_HOME`, an opt-out,
 * or a test run without a scratch home so tests never write an operator home).
 * @param root - resolved session root.
 * @returns absolute cache file path, or `undefined`.
 */
function listedHeadersCachePath(root: string): string | undefined {
  if (process.env.DSH_PROFILE_CACHE === '0') return undefined
  const home = (process.env.DSH_HOME ?? '').trim()
  if (home === '') return undefined
  return join(home, 'cache', 'session-headers', `${createHash('sha256').update(root).digest('hex').slice(0, 32)}.v8`)
}

/**
 * Load the persisted listed-header cache; malformed, foreign, or unreadable
 * files read as an empty cache so a listing re-reads headers normally.
 * @param path - absolute cache file path.
 * @returns the cached headers by source path.
 */
function loadListedHeadersCache(path: string): Map<string, ListedHeader> {
  try {
    const record = deserializeV8(readFileSync(path)) as { version?: unknown; entries?: unknown }
    if (record.version !== LISTED_HEADERS_CACHE_VERSION || !Array.isArray(record.entries)) return new Map()
    const cached = new Map<string, ListedHeader>()
    for (const entry of record.entries as unknown[]) {
      if (!Array.isArray(entry) || entry.length !== 2) continue
      const [sourcePath, value] = entry as [unknown, unknown]
      if (typeof sourcePath !== 'string' || typeof value !== 'object' || value === null) continue
      const { revision, metadata } = value as { revision?: unknown; metadata?: unknown }
      if (typeof revision !== 'string' || (metadata !== undefined && (typeof metadata !== 'object' || metadata === null))) continue
      cached.set(sourcePath, { revision: revision as PersistenceRevision, metadata: metadata as GenerationHeader | undefined })
    }
    return cached
  } catch {
    return new Map()
  }
}

/** Build the stat-derived best-effort change token shared by full and lightweight reads. */
function fileRevision(identity: JsonlPhysicalIdentity): PersistenceRevision {
  return brandString<PersistenceRevision>([
    identity.dev,
    identity.ino,
    identity.size,
    identity.mtimeNs,
    identity.ctimeNs,
  ].join(':'))
}

/** Generations that other Sessions' historical events may depend on. */
interface RelatedRevisions {
  /** Direct subagent children by parent Session. */
  readonly byParent: Map<string, Array<readonly [string, string]>>
  /** Generations whose header names no readable parent, so any Session may own them. */
  readonly unreadable: Array<readonly [string, string]>
}

/**
 * Digest what one historical Session's converted events depend on besides its
 * own file: its direct children's logs. Unrelated chats must not move it, or
 * every write anywhere would make each historical chat look changed.
 */
function relatedDigest(related: RelatedRevisions, id: SessionId): string {
  const members = [...related.byParent.get(id) ?? [], ...related.unreadable]
  members.sort(([left], [right]) => left < right ? -1 : 1)
  return createHash('sha256').update(JSON.stringify(members)).digest('hex')
}

/** Whether a filesystem error means absence; every non-ENOENT failure must surface. */
function isENOENT(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/**
 * Run `task` over `items` through the backend's shared listing limiter and
 * settle every call. Callers consume the outcomes in input order, so the first
 * failure they report matches a sequential loop whatever the completion order.
 * A limited task must never wait on the same limiter.
 * @param limit - the backend's shared listing limiter.
 * @param items - inputs in their sequential order.
 * @param task - per-item operation.
 * @returns one outcome per item, in input order.
 */
function settleLimited<T, R>(
  limit: LimitFunction,
  items: readonly T[],
  task: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  return Promise.allSettled(items.map(item => limit(() => task(item))))
}

/**
 * Unwrap outcomes from {@link settleLimited}, rethrowing the first rejection in input order.
 * @param outcomes - outcomes in input order.
 * @returns the fulfilled values in input order.
 */
function settledValues<R>(outcomes: readonly PromiseSettledResult<R>[]): R[] {
  return outcomes.map((outcome) => {
    if (outcome.status === 'rejected') throw outcome.reason
    return outcome.value
  })
}

/** Whether a filesystem-owned failure should retain its original errno and path. */
function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof (error as NodeJS.ErrnoException | null)?.code === 'string'
}

/**
 * Choose the artifact that represents one id listed from multiple project
 * directories: the numerically highest stored generation wins, matching
 * {@link JsonlSessionPersistence.resolveGenerationInDirectory}; equal versions
 * break the tie by path so repeated listings stay deterministic.
 * @param left - first candidate in discovery order.
 * @param right - second candidate in discovery order.
 * @returns the candidate to keep.
 */
function preferListedArtifact<Artifact extends { readonly sourceVersion: number; readonly path: string }>(
  left: Artifact,
  right: Artifact,
): Artifact {
  if (left.sourceVersion !== right.sourceVersion) {
    return left.sourceVersion > right.sourceVersion ? left : right
  }
  return left.path <= right.path ? left : right
}

/** Preserve an Error abort reason and normalize hostile non-Error reasons. */
function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('session migration preparation aborted', { cause: signal.reason })
}

/** Let one caller stop waiting without transferring cancellation ownership to shared work. */
function waitWithAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return operation
  /* v8 ignore next -- requireStoredLog synchronously rechecks the signal immediately before waiting. */
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<T>((resolve, reject) => {
    const stopWaiting = (): void => {
      reject(abortError(signal))
    }
    signal.addEventListener('abort', stopWaiting, { once: true })
    void operation.then(
      (value) => {
        signal.removeEventListener('abort', stopWaiting)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', stopWaiting)
        /* v8 ignore else -- the preparation owner normalizes every rejection before this waiter sees it. */
        if (error instanceof Error) {
          reject(error)
        } else {
          reject(new Error('session migration preparation failed', { cause: error }))
        }
      },
    )
  })
}

/**
 * JSONL Session persistence with historical-format migration.
 * Sessions materialize lazily: a created session is
 * visible to this process immediately, reaches disk on its first append or
 * flush, and never existed if the process crashes before that.
 */
export class JsonlSessionPersistence extends SessionPersistence {
  private root: string
  private compression: JsonlCompression
  /**
   * Bounds directory, header, and stat I/O across every concurrent listing of
   * this backend (`list()`, the root encoding check, historical fingerprints).
   * Queued tasks of a cancelled listing run and reject at their signal check.
   */
  private readonly listLimit: LimitFunction
  private rootEncodingCheck: Promise<void> | undefined
  private readonly generationFormat: Omit<JsonlGenerationFormatAdapter, 'createRestore'>
  /**
   * Bounded LRU of parsed, validated stored logs keyed by session id and
   * guarded by the stat-derived revision, so an immediate cold-read handoff
   * (observation then resume) parses the artifact once. Every local mutation
   * for an id invalidates its entry; a foreign write misses through the
   * revision guard.
   */
  private readonly coldLogMemo = new Map<SessionId, StoredLog>()
  /** The one large log held for its handoff window. */
  private largeLogHandoff: { id: SessionId; timer: ReturnType<typeof setTimeout> } | undefined
  /**
   * Generation headers observed by the latest complete listing, keyed by
   * source path and guarded by the stat-derived revision, so a listing reads
   * only the first frame of logs whose file changed. Each complete listing
   * replaces the map, which drops deleted paths.
   *
   * Reuse relies on this backend never rewriting a generation's header line
   * in place: publication creates a new file, append grows it, and repair
   * truncates its tail, so every content change moves the revision. The
   * revision is file metadata, not a byte checksum. A reused entry also
   * reuses the path-identity check its first read passed.
   */
  private listedHeaders = new Map<string, ListedHeader>()
  /** Persistent backing file for {@link listedHeaders}, when caching is enabled. */
  private readonly listedHeadersCache: string | undefined
  /** Artifact identities whose hidden-header warning was already emitted. */
  private readonly reportedHiddenArtifacts = new Set<string>()
  /** One joinable decode/migration operation per selected historical Session file revision. */
  private readonly migrationPreparations = new Map<SessionId, MigrationPreparation>()

  /**
   * @param ctx - context used for scoped diagnostics and filesystem reads.
   * @param config - JSONL root, physical encoding, and listing concurrency.
   * @param tracker - handle bookkeeping; omitted creates bookkeeping for legacy reads.
   */
  constructor(ctx: Context, public config: Config,
    private readonly tracker = new JsonlBackendTracker('session-persistence-jsonl')) {
    super(ctx)
    /* v8 ignore next 5 -- generated catalog and Session source share one build-time version owner. */
    if (sessionFormatCatalog.currentVersion !== SESSION_FORMAT_VERSION) {
      throw new Error(
        `session-persistence-jsonl: format catalog v${sessionFormatCatalog.currentVersion} `
        + `does not match Session v${SESSION_FORMAT_VERSION}`,
      )
    }
    // Resolve once so later process.cwd() changes cannot split one backend across roots.
    this.root = resolve(config.root)
    this.listedHeadersCache = listedHeadersCachePath(this.root)
    if (this.listedHeadersCache !== undefined) this.listedHeaders = loadListedHeadersCache(this.listedHeadersCache)
    this.compression = config.compression ?? DEFAULT_COMPRESSION
    this.listLimit = pLimit(config.listConcurrency ?? DEFAULT_LIST_CONCURRENCY)
    this.generationFormat = {
      currentVersion: sessionFormatCatalog.currentVersion,
      encodeHeader: (header, inheritedEventCount) =>
        sessionFormatCatalog.encodeCurrentHeader(header, inheritedEventCount),
      encodeEvent: event => sessionFormatCatalog.encodeCurrentEvent(event),
      isUnsupportedMigrationError: (error): error is SessionFormatUnsupportedMigrationError =>
        error instanceof SessionFormatUnsupportedMigrationError,
    }
    this.assertUsableRoot()
    ctx.effect(() => () => { this.releaseLargeLog() }, 'sessionPersistenceJsonl.largeLogHandoff')
  }

  /** Drop the held large log; a small log memoized since under the same id stays. */
  private releaseLargeLog(): void {
    const held = this.largeLogHandoff
    if (held === undefined) return
    this.largeLogHandoff = undefined
    clearTimeout(held.timer)
    if ((this.coldLogMemo.get(held.id)?.events.length ?? 0) > COLD_LOG_MEMO_MAX_EVENTS) this.coldLogMemo.delete(held.id)
  }

  /**
   * Refusal-diagnostics hook: the absolute target path, without touching the filesystem.
   * @param meta - the stored header naming the session and its cwd.
   * @returns the artifact kind and absolute path.
   */
  private locate(meta: SessionHeader): SessionLocation {
    return { kind: 'jsonl', path: logPath(this.root, meta.cwd, meta.id, this.compression) }
  }

  /**
   * Prepare logical history while the caller retains Session write ownership.
   * @param id - stored Session identity.
   * @param signal - optional cancellation for decoding and destination publication.
   * @returns a commit operation that validates related sources before publishing the history.
   */
  async prepare(id: SessionId, signal?: AbortSignal): Promise<PreparedLegacySession> {
    await this.ensureRootEncoding()
    signal?.throwIfAborted()
    const stored = await this.requireStoredLog(id, signal)
    const snapshot = { header: stored.meta, inheritedEventCount: stored.inheritedEventCount, events: stored.events }
    return { commit: async (publish) => {
      signal?.throwIfAborted()
      if (stored.status === 'prepared') await stored.validateRelatedSources()
      signal?.throwIfAborted()
      await publish(snapshot)
    } }
  }

  /**
   * Check whether a JSONL artifact occupies the Session identity.
   * @param id - stored Session identity.
   * @returns whether the artifact exists.
   */
  async hasStoredJsonl(id: SessionId): Promise<boolean> {
    await this.ensureRootEncoding()
    return await this.findLog(id) !== undefined
  }

  // --- SessionPersistence service API ---

  /**
   * Create a new stored session and take its write ownership. The session is
   * visible to this process immediately; the physical artifact appears on the
   * first append or flush. A fork source copies its complete history into
   * the child artifact before creation resolves.
   * @param header - the immutable header to store; must be losslessly
   *   JSON-serializable with a non-negative safe-integer `createdAt`.
   * @param options - optional cancellation, inherited prefix length, and fork source.
   * @returns the owned write handle.
   */
  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    const snapshot = materializeCreateHeader(header)
    const seed = options?.parentSource?.events
    // Fail fast on a seeded/cut mismatch with the exact refusal the header
    // line encoder enforces at materialization.
    toHeaderLine(snapshot, options?.inheritedEventCount)
    const inheritedEventCount = SessionLogOffset(options?.inheritedEventCount ?? 0)
    await this.ensureRootEncoding()
    options?.signal?.throwIfAborted()
    if (this.tracker.hasPending(snapshot.id) || await this.findLog(snapshot.id, options?.signal) !== undefined) {
      throw new SessionAlreadyExistsError(snapshot.id)
    }
    options?.signal?.throwIfAborted()
    // No lock yet: before materialization there is no durable artifact for
    // another process to contend over, so the handle acquires the lock right
    // before its first log bytes publish (ensureLease); an unmaterialized
    // session leaves no filesystem footprint at all.
    this.tracker.registerCreated(snapshot, inheritedEventCount)
    const handle = this.tracker.adopt(new JsonlSessionHandle(this, snapshot.id, snapshot, 'write', { cursor: 0, materialized: false, inheritedEventCount }))
    // A sidecar marker means this id's earlier final drain failed before the
    // session ever materialized; re-append that tail before handing out the handle.
    await this.recoverPendingFlush(handle, snapshot)
    if (seed === undefined) return handle
    try {
      if (seed.length === 0) await handle.flush(options)
      else await handle.append(seed, options)
      return handle
    } catch (error: unknown) {
      try { await handle.close() }
      catch (closeError: unknown) { throw new AggregateError([error, closeError], 'Fork creation and handle cleanup failed') }
      throw error
    }
  }

  /**
   * Open an existing stored session for `read` or single-writer `write`.
   * @param id - the stored session to open.
   * @param access - `read` (no ownership) or `write` (atomic in-process claim).
   * @param options - optional cancellation.
   * @returns the open handle.
   */
  async open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    await this.ensureRootEncoding()
    options?.signal?.throwIfAborted()
    if (access === 'read') await this.tracker.closeCompletion(id)
    options?.signal?.throwIfAborted()
    const pending = this.tracker.pendingOf(id)
    if (access === 'read') {
      if (pending !== undefined) {
        return this.tracker.adopt(new JsonlSessionHandle(this, id, pending.header, 'read', { cursor: 0, materialized: false, inheritedEventCount: pending.inheritedEventCount }))
      }
      let stored: StoredLog
      try {
        stored = await this.requireStoredLog(id, options?.signal)
      } catch (error: unknown) {
        if (!(error instanceof JsonlGenerationSourceChangedError)) throw error
        stored = await this.requireStoredLog(id, options?.signal)
      }
      let state: StorageHandleState
      if (stored.status === 'prepared') {
        state = {
          cursor: 0,
          materialized: true,
          inheritedEventCount: stored.inheritedEventCount,
          primed: stored,
        }
      } else {
        state = {
          cursor: 0,
          materialized: true,
          inheritedEventCount: stored.inheritedEventCount,
        }
      }
      return this.tracker.adopt(new JsonlSessionHandle(this, id, stored.meta, 'read', state))
    }
    // A pending entry always belongs to an ACTIVE creator handle (close erases
    // it), so the claim below rejects that case as already owned.
    this.tracker.claimWrite(id)
    let lease: SessionWriteLease | undefined
    try {
      const resolved = await this.findLog(id, options?.signal)
      if (resolved === undefined) throw new SessionPersistenceNotFoundError(id)
      lease = await this.acquireLease(id, undefined, dirname(resolved.currentPath))
      const prepared = await this.requireStoredLog(id, options?.signal)
      options?.signal?.throwIfAborted()
      let stored: CurrentStoredLog
      if (prepared.status === 'prepared') {
        stored = await this.publishStoredMigration(id, prepared)
      } else {
        stored = prepared
      }
      options?.signal?.throwIfAborted()
      if (stored.readOnlyPrefix === true || this.readOnlyPrefixSessions.has(id)) {
        throw new SessionPersistenceCorruptionError(
          `session "${id}": stored log is damaged; it was opened read-only at a valid prefix and cannot be written`
          + ` (${this.repairNotices.get(id)?.truncatedAt?.reason ?? 'unmapped damage'}; raw log: ${resolved.sourcePath})`,
          {},
        )
      }
      const handle = this.tracker.adopt(new JsonlSessionHandle(this, id, stored.meta, 'write', {
        cursor: stored.events.length,
        materialized: true,
        tornTruncateTo: stored.tornTruncateTo,
        recoveredTail: stored.recoveredTail,
        inheritedEventCount: stored.inheritedEventCount,
        primed: stored,
      }, lease))
      await this.recoverPendingFlush(handle, stored.meta)
      return handle
    } catch (error) {
      // Free the in-process claim no matter how the kernel-lock release
      // fares, and keep the original diagnostic: a release failure joins it
      // instead of replacing it.
      /* v8 ignore next -- typed backends and fs reject with Error */
      const failure = error instanceof Error ? error : new Error(String(error))
      let releaseFailure: Error | undefined
      try {
        await lease?.release()
      } catch (raw: unknown) {
        /* v8 ignore next -- lock releases reject with Error */
        releaseFailure = raw instanceof Error ? raw : new Error(String(raw))
      }
      this.tracker.releaseClaim(id)
      if (releaseFailure !== undefined) {
        throw new AggregateError([failure, releaseFailure], `session "${id}": write open failed and its lock release failed`)
      }
      throw failure
    }
  }

  /**
   * Flush every active write handle in one durability barrier; see the seam
   * contract.
   * @returns resolution once every write handle active at the call has flushed.
   */
  flush(): Promise<void> {
    return this.tracker.flushAll()
  }

  /**
   * Observe one stored session without reading its event log.
   * @param id - the stored session to observe.
   * @param options - optional cancellation.
   * @returns the snapshot (`sizeBytes` carries the physical artifact size), or
   *   `undefined` when the session does not exist.
   */
  async stat(
    id: SessionId,
    options?: SessionPersistenceStatOptions,
  ): Promise<SessionPersistenceSnapshot | undefined> {
    options?.signal?.throwIfAborted()
    await this.ensureRootEncoding()
    options?.signal?.throwIfAborted()
    const pending = this.tracker.pendingOf(id)
    if (pending !== undefined) {
      const pendingNotice = this.repairNotices.get(id)
      return {
        header: pending.header,
        revision: pending.revision,
        ...(pendingNotice === undefined ? {} : { repairNotice: pendingNotice }),
      }
    }
    const selected = await this.findLog(id, options?.signal)
    if (selected === undefined) return undefined
    const metadata = await this.readGenerationHeader(selected, id, options?.signal)
    if (metadata === undefined) return undefined
    try {
      const identity = await stat(selected.sourcePath, { bigint: true })
      options?.signal?.throwIfAborted()
      const notice = this.repairNotices.get(id)
      return {
        ...metadata,
        ...(notice === undefined ? {} : { repairNotice: notice }),
        revision: selected.sourceVersion < SESSION_FORMAT_VERSION
          ? brandString<PersistenceRevision>(`${fileRevision(identity)}:${relatedDigest((await this.listArtifacts(options?.signal)).related, id)}`)
          : fileRevision(identity),
        sizeBytes: Number(identity.size),
        location: { kind: 'jsonl', path: selected.sourcePath },
      }
    } catch (error: unknown) {
      options?.signal?.throwIfAborted()
      if (isENOENT(error)) return undefined
      throw error
    }
  }

  /**
   * List every stored session visible to this process: materialized artifacts
   * plus this process's created-but-unmaterialized sessions.
   * @param options - optional cancellation.
   * @returns one snapshot per session, in no promised order.
   */
  async list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]> {
    const signal = options?.signal
    const snapshots: SessionPersistenceSnapshot[] = []
    const listed = new Set<SessionId>()
    // Snapshot pending entries BEFORE scanning storage: a session whose first
    // append lands mid-scan is then still in this snapshot (its artifact may
    // predate the scan), so create-to-list visibility never has a hole.
    const pending = [...this.tracker.pendingEntries()]
    const { artifacts, related } = await this.listArtifacts(signal)
    for (const artifact of artifacts) {
      const { identity } = artifact
      listed.add(artifact.header.id)
      const notice = this.repairNotices.get(artifact.header.id)
      snapshots.push({
        // Detached from the header the listing cache retains.
        header: { ...artifact.header },
        formatStatus: artifact.formatStatus,
        ...(notice === undefined ? {} : { repairNotice: notice }),
        revision: artifact.sourceVersion < SESSION_FORMAT_VERSION
          ? brandString<PersistenceRevision>(`${fileRevision(identity)}:${relatedDigest(related, artifact.header.id)}`)
          : fileRevision(identity),
        sizeBytes: Number(identity.size),
        location: { kind: 'jsonl', path: artifact.path },
      })
    }
    for (const [id, entry] of pending) {
      if (!listed.has(id)) snapshots.push({ header: entry.header, revision: entry.revision })
    }
    signal?.throwIfAborted()
    return snapshots
  }

  /**
   * Permanently delete one session's durable artifacts: its session directory
   * (log + lease sidecar) under every project scope that holds it. An absent
   * session is a no-op success — backends create lazily, so a blank session
   * may be deleted before ever materializing. The write lease lives inside the
   * session directory and is removed with it; a live holder's kernel lock is
   * never unlinked out from under it. The caller (session controller) refuses
   * deletion while a live handle or running agent owns the session.
   * @param id - persisted session id to delete.
   * @param signal - optional cancellation for backend delete work.
   */
  async delete(id: SessionId, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    for (const project of await this.listProjectDirs(signal)) {
      signal?.throwIfAborted()
      // Containment: the id is path-encoded, but refuse anything that would
      // resolve outside the project scope (defense in depth for direct callers).
      const dir = join(project, encodeSegment(id))
      if (!dir.startsWith(project + sep)) {
        throw new Error(`refusing to delete session artifact outside project scope: "${id}"`)
      }
      try {
        await rm(dir, { recursive: true, force: true })
      } catch (error: unknown) {
        signal?.throwIfAborted()
        if (!isENOENT(error)) throw error
      }
    }
  }

  // --- handle-facing storage internals (package-private via the handle class below) ---

  /** Resolve and read one stored log, refusing loudly when the artifact is absent. */
  private async requireStoredLog(id: SessionId, signal?: AbortSignal): Promise<StoredLog> {
    await this.tracker.closeCompletion(id)
    signal?.throwIfAborted()
    const selected = await this.findLog(id, signal)
    if (selected === undefined) throw new SessionPersistenceNotFoundError(id)
    if (selected.sourceVersion < SESSION_FORMAT_VERSION) {
      const sourceRevision = fileRevision(await stat(selected.sourcePath, { bigint: true }))
      signal?.throwIfAborted()
      let preparation = this.migrationPreparations.get(id)
      if (preparation === undefined
        || preparation.sourcePath !== selected.sourcePath
        || preparation.sourceRevision !== sourceRevision) {
        const controller = new AbortController()
        const promise = this.loadStoredMigration(id, selected, sourceRevision, controller.signal)
        preparation = {
          sourcePath: selected.sourcePath,
          sourceRevision,
          controller,
          promise,
          settled: false,
          waiters: 0,
        }
        this.migrationPreparations.set(id, preparation)
        const created = preparation
        const release = (): void => {
          created.settled = true
          if (this.migrationPreparations.get(id) === created) {
            this.migrationPreparations.delete(id)
          }
        }
        void promise.then(release, release)
      }
      signal?.throwIfAborted()
      return this.waitForPreparation(id, preparation, signal)
    }
    if (selected.sourceVersion > SESSION_FORMAT_VERSION) {
      const header = await this.readGenerationHeader(selected, id, signal)
      /* v8 ignore else -- a readable future header is rejected inside readGenerationHeader. */
      if (header === undefined) {
        throw new SessionPersistenceCorruptionError(
          `session "${id}": stored log has a malformed header (raw log: ${selected.sourcePath})`,
          { cause: new Error('malformed Session header') },
        )
      }
      /* v8 ignore next -- readGenerationHeader rejects every future version. */
      throw new SessionFormatUnsupportedError(
        `${sessionFormatVersionRefusal(id, selected.sourceVersion)} (raw log: ${selected.sourcePath})`,
        { kind: 'jsonl', path: selected.sourcePath },
      )
    }
    const probe = fileRevision(await stat(selected.sourcePath, { bigint: true }))
    const memoized = this.coldLogMemo.get(id)
    if (memoized?.status === 'current' && memoized.revision === probe) {
      this.coldLogMemo.delete(id)
      this.coldLogMemo.set(id, memoized)
      return memoized
    }
    return this.readCurrentLog(selected.sourcePath, id, probe, signal)
  }

  /** Probe the memo and otherwise decode one historical generation under backend cancellation. */
  private async loadStoredMigration(
    id: SessionId,
    selected: ResolvedJsonlGeneration,
    sourceRevision: PersistenceRevision,
    signal: AbortSignal,
  ): Promise<PreparedStoredLog> {
    signal.throwIfAborted()
    const memoized = this.coldLogMemo.get(id)
    if (memoized?.status === 'prepared' && memoized.revision === sourceRevision) {
      try {
        await memoized.validateRelatedSources()
      } catch (error: unknown) {
        this.coldLogMemo.delete(id)
        throw this.generationFailure(id, selected, error)
      }
      this.coldLogMemo.delete(id)
      this.coldLogMemo.set(id, memoized)
      return memoized
    }
    return this.prepareStoredMigration(id, selected, signal)
  }

  /** Await shared preparation for one caller and abort it only after its last waiter leaves. */
  private async waitForPreparation(
    id: SessionId,
    preparation: MigrationPreparation,
    signal?: AbortSignal,
  ): Promise<PreparedStoredLog> {
    preparation.waiters += 1
    try {
      return await waitWithAbort(preparation.promise, signal)
    } finally {
      preparation.waiters -= 1
      if (preparation.waiters === 0 && !preparation.settled) {
        /* v8 ignore else -- a newer selected source may already own this id's preparation slot. */
        if (this.migrationPreparations.get(id) === preparation) {
          this.migrationPreparations.delete(id)
        }
        preparation.controller.abort()
      }
    }
  }

  /** Decode one historical generation without publishing a successor. */
  private async prepareStoredMigration(
    id: SessionId,
    selected: ResolvedJsonlGeneration,
    signal: AbortSignal,
  ): Promise<PreparedStoredLog> {
    let prepared: Awaited<ReturnType<typeof prepareJsonlMigration>>
    let validateRelatedSources: () => Promise<void>
    try {
      const children = async () => (await this.listArtifacts(signal)).artifacts
        .filter(source => source.header.origin === 'subagent' && source.header.parentSession === id)
      const sources = await children()
      const related = await prepareCatalogFacts(id, sources, this.compression, signal)
      for (const failure of related.failures) {
        this.ctx.logger.warn(`${name}: session "${id}" catalog retained a child with unknown descriptor (raw log: ${failure.path}): ${String(failure.error)}`)
      }
      const membership = sources.map(source => source.path).sort()
      validateRelatedSources = async () => {
        const current = (await children()).map(source => source.path).sort()
        const before = new Set(membership)
        const after = new Set(current)
        const changed = current.find(path => !before.has(path)) ?? membership.find(path => !after.has(path))
        if (changed !== undefined) throw new JsonlGenerationSourceChangedError(changed)
        await related.validate()
      }
      // The V4-to-V5 edge must never turn a recovered V4 tail into a selected
      // V5 successor: strict source decoding lets the parser observe every
      // dropped committed row, admission matches the V4 reader on suppressed
      // rows, and publication stays refused until the source becomes clean.
      const guardV4Recovery = selected.sourceVersion === 4
      prepared = await prepareJsonlMigration({
        sourcePath: selected.sourcePath,
        sourceVersion: selected.sourceVersion,
        currentPath: selected.currentPath,
        compression: this.compression,
        format: {
          ...this.generationFormat,
          createRestore: header => createSessionFormatCatalogWithChildren(related.facts).createRestore(header, {
            recovery: guardV4Recovery ? 'strict' : 'recoverable',
            validation: 'transformed',
          }),
          ...(guardV4Recovery
            ? {
              recoveryGuard: {
                refusePublication: true,
                assertRowAdmission: (row: unknown) => { assertV4RowAdmission(row, KNOWN_SESSION_EVENT_TYPES) },
              },
            }
            : {}),
        },
        validateRelatedSources,
        verifyCurrentFile: verifyCurrentGenerationInWorker,
        validateHistoricalHeader: headerValue => this.validateSourceIdentity(
          selected,
          headerValue,
          id,
          signal,
        ),
        signal,
      })
    } catch (error: unknown) {
      throw this.generationFailure(id, selected, error)
    }
    const meta = this.currentHeader(prepared.artifact.header)
    assertStoredId(id, meta)
    const events = prepared.artifact.events as SessionEvent[]
    validateStoredEvents(meta, events, { kind: 'jsonl', path: selected.sourcePath })
    const stored: PreparedStoredLog = {
      status: 'prepared',
      validateRelatedSources,
      meta,
      ...freezeStoredEvents(events),
      tornTruncateTo: undefined,
      recoveredTail: [],
      inheritedEventCount: SessionLogOffset(prepared.artifact.inheritedEventCount),
      revision: fileRevision(prepared.sourceIdentity),
      publication: { source: selected, value: prepared },
    }
    this.memoizeStoredLog(id, stored)
    return stored
  }

  /** Publish a prepared historical log before granting write access. */
  private async publishStoredMigration(id: SessionId, stored: PreparedStoredLog): Promise<CurrentStoredLog> {
    const migration = stored.publication
    let identity: JsonlPhysicalIdentity
    try {
      identity = await migration.value.publish()
    } catch (error: unknown) {
      /* v8 ignore else -- a newer preparation may have replaced this stale cache entry. */
      if (this.coldLogMemo.get(id) === stored) this.coldLogMemo.delete(id)
      throw this.generationFailure(id, migration.source, error)
    }
    const published: CurrentStoredLog = {
      status: 'current',
      meta: stored.meta,
      eventState: stored.eventState,
      events: stored.events,
      tornTruncateTo: stored.tornTruncateTo,
      recoveredTail: stored.recoveredTail,
      inheritedEventCount: stored.inheritedEventCount,
      revision: fileRevision(identity),
    }
    this.memoizeStoredLog(id, published)
    return published
  }

  /** Translate generation-layer failures into the persistence seam's error vocabulary. */
  private generationFailure(
    id: SessionId,
    selected: ResolvedJsonlGeneration,
    error: unknown,
  ): Error {
    if (error instanceof JsonlGenerationUnsupportedMigrationError) {
      return new SessionFormatUnsupportedError(
        `${error.message}; source v${error.fromVersion} artifact remains unchanged (raw log: ${selected.sourcePath})`,
        { kind: 'jsonl', path: selected.sourcePath },
      )
    }
    if (error instanceof JsonlGenerationSourceChangedError) return error
    if (error instanceof SessionFormatUnsupportedError
      || error instanceof SessionPersistenceCorruptionError
      || isErrnoException(error)
      || error instanceof DOMException && error.name === 'AbortError') return error
    return new SessionPersistenceCorruptionError(
      `session "${id}": stored log is corrupt: ${String(error)} (raw log: ${selected.sourcePath})`,
      { cause: error },
    )
  }

  /**
   * Read, parse, and validate one stored log as the current logical prefix.
   * @param path - the artifact file to read.
   * @param expectedId - the session identity the artifact must carry.
   * @param signal - optional cancellation for the stat/read/decode work.
   * @returns the validated stored log with any torn-tail truncation point.
   */
  async readStoredLog(path: string, expectedId: SessionId, signal?: AbortSignal): Promise<CurrentStoredLog> {
    signal?.throwIfAborted()
    const probe = fileRevision(await stat(path, { bigint: true }))
    const memoized = this.coldLogMemo.get(expectedId)
    if (memoized?.status === 'current' && memoized.revision === probe) {
      this.coldLogMemo.delete(expectedId)
      this.coldLogMemo.set(expectedId, memoized)
      return memoized
    }
    return this.readCurrentLog(path, expectedId, probe, signal)
  }

  /**
   * Read the newest events of a current-generation log without materializing
   * the whole log. The sidecar witness proves the stored prefix was validated
   * and unchanged; new frames after that prefix are decoded and validated
   * before the suffix is returned. Any missing, stale, or damaged witness,
   * torn tail, or decode failure returns `undefined` so the caller falls back
   * to the full read and its repair path.
   * @param id - stored Session identity.
   * @param options - suffix bound and optional cancellation.
   * @returns the trusted suffix, or `undefined` when a full read is required.
   */
  override async readTail(id: SessionId, options: SessionPersistenceTailOptions): Promise<SessionPersistenceTail | undefined> {
    const { maxEvents, signal } = options
    if (!Number.isSafeInteger(maxEvents) || maxEvents < 1) {
      throw new TypeError(`readTail maxEvents must be a positive safe integer, got ${String(maxEvents)}`)
    }
    signal?.throwIfAborted()
    await this.ensureRootEncoding()
    signal?.throwIfAborted()
    if (this.compression !== 'zstd') return undefined
    const selected = await this.findLog(id, signal)
    if (selected === undefined) return undefined
    if (selected.sourceVersion !== SESSION_FORMAT_VERSION) return undefined
    const path = selected.sourcePath
    let stable: Awaited<ReturnType<typeof readStableJsonlFile>>
    try {
      stable = await readStableJsonlFile(path, signal)
    } catch (error: unknown) {
      if (isENOENT(error)) return undefined
      throw error
    }
    signal?.throwIfAborted()
    const buffer = stable.bytes
    const revision = fileRevision(stable.identity)
    let frames: ZstdFrameRange[]
    let tornStart: number | undefined
    try {
      const scan = scanZstdFrames(buffer)
      frames = scan.frames
      tornStart = scan.tornStart
    } catch {
      return undefined
    }
    if (tornStart !== undefined || frames.length === 0) return undefined
    const cache = await readTailCache(path)
    if (cache === undefined || cache.formatVersion !== SESSION_FORMAT_VERSION) return undefined
    if (cache.frameCount > frames.length) return undefined
    const cachedEnd = frames[cache.frameCount - 1]?.end
    if (cachedEnd === undefined || cache.frameEnd !== cachedEnd) return undefined
    const unchanged = cache.revision === revision && cache.frameCount === frames.length && cache.frameEnd === buffer.length
    if (!unchanged && tailPrefixHash(buffer, cache.frameEnd) !== cache.prefixHash) return undefined
    const headerFrame = frames[0]
    if (headerFrame === undefined) return undefined
    let headerPlain: Buffer
    try {
      headerPlain = await decompressZstdFrame(buffer.subarray(headerFrame.start, headerFrame.end))
    } catch {
      return undefined
    }
    let meta: SessionHeader
    try {
      meta = parseHeaderRecord(headerPlain).meta
      await this.assertStoredIdentity(path, SESSION_FORMAT_VERSION, meta, id, signal)
      assertStoredId(id, meta)
    } catch {
      return undefined
    }
    let eventCount = cache.eventCount
    if (frames.length > cache.frameCount) {
      const newFrames = frames.slice(cache.frameCount)
      if (newFrames.length > TAIL_NEW_FRAME_LIMIT) return undefined
      const newLines: Buffer[] = []
      for (const frame of newFrames) {
        let plain: Buffer
        try {
          plain = await decompressZstdFrame(buffer.subarray(frame.start, frame.end))
        } catch {
          return undefined
        }
        for (const line of splitJsonlLines(plain)) newLines.push(line)
        if (newLines.length > TAIL_NEW_EVENT_LIMIT) return undefined
      }
      if (newLines.length > 0) {
        let newEvents: SessionEvent[]
        try {
          const firstLine = newLines[0]
          if (firstLine === undefined) return undefined
          const first = JSON.parse(firstLine.toString('utf8')) as { seq?: unknown }
          if (typeof first.seq !== 'number' || !Number.isSafeInteger(first.seq) || first.seq !== eventCount) return undefined
          const restore = parseHeaderRecord(headerPlain, {
            recovery: 'strict',
            validation: 'transformed',
            startSeq: eventCount,
          }).restore
          for (const line of newLines) restore.decodeRow(JSON.parse(line.toString('utf8')) as unknown)
          newEvents = restore.finish().events as unknown as SessionEvent[]
        } catch {
          return undefined
        }
        try {
          validateStoredEvents(meta, newEvents)
        } catch {
          return undefined
        }
        eventCount += newEvents.length
      }
    }
    let selectedLines: Buffer[] | undefined
    const syncWindow = Math.min(frames.length - 1, TAIL_SYNC_FRAME_WINDOW)
    if (syncWindow > 0) {
      const windowStart = frames.length - syncWindow
      const windowFrames = frames.slice(windowStart)
      const decoder = createZstdFrameDecoder()
      const kept: Buffer[] = new Array(maxEvents)
      let keptCount = 0
      let writeIndex = 0
      let totalLines = 0
      try {
        for (const plain of decoder.decode(buffer, windowFrames)) {
          for (const line of splitJsonlLines(plain)) {
            kept[writeIndex] = Buffer.from(line)
            writeIndex = (writeIndex + 1) % maxEvents
            if (keptCount < maxEvents) keptCount += 1
            totalLines += 1
          }
        }
      } catch {
        return undefined
      } finally {
        decoder.close()
      }
      if (totalLines >= maxEvents || windowStart === 1) {
        selectedLines = keptCount < maxEvents
          ? kept.slice(0, keptCount)
          : [...kept.slice(writeIndex), ...kept.slice(0, writeIndex)]
      }
    }
    if (selectedLines === undefined) {
      const tailChunks: Buffer[][] = []
      let tailFrameIndex = frames.length - 1
      let tailLineCount = 0
      while (tailFrameIndex >= 1 && tailLineCount < maxEvents) {
        const frame = frames[tailFrameIndex]
        if (frame === undefined) return undefined
        let plain: Buffer
        try {
          plain = await decompressZstdFrame(buffer.subarray(frame.start, frame.end))
        } catch {
          return undefined
        }
        const lines = splitJsonlLines(plain)
        tailChunks.push(lines)
        tailLineCount += lines.length
        tailFrameIndex -= 1
      }
      const allLines: Buffer[] = []
      for (let index = tailChunks.length - 1; index >= 0; index -= 1) {
        const chunk = tailChunks[index]
        if (chunk === undefined) continue
        for (const line of chunk) allLines.push(line)
      }
      selectedLines = allLines.length > maxEvents ? allLines.slice(allLines.length - maxEvents) : allLines
    }
    let events: SessionEvent[] = []
    let eventsBaseSeq = SessionLogOffset(eventCount)
    if (selectedLines.length > 0) {
      try {
        const firstLine = selectedLines[0]
        if (firstLine === undefined) return undefined
        const first = JSON.parse(firstLine.toString('utf8')) as { seq?: unknown }
        if (typeof first.seq !== 'number' || !Number.isSafeInteger(first.seq) || first.seq < 0) return undefined
        eventsBaseSeq = SessionLogOffset(first.seq)
        const restore = parseHeaderRecord(headerPlain, {
          recovery: 'strict',
          validation: 'transformed',
          startSeq: first.seq,
        }).restore
        for (const line of selectedLines) restore.decodeRow(JSON.parse(line.toString('utf8')) as unknown)
        events = restore.finish().events as unknown as SessionEvent[]
      } catch {
        return undefined
      }
      try {
        validateStoredEvents(meta, events)
      } catch {
        return undefined
      }
      if (events.length !== selectedLines.length) return undefined
      const lastSeq = events.at(-1)?.seq
      if (lastSeq === undefined || lastSeq !== eventCount - 1) return undefined
    } else if (eventCount !== 0) {
      return undefined
    }
    const frozen = freezeStoredEvents(events)
    if (frames.length > cache.frameCount) {
      const record: TailCacheRecord = {
        version: 1,
        formatVersion: SESSION_FORMAT_VERSION,
        revision,
        frameCount: frames.length,
        frameEnd: buffer.length,
        eventCount,
        prefixHash: tailPrefixHash(buffer, buffer.length),
      }
      await writeTailCache(path, record).catch(() => undefined)
    }
    return {
      header: meta,
      events: frozen.events,
      eventsBaseSeq,
      cursor: eventCount === 0 ? -1 : SessionSeq(eventCount - 1),
      eventState: frozen.eventState,
      revision,
    }
  }

  /** Decode and memoize one already-stable current physical snapshot. */
  /** Remember the most recent automatic repair per Session for diagnostics. */
  private readonly repairNotices = new Map<SessionId, SessionRepairNotice>()
  /** Sessions whose stored artifact is damaged and may only be read at a prefix. */
  private readonly readOnlyPrefixSessions = new Set<SessionId>()

  /**
   * Last automatic load-time repair for one Session, when this process saw one.
   * @param id - stored Session identity.
   * @returns the repair receipt, or undefined when the log loaded unchanged.
   */
  override repairNotice(id: SessionId): SessionRepairNotice | undefined {
    return this.repairNotices.get(id)
  }

  /** Load verdicts for damaged logs, so an unchanged file is not diagnosed again. */
  private readonly damagedLogs = new Map<SessionId, DamagedLog>()
  /** Current-generation reads in progress, shared by every caller of the same file state. */
  private readonly currentReads = new Map<string, Promise<CurrentStoredLog>>()

  /** Read and decode one current log once, however many callers ask for it together. */
  private readCurrentLog(
    path: string,
    id: SessionId,
    probe: PersistenceRevision,
    signal?: AbortSignal,
  ): Promise<CurrentStoredLog> {
    const key = `${path}\0${probe}`
    let shared = this.currentReads.get(key)
    if (shared === undefined) {
      shared = (async () => {
        const { bytes, identity } = await readStableJsonlFile(path)
        return this.decodeStoredLog(path, id, bytes, fileRevision(identity))
      })()
      this.currentReads.set(key, shared)
      const release = (): void => { this.currentReads.delete(key) }
      void shared.then(release, release)
    }
    return waitWithAbort(shared, signal)
  }

  /**
   * Decode one log. Damage never hides the whole chat: a prove-safe
   * relationship corruption is repaired once (keeping a byte-identical backup),
   * and anything else opens read-only up to the event the loader refused.
   */
  private async decodeStoredLog(
    path: string,
    expectedId: SessionId,
    buffer: Buffer,
    revision: PersistenceRevision,
  ): Promise<CurrentStoredLog> {
    const known = this.damagedLogs.get(expectedId)
    if (known?.revision === revision) {
      if (known.refusal !== undefined) throw known.refusal
      return this.openPrefix(path, expectedId, buffer, revision, known.cut)
    }
    this.damagedLogs.delete(expectedId)
    let failure: SessionPersistenceCorruptionError
    try {
      const stored = await this.decodeStoredLogOnce(path, expectedId, buffer, revision)
      this.memoizeStoredLog(expectedId, stored)
      this.readOnlyPrefixSessions.delete(expectedId)
      if (this.repairNotices.get(expectedId)?.truncatedAt !== undefined) this.repairNotices.delete(expectedId)
      return stored
    } catch (error: unknown) {
      if (!(error instanceof SessionPersistenceCorruptionError)) throw error
      failure = error
    }
    const repaired = await this.repairStoredLog(path, expectedId, buffer, revision)
    if (repaired !== undefined) return repaired

    // Mechanical fixes that apply before the damage still count, in memory only.
    const inspected = await repairSessionLogPrefix(buffer, this.compression).catch(() => undefined)
    const modified = inspected !== undefined && (inspected.repaired || inspected.droppedFrom !== undefined)
    const base = modified ? inspected.bytes : buffer
    let cut: DamageCut | undefined = modified && inspected.droppedFrom !== undefined
      ? { seq: inspected.droppedFrom, reason: inspected.reason }
      : undefined
    let refusal: unknown = modified ? undefined : failure
    for (;;) {
      if (refusal !== undefined) {
        const seq = refusedEventSeq(refusal)
        // Each round keeps strictly fewer events, so this ends.
        if (seq === undefined || seq === 0 || (cut !== undefined && seq >= cut.seq)) break
        cut = { seq, reason: refusalReason(refusal) }
      }
      if (cut === undefined || cut.seq === 0) break
      try {
        const stored = await this.openPrefix(path, expectedId, base, revision, cut)
        if (!modified) this.rememberDamage(expectedId, { revision, cut })
        this.ctx.logger.warn(
          `${this.name}: session "${expectedId}" opened read-only at a valid prefix before seq `
          + `${String(cut.seq)} (${cut.reason ?? 'unmapped damage'}; original at ${path})`,
        )
        return stored
      } catch (error: unknown) {
        if (!(error instanceof SessionPersistenceCorruptionError)) throw error
        refusal = error
      }
    }
    this.rememberDamage(expectedId, { revision, refusal: failure })
    throw failure
  }

  /** Decode the events before the damage; the stored file is never rewritten. */
  private async openPrefix(
    path: string,
    id: SessionId,
    bytes: Buffer,
    revision: PersistenceRevision,
    cut: DamageCut,
  ): Promise<CurrentStoredLog> {
    const stored = await this.decodeStoredLogOnce(path, id, bytes, revision, cut.seq, undefined, false)
    const notice: SessionRepairNotice = {
      backupPath: path,
      changes: [],
      truncatedAt: { seq: cut.seq, ...(cut.reason === undefined ? {} : { reason: cut.reason }) },
    }
    this.repairNotices.set(id, notice)
    this.readOnlyPrefixSessions.add(id)
    const prefix = { ...stored, repairNotice: notice, readOnlyPrefix: true }
    this.memoizeStoredLog(id, prefix)
    return prefix
  }

  /** Keep the newest damage verdicts; each is a few hundred bytes. */
  private rememberDamage(id: SessionId, damage: DamagedLog): void {
    this.damagedLogs.delete(id)
    this.damagedLogs.set(id, damage)
    for (const oldest of this.damagedLogs.keys()) {
      if (this.damagedLogs.size <= DAMAGED_LOG_MEMO_MAX_ENTRIES) break
      this.damagedLogs.delete(oldest)
    }
  }

  /**
   * Rewrite the two mechanical corruption classes, preserving the original
   * bytes beside the log. Returns undefined when repair cannot prove a fix.
   */
  private async repairStoredLog(
    path: string,
    id: SessionId,
    buffer: Buffer,
    revision: PersistenceRevision,
  ): Promise<CurrentStoredLog | undefined> {
    let repaired: Awaited<ReturnType<typeof repairSessionLogBytes>>
    let stored: CurrentStoredLog
    try {
      repaired = await repairSessionLogBytes(buffer, this.compression)
      if (repaired.changes.length === 0) return undefined
      // Prove the repaired log loads before the stored file is touched.
      stored = await this.decodeStoredLogOnce(path, id, repaired.bytes, revision, undefined, undefined, false)
    } catch {
      // Unknown damage is not mechanically repairable; the caller keeps the
      // original diagnostic instead of guessing.
      return undefined
    }
    const backupPath = `${path}.repair-backup-${new Date().toISOString().replaceAll(':', '-')}-${randomBytes(3).toString('hex')}`
    await copyFile(path, backupPath)
    const temporary = `${path}.repair-${randomBytes(6).toString('hex')}`
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(repaired.bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await rename(temporary, path)
    } catch (error: unknown) {
      await rm(temporary, { force: true })
      throw error
    }
    const notice: SessionRepairNotice = { backupPath, changes: repaired.changes }
    this.repairNotices.set(id, notice)
    this.readOnlyPrefixSessions.delete(id)
    this.ctx.logger.warn(
      `${this.name}: session "${id}" repaired (${repaired.changes.length} event(s), backup at ${backupPath})`,
    )
    const healedRevision = fileRevision(await stat(path, { bigint: true }))
    await this.writeTailWitness(path, repaired.bytes, stored.events.length, healedRevision)
    const healed = { ...stored, revision: healedRevision, repairNotice: notice }
    this.memoizeStoredLog(id, healed)
    return healed
  }

  /** Decode one already-selected byte image without self-healing; the caller decides whether to memoize it. */
  private async decodeStoredLogOnce(
    path: string,
    expectedId: SessionId,
    buffer: Buffer,
    revision: PersistenceRevision,
    maxEvents?: number,
    signal?: AbortSignal,
    cacheable = true,
  ): Promise<CurrentStoredLog> {
    let parsed: {
      meta: SessionHeader
      inheritedEventCount: SessionLogOffsetType
      events: SessionEvent[]
      tornTruncateTo: number | undefined
      recoveredTail: SessionEvent[]
    }
    try {
      if (this.compression === 'zstd') {
        parsed = await this.readZstdPrefix(buffer, signal, maxEvents)
      } else {
        signal?.throwIfAborted()
        const { meta, inheritedEventCount, events, committedBytes } = scanLog(buffer, maxEvents)
        signal?.throwIfAborted()
        parsed = {
          meta,
          inheritedEventCount,
          events,
          tornTruncateTo: committedBytes < buffer.byteLength ? committedBytes : undefined,
          // A torn raw tail is one incomplete JSONL line; it holds no complete
          // record to recover.
          recoveredTail: [],
        }
      }
    } catch (error: unknown) {
      signal?.throwIfAborted()
      // A parse-time format refusal predates any SessionHeader, so attach the
      // artifact this read actually refused; every other parse failure is
      // committed bytes the decoder cannot interpret — damage, classified for
      // the seam's stable error vocabulary.
      if (error instanceof SessionFormatUnsupportedError) {
        throw new SessionFormatUnsupportedError(`${error.message} (raw log: ${path})`, { kind: 'jsonl', path })
      }
      throw new SessionPersistenceCorruptionError(`session "${expectedId}": stored log is corrupt: ${String(error)} (raw log: ${path})`, { cause: error })
    }
    signal?.throwIfAborted()
    await this.assertStoredIdentity(path, SESSION_FORMAT_VERSION, parsed.meta, expectedId, signal)
    signal?.throwIfAborted()
    assertStoredId(expectedId, parsed.meta)
    const location = this.locate(parsed.meta)
    validateStoredEvents(parsed.meta, parsed.events, location)
    const { events, ...rest } = parsed
    const stored: CurrentStoredLog = {
      status: 'current',
      ...rest,
      ...freezeStoredEvents(events),
      revision,
    }
    if (cacheable) await this.writeTailWitness(path, buffer, events.length, revision)
    return stored
  }

  /** Record the validated compressed prefix for a later trusted tail read. */
  private async writeTailWitness(
    path: string,
    buffer: Buffer,
    eventCount: number,
    revision: PersistenceRevision,
  ): Promise<void> {
    if (this.compression !== 'zstd') return
    try {
      const { frames, tornStart } = scanZstdFrames(buffer)
      if (tornStart !== undefined || frames.length === 0) return
      const record: TailCacheRecord = {
        version: 1,
        formatVersion: SESSION_FORMAT_VERSION,
        revision,
        frameCount: frames.length,
        frameEnd: buffer.length,
        eventCount,
        prefixHash: tailPrefixHash(buffer, buffer.length),
      }
      await writeTailCache(path, record)
    } catch {
      // The witness is an optimization; a failed write only costs a full read next time.
    }
  }

  /** Insert one parsed log into the bounded handoff cache. */
  private memoizeStoredLog(id: SessionId, stored: StoredLog): void {
    this.coldLogMemo.delete(id)
    if (stored.events.length > COLD_LOG_MEMO_MAX_EVENTS) {
      this.releaseLargeLog()
      const timer = setTimeout(() => { this.releaseLargeLog() }, LARGE_LOG_HANDOFF_MS)
      timer.unref()
      this.largeLogHandoff = { id, timer }
    }
    this.coldLogMemo.set(id, stored)
    for (const oldest of this.coldLogMemo.keys()) {
      if (this.coldLogMemo.size <= COLD_LOG_MEMO_MAX_ENTRIES) break
      this.coldLogMemo.delete(oldest)
    }
  }

  /**
   * Resolve a session's current-generation log path.
   * @param id - the stored session to locate.
   * @param signal - optional cancellation for the directory scans.
   * @returns the current artifact path, or `undefined` while only a historical generation exists.
   */
  async resolveCurrentLog(id: SessionId, signal?: AbortSignal): Promise<string | undefined> {
    await this.ensureRootEncoding()
    signal?.throwIfAborted()
    const selected = await this.findLog(id, signal)
    if (selected === undefined) return undefined
    if (selected.sourceVersion === SESSION_FORMAT_VERSION) return selected.sourcePath
    if (selected.sourceVersion < SESSION_FORMAT_VERSION) return undefined
    const reason = sessionFormatVersionRefusal(id, selected.sourceVersion)
    throw new SessionFormatUnsupportedError(
      `${reason} (raw log: ${selected.sourcePath})`,
      { kind: 'jsonl', path: selected.sourcePath },
    )
  }

  /**
   * Durably append one validated batch; lazily materializes on the first write.
   * @param header - the session's stored header.
   * @param events - the validated contiguous batch, in seq order.
   * @param isMaterialized - whether the session already has a durable artifact.
   * @param inheritedEventCount - the exact fork-inherited prefix length written into a materializing header line.
   */
  async persistBatch(
    header: SessionHeader,
    events: readonly SessionEvent[],
    isMaterialized: boolean,
    inheritedEventCount: SessionLogOffsetType,
  ): Promise<void> {
    this.coldLogMemo.delete(header.id)
    await this.ensureRootEncoding()
    if (isMaterialized) {
      await this.appendLines(header, events)
    } else {
      await this.materialize(header, inheritedEventCount, events)
      this.tracker.materialized(header.id)
    }
  }

  /**
   * Materialize a header-only artifact for an explicitly durable empty session.
   * @param header - the session's stored header.
   * @param inheritedEventCount - the exact fork-inherited prefix length written into the header line.
   */
  async persistHeader(header: SessionHeader, inheritedEventCount: SessionLogOffsetType): Promise<void> {
    this.coldLogMemo.delete(header.id)
    await this.ensureRootEncoding()
    await this.materialize(header, inheritedEventCount, [])
    this.tracker.materialized(header.id)
  }

  /**
   * Truncate a torn physical tail durably before this session's first new append.
   * @param header - the session's stored header.
   * @param truncateTo - the byte offset the artifact is truncated to.
   */
  async truncateTornTail(header: SessionHeader, truncateTo: number): Promise<void> {
    this.coldLogMemo.delete(header.id)
    await this.repair(header, truncateTo)
    this.ctx.logger.warn(`${name}: session "${header.id}" recovered from a torn tail; incomplete tail bytes were discarded`)
  }

  /**
   * Park a live batch whose final drain failed as the session directory's
   * pending-flush sidecar. The next write open (or re-create) re-appends the
   * batch and removes the marker. A failure here leaves the buffered tail with
   * no durable copy, is reported, and rejects.
   * @param header - the session whose handle failed to drain.
   * @param events - the still-buffered events in seq order.
   */
  async persistPendingFlush(header: SessionHeader, events: readonly SessionEvent[]): Promise<void> {
    const dir = sessionDir(this.root, header.cwd, header.id)
    const path = join(dir, PENDING_FLUSH_FILENAME)
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const content = `${events.map(event => JSON.stringify(event)).join('\n')}\n`
      const tmp = await this.writeSyncedTempFile(path, content)
      await rename(tmp, path)
      // Publish the marker's directory entry durably, the same discipline the
      // log's own materialization uses.
      /* v8 ignore next -- native Windows coverage exercises its own durable-directory path; Linux covers the POSIX peer */
      if (process.platform !== 'win32') await this.syncDirPosix(dir)
      this.ctx.logger.warn(
        `${this.name}: session "${header.id}" final drain failed after retries; `
        + `${events.length} buffered event(s) parked at ${path} [SESSION_FINAL_DRAIN_PARKED]; `
        + 'the next write open re-appends them',
      )
    } catch (error: unknown) {
      this.ctx.logger.warn(
        `${this.name}: session "${header.id}" final drain failed and its pending-flush marker could not be written `
        + `[SESSION_FINAL_DRAIN_LOST]; the buffered tail has no durable copy: ${String(error)}`,
      )
      throw error
    }
  }

  /**
   * Re-append a pending-flush sidecar before serving a write handle, then
   * remove the marker. An absent marker is the normal path; one that cannot be
   * read, parsed, or appended contiguously stays in place and is reported,
   * because dropping it would destroy the only copy of the tail.
   * @param handle - the freshly adopted write handle for the session.
   * @param header - the session's stored header.
   */
  private async recoverPendingFlush(handle: JsonlSessionHandle, header: SessionHeader): Promise<void> {
    const path = join(sessionDir(this.root, header.cwd, header.id), PENDING_FLUSH_FILENAME)
    let raw: string
    try {
      raw = await readFile(path, 'utf8')
    } catch (error: unknown) {
      if (isENOENT(error)) return
      this.ctx.logger.warn(
        `${this.name}: session "${header.id}" pending-flush marker could not be read `
        + `[SESSION_PENDING_FLUSH_UNREADABLE] (${path}): ${String(error)}`,
      )
      return
    }
    let events: SessionEvent[]
    try {
      events = raw.split('\n').filter(line => line.length > 0).map(line => JSON.parse(line) as SessionEvent)
    } catch (error: unknown) {
      this.ctx.logger.warn(
        `${this.name}: session "${header.id}" pending-flush marker is corrupt `
        + `[SESSION_PENDING_FLUSH_CORRUPT] (${path}): ${String(error)}`,
      )
      return
    }
    try {
      await handle.reflushPending(events)
    } catch (error: unknown) {
      this.ctx.logger.warn(
        `${this.name}: session "${header.id}" pending-flush recovery failed `
        + `[SESSION_PENDING_FLUSH_UNRECOVERABLE] (${path}); the marker is retained: ${String(error)}`,
      )
      return
    }
    await rm(path, { force: true })
    this.ctx.logger.warn(
      `${this.name}: session "${header.id}" recovered ${events.length} event(s) from a failed final drain `
      + '[SESSION_FINAL_DRAIN_RECOVERED]',
    )
  }

  /**
   * Whether this process still tracks a created-but-unmaterialized session.
   * @param id - the session to test.
   * @returns true while the pending entry exists.
   */
  hasPendingSession(id: SessionId): boolean {
    return this.tracker.hasPending(id)
  }

  /**
   * Release one handle's backend bookkeeping on close.
   * @param handle - the closing handle.
   * @param materialized - whether the session reached durable storage.
   */
  releaseHandle(handle: JsonlSessionHandle, materialized: boolean): void {
    this.tracker.release(handle, materialized)
  }

  /**
   * Acquire the session directory's kernel write lock; the kernel holds it
   * until the handle's close releases the descriptor, including on process death.
   * @param id - the session the lock guards.
   * @param cwd - header cwd used to derive the directory for a fresh session.
   * @param dir - the resolved directory of an existing artifact, when known.
   * @returns the held lock.
   */
  private acquireLease(id: SessionId, cwd: string | undefined, dir = sessionDir(this.root, cwd, id)): Promise<SessionWriteLease> {
    return SessionWriteLease.acquire(dir, id)
  }

  /**
   * Acquire the cross-process write lock for a materializing created session,
   * called by its handle immediately before the first log bytes publish.
   * @param header - the session's stored header (its cwd derives the directory).
   * @returns the held lock.
   */
  async acquireWriteLease(header: SessionHeader): Promise<SessionWriteLease> {
    // Refuse an opposite-encoding artifact before the lock's mkdir publishes
    // the session directory — the last moment the directory can be absent.
    await this.rejectOppositeArtifact(header.cwd, header.id)
    return this.acquireLease(header.id, header.cwd)
  }

  /** Decode complete frames and retain complete JSONL records from a torn final frame. */
  private async readZstdPrefix(
    buffer: Buffer,
    signal?: AbortSignal,
    maxEvents?: number,
  ): Promise<{
    meta: SessionHeader
    inheritedEventCount: SessionLogOffsetType
    events: SessionEvent[]
    tornTruncateTo: number | undefined
    recoveredTail: SessionEvent[]
  }> {
    signal?.throwIfAborted()
    const { frames, tornStart } = scanZstdFrames(buffer)
    signal?.throwIfAborted()
    if (frames.length === 0) throw new Error('empty or header-less Zstandard session log')

    const decoder = createZstdFrameDecoder()
    let yieldDeadline = performance.now() + ZSTD_DECODE_YIELD_INTERVAL_MS
    try {
      const decodedFrames = decoder.decode(buffer, frames)
      signal?.throwIfAborted()
      const headerFrame = decodedFrames.next()
      signal?.throwIfAborted()
      /* v8 ignore next -- a non-empty structural frame list makes the decoder yield its first frame or throw. */
      if (headerFrame.done) throw new Error('empty or header-less Zstandard session log')
      assertZstdHeaderFrame(headerFrame.value)
      const scanner = new SessionLogScanner(headerFrame.value, 'recoverable', maxEvents)

      let remainingFrames = frames.length - 1
      for (const plaintext of decodedFrames) {
        signal?.throwIfAborted()
        scanner.write(plaintext)
        remainingFrames -= 1
        if (remainingFrames > 0 && performance.now() >= yieldDeadline) {
          await scheduler.yield()
          signal?.throwIfAborted()
          yieldDeadline = performance.now() + ZSTD_DECODE_YIELD_INTERVAL_MS
        }
      }
      signal?.throwIfAborted()
      const complete = scanner.checkpoint()
      if (complete.committedBytes !== complete.inputBytes) {
        throw new Error('corrupt Zstandard session log: complete frame contains a torn JSONL record')
      }
      if (tornStart === undefined) {
        const prefix = scanner.finish()
        return {
          meta: prefix.meta,
          inheritedEventCount: prefix.inheritedEventCount,
          events: prefix.events,
          tornTruncateTo: undefined,
          recoveredTail: [],
        }
      }
      // A torn final frame's append never resolved, but complete JSONL records
      // already flushed into it are real emitted events: recover them, and let
      // the write path truncate the torn bytes and rewrite them durably.
      let recoveredPlaintext: Buffer = Buffer.alloc(0)
      try {
        signal?.throwIfAborted()
        recoveredPlaintext = await decompressZstdPrefix(buffer.subarray(tornStart))
      } catch {
        /* v8 ignore next -- decoder failure plus concurrent abort is timing-dependent */
        if (signal?.aborted) signal.throwIfAborted()
        // A structurally incomplete final frame may end before Node's decoder
        // can emit any plaintext; the complete prior frames remain recoverable.
      }
      signal?.throwIfAborted()
      scanner.write(recoveredPlaintext)
      const prefix = scanner.finish()
      return {
        meta: prefix.meta,
        inheritedEventCount: prefix.inheritedEventCount,
        events: prefix.events,
        tornTruncateTo: tornStart,
        recoveredTail: prefix.events.slice(complete.eventCount),
      }
    } catch (error) {
      /* v8 ignore next -- decoder failure plus concurrent abort is timing-dependent */
      if (signal?.aborted) signal.throwIfAborted()
      throw error
    } finally {
      decoder.close()
    }
  }

  /** Enumerate selected physical generations without interpreting their headers or bodies. */
  private async listGenerations(signal?: AbortSignal): Promise<ResolvedJsonlGeneration[]> {
    const selected = await this.mapSessionDirectories((dir) => {
      signal?.throwIfAborted()
      return this.resolveGenerationInDirectory(dir, signal)
    }, signal)
    return selected.filter(source => source !== undefined)
  }

  /**
   * Apply `task` to every Session directory through the shared listing
   * limiter. Results and the first failure follow the sequential
   * project-then-directory order; a project whose listing fails ends the
   * traversal after the directories of the projects before it.
   * @param task - per-directory operation; must not wait on the listing limiter.
   * @param signal - optional cancellation for directory listings.
   * @returns per-directory results in traversal order.
   */
  private async mapSessionDirectories<R>(
    task: (dir: string) => Promise<R>,
    signal?: AbortSignal,
  ): Promise<R[]> {
    const limit = this.listLimit
    // The root read counts against the same bound as every other listing read.
    const projectDirs = await limit(() => this.listProjectDirs(signal))
    const projects = await settleLimited(limit, projectDirs, project => this.listSessionDirs(project, signal))
    const dirs: string[] = []
    let projectFailure: PromiseRejectedResult | undefined
    for (const outcome of projects) {
      if (outcome.status === 'rejected') {
        projectFailure = outcome
        break
      }
      // Appended one by one: spreading a large project as call arguments exceeds the engine's argument limit.
      for (const dir of outcome.value) dirs.push(dir)
    }
    const results = settledValues(await settleLimited(limit, dirs, task))
    if (projectFailure !== undefined) throw projectFailure.reason
    return results
  }

  /**
   * Read every listed Session's generation header with one stat per generation.
   * @param signal - optional cancellation.
   * @returns the readable artifacts, and the revisions other Sessions' historical
   *   events depend on, for {@link relatedDigest}.
   */
  private async listArtifacts(signal?: AbortSignal): Promise<{
    artifacts: Array<GenerationHeader & { path: string; sourceVersion: number; identity: JsonlPhysicalIdentity }>
    related: RelatedRevisions
  }> {
    signal?.throwIfAborted()
    await this.ensureRootEncoding()
    signal?.throwIfAborted()
    const generations = await this.listGenerations(signal)
    const previous = this.listedHeaders
    const listed = new Map<string, ListedHeader>()
    const headers = await settleLimited(this.listLimit, generations, async (selected) => {
      signal?.throwIfAborted()
      let identity: JsonlPhysicalIdentity
      try {
        identity = await stat(selected.sourcePath, { bigint: true })
      } catch (error: unknown) {
        signal?.throwIfAborted()
        if (!isENOENT(error)) throw error
        return { selected, revision: 'missing', identity: undefined, metadata: undefined }
      }
      signal?.throwIfAborted()
      const revision = fileRevision(identity)
      const memo = previous.get(selected.sourcePath)
      const metadata = memo !== undefined && memo.revision === revision
        ? memo.metadata
        : await this.readListedHeader(selected, signal)
      listed.set(selected.sourcePath, { revision, metadata })
      return { selected, revision, identity, metadata }
    })
    // One unlistable or duplicated artifact must not hide the rest of the
    // root, but it must never disappear without a diagnostic either: collect
    // one report per artifact and log the batch after discovery.
    const reports: string[] = []
    const byId = new Map<
      SessionId,
      GenerationHeader & { path: string; sourceVersion: number; identity: JsonlPhysicalIdentity }
    >()
    const related: RelatedRevisions = { byParent: new Map(), unreadable: [] }
    for (const outcome of headers) {
      if (outcome.status === 'rejected') throw outcome.reason
      const { selected, revision, identity, metadata } = outcome.value
      if (identity === undefined) continue
      if (metadata === undefined) {
        related.unreadable.push([selected.sourcePath, revision])
        const reportKey = `${selected.sourcePath}:${revision}`
        if (!this.reportedHiddenArtifacts.has(reportKey)) {
          this.reportedHiddenArtifacts.add(reportKey)
          reports.push(`session artifact has no readable header and stays hidden from the session list (raw log: ${selected.sourcePath})`)
        }
        continue
      }
      const { origin, parentSession } = metadata.header
      if (origin === 'subagent' && parentSession !== undefined) {
        const siblings = related.byParent.get(parentSession)
        if (siblings === undefined) related.byParent.set(parentSession, [[selected.sourcePath, revision]])
        else siblings.push([selected.sourcePath, revision])
      }
      const candidate = {
        ...metadata,
        path: selected.sourcePath,
        sourceVersion: selected.sourceVersion,
        identity,
      }
      const existing = byId.get(metadata.header.id)
      if (existing === undefined) {
        byId.set(metadata.header.id, candidate)
        continue
      }
      const preferred = preferListedArtifact(existing, candidate)
      const ignored = preferred === existing ? candidate : existing
      byId.set(metadata.header.id, preferred)
      reports.push(
        `duplicate JSONL session id "${metadata.header.id}" appears in multiple project directories: `
        + `listing (raw log: ${preferred.path}), ignoring (raw log: ${ignored.path})`,
      )
    }
    for (const report of reports) this.ctx.logger.warn(`${this.name}: ${report}`)
    signal?.throwIfAborted()
    const changed = listed.size !== previous.size || [...listed].some(([sourcePath, value]) => {
      const prior = previous.get(sourcePath)
      return prior === undefined || prior.revision !== value.revision || prior.metadata !== value.metadata
    })
    this.listedHeaders = listed
    if (changed) this.persistListedHeaders()
    return { artifacts: [...byId.values()], related }
  }

  /** Write the listed-header cache for the next process; a write failure only costs a re-scan. */
  private persistListedHeaders(): void {
    const path = this.listedHeadersCache
    if (path === undefined || this.listedHeaders.size === 0) return
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const tmp = `${path}.${String(process.pid)}.tmp`
      writeFileSync(tmp, serializeV8({
        version: LISTED_HEADERS_CACHE_VERSION,
        entries: [...this.listedHeaders],
      }), { mode: 0o600 })
      renameSync(tmp, path)
    } catch {
      // Caching is an optimization; the directory remains the authority.
    }
  }

  /** Read one listed generation header; an unsupported or corrupt log is not a listed Session. */
  private async readListedHeader(
    selected: ResolvedJsonlGeneration,
    signal?: AbortSignal,
  ): Promise<GenerationHeader | undefined> {
    try {
      return await this.readGenerationHeader(selected, undefined, signal)
    } catch (error: unknown) {
      if (error instanceof SessionFormatUnsupportedError || error instanceof SessionPersistenceCorruptionError) {
        return undefined
      }
      throw error
    }
  }

  /** Read and translate one selected generation header without inspecting its body. */
  private async readGenerationHeader(
    selected: ResolvedJsonlGeneration,
    expectedId?: SessionId,
    signal?: AbortSignal,
  ): Promise<GenerationHeader | undefined> {
    let first: string | undefined
    try {
      first = this.compression === 'zstd'
        ? await this.readFirstZstdLine(selected.sourcePath, signal)
        : await this.readFirstLine(selected.sourcePath, signal)
    } catch (error: unknown) {
      signal?.throwIfAborted()
      if (isENOENT(error)) return undefined
      throw error
    }
    signal?.throwIfAborted()
    if (first === undefined) return undefined
    let value: unknown
    try {
      value = JSON.parse(first)
    } catch {
      return undefined
    }
    assertNoRetiredHeaderFields(value)
    const result = sessionFormatCatalog.readHeader(value)
    if ('storedVersion' in result && result.storedVersion !== selected.sourceVersion) {
      throw new Error(
        `session generation filename identifies v${selected.sourceVersion}, `
        + `but its header identifies v${result.storedVersion}`,
      )
    }
    if (result.status === 'unsupported') {
      const physicalId = String((value as { id?: unknown }).id)
      let reason = result.reason
      /* v8 ignore else -- released historical header migrations cannot refuse after physical decoding. */
      if (result.storedVersion > SESSION_FORMAT_VERSION) {
        reason = sessionFormatVersionRefusal(physicalId, result.storedVersion)
      }
      throw new SessionFormatUnsupportedError(
        `${reason} (raw log: ${selected.sourcePath})`,
        { kind: 'jsonl', path: selected.sourcePath },
      )
    }
    if (result.status === 'malformed') return undefined
    const header = this.currentHeader(result.header)
    await this.assertStoredIdentity(
      selected.sourcePath,
      selected.sourceVersion,
      header,
      expectedId,
      signal,
    )
    return {
      header,
      formatStatus: result.status,
    }
  }

  /** Convert format-catalog string identities to current branded Session metadata. */
  private currentHeader(header: {
    readonly version: number
    readonly id: string
    readonly createdAt: number
    readonly cwd?: string
    readonly parentSession?: string
    readonly isSeeded: boolean
    readonly origin?: 'subagent'
    readonly delegationDepth: number
    readonly agentPreset?: string
  }): SessionHeader {
    /* v8 ignore next 3 -- readable catalog results are restored to its configured current version. */
    if (header.version !== SESSION_FORMAT_VERSION) {
      throw new Error(`format catalog returned non-current logical header v${header.version}`)
    }
    return {
      version: SESSION_FORMAT_VERSION,
      id: brandString<SessionId>(header.id),
      createdAt: header.createdAt,
      ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
      ...(header.parentSession === undefined
        ? {}
        : { parentSession: brandString<SessionId>(header.parentSession) }),
      isSeeded: header.isSeeded,
      ...(header.origin === undefined ? {} : { origin: header.origin }),
      delegationDepth: header.delegationDepth,
      ...(header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset }),
    }
  }

  // --- materialization / append / repair (file mechanics) ---

  /** Atomically write the header line + first batch (temp-write, fsync, publish). */
  private async materialize(
    meta: SessionHeader,
    inheritedEventCount: SessionLogOffsetType,
    events: readonly SessionEvent[],
  ): Promise<void> {
    const project = projectDir(this.root, meta.cwd)
    const dir = sessionDir(this.root, meta.cwd, meta.id)
    const finalPath = logPath(this.root, meta.cwd, meta.id, this.compression)
    await this.rejectOppositeArtifact(meta.cwd, meta.id)
    const content = await this.encodeMaterialization(meta, inheritedEventCount, events)
    /* v8 ignore next -- native Windows coverage exercises this platform dispatch; Linux covers the POSIX peer */
    if (process.platform === 'win32') {
      await this.materializeWin32(project, dir, finalPath, meta.id, content)
    } else {
      await this.materializePosix(project, dir, finalPath, meta.id, content)
    }
  }

  /* v8 ignore start -- Windows uses the Win32 durable-publish path; POSIX coverage exercises this peer. */
  private async materializePosix(
    project: string,
    dir: string,
    finalPath: string,
    id: SessionId,
    content: Buffer | string,
  ): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    await this.syncDirPosix(dirname(this.root))
    await mkdir(project, { recursive: true, mode: 0o700 })
    await this.syncDirPosix(this.root)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await this.syncDirPosix(project)
    await this.rejectExistingLog(finalPath, id)
    const tmp = await this.writeSyncedTempFile(finalPath, content)
    // Publish exclusively, NOT with a bare rename(): publishing fails with EEXIST if the
    // final path already exists, so two processes materializing the same id
    // concurrently cannot clobber each other. rename() would silently overwrite.
    let linked = false
    try {
      await publishNewFile(tmp, finalPath)
      linked = true
    } finally {
      // Remove an unpublished temp on failure. After publication, defer cleanup
      // until the directory entry is durable so cleanup cannot reject a live log.
      /* v8 ignore next -- link failure is the TOCTOU/IO race guarded above; not reachable in test */
      if (!linked) await rm(tmp, { force: true })
    }
    // The log is published. fsync the directory so the new entry survives a
    // power loss: the new entry is not crash-durable until the
    // parent directory's metadata is synced.
    await this.syncDirPosix(dir)
    // Best-effort temp cleanup: the log is already published and durable, so a
    // failure to remove the redundant temp hard link must NOT reject the
    // append. Swallow only the rm failure; nothing else of consequence runs here.
    try {
      await rm(tmp, { force: true })
    } catch (_redundantTempRemoveFailed) {
      /* v8 ignore next -- redundant temp link; publish already durable, rm failure is an unreachable IO edge */
    }
  }
  /* v8 ignore stop */

  /* v8 ignore start -- native Windows coverage exercises this integration path */
  private async materializeWin32(
    project: string,
    dir: string,
    finalPath: string,
    id: SessionId,
    content: Buffer | string,
  ): Promise<void> {
    await ensureDurableDirectoryWin32(this.root)
    await ensureDurableDirectoryWin32(project)
    await ensureDurableDirectoryWin32(dir)
    await this.rejectExistingLog(finalPath, id)
    const tmp = await this.writeSyncedTempFile(finalPath, content)
    try {
      await publishNewFileWin32(tmp, finalPath)
    } catch (error) {
      await rm(tmp, { force: true })
      throw error
    }
  }
  /* v8 ignore stop */

  private async rejectExistingLog(finalPath: string, id: SessionId): Promise<void> {
    // Never publish over an existing committed log: materialize is the first
    // write of a session the backend believes is new. A file here means a
    // different session shares this id on disk — reject loudly. (create already
    // guards the create path, so this is unreachable-in-practice TOCTOU
    // defense.)
    /* v8 ignore next 3 -- create guards collisions before materialize; this is a TOCTOU backstop */
    if (await this.resolveGenerationInDirectory(dirname(finalPath)) !== undefined) {
      throw new Error(`refusing to materialize "${id}": a log already exists on disk (open it instead)`)
    }
  }

  private async writeSyncedTempFile(finalPath: string, content: Buffer | string): Promise<string> {
    const tmp = `${finalPath}.${randomBytes(6).toString('hex')}.tmp`
    const handle = await open(tmp, 'wx', 0o600)
    try {
      await handle.writeFile(content)
      await handle.sync()
    } finally {
      await handle.close()
    }
    return tmp
  }

  /** Encode the header and first batch without combining their frame boundaries. */
  private async encodeMaterialization(
    meta: SessionHeader,
    inheritedEventCount: SessionLogOffsetType,
    events: readonly SessionEvent[],
  ): Promise<Buffer | string> {
    const header = JSON.stringify(toHeaderLine(meta, meta.isSeeded ? inheritedEventCount : undefined)) + '\n'
    if (events.length === 0) {
      return this.compression === 'none' ? header : compressZstdFrame(header)
    }
    const body = eventLines(events) + '\n'
    if (this.compression === 'none') return header + body
    const headerFrame = await compressZstdFrame(header)
    const eventFrame = await compressZstdFrame(body)
    return Buffer.concat([headerFrame, eventFrame])
  }

  /** Encode one durable append batch in the configured physical representation. */
  private async encodeEventBatch(events: readonly SessionEvent[]): Promise<Buffer | string> {
    const body = eventLines(events) + '\n'
    return this.compression === 'zstd' ? compressZstdFrame(body) : body
  }

  /** fsync a POSIX directory so a just-created/renamed entry is crash-durable. */
  /* v8 ignore start -- Windows uses write-through namespace operations; POSIX coverage exercises directory fsync. */
  private async syncDirPosix(dir: string): Promise<void> {
    const handle = await open(dir, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }
  /* v8 ignore stop */

  /**
   * Append and fsync event lines. On a partial write or sync failure, restore the
   * previous size before rethrowing because the unchanged cursor will retry the
   * batch; leaving partial bytes would create duplicate sequence numbers.
   */
  private async appendLines(meta: SessionHeader, events: readonly SessionEvent[]): Promise<void> {
    const content = await this.encodeEventBatch(events)
    const path = logPath(this.root, meta.cwd, meta.id, this.compression)
    const handle = await open(path, 'a')
    let closed = false
    const closeAppendHandle = async (): Promise<void> => {
      if (closed) return
      closed = true
      await handle.close()
    }

    try {
      const { size: before } = await handle.stat()
      try {
        await handle.writeFile(content)
        await handle.sync()
      } catch (error) {
        try {
          await closeAppendHandle()
          await this.rollbackAppend(path, before)
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], `failed to roll back append to "${path}"`)
        }
        throw error
      }
    } finally {
      await closeAppendHandle()
    }
  }

  private async rollbackAppend(path: string, size: number): Promise<void> {
    const handle = await open(path, 'r+')
    try {
      await handle.truncate(size)
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  /** Truncate the log file to `offset` bytes and fsync (discard the crash tail). */
  private async repair(meta: SessionHeader, offset: number): Promise<void> {
    const path = logPath(this.root, meta.cwd, meta.id, this.compression)
    await truncate(path, offset)
    const handle = await open(path, 'r+')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  // --- discovery helpers ---

  /**
   * Read the first newline-terminated line of a file without loading the whole
   * file. Returns undefined if the file is empty or has no complete first line.
   * Reads in bounded chunks so a huge log costs only the header read.
   */
  private async readFirstLine(path: string, signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted()
    const handle = await open(path, 'r')
    try {
      signal?.throwIfAborted()
      const chunks: Buffer[] = []
      const buf = Buffer.alloc(8192)
      for (;;) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(buf, 0, buf.length, null)
        signal?.throwIfAborted()
        if (bytesRead === 0) return undefined // EOF with no newline → no complete line
        const slice = buf.subarray(0, bytesRead)
        const nl = slice.indexOf(0x0a)
        if (nl !== -1) {
          chunks.push(slice.subarray(0, nl))
          signal?.throwIfAborted()
          return Buffer.concat(chunks).toString('utf8')
        }
        chunks.push(Buffer.from(slice))
      }
    } finally {
      await handle.close()
    }
  }

  /** Read only the header frame; compression failures reject as corruption, while I/O and cancellation propagate. */
  private async readFirstZstdLine(path: string, signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted()
    const handle = await open(path, 'r')
    try {
      signal?.throwIfAborted()
      let content = Buffer.alloc(0)
      const chunk = Buffer.alloc(8192)
      for (;;) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
        signal?.throwIfAborted()
        if (bytesRead === 0) return undefined
        signal?.throwIfAborted()
        content = Buffer.concat([content, chunk.subarray(0, bytesRead)])
        signal?.throwIfAborted()
        try {
          const first = scanZstdFrames(content, 1).frames[0]
          if (first === undefined) continue
          const plaintext = await decompressZstdFrame(content.subarray(first.start, first.end))
          signal?.throwIfAborted()
          assertZstdHeaderFrame(plaintext)
          return plaintext.subarray(0, -1).toString('utf8')
        } catch (error) {
          /* v8 ignore next -- decoder failure plus concurrent abort is timing-dependent */
          if (signal?.aborted) signal.throwIfAborted()
          throw new SessionPersistenceCorruptionError(
            `corrupt Zstandard session log: header frame failed validation: ${String(error)} (raw log: ${path})`,
            { cause: error },
          )
        }
      }
    } finally {
      await handle.close()
    }
  }

  /** Select the numerically highest canonical generation in one Session directory. */
  private async resolveGenerationInDirectory(
    dir: string,
    signal?: AbortSignal,
  ): Promise<ResolvedJsonlGeneration | undefined> {
    signal?.throwIfAborted()
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error: unknown) {
      if (isENOENT(error)) return undefined
      throw error
    }
    signal?.throwIfAborted()
    const generations: Array<{ readonly path: string; readonly version: number }> = []
    const opposite: string[] = []
    // Read once: every service property access goes through the context proxy,
    // and this loop runs for each file of each stored chat.
    const compression = this.compression
    const oppositeCompression = this.oppositeCompression()
    for (const entry of entries) {
      const version = parseGenerationLogFilename(entry.name, compression)
      if (version !== undefined) {
        generations.push({ path: join(dir, entry.name), version })
        continue
      }
      if (parseGenerationLogFilename(entry.name, oppositeCompression) !== undefined) {
        opposite.push(join(dir, entry.name))
      }
    }
    if (opposite.length > 0) throw this.encodingMismatch(opposite[0] as string)
    const latest = generations.sort((left, right) => right.version - left.version)[0]
    if (latest === undefined) return undefined
    return {
      sourcePath: latest.path,
      sourceVersion: latest.version,
      currentPath: join(
        dir,
        generationLogFilename(sessionFormatCatalog.currentVersion, compression),
      ),
    }
  }

  /** Find the unique authoritative generation for an id across project directories. */
  private async findLog(id: SessionId, signal?: AbortSignal): Promise<ResolvedJsonlGeneration | undefined> {
    const matches: ResolvedJsonlGeneration[] = []
    for (const project of await this.listProjectDirs(signal)) {
      signal?.throwIfAborted()
      await this.rejectLegacyFlatArtifact(project, id, signal)
      signal?.throwIfAborted()
      const dir = join(project, encodeSegment(id))
      const selected = await this.resolveGenerationInDirectory(dir, signal)
      if (selected !== undefined) matches.push(selected)
    }
    if (matches.length > 1) {
      throw new Error(`duplicate JSONL session id "${id}" appears in multiple project directories`)
    }
    signal?.throwIfAborted()
    return matches[0]
  }

  /** Require an existing configured root to be a readable directory. */
  private assertUsableRoot(): void {
    try {
      readdirSync(this.root)
    } catch (error) {
      if (isENOENT(error)) return
      throw error
    }
  }

  /** Reject metadata that does not identify the selected physical log. */
  private async assertStoredIdentity(
    path: string,
    storedVersion: number,
    meta: SessionHeader,
    expectedId?: SessionId,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted()
    if (expectedId !== undefined && meta.id !== expectedId) {
      throw new Error(`corrupt session log "${path}": requested id "${expectedId}" does not match header id "${meta.id}"`)
    }
    let expectedPath: string
    try {
      expectedPath = generationLogPath(
        this.root,
        meta.cwd,
        meta.id,
        storedVersion,
        this.compression,
      )
    } catch (error) {
      throw new Error(`corrupt session log "${path}": header id cannot name a storage path`, { cause: error })
    }
    if (path !== expectedPath && !await this.sameFile(path, expectedPath, signal)) {
      throw new Error(`corrupt session log "${path}": header id "${meta.id}" and cwd identify "${expectedPath}"`)
    }
    signal?.throwIfAborted()
  }

  /** Validate a supported historical header against the selected source path. */
  private validateSourceIdentity(
    selected: ResolvedJsonlGeneration,
    headerValue: Readonly<Record<string, unknown>>,
    expectedId: SessionId,
    signal?: AbortSignal,
  ): void | Promise<void> {
    const result = sessionFormatCatalog.readHeader(headerValue)
    if (result.status !== 'current' && result.status !== 'migration-required') return
    return this.assertStoredIdentity(
      selected.sourcePath,
      selected.sourceVersion,
      this.currentHeader(result.header),
      expectedId,
      signal,
    )
  }

  /**
   * Whether two path spellings resolve to the same physical file. This admits
   * case aliases on case-insensitive filesystems without weakening identity
   * checks on case-sensitive stores.
   */
  private async sameFile(path: string, expectedPath: string, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted()
    try {
      const [actual, expected] = await Promise.all([realpath(path), realpath(expectedPath)])
      signal?.throwIfAborted()
      return actual === expected
    } catch (error) {
      signal?.throwIfAborted()
      /* v8 ignore else -- non-ENOENT realpath failures require an external permission or I/O fault */
      if (isENOENT(error)) return false
      /* v8 ignore next -- non-ENOENT realpath failures are external I/O faults, propagated unchanged */
      throw error
    }
  }

  /** The human-readable project directories under the configured root. */
  private async listProjectDirs(signal?: AbortSignal): Promise<string[]> {
    try {
      signal?.throwIfAborted()
      const entries = await readdir(this.root, { withFileTypes: true })
      signal?.throwIfAborted()
      return entries.filter(e => e.isDirectory()).map(e => join(this.root, e.name))
    } catch (error) {
      // Only an absent root means no sessions; rethrow every other I/O failure.
      if (isENOENT(error)) return []
      throw error
    }
  }

  /** List session-owned directories and reject the obsolete flat-file layout. */
  private async listSessionDirs(project: string, signal?: AbortSignal): Promise<string[]> {
    signal?.throwIfAborted()
    const entries = await readdir(project, { withFileTypes: true })
    signal?.throwIfAborted()
    const legacy = entries.find(entry =>
      entry.isFile() && (entry.name.endsWith('.jsonl') || entry.name.endsWith('.jsonl.zstd')))
    if (legacy !== undefined) throw this.legacyLayout(join(project, legacy.name))
    return entries.filter(entry => entry.isDirectory()).map(entry => join(project, entry.name))
  }

  /** Reject a root that already belongs to the other physical encoding. */
  private ensureRootEncoding(): Promise<void> {
    this.rootEncodingCheck ??= this.checkRootEncoding()
    return this.rootEncodingCheck
  }

  private async checkRootEncoding(): Promise<void> {
    await this.mapSessionDirectories(async (dir) => {
      const incompatible = await this.findOppositeGenerationInDirectory(dir)
      if (incompatible !== undefined) throw this.encodingMismatch(incompatible)
    })
  }

  private async rejectLegacyFlatArtifact(
    project: string,
    id: SessionId,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted()
    const encoded = encodeSegment(id)
    for (const compression of ['zstd', 'none'] as const) {
      const path = join(project, encoded + logSuffix(compression))
      const artifactExists = await this.exists(path)
      signal?.throwIfAborted()
      if (artifactExists) throw this.legacyLayout(path)
    }
  }

  private async rejectOppositeArtifact(cwd: string | undefined, id: SessionId): Promise<void> {
    const path = await this.findOppositeGenerationInDirectory(sessionDir(this.root, cwd, id))
    if (path !== undefined) throw this.encodingMismatch(path)
  }

  /** Return the highest canonical generation encoded with the other configured suffix. */
  private async findOppositeGenerationInDirectory(dir: string): Promise<string | undefined> {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error: unknown) {
      if (isENOENT(error)) return undefined
      throw error
    }
    const generations: Array<{ readonly name: string; readonly version: number }> = []
    for (const entry of entries) {
      const version = parseGenerationLogFilename(entry.name, this.oppositeCompression())
      if (version !== undefined) generations.push({ name: entry.name, version })
    }
    const latest = generations.sort((left, right) => right.version - left.version)[0]
    return latest === undefined ? undefined : join(dir, latest.name)
  }

  private oppositeCompression(): JsonlCompression {
    return this.compression === 'zstd' ? 'none' : 'zstd'
  }

  private encodingMismatch(path: string): Error {
    return new Error(
      `session artifact ${JSON.stringify(path)} uses ${logSuffix(this.oppositeCompression())}, `
      + `but this backend is configured for compression ${JSON.stringify(this.compression)}; `
      + 'use a separate root or select the matching compression mode',
    )
  }

  private legacyLayout(path: string): Error {
    return new Error(
      `session artifact ${JSON.stringify(path)} uses the unsupported flat-file layout; `
      + 'use a separate root or move it into a project/session directory before loading',
    )
  }

  private async exists(path: string): Promise<boolean> {
    try {
      const handle = await open(path, 'r')
      await handle.close()
      return true
    } catch (error) {
      // Only ENOENT means absent. A permission/I/O error must surface rather
      // than letting load or collision checks proceed under false absence.
      /* v8 ignore else -- Windows reports file-valued parents as ENOENT; POSIX covers direct ENOTDIR. */
      if (isENOENT(error)) {
        // Windows reports ENOENT, not ENOTDIR, for `regular-file/child`, so it
        // alone verifies the immediate parent to keep a blocked session
        // directory a storage fault. POSIX open already reported ENOTDIR before
        // this point, where the extra stat would only cost a syscall per probe.
        /* v8 ignore next -- native Windows coverage exercises this platform dispatch; POSIX reports ENOTDIR from open */
        if (process.platform === 'win32') await this.assertLogParentAllowsAbsence(path)
        return false
      }
      /* v8 ignore next -- Windows repairs ENOTDIR from ENOENT above; POSIX covers direct ENOTDIR. */
      throw error
    }
  }

  /* v8 ignore start -- native Windows coverage exercises this repair; POSIX open reports ENOTDIR before this point. */
  private async assertLogParentAllowsAbsence(path: string): Promise<void> {
    try {
      const parent = dirname(path)
      const info = await stat(parent)
      if (info.isDirectory()) return
      const error = new Error(`ENOTDIR: parent path exists but is not a directory: ${parent}`) as NodeJS.ErrnoException
      error.code = 'ENOTDIR'
      error.path = parent
      throw error
    } catch (error) {
      if (isENOENT(error)) return
      throw error
    }
  }
  /* v8 ignore stop */
}

/** JSONL persistence plugin label. */
export const name = 'session-persistence-jsonl'

/** Loader schema for the backend's root, physical encoding, and listing concurrency. */
export const Config: z<Config> = z.object({
  root: z.string().required(),
  compression: JsonlCompressionSchema,
  listConcurrency: z.natural().min(1).default(DEFAULT_LIST_CONCURRENCY),
})

/**
 * Mount persistence with live routing and handles retained through the
 * consumer unloads triggered by removing this provider. Consumers must own
 * cleanup in their injecting scope; concurrent root disposal is not ordered.
 * @param ctx - the owning plugin context.
 * @param config - the storage root, physical encoding, and listing concurrency.
 * @returns resolves when the service is ready.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  let service!: Fiber
  // Keep this generator synchronous so thenable disposers are registered as functions, not awaited.
  ctx.effect(function* () {
    const tracker = new JsonlBackendTracker(name)
    yield tracker.install(ctx)
    service = ctx.plugin({
      name: 'session-persistence-jsonl-service',
      apply(serviceCtx: Context) {
        new JsonlSessionPersistence(serviceCtx, config, tracker)
      },
    })
    yield service.dispose
  }, 'session-persistence-jsonl resources')
  await service.await()
}
