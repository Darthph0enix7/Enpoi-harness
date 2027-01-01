/**
 * The serving side of the peer API: one narrow Typert namespace that maps
 * `peer.*` methods onto `session.*` operations behind a closed dispatch table.
 *
 * Everything a peer may do passes through `resolveTarget` first, so only
 * sessions named by the pairing table are audible; exposure filtering,
 * participant validation, the hop ceiling, and the orphan watchdog are applied
 * here, never in the caller (doc 69 §8, §9.2, §9.3, §10, §11, §12).
 *
 * @module @deepseek-ai/dsh-api-peer/host
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { brandNumber, brandString } from '@deepseek-ai/dsh-brand'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import type { SessionSearchCursor } from '@deepseek-ai/dsh-session-query'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { Remote, RemoteError, TypertRemoteService, type RemoteStream } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-api-session-controller'
// Type-only: the `ctx.tokenMeter` Context merge for the usage-seam probe.
import type {} from '@deepseek-ai/dsh-token-meter'
import type {
  SessionCreateRequest,
  SessionHistoryRecord,
  SessionPromptRequest,
  SessionRequestId,
  SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/types'
import z from '@deepseek-ai/schemastery'
import { decideWorkerAdmission, reconcileCapacity, type CapacityObservation } from './capacity.ts'
import { derivePromptDisposition, type PeerPromptDispositionResult } from './disposition.ts'
import { readWorkspaceFile } from './workspace-file.ts'
import {
  classifyTerminal,
  goalRestartState,
  turnUsageOf,
  finalAssistantOf,
  presentedFilesOf,
  summarizeResultText,
  turnMetricsOf,
  type ResultPresentedFile,
} from './result.ts'
import { toPeerRecords, transparencyExposure } from './exposure.ts'
import {
  debugTargetOf,
  requireDebugExposure,
  requireDescendant,
  serveDebugDiagnostics,
  serveDebugDigest,
  serveDebugSnapshot,
} from './debug.ts'
import {
  PEER_BUDGET_STOP_REASON,
  PeerLatchFold,
  readExecutionStateValue,
  readHostLatch,
  readModelSelectionProjection,
  readTokenUsageProjection,
  tokenBudgetOf,
  type HostLatchFacts,
  type PeerFoldEvent,
} from './latch.ts'
import {
  DEFAULT_BINDINGS_PATH,
  DEFAULT_PAIRINGS_PATH,
  DEFAULT_WATCHDOG_MS,
  PeerPairingsStore,
  dummyVerifyToken,
  expandPeerWorkspaceRoot,
  pairingWorkspaceAllows,
  parseBearerAuthorization,
  resolvePairingAllowedWorkspaces,
  verifyPairingToken,
  verifyRelayProof,
  type LoadedPeerPairings,
  type ResolvedPeerPairing,
} from './pairings.ts'
import {
  DEFAULT_INPUT_RECEIPTS_PATH,
  DEFAULT_RECEIPTS_PATH,
  PeerInputReceiptStore,
  PeerReceiptStore,
  createPayloadHash,
  deterministicCreateSessionId,
  inputReceiptKey,
  promptPayloadHash,
  receiptKey,
  type PeerInputReceipt,
} from './receipts.ts'
import {
  DEFAULT_EXPORT_ROOT,
  checkExportRootAvailable,
  ensureSessionExportDir,
  exportIoError,
  fetchSessionExport,
  listSessionExports,
} from './export-root.ts'
import {
  DEFAULT_JOB_BINDINGS_PATH,
  PeerJobBindingStore,
  requireValidJobId,
  sameLiveJobGeneration,
  validateCreateJob,
  validateExpiryWindow,
  type ValidatedCreateJob,
} from './job-bindings.ts'
import { clampTokenCeiling, effectiveRoutingPolicy } from './routing-policy.ts'
import { PeerSessionShareStore } from './share-store.ts'
import { HARNESS_VERSION } from './version.ts'
import { PeerAskRegistry, summarizeApprovalArguments } from './registry.ts'
import { isFullAccessPairing, redactApprovalQuestions, redactApprovalText, type NeedsUserPolicy } from './approval-policy.ts'
import { PeerExecService } from './remote-exec/service.ts'
import { PeerApprovalsService } from './remote-exec/approvals.ts'
import {
  readSafeDeviceSnapshot,
  remoteDeviceSnapshot,
  type RemoteDeviceSnapshotInput,
  type SafeDeviceSnapshotOptions,
} from './remote-exec/sysinfo.ts'
import { PeerAdminService } from './admin/service.ts'
import { PeerDashboardService } from './admin/dashboard.ts'
import { PeerShareService } from './share-service.ts'
import {
  applyPeerSettings,
  readPeerSettings,
  type PeerSettingsLlm,
  type PeerSettingsSeam,
} from './settings-control.ts'
import { installExecApprovalSeam } from './remote-exec/approval.ts'
import { isLocalPeerCall, LOCAL_PEER_ALIAS } from './local-peer.ts'
import { MIN_WIRE_PROTOCOL_VERSION } from './connections/sync/formats.ts'
import type { ConnectionsService } from './connections/service.ts'
import type { SyncManifest, SyncPullRequest, SyncPullValue, SyncPushRequest, SyncPushValue, SyncResolution, SyncResolveValue } from './connections/sync/types.ts'
import { BoundedFollow, FollowAdmission, followDefaults, untilAborted } from './follow.ts'
import { sealFollowFrame } from './connections/transport.ts'
import { readIdentity } from './connections/identity.ts'
import {
  PEER_METHODS_DIGEST,
  PEER_SCHEMA_DIGEST,
  WIRE_PROTOCOL_VERSION,
} from './wire-schema.ts'
import type {
  PeerAlias,
  PeerAnswer,
  PeerAnswerRequest,
  PeerAnswerValue,
  PeerApprovalsRequest,
  PeerApprovalsValue,
  PeerSessionApprovalView,
  PeerAskId,
  PeerAsksRequest,
  PeerAsksValue,
  PeerCancelRequest,
  PeerCancelValue,
  PeerCapability,
  PeerCreateDefaults,
  PeerCreateDisposition,
  PeerCreateRequest,
  PeerCreateValue,
  PeerDebugChildRequest,
  PeerDebugDiagnosticsRequest,
  PeerDebugDiagnosticsValue,
  PeerDebugDigestRequest,
  PeerDebugDigestValue,
  PeerDebugSnapshotRequest,
  PeerDebugSnapshotValue,
  PeerDeviceName,
  PeerDeviceSnapshotValue,
  PeerExecutionState,
  PeerExportFetchRequest,
  PeerExportFetchValue,
  PeerExportListRequest,
  PeerExportListValue,
  PeerResultArtifact,
  PeerResultArtifactError,
  PeerResultFetchRequest,
  PeerResultFinal,
  PeerResultFinalPart,
  PeerResultRequest,
  PeerResultRunningJob,
  PeerResultUsage,
  PeerResultValue,
  PeerInterruptRequest,
  PeerInterruptValue,
  PeerProgressRequest,
  PeerProgressValue,
  PeerProgressTool,
  PeerProgressText,
  PeerProgressTodo,
  PeerProgressGoal,
  PeerProgressGoalRound,
  PeerHealthValue,
  PeerHealthRequest,
  PeerReadyDiagnostics,
  PeerReadyComposition,
  PeerReadyMcpSurface,
  PeerReadySettings,
  PeerFollowFrame,
  PeerFollowAck,
  PeerFollowRequest,
  PeerHandshakeRequest,
  PeerHandshakeValue,
  PeerJobBinding,
  PeerJobBindingsService,
  PeerJobUpdateRequest,
  PeerJobUpdateValue,
  PeerListEntry,
  PeerListRequest,
  PeerListValue,
  PeerModelSelection,
  PeerModelsRequest,
  PeerModelsValue,
  PeerPageRequest,
  PeerPageValue,
  PeerPairing,
  PeerPairingSummary,
  PeerParticipant,
  PeerParticipantAction,
  PeerProfileIdentityService,
  PeerProfileSummary,
  PeerPromptRequest,
  PeerPromptValue,
  PeerProtocolVersion,
  PeerReadyRequest,
  PeerReadyValue,
  PeerReceiptRequest,
  PeerReceiptValue,
  PeerRequestId,
  PeerRoutingPolicy,
  PeerRoutingService,
  PeerRoutingVerdict,
  PeerSelectModelRequest,
  PeerSelectModelValue,
  PeerSettingsGetRequest,
  PeerSettingsSetRequest,
  PeerSettingsSetValue,
  PeerSettingsView,
  PeerSessionAccess,
  PeerSessionEntry,
  PeerSessionParticipant,
  PeerSessionsRequest,
  PeerSessionsValue,
  PeerAttachRequest,
  PeerAttachValue,
  PeerShareRequest,
  PeerShareValue,
  PeerStateRequest,
  PeerStateValue,
  PeerStopIntent,
  PeerTarget,
  PeerTranscriptMessage,
  PeerTranscriptRequest,
  PeerTranscriptStatus,
  PeerTranscriptValue,
  PeerArchiveRequest,
  PeerArchiveValue,
  PeerPeekRequest,
  PeerPeekValue,
  PeerRenameRequest,
  PeerRenameValue,
  PeerSearchSessionsRequest,
  PeerSearchSessionsValue,
  PeerWaitQuiescentRequest,
  PeerWaitQuiescentValue,
} from './types.ts'

/** Incoming transport credential carried into peer RPC execution. */
export interface PeerAuthContext {
  readonly authorization?: string
  readonly relayProof?: string
}

/** Verified device identity bound after pairing credential check succeeds. */
export interface AuthenticatedPeerContext {
  readonly device: PeerDeviceName
  readonly via: 'bearer' | 'insecure'
  readonly alias?: PeerAlias
}

const peerAuthStorage = new AsyncLocalStorage<PeerAuthContext>()
const authenticatedContextStorage = new AsyncLocalStorage<AuthenticatedPeerContext>()
const STREAM_AUTHORIZATION_SYMBOL = Symbol.for('dsh.gateway.streamAuthorization')
const STREAM_RELAY_PROOF_SYMBOL = Symbol.for('dsh.gateway.streamRelayProof')
const STREAM_SEALED_PAIR_SYMBOL = Symbol.for('dsh.gateway.streamSealedPair')

/**
 * Read the raw `Authorization` header bound to the current peer call, or
 * `undefined` outside one. Exported so the native remote-exec service shares
 * the exact credential context the session API establishes.
 * @returns the raw header value, if bound.
 */
export function readAuthorizationHeader(): string | undefined {
  const peerStore = peerAuthStorage.getStore()
  if (peerStore !== undefined) return peerStore.authorization
  const candidate = (globalThis as Record<PropertyKey, unknown>)[STREAM_AUTHORIZATION_SYMBOL]
  if (candidate instanceof AsyncLocalStorage) {
    const value: unknown = candidate.getStore()
    return typeof value === 'string' ? value : undefined
  }
  return undefined
}

/**
 * Read the relay proof header bound to the current peer call, or `undefined`
 * outside one. The relay receiver adds this per-attachment header; the carrier
 * strips any remote-supplied copy, so only a relay-forwarded request carries it.
 * @returns the raw proof header value, if bound.
 */
export function readRelayProofHeader(): string | undefined {
  const peerStore = peerAuthStorage.getStore()
  if (peerStore !== undefined) return peerStore.relayProof
  const candidate = (globalThis as Record<PropertyKey, unknown>)[STREAM_RELAY_PROOF_SYMBOL]
  if (candidate instanceof AsyncLocalStorage) {
    const value: unknown = candidate.getStore()
    return typeof value === 'string' ? value : undefined
  }
  return undefined
}

/**
 * Read the verified sealed pair id bound to the current stream, or `undefined`
 * outside a proof-admitted WebSocket stream.
 * @returns the caller device id, if bound.
 */
export function readSealedPairId(): string | undefined {
  const candidate = (globalThis as Record<PropertyKey, unknown>)[STREAM_SEALED_PAIR_SYMBOL]
  if (candidate instanceof AsyncLocalStorage) {
    const value: unknown = candidate.getStore()
    return typeof value === 'string' ? value : undefined
  }
  return undefined
}

/**
 * Run one peer operation with an explicit `Authorization` header value bound
 * to the async execution context. HTTP requests populate this automatically via
 * the `connection/request` waterfall; in-process callers and tests use it directly.
 * @param authorization - raw `Authorization` header (e.g. `Bearer <token>`), or `undefined`.
 * @param fn - callback executing the peer call.
 * @returns the callback's return value.
 */
export function withPeerAuth<T>(authorization: string | undefined, fn: () => T, relayProof?: string): T {
  return peerAuthStorage.run(
    {
      ...(authorization === undefined ? {} : { authorization }),
      ...(relayProof === undefined ? {} : { relayProof }),
    },
    fn,
  )
}

/**
 * Read the authenticated peer device context bound by the currently executing
 * `PeerService` method, or `undefined` outside an authenticated peer call.
 * @returns the active authenticated context, if any.
 */
export function currentPeerAuth(): AuthenticatedPeerContext | undefined {
  return authenticatedContextStorage.getStore()
}

/** Peer protocol generation this build serves. */
export const PEER_PROTOCOL_VERSION: PeerProtocolVersion = WIRE_PROTOCOL_VERSION

/**
 * Version reported in the handshake when the deployment configures none. It is
 * the running package manifest's version, the runtime version plugin
 * compatibility reads through `getDshRuntimeVersion()`; a managed `dsh
 * --version` line adds the installer's release identity around it. The
 * handshake therefore identifies the shipped build without a drifting literal.
 */
export const DEFAULT_HARNESS_VERSION = HARNESS_VERSION

export { PEER_METHODS_DIGEST, PEER_SCHEMA_DIGEST }

const FOLLOW_SNAPSHOT_MAX_MESSAGES = 50

/** Default and maximum transcript tail sizes for `peer.transcript`. */
const TRANSCRIPT_DEFAULT_MESSAGES = 20
const TRANSCRIPT_MAX_MESSAGES = 100
const TRANSCRIPT_DEFAULT_MESSAGE_CHARS = 4_000
const TRANSCRIPT_MAX_MESSAGE_CHARS = 65_536

/**
 * Capability ledger: every `PeerCapability` the contract names, marked with
 * whether this build serves it. The `Record` key set is the union, so a new
 * union member fails the build here until it is explicitly marked; the
 * handshake advertises the `served` entries this deployment can actually
 * answer.
 *
 * `assistant-stream` is served: `peer.follow` yields
 * `assistant-stream` frames when the pairing's exposure is `debug` and the
 * caller opts in, and refuses the opt-in otherwise with `peer/forbidden`.
 * The routing three are served only while a `peerRouting` service is mounted
 * (see {@link ROUTING_CAPABILITIES}); `token-ceiling` is served only while the
 * host can read the durable usage projection (see
 * {@link TOKEN_CEILING_CAPABILITIES}); model-attribution is served by this
 * build's contract whenever a create carries it.
 */
export const PEER_CAPABILITY_LEDGER: Readonly<Record<PeerCapability, 'served' | 'planned'>> = {
  'state-latch': 'served',
  'derived-latch': 'served',
  'assistant-stream': 'served',
  'answer-routing': 'served',
  'runaway-ceiling': 'served',
  'session-create': 'served',
  'model-discovery': 'served',
  'model-routing-at-create': 'served',
  'model-switch': 'served',
  'model-attribution': 'served',
  'token-ceiling': 'served',
  'create-receipts': 'served',
  'prompt-receipts': 'served',
  'input-disposition': 'served',
  'fresh-only-create': 'served',
  'job-binding': 'served',
  'profile-identity': 'served',
  'worker-capacity': 'served',
  'ready': 'served',
  'job-result': 'served',
  'prompt-steer': 'served',
  'interrupt': 'served',
  'progress-projection': 'served',
  'health': 'served',
  'export-root': 'served',
  'shape-digest': 'served',
  'durable-asks': 'served',
  'ask-idempotent-answer': 'served',
  'session-approvals': 'served',
  'stop-intent': 'served',
  'cancel-drop-queued': 'served',
  'wait-quiescent': 'served',
  'bounded-follow': 'served',
  'follow-gap-frames': 'served',
  // The host seals every follow item with the calling pair's shared key on a
  // plain-HTTP LAN transport, so a caller may negotiate this and set
  // `request.sealed`. Paired LAN follow no longer leaks model output in clear.
  'sealed-follow': 'served',
  // The host mints a sealed, single-use, time-limited WebSocket upgrade proof
  // so a plain-HTTP follow never sends the bearer in clear.
  'ws-proof': 'served',
  'debug-surface': 'served',
  'session-discovery': 'served',
  'session-attach': 'served',
  'session-share': 'served',
  'transcript-tail': 'served',
  'session-archive': 'served',
  'session-rename': 'served',
  'session-search': 'served',
  // Needs the mounted side-chat service; a host without it omits this.
  'session-peek': 'served',
  // The settings surface needs a mounted settings provider and the live LLM
  // registry (for the provider directory); a host without either omits it.
  'settings-control': 'served',
  'device-admin': 'served',
  'user-confirmed': 'served',
}

/** Bounds of one `peer.searchSessions` call. */
const SESSION_SEARCH_PAGE_SIZE = 100
const SESSION_SEARCH_MAX_PAGES = 20
/** Side-chat threads remembered with the pairing that started them. */
const PEEK_THREADS_MAX = 500

/** The part of the side-chat service `peer.peek` uses. */
interface PeerSideChatSeam {
  ask: (request: {
    readonly sessionId: string
    readonly question: string
    readonly threadId?: string
    readonly provider?: string
    readonly model?: string
    readonly effort?: string
  }) => Promise<Omit<PeerPeekValue, 'target'>>
}

/** A trimmed optional string; an empty or non-string value is a caller error. */
function optionalText(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RemoteError('gateway/bad-request', `${label} must be a non-empty string`, {})
  }
  return value.trim()
}

/**
 * Capabilities that need a mounted `peerRouting` service at handshake time.
 * Without it the host refuses every routing request, so advertising these
 * would promise a switch it cannot serve.
 */
const ROUTING_CAPABILITIES: readonly PeerCapability[] = [
  'model-discovery',
  'model-routing-at-create',
  'model-switch',
]

/**
 * Capabilities that need the durable token-usage seam at handshake time.
 * Without it the host cannot report `budget.metered`, cannot enforce a
 * ceiling, and refuses a create that asks for one, so advertising
 * `token-ceiling` would promise a cost guard that silently does nothing.
 */
const TOKEN_CEILING_CAPABILITIES: readonly PeerCapability[] = ['token-ceiling']

/**
 * Capabilities that need the write-ahead input receipt store (`peer-input-receipts.json`)
 * to have opened cleanly at startup.
 */
const RECEIPT_CAPABILITIES: readonly PeerCapability[] = [
  'create-receipts',
  'prompt-receipts',
  'input-disposition',
  'fresh-only-create',
]

const JOB_BINDING_CAPABILITIES: readonly PeerCapability[] = ['job-binding']
const PROFILE_IDENTITY_CAPABILITIES: readonly PeerCapability[] = ['profile-identity']
const EXPORT_ROOT_CAPABILITIES: readonly PeerCapability[] = ['export-root']

/**
 * Capabilities this build serves. The handshake advertises this set minus the
 * members whose seam is not mounted on the current host.
 */
export const PEER_CAPABILITIES: readonly PeerCapability[] =
  (Object.keys(PEER_CAPABILITY_LEDGER) as PeerCapability[])
    .filter(capability => PEER_CAPABILITY_LEDGER[capability] === 'served')

/**
 * Capabilities the contract defines but this build does not serve yet. The
 * capability gate test requires every ledger entry to be served or planned,
 * and exactly one of the two.
 */
export const PLANNED_PEER_CAPABILITIES: readonly PeerCapability[] =
  (Object.keys(PEER_CAPABILITY_LEDGER) as PeerCapability[])
    .filter(capability => PEER_CAPABILITY_LEDGER[capability] === 'planned')

/** Peer API deployment policy. */
export interface Config {
  /** Ask journal; defaults to `peer-asks.json` beside the input receipts. */
  readonly asksPath?: string
  /** Maximum retained asks; settled records are evicted first. */
  readonly askLimit?: number
  /** Maximum UTF-8 serialized ask journal bytes. */
  readonly askMaxBytes?: number
  /** Maximum UTF-8 bytes in one pending ask record; oversized asks stay local. */
  readonly askRecordMaxBytes?: number
  /** Milliseconds a worker ask may stay parked before it expires; must be a positive bounded value. */
  readonly askParkTimeoutMs?: number
  /**
   * Grace after a peer answer during which the target device's own user can
   * still override it before the waiting tool runs. Defaults to 2000 ms.
   */
  readonly userPriorityMs?: number
  /** Maximum milliseconds one `peer.waitQuiescent` may poll. */
  readonly waitQuiescentMaxMs?: number
  /** Poll interval in milliseconds for `peer.waitQuiescent`. */
  readonly waitQuiescentPollMs?: number
  /** Maximum pending and unacknowledged follow frames per generation. */
  readonly followQueueMaxItems?: number
  /** Maximum serialized UTF-8 bytes of pending and unacknowledged peer follow frames. */
  readonly followQueueMaxBytes?: number
  /** Maximum milliseconds to produce the opening follow frame. */
  readonly followOpenMs?: number
  /** Maximum milliseconds waiting for a frame or its consumption acknowledgement. */
  readonly followIdleMs?: number
  /** Absolute follow generation lifetime in milliseconds. */
  readonly followLifetimeMs?: number
  /** Maximum concurrent follow generations per authenticated alias. */
  readonly followMaxPerAlias?: number
  /** Maximum concurrent follow generations on this host. */
  readonly followMaxPerHost?: number
  /** Maximum admitted follow opens per alias in one rolling window. */
  readonly followOpensPerWindow?: number
  /** Length of the follow-open rate-limit window in milliseconds. */
  readonly followOpenWindowMs?: number
  /** Pairing document path; defaults to `~/.dsh/pairings.yaml`. */
  readonly pairingsPath?: string
  /** Created-session binding path; defaults to `~/.dsh/peer-state.json`. */
  readonly bindingsPath?: string
  /** User-owned symmetric pair directory merged over the pairing file; defaults beside `pairingsPath`. */
  readonly pairsDir?: string
  /** Orphan watchdog in milliseconds; defaults to 15 minutes. */
  readonly watchdogMs?: number
  /** Harness version reported by `peer.handshake`; defaults to the running package manifest version. */
  readonly harnessVersion?: string
  /** Schema digest reported by `peer.handshake`. */
  readonly schemaDigest?: string
  /** Idempotency receipt document path; defaults to `~/.dsh/peer-receipts.json`. */
  readonly receiptsPath?: string
  /** Most `peer.selectModel` receipts retained; oldest evicted first. */
  readonly receiptLimit?: number
  /** Write-ahead receipt document path for `peer.create` and `peer.prompt`; defaults to `~/.dsh/peer-input-receipts.json`. */
  readonly inputReceiptsPath?: string
  /** Most `peer.create`/`peer.prompt` receipts retained; only finalized receipts may be evicted. */
  readonly inputReceiptLimit?: number
  /** Maximum serialized UTF-8 byte size of the write-ahead receipt document. */
  readonly inputReceiptMaxBytes?: number
  /** Maximum code-unit length admitted for a caller-supplied `requestId`. */
  readonly requestIdMaxLength?: number
  /** `peer.models` page size when the caller names none. */
  readonly modelsLimit?: number
  /** Hard `peer.models` page cap, whatever the caller asks for. */
  readonly modelsLimitMax?: number
  /** Persisted worker job-binding path; defaults to `~/.dsh/peer-job-bindings.json` (or beside `bindingsPath`). */
  readonly jobBindingsPath?: string
  /** Maximum job bindings and update receipts retained; only receipts are evicted. */
  readonly jobBindingLimit?: number
  /** Maximum serialized UTF-8 byte size of the job-bindings document. */
  readonly jobBindingMaxBytes?: number
  /** Maximum length permitted for `jobId`. */
  readonly jobIdMaxLength?: number
  /** Maximum job TTL in milliseconds from creation or update time. */
  readonly jobMaxTtlMs?: number
  /** Maximum length permitted for capability names, tool names, MCP endpoint ids, and `credentialRef`. */
  readonly jobIdentifierMaxLength?: number
  /** Maximum entries in `job.capabilities`. */
  readonly jobCapabilitiesMax?: number
  /** Maximum entries in `job.allowedToolNames`. */
  readonly jobToolsMax?: number
  /** Parent directory holding `0700` per-session worker export directories; defaults under peer state dir. */
  readonly exportRoot?: string
  /** Maximum entries returned by `peer.exportList`. */
  readonly exportListMaxFiles?: number
  /** Maximum serialized UTF-8 metadata byte size of a `peer.exportList` response. */
  readonly exportListMaxBytes?: number
  /** Maximum directory entries inspected during one export listing, including skipped entries. */
  readonly exportListMaxScannedEntries?: number
  /** Maximum UTF-8 byte length of a requested export path. */
  readonly exportPathMaxBytes?: number
  /** Maximum byte size readable in one `peer.exportFetch` call (default 8 MiB). */
  readonly exportFetchMaxBytes?: number
  /** Chunk size for the lossless `peer.result` final response (default 1 MiB). */
  readonly resultChunkBytes?: number
  /** Maximum bytes read from one presented file for export (default 16 MiB). */
  readonly resultArtifactMaxBytes?: number
  /** Maximum simultaneously active worker roots (default 3; positive). */
  readonly workerCapacity?: number
  /** Maximum presented files exported per result (default 64). */
  readonly resultMaxArtifacts?: number
  /** Maximum immutable result bundles retained per session (default 128). */
  readonly resultMaxBundles?: number
  /** Maximum total bytes in one result bundle (default 64 MiB). */
  readonly resultMaxBundleBytes?: number
  /** Per-device probe deadline in the peerAdmin.status device dashboard (default 3000 ms). */
  readonly statusProbeTimeoutMs?: number
  /** How long an offline peerAdmin.status device row is cached (default 30000 ms; 0 disables). */
  readonly statusOfflineCacheMs?: number
  /**
   * Owner-configurable classification of requests that really need the user
   * (destructive actions, access outside the allowed area, credentials, stick
   * approvals). Omitted categories default to on.
   */
  readonly needsUser?: NeedsUserPolicy
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Narrow device-to-device peer API surface (namespace `peer`). */
    peerService: PeerService
    /**
     * Optional routing seam the profile provides. The peer host reads it with
     * `ctx.get` at call time and never injects it, because a deployment without
     * a catalogue still serves the non-routing surface.
     */
    peerRouting: PeerRoutingService
    /** Persisted job-binding lookup and revocation seam registered by `PeerService`. */
    peerJobBindings: PeerJobBindingsService
    /** Optional profile identity attestation seam provided by the profile layer. */
    peerProfileIdentity: PeerProfileIdentityService
  }
}

interface ObservationView {
  readonly header: SessionObservation['header']
  readonly cursor: number
  readonly events: readonly PeerFoldEvent[]
  readonly projections: Readonly<Record<string, unknown>> | undefined
}

/** One Session's discovery facts: header, full event log, and projection values. */
interface SessionFacts {
  readonly header: SessionObservation['header']
  readonly events: readonly PeerFoldEvent[]
  readonly projections: Readonly<Record<string, unknown>> | undefined
}

const askDefaults = {
  askLimit: 256,
  askMaxBytes: 1_048_576,
  askRecordMaxBytes: 16_384,
  askParkTimeoutMs: 4 * 60 * 60 * 1000,
  userPriorityMs: 2_000,
}
const waitDefaults = { waitQuiescentMaxMs: 10_000, waitQuiescentPollMs: 100 }
const statusDefaults = { statusProbeTimeoutMs: 3_000, statusOfflineCacheMs: 30_000 }
const maxTimerDelayMs = 2_147_483_647

/**
 * Peer methods check the named Session or workspace against the caller's
 * pairing themselves, so access control decides on the endpoint alone. A
 * non-owner policy cannot list the Sessions a pairing may still create.
 */
const PAIRING_CHECKED = { session: () => undefined, workspace: () => undefined } as const

/**
 * Host service backing the generated `ctx.remote.peer` namespace.
 * @typert service peerService
 */
export class PeerService extends TypertRemoteService {
  /**
   * Build the redacted local device snapshot (identity + stable/dynamic facts)
   * used by peer_device_info/peer_status for this host (owned sysinfo seam).
   * @param options - identity, redaction home, and probe seams.
   * @returns the compact safe snapshot.
   */
  static deviceSnapshot(options: SafeDeviceSnapshotOptions): PeerDeviceSnapshotValue {
    return readSafeDeviceSnapshot(options)
  }

  /**
   * Build the redacted remote device snapshot from facts already observed via
   * existing peer calls (`handshake`, `peer.admin.info`, `peer.exec.sysinfo`).
   * @param input - verified remote identity and observed facts.
   * @returns the compact safe snapshot with explicit unknowns.
   */
  static remoteDeviceSnapshot(input: RemoteDeviceSnapshotInput): PeerDeviceSnapshotValue {
    return remoteDeviceSnapshot(input)
  }

  static inject = ['agentDefaultModel', 'agents', 'sessionController', 'sessionQuery']

  static Config: z<Config> = z.object({
    asksPath: z.string(),
    askLimit: z.number().step(1).min(1).default(askDefaults.askLimit),
    askMaxBytes: z.number().step(1).min(1).default(askDefaults.askMaxBytes),
    askRecordMaxBytes: z.number().step(1).min(1).default(askDefaults.askRecordMaxBytes),
    askParkTimeoutMs: z.number().step(1).min(1).max(maxTimerDelayMs).default(askDefaults.askParkTimeoutMs),
    userPriorityMs: z.number().step(1).min(0).max(maxTimerDelayMs).default(askDefaults.userPriorityMs),
    waitQuiescentMaxMs: z.number().step(1).min(1).max(maxTimerDelayMs).default(waitDefaults.waitQuiescentMaxMs),
    waitQuiescentPollMs: z.number().step(1).min(1).max(maxTimerDelayMs).default(waitDefaults.waitQuiescentPollMs),
    followQueueMaxItems: z.number().step(1).min(1).default(followDefaults.followQueueMaxItems),
    followQueueMaxBytes: z.number().step(1).min(1).default(followDefaults.followQueueMaxBytes),
    followOpenMs: z.number().step(1).min(1).max(maxTimerDelayMs).default(followDefaults.followOpenMs),
    followIdleMs: z.number().step(1).min(1).max(maxTimerDelayMs).default(followDefaults.followIdleMs),
    followLifetimeMs: z.number().step(1).min(1).max(maxTimerDelayMs).default(followDefaults.followLifetimeMs),
    followMaxPerAlias: z.number().step(1).min(1).default(followDefaults.followMaxPerAlias),
    followMaxPerHost: z.number().step(1).min(1).default(followDefaults.followMaxPerHost),
    followOpensPerWindow: z.number().step(1).min(1).default(followDefaults.followOpensPerWindow),
    followOpenWindowMs: z.number().step(1).min(1).max(maxTimerDelayMs).default(followDefaults.followOpenWindowMs),
    pairingsPath: z.string(),
    bindingsPath: z.string(),
    pairsDir: z.string(),
    watchdogMs: z.number().step(1).min(1).default(DEFAULT_WATCHDOG_MS),
    harnessVersion: z.string().default(DEFAULT_HARNESS_VERSION),
    schemaDigest: z.string().default(PEER_SCHEMA_DIGEST),
    receiptsPath: z.string(),
    receiptLimit: z.number().step(1).min(1).default(512),
    inputReceiptsPath: z.string(),
    inputReceiptLimit: z.number().step(1).min(1).default(1024),
    inputReceiptMaxBytes: z.number().step(1).min(1).default(1_048_576),
    requestIdMaxLength: z.number().step(1).min(1).default(256),
    modelsLimit: z.number().step(1).min(1).default(100),
    modelsLimitMax: z.number().step(1).min(1).default(500),
    jobBindingsPath: z.string(),
    jobBindingLimit: z.number().step(1).min(1).default(1024),
    jobBindingMaxBytes: z.number().step(1).min(1).default(1_048_576),
    jobIdMaxLength: z.number().step(1).min(1).default(128),
    jobMaxTtlMs: z.number().step(1).min(1).default(86_400_000),
    jobIdentifierMaxLength: z.number().step(1).min(1).default(128),
    jobCapabilitiesMax: z.number().step(1).min(1).default(64),
    jobToolsMax: z.number().step(1).min(1).default(256),
    exportRoot: z.string(),
    exportListMaxFiles: z.number().step(1).min(1).default(256),
    exportListMaxBytes: z.number().step(1).min(1).default(262_144),
    exportListMaxScannedEntries: z.number().step(1).min(1).default(4_096),
    exportPathMaxBytes: z.number().step(1).min(1).default(4_096),
    exportFetchMaxBytes: z.number().step(1).min(1).default(8_388_608),
    resultChunkBytes: z.number().step(1).min(4_096).max(8_388_608).default(1_048_576),
    resultArtifactMaxBytes: z.number().step(1).min(1).default(16_777_216),
    workerCapacity: z.number().step(1).min(1).default(3),
    resultMaxArtifacts: z.number().step(1).min(1).default(64),
    resultMaxBundles: z.number().step(1).min(1).default(128),
    resultMaxBundleBytes: z.number().step(1).min(1).default(67_108_864),
    statusProbeTimeoutMs: z.number().step(1).min(0).max(maxTimerDelayMs).default(statusDefaults.statusProbeTimeoutMs),
    statusOfflineCacheMs: z.number().step(1).min(0).max(maxTimerDelayMs).default(statusDefaults.statusOfflineCacheMs),
    needsUser: z.object({
      enabled: z.boolean(),
      categories: z.object({
        destructive: z.boolean(),
        outsideWorkspace: z.boolean(),
        credentials: z.boolean(),
        stick: z.boolean(),
      }),
      tools: z.array(z.string()),
      patterns: z.array(z.string()),
    }),
  })

  /** Fresh host boot identity generated per `PeerService` instance. */
  readonly instanceId: string = randomUUID()
  /** Process boot time used only for conservative goal restart evidence. */
  private readonly bootedAt = Date.now()
  /** Pairing table and created-session bindings. */
  readonly pairings: PeerPairingsStore
  /** Ask registry resolving the local-versus-peer answer race. */
  readonly registry: PeerAskRegistry
  /** Restart-safe idempotency receipts for `peer.selectModel`. */
  readonly receipts: PeerReceiptStore
  /** Restart-safe write-ahead receipts for `peer.create` and `peer.prompt`. */
  readonly inputReceipts: PeerInputReceiptStore
  /** Restart-safe non-secret worker job bindings and `peer.jobUpdate` receipts. */
  private readonly jobBindings: PeerJobBindingStore
  /** Durable set of Sessions a human explicitly shared with `sessionAccess: shared` pairs. */
  private readonly shareStore: PeerSessionShareStore

  private readonly resolved: Required<Config>
  private readonly followAdmission: FollowAdmission
  private readonly lifetime = new AbortController()
  private readonly stopRequested = new Map<SessionId, number>()
  /** In-flight worker creates that have reserved capacity but not yet persisted a binding. */
  private readonly workerReservations = new Set<symbol>()
  private readonly followers = new Map<SessionId, number>()
  /** Side-chat thread id to the alias that started it, oldest first. */
  private readonly peekThreads = new Map<string, PeerAlias>()
  private readonly peerActions = new Map<SessionId, PeerParticipantAction>()
  private readonly orphans = new Map<SessionId, ReturnType<typeof setTimeout>>()
  private readonly inputInFlight = new Map<string, Promise<unknown>>()
  /** Turn each Session was last stopped at for its ceiling; a later turn stops again. */
  private readonly budgetStopped = new Map<SessionId, number>()
  /** Single-flight guard for the ceiling observation, with the newest pending turn. */
  private readonly budgetChecks = new Map<SessionId, { again: boolean; turn: number; ceiling: number }>()
  /** In-memory reverse index of binding ceilings, rebuilt when the bindings change. */
  private ceilingIndex: {
    readonly bindings: LoadedPeerPairings['bindings']
    readonly ceilings: ReadonlyMap<SessionId, number>
  } | undefined

  /** This device's own connections identity name, or undefined when absent. */
  private connectionsDeviceName(): string | undefined {
    try {
      return readIdentity()?.name
    } catch {
      return undefined
    }
  }

  /**
   * @param ctx - host context with agents, session query, and Session Controller active.
   * @param config - peer deployment policy.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'peerService', { namespace: 'peer' })
    const bindingsPath = config.bindingsPath ?? DEFAULT_BINDINGS_PATH
    const inputReceiptsPath = config.inputReceiptsPath
      ?? (config.bindingsPath === undefined
        ? DEFAULT_INPUT_RECEIPTS_PATH
        : join(dirname(bindingsPath), 'peer-input-receipts.json'))
    const jobBindingsPath = config.jobBindingsPath
      ?? (config.bindingsPath === undefined && config.inputReceiptsPath === undefined
        ? DEFAULT_JOB_BINDINGS_PATH
        : join(dirname(inputReceiptsPath), 'peer-job-bindings.json'))
    const exportRoot = config.exportRoot
      ?? (config.bindingsPath === undefined
        ? DEFAULT_EXPORT_ROOT
        : join(dirname(bindingsPath), 'peer-exports'))
    this.resolved = {
      asksPath: config.asksPath ?? join(dirname(inputReceiptsPath), 'peer-asks.json'),
      askLimit: config.askLimit ?? askDefaults.askLimit,
      askMaxBytes: config.askMaxBytes ?? askDefaults.askMaxBytes,
      askRecordMaxBytes: config.askRecordMaxBytes ?? askDefaults.askRecordMaxBytes,
      askParkTimeoutMs: config.askParkTimeoutMs ?? askDefaults.askParkTimeoutMs,
      userPriorityMs: config.userPriorityMs ?? askDefaults.userPriorityMs,
      waitQuiescentMaxMs: config.waitQuiescentMaxMs ?? waitDefaults.waitQuiescentMaxMs,
      waitQuiescentPollMs: config.waitQuiescentPollMs ?? waitDefaults.waitQuiescentPollMs,
      followQueueMaxItems: config.followQueueMaxItems ?? followDefaults.followQueueMaxItems,
      followQueueMaxBytes: config.followQueueMaxBytes ?? followDefaults.followQueueMaxBytes,
      followOpenMs: config.followOpenMs ?? followDefaults.followOpenMs,
      followIdleMs: config.followIdleMs ?? followDefaults.followIdleMs,
      followLifetimeMs: config.followLifetimeMs ?? followDefaults.followLifetimeMs,
      followMaxPerAlias: config.followMaxPerAlias ?? followDefaults.followMaxPerAlias,
      followMaxPerHost: config.followMaxPerHost ?? followDefaults.followMaxPerHost,
      followOpensPerWindow: config.followOpensPerWindow ?? followDefaults.followOpensPerWindow,
      followOpenWindowMs: config.followOpenWindowMs ?? followDefaults.followOpenWindowMs,
      pairingsPath: config.pairingsPath ?? DEFAULT_PAIRINGS_PATH,
      bindingsPath,
      pairsDir: config.pairsDir ?? join(dirname(config.pairingsPath ?? DEFAULT_PAIRINGS_PATH), 'connections', 'pairs'),
      watchdogMs: config.watchdogMs ?? DEFAULT_WATCHDOG_MS,
      harnessVersion: config.harnessVersion ?? DEFAULT_HARNESS_VERSION,
      schemaDigest: config.schemaDigest ?? PEER_SCHEMA_DIGEST,
      receiptsPath: config.receiptsPath ?? DEFAULT_RECEIPTS_PATH,
      receiptLimit: config.receiptLimit ?? 512,
      inputReceiptsPath,
      inputReceiptLimit: config.inputReceiptLimit ?? 1024,
      inputReceiptMaxBytes: config.inputReceiptMaxBytes ?? 1_048_576,
      requestIdMaxLength: config.requestIdMaxLength ?? 256,
      modelsLimit: config.modelsLimit ?? 100,
      modelsLimitMax: config.modelsLimitMax ?? 500,
      jobBindingsPath,
      jobBindingLimit: config.jobBindingLimit ?? 1024,
      jobBindingMaxBytes: config.jobBindingMaxBytes ?? 1_048_576,
      jobIdMaxLength: config.jobIdMaxLength ?? 128,
      jobMaxTtlMs: config.jobMaxTtlMs ?? 86_400_000,
      jobIdentifierMaxLength: config.jobIdentifierMaxLength ?? 128,
      jobCapabilitiesMax: config.jobCapabilitiesMax ?? 64,
      jobToolsMax: config.jobToolsMax ?? 256,
      exportRoot,
      exportListMaxFiles: config.exportListMaxFiles ?? 256,
      exportListMaxBytes: config.exportListMaxBytes ?? 262_144,
      exportListMaxScannedEntries: config.exportListMaxScannedEntries ?? 4_096,
      exportPathMaxBytes: config.exportPathMaxBytes ?? 4_096,
      exportFetchMaxBytes: config.exportFetchMaxBytes ?? 8_388_608,
      resultChunkBytes: config.resultChunkBytes ?? 1_048_576,
      resultArtifactMaxBytes: config.resultArtifactMaxBytes ?? 16_777_216,
      workerCapacity: config.workerCapacity ?? 3,
      resultMaxArtifacts: config.resultMaxArtifacts ?? 64,
      resultMaxBundles: config.resultMaxBundles ?? 128,
      resultMaxBundleBytes: config.resultMaxBundleBytes ?? 67_108_864,
      statusProbeTimeoutMs: config.statusProbeTimeoutMs ?? statusDefaults.statusProbeTimeoutMs,
      statusOfflineCacheMs: config.statusOfflineCacheMs ?? statusDefaults.statusOfflineCacheMs,
      needsUser: config.needsUser ?? {},
    }
    this.pairings = new PeerPairingsStore(this.resolved.pairingsPath, this.resolved.bindingsPath, {
      // A rejected reload keeps the previous valid snapshot; without this sink
      // the host would run a stale policy silently. The store dedupes by
      // diagnostic and strips parser code frames before the message arrives.
      onConfigError: (message) => { ctx.logger.warn(`peer-api: pairings reload rejected; previous snapshot kept: ${message}`) },
      onWarning: (message) => { ctx.logger.warn(message) },
      pairsDir: this.resolved.pairsDir,
    })
    this.shareStore = new PeerSessionShareStore(
      join(dirname(this.resolved.inputReceiptsPath), 'peer-shared-sessions.json'),
      (message) => { ctx.logger.warn(message) },
    )
    // Local (human UI) hook: a session menu can mark one of this host's
    // Sessions shared without going through a peer alias.
    ctx.provide('peerSessionShare', {
      has: (sessionId: SessionId) => this.shareStore.has(sessionId),
      set: (sessionId: SessionId, shared: boolean) => this.shareStore.set(sessionId, shared),
    })
    // Owner UI surface: the Session row menu toggles the same durable flag.
    if ((ctx as unknown as { get?: (key: string) => unknown }).get?.('peerShareService') === undefined) {
      new PeerShareService(ctx, this.shareStore)
    }
    this.receipts = new PeerReceiptStore(this.resolved.receiptsPath, this.resolved.receiptLimit)
    this.inputReceipts = new PeerInputReceiptStore(
      this.resolved.inputReceiptsPath,
      this.resolved.inputReceiptLimit,
      this.resolved.inputReceiptMaxBytes,
    )
    const openResult = this.inputReceipts.tryOpen()
    if (!openResult.ok) {
      ctx.logger.warn(`peer-api: input receipts disabled; store failed to open: ${String(openResult.error)}`)
    }
    this.jobBindings = new PeerJobBindingStore(
      this.resolved.jobBindingsPath,
      this.resolved.jobBindingLimit,
      this.resolved.jobBindingMaxBytes,
    )
    const jobOpenResult = this.jobBindings.tryOpen()
    if (!jobOpenResult.ok) {
      ctx.logger.warn(`peer-api: job bindings disabled; store failed to open: ${String(jobOpenResult.error)}`)
    }
    ctx.provide('peerJobBindings', {
      get: (sessionId: SessionId) => this.jobBindings.get(sessionId),
      revoke: (sessionId: SessionId) => this.jobBindings.revoke(sessionId),
    } satisfies PeerJobBindingsService)
    // Restart slot reconciliation: a persisted lease from an earlier boot has
    // no live session here, so it must not keep one of the worker slots. Release
    // it in memory now (so the first `ready`/create is accurate) and persist the
    // settlement asynchronously; the binding record stays for alias replay.
    this.reconcilePersistedWorkerBindings()
    // Fail loud at load when the operator's pairing document is malformed.
    this.pairings.load()
    this.followAdmission = new FollowAdmission(this.resolved)
    const localDeviceName = this.connectionsDeviceName()
    this.registry = new PeerAskRegistry(ctx, this.pairings, {
      path: this.resolved.asksPath, maxCount: this.resolved.askLimit, maxBytes: this.resolved.askMaxBytes,
      maxRecordBytes: this.resolved.askRecordMaxBytes, maxRequestIdLength: this.resolved.requestIdMaxLength, instanceId: this.instanceId,
      parkTimeoutMs: this.resolved.askParkTimeoutMs,
      userPriorityMs: this.resolved.userPriorityMs,
      ...(localDeviceName === undefined ? {} : { localDeviceName }),
      needsUserPolicy: this.resolved.needsUser,
      onOwnerAnswer: (event) => {
        this.recordPeerAction(event.sessionId, {
          action: 'answer',
          actor: event.actor,
          at: Date.now(),
          detail: `${event.askId}${event.userConfirmed ? ' userConfirmed' : ''}`,
        })
      },
    })
    this.registry.install()
    // Native remote execution (Mode A) is a separate host surface that rides
    // this plugin's fiber and shares the same pairing store and credential
    // context. It is skipped if another mount already provided it.
    if ((ctx as unknown as { get?: (key: string) => unknown }).get?.('peerExecService') === undefined) {
      // A host-level approval seam lets `ask` mode put the card in front of the
      // human on this device through the normal approval waterfall. An operator
      // may pre-provide `peerExecApproval`; this only fills the default.
      installExecApprovalSeam(ctx)
      new PeerExecService(ctx, { pairings: this.pairings })
    }
    // Host-wide approvals page (owner-only `peerApprovals` namespace). It
    // provides `ctx.peerExecApprovalPage` only when no page exists; the USB
    // stick's own page overrides this default.
    if ((ctx as unknown as { get?: (key: string) => unknown }).get?.('peerApprovalsService') === undefined) {
      new PeerApprovalsService(ctx, {
        sessionAsks: this.registry,
        deviceName: () => this.pairings.device(),
      })
    }
    // Remote device administration (peer.admin.*) shares the same pairing
    // store and credential context; it is a self-contained module like exec.
    if ((ctx as unknown as { get?: (key: string) => unknown }).get?.('peerAdminService') === undefined) {
      new PeerAdminService(ctx, { pairings: this.pairings })
    }
    // Owner-facing device dashboard (peerAdmin namespace): Settings → Connections
    // reads every paired device and drives the admin surface above.
    if ((ctx as unknown as { get?: (key: string) => unknown }).get?.('peerDashboardService') === undefined) {
      new PeerDashboardService(ctx, {
        pairings: this.pairings,
        probeTimeoutMs: this.resolved.statusProbeTimeoutMs,
        offlineCacheMs: this.resolved.statusOfflineCacheMs,
      })
    }
    ctx.effect(() => {
      const onConnectionRequest = (
        request: IncomingMessage,
        _response: ServerResponse,
        next: () => Promise<void>,
      ): Promise<void> => {
        if (!isPeerHttpUrl(request.url)) return next()
        const authorization = typeof request.headers.authorization === 'string'
          ? request.headers.authorization
          : undefined
        const relayProof = typeof request.headers['x-enpoi-relay-proof'] === 'string'
          ? request.headers['x-enpoi-relay-proof']
          : undefined
        return withPeerAuth(authorization, next, relayProof)
      }
      return ctx.on('connection/request' as never, onConnectionRequest as never)
    }, 'peer-api: http auth context')
    ctx.effect(() => () => {
      this.lifetime.abort()
      for (const timer of this.orphans.values()) clearTimeout(timer)
      this.orphans.clear()
    }, 'peer-api: orphan watchdog')
    // The ceiling watcher is an effect like every other registration: it rides
    // this plugin's fiber and never survives its disposal.
    ctx.on('session/event', (session, event) => { this.onSessionEvent(session, event) })
    // Per-session ceiling bookkeeping must not outlive the Session or its
    // Agent: a detached agent cannot be stopped, and a later attach starts a
    // fresh turn sequence that must be allowed to stop again.
    ctx.on('agent/disposed', ({ agent }) => { this.forgetBudgetStop(agent.id) })
    ctx.on('session/disposed', (session) => {
      this.forgetBudgetStop(session.id)
      this.stopRequested.delete(session.id)
    })
  }

  /**
   * Negotiate protocol, capability, and pairing identity.
   * @param request - caller protocol, harness version, schema digest, and device name.
   * @returns the host identity, boot `instanceId`, capabilities, and authorized pairings for `request.device`.
   * @throws {@link RemoteError} `peer/forbidden` (`reason: 'unauthorized'`) when
   * credentials fail or `device` does not match the authenticated pairing,
   * `gateway/bad-request` when the request is absent or not an object,
   * `peer/version-skew` on protocol divergence.
   */
  @Remote('handshake')
  handshake(request: PeerHandshakeRequest): PeerHandshakeValue {
    const loaded = this.pairings.load()
    const { pairings: authorized, via } = this.authenticateAll(loaded)
    // SRC descriptors cannot see which parameters are required, so an empty
    // args object reaches the method as undefined; reject it as a clean input
    // error instead of the `request.protocolVersion` TypeError it would raise.
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      throw new RemoteError(
        'gateway/bad-request',
        'handshake requires a request object with protocolVersion, harnessVersion, schemaDigest, and device',
        {},
      )
    }
    const localMin = MIN_WIRE_PROTOCOL_VERSION
    const localMax = PEER_PROTOCOL_VERSION
    const peerMin = typeof request.minProtocolVersion === 'number' ? request.minProtocolVersion : request.protocolVersion
    const peerMax = typeof request.maxProtocolVersion === 'number' ? request.maxProtocolVersion : request.protocolVersion
    if (peerMax < localMin || peerMin > localMax) {
      // The ranges do not overlap. Name the device to update; the pairing stays.
      const updateDevice = peerMax < localMin ? request.device : loaded.device
      throw new RemoteError(
        'peer/version-skew',
        `Update ${updateDevice}`,
        {
          expected: localMax,
          received: request.protocolVersion,
          min: localMin,
          max: localMax,
          peerMin,
          peerMax,
          device: updateDevice,
        },
      )
    }
    if (typeof request.device !== 'string' || request.device.length === 0) {
      throw new RemoteError('gateway/bad-request', 'handshake device must be a non-empty string', {})
    }
    const forDevice = authorized.filter(pairing => pairing.peer === request.device)
    if (forDevice.length === 0) throw unauthorizedError()
    return authenticatedContextStorage.run({ device: request.device, via }, () => ({
      protocolVersion: PEER_PROTOCOL_VERSION,
      minProtocolVersion: localMin,
      maxProtocolVersion: localMax,
      harnessVersion: this.resolved.harnessVersion,
      schemaDigest: this.resolved.schemaDigest,
      methodsDigest: PEER_METHODS_DIGEST,
      hostDevice: loaded.device,
      instanceId: this.instanceId,
      capabilities: [...this.advertisedCapabilities()],
      pairings: forDevice.map(pairing => this.describePairing(pairing)),
    }))
  }

  // ── Selective sync transport (Phase 3) ───────────────────────────────────
  // These three methods are the paired peer channel for sync. They refuse any
  // caller that is not an authenticated user pair (a fleet row without
  // `localPairId` never passes), and each delegates to the mounted connections
  // sync engine after the bearer has identified the calling device.

  /**
   * `sync.manifest`: per-category hashes and version vectors.
   * @returns the manifest for the authenticated paired device.
   */
  @Remote('syncManifest')
  async syncManifest(): Promise<SyncManifest> {
    return await this.requireSyncSeam().serveSyncManifest(this.syncCallerDevice())
  }

  /**
   * `sync.pull`: values for requested ids (keys nested-AEAD sealed).
   * @param request - category and item ids the peer asked for.
   * @returns the requested values and their vectors.
   */
  @Remote('syncPull')
  async syncPull(request: SyncPullRequest): Promise<SyncPullValue> {
    const raw: unknown = request
    if (raw === null || typeof raw !== 'object') {
      throw new RemoteError('gateway/bad-request', 'syncPull requires a request object', {})
    }
    return await this.requireSyncSeam().serveSyncPull(this.syncCallerDevice(), request)
  }

  /**
   * `sync.push`: apply incoming items and answer one outcome per id.
   * @param request - category and items the peer pushed.
   * @returns one outcome per pushed id.
   */
  @Remote('syncPush')
  async syncPush(request: SyncPushRequest): Promise<SyncPushValue> {
    const raw: unknown = request
    if (raw === null || typeof raw !== 'object') {
      throw new RemoteError('gateway/bad-request', 'syncPush requires a request object', {})
    }
    return await this.requireSyncSeam().serveSyncPush(this.syncCallerDevice(), request)
  }

  /**
   * `sync.resolve`: one shared conflict decision (chosen value/hash, merged
   * vector, decidedAt/decidedBy) from the paired peer.
   * @param request - the decision to apply.
   * @returns acknowledgement once it is recorded.
   */
  @Remote('syncResolve')
  async syncResolve(request: SyncResolution): Promise<SyncResolveValue> {
    const raw: unknown = request
    if (raw === null || typeof raw !== 'object') {
      throw new RemoteError('gateway/bad-request', 'syncResolve requires a request object', {})
    }
    return await this.requireSyncSeam().serveSyncResolve(this.syncCallerDevice(), request)
  }

  /** Authenticate a sync call and require a user-owned pair entry. */
  private syncCallerDevice(): string {
    const loaded = this.pairings.load()
    const { pairings, via } = this.authenticateAll(loaded)
    if (via !== 'bearer') throw unauthorizedError()
    const userPair = pairings.find(pairing => pairing.localPairId !== undefined && typeof pairing.peer === 'string' && pairing.peer !== '')
    if (userPair === undefined) {
      throw new RemoteError('peer/forbidden', 'sync requires a paired device', { reason: 'sync-pair-required' })
    }
    return userPair.peer
  }

  private requireSyncSeam(): ConnectionsService {
    const service = (this.ctx as unknown as { get(key: string): unknown }).get('connectionsService') as ConnectionsService | undefined
    if (service === undefined) {
      throw new RemoteError('peer/unavailable', 'connections sync is not mounted on this host', { reason: 'sync-unavailable' })
    }
    return service
  }

  /**
   * Read the aggregate execution state for one paired Session. The host's
   * `session.executionState` latch wins when it answers (`source:'host-latch'`);
   * a cold Session or a host without that call keeps the derived fold.
   * @param request - resolved target.
   * @returns latch, descendants, pending asks, model selection, and cursor.
   */
  @Remote('state')
  async state(request: PeerStateRequest): Promise<PeerStateValue> {
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('gateway/bad-request', 'state requires a request object', {})
    }
    const { resolved, auth } = this.authenticateTarget(request.target)
    return authenticatedContextStorage.run(auth, async () => {
      await this.assertSessionWorkspaceAllowedFor(resolved.pairing, resolved.sessionId)
      return this.stateOf(resolved)
    })
  }

  private async stateOf(resolved: ResolvedPeerPairing, signal?: AbortSignal): Promise<PeerStateValue> {
    const observation = await this.observe(resolved.sessionId, signal)
    const fold = this.foldOf(resolved.sessionId, observation)
    const hostLatch = this.hostLatchOf(resolved.sessionId) ?? readHostLatch(observation.projections)
    return {
      target: this.pairings.describe(resolved),
      state: this.snapshotState(resolved, fold, hostLatch, observation.projections),
      cursor: brandNumber<SessionSeq>(observation.cursor),
    }
  }

  /**
   * Read retained pending and settled asks for an authenticated binding.
   * @param request - alias and optional current or retired Session id.
   * @returns retained ask records and the current host identity.
   */
  @Remote({ name: 'asks', resources: PAIRING_CHECKED })
  async asks(request: PeerAsksRequest): Promise<PeerAsksValue> {
    const alias = this.requiredAlias(request, 'asks')
    const rawSessionId: unknown = request.sessionId
    // The local `self` target usually has no bound Session, so a named one is resolved directly.
    const { resolved, auth } = this.authenticateTarget(
      isLocalPeerCall() && typeof rawSessionId === 'string' && rawSessionId.length > 0
        ? { kind: 'session', sessionId: rawSessionId }
        : { kind: 'alias', alias },
    )
    if (rawSessionId !== undefined && (typeof rawSessionId !== 'string' || rawSessionId.length === 0)) {
      throw new RemoteError('gateway/bad-request', 'asks sessionId must be a non-empty string', {})
    }
    const sessionId = request.sessionId ?? resolved.sessionId
    if (sessionId !== resolved.sessionId && !this.pairings.isSessionBoundToAlias(resolved.pairing.alias, sessionId)) {
      throw unauthorizedError()
    }
    return authenticatedContextStorage.run(auth, async () => {
      await this.assertSessionWorkspaceAllowedFor(resolved.pairing, sessionId)
      return {
        instanceId: this.instanceId, asks: this.registry.list({ ...resolved, sessionId }),
      }
    })
  }

  /**
   * List pending session asks across chats for one of the owner's full-access
   * paired devices. A restricted pairing, worker, or USB stick is refused: it
   * must never receive requests belonging to other chats.
   * @param request - caller alias.
   * @returns pending session asks, oldest first.
   */
  @Remote({ name: 'approvals', resources: PAIRING_CHECKED })
  approvals(request: PeerApprovalsRequest): PeerApprovalsValue {
    const alias = this.requiredAlias(request, 'approvals')
    const { resolved } = this.authenticateDeviceTarget({ kind: 'alias', alias })
    if (!isFullAccessPairing(resolved.pairing)) {
      throw new RemoteError(
        'peer/forbidden',
        'only a full-access owner device may list pending session approvals',
        { reason: 'full-access-required' },
      )
    }
    const device = this.pairings.device()
    const approvals: PeerSessionApprovalView[] = []
    for (const ask of this.registry.pendingAll()) {
      // A full-access pairing with a restricted workspace scope must not see
      // asks from sessions outside that scope.
      const session = this.ctx.agents.get(ask.sessionId)?.session
      const cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : undefined
      if (!pairingWorkspaceAllows(resolved.pairing, cwd, homedir())) continue
      const requester = ask.requester
      const shared = {
        askId: ask.askId,
        caller: device,
        createdAt: ask.createdAt,
        sessionId: ask.sessionId,
        device,
        ...(requester === undefined ? {} : { requester }),
        needsUser: ask.needsUser === true,
        ...(ask.needsUserReason === undefined ? {} : { needsUserReason: ask.needsUserReason }),
      }
      if (ask.kind === 'approval') {
        approvals.push({
          ...shared,
          kind: 'approval',
          toolName: ask.toolName,
          ...(ask.reason === undefined ? {} : { reason: redactApprovalText(ask.reason) }),
          ...(ask.command === undefined ? {} : { command: redactApprovalText(ask.command) }),
          ...(ask.path === undefined ? {} : { path: redactApprovalText(ask.path) }),
          ...(ask.cwd === undefined ? {} : { cwd: redactApprovalText(ask.cwd) }),
          ...(ask.summary === undefined ? {} : { summary: redactApprovalText(ask.summary) }),
        })
        continue
      }
      approvals.push({
        ...shared,
        kind: 'question',
        questions: redactApprovalQuestions(ask.questions),
      })
    }
    return { instanceId: this.instanceId, approvals }
  }

  private requiredAlias(request: unknown, method: string): string {
    if (typeof request === 'object' && request !== null && 'alias' in request && typeof request.alias === 'string') return request.alias
    this.authenticateAll(this.pairings.load())
    throw new RemoteError('gateway/bad-request', `${method} requires an alias`, {})
  }

  /**
   * Poll one binding for an observed quiet state; never certify descendant teardown.
   * @param request - alias and bounded polling timeout in milliseconds.
   * @param signal - carrier cancellation.
   * @returns last observed state and whether the deadline elapsed.
   */
  @Remote('waitQuiescent')
  async waitQuiescent(request: PeerWaitQuiescentRequest, signal: AbortSignal): Promise<PeerWaitQuiescentValue> {
    const { resolved, auth } = this.authenticateTarget({ kind: 'alias', alias: this.requiredAlias(request, 'waitQuiescent') })
    signal = this.combinePairingSignal(resolved.pairing.alias, signal)
    const requested = request.timeoutMs
    const maxTimeoutMs = this.resolved.waitQuiescentMaxMs
    if (!Number.isSafeInteger(requested) || requested <= 0) {
      throw new RemoteError(
        'gateway/bad-request',
        `waitQuiescent timeoutMs must be an integer between 1 and ${String(maxTimeoutMs)}`,
        {},
      )
    }
    // Over-large values are clamped, not refused: a caller asking for a longer
    // watch than this Host permits still gets the longest bounded observation.
    const timeoutMs = Math.min(requested, maxTimeoutMs)
    const deadline = new AbortController()
    const cancel = AbortSignal.any([signal, this.lifetime.signal, deadline.signal])
    const timer = setTimeout(() => { deadline.abort() }, timeoutMs).unref()
    let last: PeerStateValue | undefined
    try {
      while (!cancel.aborted) {
        const current = this.authenticateTarget({ kind: 'alias', alias: request.alias }).resolved
        if (current.sessionId !== resolved.sessionId || current.pairing.peer !== resolved.pairing.peer) {
          throw new RemoteError('peer/conflict', 'waitQuiescent alias changed binding', { reason: 'stale-generation' })
        }
        last = await untilAborted(authenticatedContextStorage.run(auth, () => this.stateOf(current, cancel)), cancel)
        if (last.state.stopIntent?.quiescence === 'observed') return { observation: 'observed', timedOut: false, last }
        await sleep(this.resolved.waitQuiescentPollMs, undefined, { signal: cancel, ref: false })
      }
    } catch (error) {
      if (!deadline.signal.aborted || signal.aborted || this.lifetime.signal.aborted) throw error
    } finally {
      clearTimeout(timer)
    }
    return { observation: 'observed', timedOut: true, ...(last === undefined ? {} : { last }) }
  }

  /**
   * List the pairings this caller is authorized to see with a cheap live
   * summary. Discovery is read-only and reports each pairing at its own
   * exposure; a supplied target authenticates and resolves through the same
   * pairing gate as every other call.
   * @param request - optional target narrowing the answer to one pairing.
   * @returns the host device and one row per authorized pairing.
   * @throws {@link RemoteError} `peer/forbidden` (`reason: 'unauthorized'`) on
   * invalid credentials; `peer/not-paired` when an authenticated unbound alias
   * is targeted.
   */
  @Remote('list')
  list(request?: PeerListRequest): PeerListValue {
    const loaded = this.pairings.load()
    if (request?.target !== undefined) {
      const { resolved, auth } = this.authenticateTarget(request.target)
      return authenticatedContextStorage.run(auth, () => ({
        hostDevice: loaded.device,
        pairings: [this.describeListEntry(resolved.pairing)],
      }))
    }
    const { pairings: authorized, via } = this.authenticateAll(loaded)
    const first = authorized[0]
    const listAuth: AuthenticatedPeerContext = {
      device: first?.peer ?? loaded.device,
      via,
    }
    return authenticatedContextStorage.run(listAuth, () => ({
      hostDevice: loaded.device,
      pairings: authorized.map(pairing => this.describeListEntry(pairing)),
    }))
  }

  /** One `peer.list` row: binding facts plus the host latch when that read is cheap. */
  private describeListEntry(pairing: PeerPairing): PeerListEntry {
    const base = {
      alias: pairing.alias,
      peer: pairing.peer,
      exposure: pairing.exposure,
      debug: pairing.debug === true,
      ...(pairing.remoteSessionId === undefined ? {} : { remoteSessionId: pairing.remoteSessionId }),
    }
    const resolved = this.pairings.resolve({ kind: 'alias', alias: pairing.alias })
    if (resolved === undefined) {
      return { ...base, bound: false, summary: 'not bound to a session' }
    }
    const latch = this.hostLatchOf(resolved.sessionId)
    if (latch === undefined) {
      // A cold Session has no attached execution state; the row still reports
      // the binding without paying for a durable scan.
      return {
        ...base,
        bound: true,
        sessionId: resolved.sessionId,
        summary: 'bound; latch unavailable (cold session)',
      }
    }
    const pendingAsks = this.registry.pendingFor(resolved.sessionId, resolved).length
    const lastActivity = latch.lastParticipantAction?.at
      ?? latch.lastTurnEnd?.at
      ?? (latch.latch === 'idle' ? undefined : latch.since)
    return {
      ...base,
      bound: true,
      sessionId: resolved.sessionId,
      latch: latch.latch,
      ...(lastActivity === undefined ? {} : { lastActivity }),
      summary: latchSummary(latch, pendingAsks),
    }
  }

  /**
   * List this host's Sessions a pairing may discover, newest first.
   *
   * Visibility is the pairing's `sessionAccess` (`all` by default for
   * user-owned pairs, `shared` for explicitly shared Sessions only, `none`
   * for discovery-off). Subagent children are never advertised. A page row
   * carries the facts a controller needs to choose a Session — title, preset,
   * model, workspace, running state, last activity, and observed participants
   * — while the expensive per-row observation is paid only for this page.
   * @param request - alias, optional query, cursor, and page limit.
   * @param signal - carrier cancellation for the catalog read.
   * @returns one page of visible Sessions plus the policy that shaped it.
   * @throws {@link RemoteError} `peer/forbidden` on bad credentials;
   * `peer/not-paired` when the alias is unknown.
   */
  @Remote('sessions')
  async sessions(request: PeerSessionsRequest, signal?: AbortSignal): Promise<PeerSessionsValue> {
    const alias = this.requiredAlias(request, 'sessions') as PeerAlias
    const pairing = this.pairings.load().pairings.find(candidate => candidate.alias === alias)
    if (pairing === undefined) {
      // Authenticate before revealing that the alias is unknown.
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('peer/not-paired', `alias ${JSON.stringify(alias)} is not paired`, { alias })
    }
    const auth = this.authenticatePairing(pairing)
    return authenticatedContextStorage.run(auth, async () => {
      const access: PeerSessionAccess = pairing.sessionAccess ?? 'all'
      const device = this.pairings.device()
      if (access === 'none') {
        return { device, access, sessions: [] }
      }
      const limit = request.limit === undefined ? 25 : request.limit
      if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 100) {
        throw new RemoteError('gateway/bad-request', 'sessions limit must be an integer between 1 and 100', {})
      }
      const offset = parseSessionCursor(request.cursor)
      const query = typeof request.query === 'string' && request.query.trim() !== ''
        ? request.query.trim().toLowerCase()
        : undefined
      const summaries = await this.visibleSessionSummaries(pairing, access, signal)
      const filtered: SessionSummary[] = []
      if (query === undefined) {
        for (const summary of summaries) filtered.push(summary)
      } else {
        for (const summary of summaries) {
          if (matchesSessionQuery(summary, query)) filtered.push(summary)
        }
      }
      const slice = filtered.slice(offset, offset + limit)
      const boundAlias = this.bindingsForSession(slice.map(row => row.sessionId))
      const shared = this.shareStore.all()
      const archived = this.archivedSessionIds()
      const sessions: PeerSessionEntry[] = []
      for (const summary of slice) {
        const boundElsewhere = boundAlias.get(summary.sessionId)
        const entry = await this.sessionEntryOf(summary, {
          access,
          shared: shared.has(summary.sessionId),
          ...(boundElsewhere === undefined ? {} : { alias: boundElsewhere }),
          bound: boundAlias.has(summary.sessionId),
        }, signal)
        sessions.push(archived === undefined ? entry : { ...entry, archived: archived.has(summary.sessionId) })
      }
      const nextOffset = offset + sessions.length
      return {
        device,
        access,
        sessions,
        ...(nextOffset < filtered.length ? { nextCursor: String(nextOffset) } : {}),
      }
    })
  }

  /**
   * Bind an existing Session to a pairing without a pre-configured pin.
   *
   * The pairing's `sessionAccess` is enforced here before any binding is
   * written: `all` accepts any non-subagent Session, `shared` only an
   * explicitly shared (or already bound) one, `none` refuses. The binding is
   * durable, so every later prompt/follow/answer/cancel addressed by the alias
   * resolves to this Session and records the caller's attribution.
   * @param request - alias, participant, and the Session to attach.
   * @returns the bound target and its discovery facts.
   * @throws {@link RemoteError} `peer/forbidden`; `peer/not-found` for an
   * unknown Session.
   */
  @Remote({ name: 'attach', resources: PAIRING_CHECKED })
  async attach(request: PeerAttachRequest): Promise<PeerAttachValue> {
    const alias = this.requiredAlias(request, 'attach') as PeerAlias
    const pairing = this.pairings.load().pairings.find(candidate => candidate.alias === alias)
    if (pairing === undefined) {
      // Authenticate before revealing that the alias is unknown.
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('peer/not-paired', `alias ${JSON.stringify(alias)} is not paired`, { alias })
    }
    const auth = this.authenticatePairing(pairing)
    return authenticatedContextStorage.run(auth, async () => {
      const participant = requireParticipant(request.participant, auth.device)
      const sessionId = typeof request.sessionId === 'string' && request.sessionId !== ''
        ? brandString<SessionId>(request.sessionId)
        : undefined
      if (sessionId === undefined) {
        throw new RemoteError('gateway/bad-request', 'attach requires a non-empty sessionId', {})
      }
      const access: PeerSessionAccess = pairing.sessionAccess ?? 'all'
      const bound = this.pairings.resolve({ kind: 'alias', alias })?.sessionId === sessionId
      if (access === 'none') {
        throw routingForbidden('session-access', 'this pairing does not allow session discovery or attach', sessionId)
      }
      const facts = await this.sessionFactsOf(sessionId)
      if (facts === undefined) {
        throw new RemoteError('peer/not-found', `session ${JSON.stringify(sessionId)} was not found`, { sessionId })
      }
      if (facts.header.origin === 'subagent') {
        throw routingForbidden('session-adoption', 'a subagent child Session cannot be attached', sessionId)
      }
      if (access === 'shared' && !bound && !this.shareStore.has(sessionId)) {
        throw routingForbidden('session-access', 'the Session is not shared with this pairing', sessionId)
      }
      await this.pairings.bind(alias, pairing.peer, sessionId)
      this.recordPeerAction(sessionId, { action: 'attach', actor: participant, at: Date.now() })
      const summary = this.summaryFromObservation(sessionId, facts)
      return {
        target: { device: pairing.peer, sessionId, exposure: pairing.exposure, debug: pairing.debug === true, alias },
        session: this.entryFromFacts(summary, facts, {
          access,
          shared: this.shareStore.has(sessionId),
          alias,
          bound: true,
        }),
      }
    })
  }

  /**
   * Mark or unmark one of this host's Sessions as shared with paired devices.
   * The flag is host-owned metadata; a `sessionAccess: shared` pairing
   * discovers exactly these Sessions (plus the one it is bound to).
   * @param request - alias (for authentication), participant, Session, and flag.
   * @returns the Session and its applied share state.
   */
  @Remote({ name: 'share', resources: PAIRING_CHECKED })
  async share(request: PeerShareRequest): Promise<PeerShareValue> {
    const alias = this.requiredAlias(request, 'share') as PeerAlias
    const pairing = this.pairings.load().pairings.find(candidate => candidate.alias === alias)
    if (pairing === undefined) {
      // Authenticate before revealing that the alias is unknown.
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('peer/not-paired', `alias ${JSON.stringify(alias)} is not paired`, { alias })
    }
    const auth = this.authenticatePairing(pairing)
    return authenticatedContextStorage.run(auth, async () => {
      requireParticipant(request.participant, auth.device)
      const sessionId = typeof request.sessionId === 'string' && request.sessionId !== ''
        ? brandString<SessionId>(request.sessionId)
        : undefined
      if (sessionId === undefined) {
        throw new RemoteError('gateway/bad-request', 'share requires a non-empty sessionId', {})
      }
      if (typeof request.shared !== 'boolean') {
        throw new RemoteError('gateway/bad-request', 'share requires a boolean shared flag', {})
      }
      if (!(await this.sessionExistsSafe(sessionId))) {
        throw new RemoteError('peer/not-found', `session ${JSON.stringify(sessionId)} was not found`, { sessionId })
      }
      const shared = await this.shareStore.set(sessionId, request.shared)
      return { sessionId, shared }
    })
  }

  /** The newest-first catalog rows this pairing may discover under its policy. */
  private async visibleSessionSummaries(
    pairing: PeerPairing,
    access: PeerSessionAccess,
    signal?: AbortSignal,
  ): Promise<readonly SessionSummary[]> {
    const boundSessionId = this.pairings.resolve({ kind: 'alias', alias: pairing.alias })?.sessionId
      ?? pairing.sessionId
    const shared = this.shareStore.all()
    let records: Awaited<ReturnType<typeof this.ctx.sessionQuery.listSessions>>
    try {
      records = await this.ctx.sessionQuery.listSessions(signal)
    } catch {
      // A host without a session-query catalog cannot advertise discovery; an
      // empty page is honest and attach still refuses for want of a fact read.
      return []
    }
    const workspaces = this.workspaceIdentities()
    const rows: SessionSummary[] = []
    for (const record of records) {
      signal?.throwIfAborted()
      const header = record.header
      if (header.origin === 'subagent') continue
      const isBound = header.id === boundSessionId
      if (access === 'shared' && !isBound && !shared.has(header.id)) continue
      const agent = this.ctx.agents.get(header.id)
      const projections = this.catalogProjectionsOf(header)
      const metadata = catalogMetadataOf(projections?.values)
      const workspace = workspaces.get(header.id)
      rows.push({
        sessionId: header.id,
        updatedAt: Math.max(header.createdAt, metadata.lastPromptAt ?? 0),
        ...(projections === undefined ? {} : { projections }),
        ...(workspace === undefined ? {} : workspace),
        agentAvailable: agent !== undefined,
        running: agent?.status === 'running',
        blank: false,
        ...(record.formatStatus === undefined ? {} : { formatStatus: record.formatStatus }),
        ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
        ...(header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset }),
      })
    }
    rows.sort((left, right) => right.updatedAt - left.updatedAt)
    return rows
  }

  /**
   * Read the title, model selection, and list metadata of one catalog Session
   * from the live projection registry or the persisted projection cache. Never
   * opens a cold log.
   * @param header - catalog Session header.
   * @returns projection hints, or `undefined` when neither source holds them.
   */
  private catalogProjectionsOf(header: SessionObservation['header']): SessionSummary['projections'] | undefined {
    const keys = ['title', 'modelSelection', 'sessionListMetadata']
    type Snapshot = { readonly asOfSeq: number; readonly values: Readonly<Record<string, unknown>> }
    try {
      const sessions = this.ctx.get('sessions') as { get?: (id: SessionId) => Session | undefined } | undefined
      const live = sessions?.get?.(header.id)
      if (live !== undefined) {
        const registry = this.ctx.get('sessionProjections') as { snapshot?: (session: Session, keys: readonly string[]) => Snapshot } | undefined
        const block = registry?.snapshot?.(live, keys)
        return block === undefined ? undefined : { kind: 'sequenced', asOfSeq: block.asOfSeq, values: block.values } as SessionSummary['projections']
      }
      const cache = this.ctx.get('sessionProjectionCache') as { cachedSnapshot?: (header: SessionObservation['header'], keys: readonly string[]) => Snapshot | undefined } | undefined
      const block = cache?.cachedSnapshot?.(header, keys)
      return block === undefined ? undefined : { kind: 'cached', asOfSeq: block.asOfSeq, values: block.values } as SessionSummary['projections']
    } catch (error) {
      this.ctx.logger.warn(`peer-api: catalog facts for ${JSON.stringify(header.id)} are unavailable: ${String(error)}`)
      return undefined
    }
  }

  /** Workspace identity per accounted Session; empty when the host mounts no registry. */
  private workspaceIdentities(): ReadonlyMap<SessionId, Pick<SessionSummary, 'workspaceId' | 'workspaceTitle'>> {
    const out = new Map<SessionId, Pick<SessionSummary, 'workspaceId' | 'workspaceTitle'>>()
    const registry = this.ctx.get('workspaceRegistry') as {
      list?: () => readonly { readonly id: NonNullable<SessionSummary['workspaceId']>; readonly title: string; readonly sessionIds: readonly SessionId[] }[]
    } | undefined
    for (const workspace of registry?.list?.() ?? []) {
      for (const sessionId of workspace.sessionIds) out.set(sessionId, { workspaceId: workspace.id, workspaceTitle: workspace.title })
    }
    return out
  }

  /** Map each Session to the alias binding it, for page rows and guards. */
  private bindingsForSession(sessionIds: readonly SessionId[]): ReadonlyMap<SessionId, PeerAlias> {
    const wanted = new Set(sessionIds)
    const out = new Map<SessionId, PeerAlias>()
    const loaded = this.pairings.load()
    for (const pairing of loaded.pairings) {
      if (pairing.sessionId !== undefined && wanted.has(pairing.sessionId)) out.set(pairing.sessionId, pairing.alias)
    }
    for (const [alias, binding] of Object.entries(loaded.bindings)) {
      if (wanted.has(binding.sessionId) && !out.has(binding.sessionId)) {
        out.set(binding.sessionId, brandString<PeerAlias>(alias))
      }
    }
    return out
  }

  /**
   * Fill one discovery row. Catalog projections suffice when present; only a
   * Session without them is read from its log.
   */
  private async sessionEntryOf(
    summary: SessionSummary,
    facts: { readonly access: PeerSessionAccess; readonly shared: boolean; readonly alias?: PeerAlias; readonly bound: boolean },
    signal?: AbortSignal,
  ): Promise<PeerSessionEntry> {
    const values = summary.projections?.values as Readonly<Record<string, unknown>> | undefined
    const observed = values === undefined ? await this.sessionFactsOf(summary.sessionId, signal) : undefined
    if (observed === undefined) {
      const latch = this.hostLatchOf(summary.sessionId)
      const title = typeof values?.title === 'string' ? values.title : undefined
      const model = readModelSelectionProjection(values)
      const participants = catalogParticipantsOf(values)
      const owner = participants.find(participant => participant.kind === 'human')
      return {
        sessionId: summary.sessionId,
        running: summary.running,
        lastActivity: summary.updatedAt,
        shared: facts.shared,
        bound: facts.bound,
        ...(facts.alias === undefined ? {} : { alias: facts.alias }),
        ...(summary.agentPreset === undefined ? {} : { agentPreset: summary.agentPreset }),
        ...(summary.cwd === undefined ? {} : { cwd: summary.cwd }),
        ...(summary.workspaceId === undefined ? {} : { workspaceId: summary.workspaceId }),
        ...(summary.workspaceTitle === undefined ? {} : { workspaceTitle: summary.workspaceTitle }),
        ...(latch === undefined ? {} : { latch: latch.latch }),
        ...(title === undefined ? {} : { title }),
        ...(model === undefined ? {} : { model }),
        ...(owner === undefined ? {} : { owner }),
        participants,
      }
    }
    return this.entryFromFacts(summary, observed, facts)
  }

  /** Build one discovery row from an already-observed Session. */
  private entryFromFacts(
    summary: SessionSummary,
    observed: SessionFacts,
    facts: { readonly access: PeerSessionAccess; readonly shared: boolean; readonly alias?: PeerAlias; readonly bound: boolean },
  ): PeerSessionEntry {
    const latch = this.hostLatchOf(summary.sessionId)
    const participants = participantsOfEvents(observed.events)
    const owner = participants.find(participant => participant.kind === 'human')
    const title = typeof observed.projections?.title === 'string' ? observed.projections.title : undefined
    const model = readModelSelectionProjection(observed.projections)
    const lastActivity = observed.events.at(-1)?.time ?? summary.updatedAt
    return {
      sessionId: summary.sessionId,
      running: summary.running,
      lastActivity,
      shared: facts.shared,
      bound: facts.bound,
      ...(facts.alias === undefined ? {} : { alias: facts.alias }),
      ...(title === undefined ? {} : { title }),
      ...(summary.agentPreset === undefined ? {} : { agentPreset: summary.agentPreset }),
      ...(observed.header.agentPreset === undefined ? {} : { agentPreset: observed.header.agentPreset }),
      ...(model === undefined ? {} : { model }),
      ...(summary.cwd === undefined ? {} : { cwd: summary.cwd }),
      ...(summary.workspaceId === undefined ? {} : { workspaceId: summary.workspaceId }),
      ...(summary.workspaceTitle === undefined ? {} : { workspaceTitle: summary.workspaceTitle }),
      ...(latch === undefined ? {} : { latch: latch.latch }),
      ...(owner === undefined ? {} : { owner }),
      participants,
    }
  }

  /** Read one Session's header, projections, and events for discovery. */
  private async sessionFactsOf(sessionId: SessionId, signal?: AbortSignal): Promise<SessionFacts | undefined> {
    let observation: SessionObservation
    try {
      observation = await this.ctx.sessionQuery.observeSession(sessionId, {
        projectionMode: 'all',
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error) {
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return undefined
      throw error
    }
    try {
      return {
        header: observation.header,
        events: [...observation.events],
        projections: observation.projections?.values as unknown as Readonly<Record<string, unknown>> | undefined,
      }
    } finally {
      observation[Symbol.dispose]()
    }
  }

  /** A catalog-shaped summary for a Session observed outside the list read. */
  private summaryFromObservation(sessionId: SessionId, facts: SessionFacts): SessionSummary {
    return {
      sessionId,
      updatedAt: facts.events.at(-1)?.time ?? facts.header.createdAt,
      agentAvailable: this.ctx.agents.get(sessionId) !== undefined,
      running: this.ctx.agents.get(sessionId)?.status === 'running',
      blank: facts.events.every(event => event.type !== 'turn/start'),
      ...(facts.header.cwd === undefined ? {} : { cwd: facts.header.cwd }),
      ...(facts.header.origin === undefined ? {} : { origin: facts.header.origin }),
      ...(facts.header.agentPreset === undefined ? {} : { agentPreset: facts.header.agentPreset }),
    }
  }

  /**
   * Create or explicitly adopt a Session and bind it to a pairing alias.
   *
   * Pairing `create.*` values (`workspaceId`, `cwd`, `agentPreset`,
   * `allowAgentPresets`) act as upper-bound limits: callers may narrow `cwd`
   * within the pinned directory or select a preset within the allowed set, and
   * any attempt to widen is refused with `peer/forbidden`. Adoption is
   * restricted to sessions already bound to or created by this alias (`reason:
   * 'session-adoption'`).
   *
   * When `requestId` is supplied, the host derives a deterministic session id
   * from `(alias, requestId)` when `sessionId` is omitted, writes a write-ahead
   * payload-bound receipt before creating/adopting, replays identical retries
   * with `replayed: true`, and rejects changed payloads under the same id with
   * `peer/conflict` (`reason: 'request-id-reuse'`). If the write-ahead receipt
   * cannot be persisted, creation is refused with `peer/unavailable` before any
   * session or binding side effect.
   *
   * A pairing with a `routing` policy is authoritative: every create (new or
   * adopt) must name a route, the policy is evaluated before any session or
   * selection exists, and the applied selection is the verdict's `selection`
   * (a chain-only request is resolved there). Without a policy the legacy
   * behavior is unchanged and `allowModelChange` gates adopt-time routing.
   * @param request - pairing alias, participant, optional requestId/session, routing, and token ceiling.
   * @returns the resolved target, whether a new Session was created, and receipt metadata when `requestId` was supplied.
   * @throws {@link RemoteError} `peer/not-paired`; `peer/forbidden` for auth,
   * scope limits (`workspace-not-allowed`, `cwd-not-allowed`,
   * `preset-not-allowed`, `session-adoption`), policy refusal, a missing
   * routing service, a ceiling on a host without the usage seam (reason
   * `budget-unmetered`), or an adopt without `allowModelChange`;
   * `peer/conflict` (`reason: 'request-id-reuse'`); `peer/unavailable` when
   * receipt persistence fails; `peer/not-found` for a deeper create failure.
   */
  @Remote({ name: 'create', resources: PAIRING_CHECKED })
  async create(request: PeerCreateRequest): Promise<PeerCreateValue> {
    const loaded = this.pairings.load()
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(loaded)
      throw new RemoteError('gateway/bad-request', 'create requires a request object', {})
    }
    const alias = typeof request.alias === 'string' ? request.alias : undefined
    const pairing = alias === undefined
      ? undefined
      : loaded.pairings.find(candidate => candidate.alias === alias)
    const auth = this.authenticatePairing(pairing)
    return authenticatedContextStorage.run(auth, async () => {
      if (pairing === undefined || pairing.create === undefined) {
        throw new RemoteError('peer/not-paired', `alias ${JSON.stringify(request.alias)} exposes no create binding`, {
          alias: request.alias,
        })
      }
      const participant = requireParticipant(request.participant, auth.device)
      const freshOnly = pairing.create.freshOnly === true || pairing.worker !== undefined
      if (pairing.worker !== undefined && auth.via !== 'bearer') throw unauthorizedError()
      if (freshOnly && request.sessionId !== undefined) {
        throw new RemoteError(
          'peer/forbidden',
          'freshOnly pairing forbids caller-supplied sessionId',
          { reason: 'fresh-only-create' },
        )
      }
      if (freshOnly && request.requestId === undefined) {
        throw new RemoteError(
          'peer/forbidden',
          'freshOnly pairing requires requestId on peer.create',
          { reason: 'request-id-required' },
        )
      }
      const requestId = request.requestId === undefined
        ? undefined
        : requireRequestId(request.requestId, 'create', this.resolved.requestIdMaxLength)
      if (request.job !== undefined && pairing.worker === undefined) {
        throw new RemoteError(
          'peer/forbidden',
          'pairing has no worker policy for job binding',
          { reason: 'worker-policy-required' },
        )
      }
      if (pairing.worker !== undefined && request.job === undefined) {
        throw routingForbidden('job-required', 'worker pairing requires a job binding')
      }
      if (request.job !== undefined && !this.jobBindings.isAvailable()) {
        throw receiptUnavailableError('job-bindings-unavailable', 'job bindings are unavailable on this host')
      }
      if (requestId !== undefined && this.inputReceipts.isAvailable()) {
        const prior = this.inputReceipts.get('create', pairing.alias, requestId)
        if (prior !== undefined) {
          if (request.job !== undefined && pairing.worker !== undefined) {
            validateCreateJob(request.job, pairing.worker, this.jobValidationBounds(), Date.now(), {
              checkExpiryWindow: false, checkPolicy: false,
            })
          }
          if (prior.payloadHash !== createPayloadHash(pairing.alias, request)) {
            throw new RemoteError('peer/conflict', 'create requestId already has another payload', { reason: 'request-id-reuse' })
          }
        }
      }
      const validatedJob = request.job === undefined || pairing.worker === undefined
        ? undefined
        : validateCreateJob(request.job, pairing.worker, this.jobValidationBounds(), Date.now(), {
          checkExpiryWindow: false,
        })
      validateSessionOptions(request)
      if (request.title !== undefined
        && (typeof request.title !== 'string' || request.title.trim() === '' || request.title.length > 200)) {
        throw new RemoteError('gateway/bad-request', 'title must be a non-empty string of at most 200 characters when present', {})
      }
      if (request.planMode === true && pairing.worker === undefined) {
        throw routingForbidden('plan-mode-worker-only', 'plan mode is a worker-contract seam only')
      }
      const createScope = resolveCreateScope(pairing.create, request)
      if (createScope.cwd !== undefined && !this.workspaceAllowedFor(pairing, createScope.cwd)) {
        throw new RemoteError('peer/forbidden', 'requested create workspace is outside this pairing\'s allowed workspaces; extend allowedWorkspaces on the receiver pairing', {
          reason: 'workspace',
          denied: createScope.cwd,
        })
      }
      if (request.sessionId !== undefined
        && this.pairings.isSessionBoundToAlias(pairing.alias, request.sessionId)
        && await this.sessionExistsSafe(request.sessionId)) {
        await this.assertSessionWorkspaceAllowedFor(pairing, request.sessionId)
      }
      const policy = effectiveRoutingPolicy(pairing)
      const routingRequested = request.provider !== undefined
        || request.model !== undefined
        || request.chain !== undefined
        || request.reasoningEffort !== undefined
      // Policy decisions run before any create/adopt/select: a refusal must leave
      // no Session and no selection event behind. A default policy (user-owned
      // debug pair) only governs an explicitly routed create; it must not force
      // every plain create to name a route.
      const policySelection = policy === undefined || (!routingRequested && pairing.routing === undefined)
        ? undefined
        : await this.evaluateCreateRouting(policy, request)
      // A ceiling that is not a positive safe integer would disable enforcement
      // (negative, NaN) or make the stored binding unreadable on the next load.
      if (request.maxTotalTokens !== undefined
        && (!Number.isSafeInteger(request.maxTotalTokens) || request.maxTotalTokens <= 0)) {
        throw new RemoteError('gateway/bad-request', 'maxTotalTokens must be a positive integer', {})
      }
      if (request.maxTotalTokens !== undefined && pairing.worker !== undefined
        && (pairing.worker.maxLimits?.maxTotalTokens === undefined
          || request.maxTotalTokens > pairing.worker.maxLimits.maxTotalTokens)) {
        throw new RemoteError(
          'peer/forbidden',
          'maxTotalTokens exceeds or has no pairing worker policy limit',
          { reason: 'job-limit-exceeded', denied: 'maxTotalTokens' },
        )
      }
      if (request.maxTotalTokens !== undefined
        && request.job?.limits.maxTotalTokens !== undefined
        && request.maxTotalTokens !== request.job.limits.maxTotalTokens) {
        throw new RemoteError(
          'gateway/bad-request',
          'request.maxTotalTokens and job.limits.maxTotalTokens must match when both are provided',
          {},
        )
      }
      const workerTokenDefault = pairing.worker?.maxLimits?.maxTotalTokens
      const requestedCeiling = request.maxTotalTokens ?? request.job?.limits.maxTotalTokens
        ?? (workerTokenDefault === undefined ? undefined : Math.min(workerTokenDefault, policy?.maxTotalTokens ?? workerTokenDefault))
      const clamped = clampTokenCeiling(policy, requestedCeiling)
      if (clamped === 'over') {
        throw routingForbidden(
          'budget',
          `maxTotalTokens exceeds the pairing ceiling of ${String(policy?.maxTotalTokens)}`,
          String(requestedCeiling),
        )
      }
      const ceiling = clamped
      // A ceiling without the usage seam would record a guard that can never
      // read its own spend. Refuse before any Session exists so a caller never
      // believes it capped the worker.
      if (ceiling !== undefined && !this.hasTokenUsageSeam()) {
        throw routingForbidden(
          'budget-unmetered',
          'this host cannot read token usage, so it cannot enforce a token ceiling',
          String(ceiling),
        )
      }
      if (requestId === undefined) {
        return this.executeUnkeyedCreate(
          pairing,
          participant,
          request,
          createScope,
          policySelection,
          routingRequested,
          ceiling,
        )
      }
      if (!this.inputReceipts.isAvailable()) {
        throw receiptUnavailableError('receipt-store-unavailable', 'create receipts are unavailable on this host')
      }
      return this.serializeInputOperation(inputReceiptKey('create', pairing.alias, requestId), () =>
        this.executeKeyedCreate(
          pairing,
          participant,
          brandString<PeerRequestId>(requestId),
          request,
          createScope,
          policySelection,
          routingRequested,
          ceiling,
          validatedJob,
        ))
    })
  }

  private async executeUnkeyedCreate(
    pairing: PeerPairing,
    participant: PeerParticipant,
    request: PeerCreateRequest,
    createScope: { readonly workspaceId?: string; readonly cwd?: string; readonly agentPreset?: string },
    policySelection: PeerModelSelection | undefined,
    routingRequested: boolean,
    ceiling: number | undefined,
  ): Promise<PeerCreateValue> {
    let created = true
    let sessionId = request.sessionId
    let sessionCreatedNow = false
    try {
      if (sessionId !== undefined && await this.sessionExists(sessionId)) {
        if (!this.pairings.isSessionBoundToAlias(pairing.alias, sessionId)) {
          throw routingForbidden(
            'session-adoption',
            'this alias may only adopt sessions already bound to or created by it',
            sessionId,
          )
        }
        created = false
        if (effectiveRoutingPolicy(pairing) === undefined && routingRequested && pairing.allowModelChange !== true) {
          throw new RemoteError(
            'peer/forbidden',
            'adopting an existing Session may not change its routing without allowModelChange',
            { reason: 'model-change' },
          )
        }
      } else {
        if (sessionId !== undefined && this.pairings.isSessionBoundToOtherAlias(pairing.alias, sessionId)) {
          throw routingForbidden(
            'session-adoption',
            'requested sessionId belongs to another pairing alias',
            sessionId,
          )
        }
        if (sessionId !== undefined && !this.pairings.isSessionBoundToAlias(pairing.alias, sessionId)) {
          throw routingForbidden(
            'session-adoption',
            'explicit sessionId adoption requires a session bound to or created by this alias',
            sessionId,
          )
        }
        const createRequest: SessionCreateRequest = {
          ...createScope.workspaceId === undefined
            ? {}
            : { workspaceId: brandString<NonNullable<SessionCreateRequest['workspaceId']>>(createScope.workspaceId) },
          ...createScope.cwd === undefined ? {} : { cwd: createScope.cwd },
          ...createScope.agentPreset === undefined ? {} : { agentPreset: createScope.agentPreset },
        }
        sessionId = (await this.ctx.sessionController.create(createRequest)).sessionId
        sessionCreatedNow = true
        if (request.title !== undefined) await this.applyCreateTitle(sessionId, request.title)
      }
      if (policySelection !== undefined) {
        await this.applySelection(sessionId, policySelection)
      } else if (routingRequested) {
        await this.applySessionRouting(sessionId, request)
      }
      if (sessionId === undefined) throw new RemoteError('gateway/internal', 'session creation returned no id', {})
      await this.applySessionOptions(sessionId, request)
    } catch (error) {
      if (sessionCreatedNow && sessionId !== undefined) await this.disposeCreatedSession(sessionId).catch(() => undefined)
      throw createFailure(error, pairing.alias)
    }
    await this.pairings.bind(
      pairing.alias,
      pairing.peer,
      sessionId,
      ceiling === undefined ? {} : { maxTotalTokens: ceiling },
    )
    this.recordPeerAction(sessionId, { action: 'create', actor: participant, at: Date.now() })
    return {
      target: {
        device: pairing.peer,
        sessionId,
        exposure: pairing.exposure,
        debug: pairing.debug === true,
        alias: pairing.alias,
      },
      created,
    }
  }

  /**
   * Boot reconciliation. An unsettled lease with a closed state (revoked or
   * expired) or no live agent cannot still be running after a restart; settle
   * it so it releases its capacity slot while the record stays replayable.
   * A lease whose agent is live in this process is never settled here.
   */
  private reconcilePersistedWorkerBindings(): void {
    if (!this.jobBindings.isAvailable()) return
    const now = Date.now()
    let changed = false
    for (const binding of this.jobBindings.all()) {
      if (binding.settled === true) continue
      const closed = binding.revoked === true || binding.expiresAt <= now
      let live = false
      try {
        live = this.ctx.agents.get(binding.sessionId) !== undefined
      } catch {
        live = false
      }
      if (!closed && live) continue
      const reason = binding.revoked === true
        ? 'revoked-on-boot'
        : binding.expiresAt <= now ? 'expired-on-boot' : 'no-live-session'
      if (this.jobBindings.markSettled(binding.sessionId, reason, now)) changed = true
    }
    if (changed) {
      void this.jobBindings.persist().catch((error: unknown) => {
        this.ctx.logger.warn(`peer-api: could not persist worker slot reconciliation: ${String(error)}`)
      })
    }
  }

  /** Count live worker roots from persisted bindings plus in-flight reservations. */
  private async reserveWorkerSlot(pairing: PeerPairing): Promise<(() => void) | undefined> {
    if (pairing.worker === undefined) return undefined
    if (!this.jobBindings.isAvailable()) {
      throw new RemoteError('peer/unavailable', 'worker capacity cannot be accounted: job bindings are unavailable', {
        reason: 'worker-capacity-unavailable', retryable: true,
      })
    }
    // Observe closed leases, then re-read the store and make the admission
    // decision synchronously. A root persisted or changed while awaiting is
    // held conservatively; it is never omitted as a stale snapshot.
    const observed = new Map<string, CapacityObservation>()
    const atStart = this.jobBindings.all()
    const now = Date.now()
    for (const binding of atStart) {
      if (binding.settled === true) continue
      const closed = binding.revoked === true || binding.expiresAt <= now
      observed.set(binding.sessionId, {
        sessionId: binding.sessionId,
        ...(binding.revoked === true ? { revoked: true } : {}),
        expiresAt: binding.expiresAt,
        quiescent: closed ? await this.isWorkerQuiescent(binding.sessionId) : false,
      })
    }
    const current = this.jobBindings.all()
    const reconciled = reconcileCapacity(current, observed, Date.now())
    const decision = decideWorkerAdmission({
      cap: this.resolved.workerCapacity,
      reservations: this.workerReservations.size,
      held: reconciled.held.size,
      awaiting: reconciled.awaiting,
    })
    if (!decision.admit) {
      throw new RemoteError(
        'peer/unavailable',
        decision.awaiting > 0
          ? 'worker active-root capacity is awaiting external reconciliation; verify old work stopped before retrying'
          : 'worker active-root capacity reached; retry after an existing job closes',
        {
          reason: decision.awaiting > 0 ? 'worker-capacity-awaiting-reconciliation' : 'worker-capacity',
          retryable: decision.retryable,
          cap: this.resolved.workerCapacity,
          active: decision.used,
        },
      )
    }
    const token = Symbol('worker-slot')
    this.workerReservations.add(token)
    return () => { this.workerReservations.delete(token) }
  }

  /**
   * Strict quiescence for a closed lease. Every owned surface must be observed:
   * exact idle latch, observed jobs service with no running/stopping job, live
   * agent (not running) with an empty queue, and an exact descendant count.
   * Missing observation or a cold session is not quiescence.
   */
  private async isWorkerQuiescent(sessionId: SessionId): Promise<boolean> {
    let latch = this.hostLatchOf(sessionId)
    if (latch === undefined) {
      try {
        const observation = await this.observe(sessionId)
        latch = readHostLatch(observation.projections)
      } catch { return false }
    }
    if (latch === undefined || latch.latch !== 'idle'
      || latch.activeDescendants !== 0 || !latch.descendantsExact) return false
    const jobs = this.ctx.get('jobs') as {
      list?: (caller: SessionId) => readonly { status: string }[]
    } | undefined
    if (typeof jobs?.list !== 'function') return false
    try {
      const rows = jobs.list(sessionId)
      if (!Array.isArray(rows)) return false
      if (rows.some(job => job.status === 'running' || job.status === 'stopping')) return false
    } catch { return false }
    const agent = this.ctx.agents.get(sessionId)
    if (agent === undefined || agent.status === 'running') return false
    const inbox = agent.inbox
    if (inbox.nextTurn.length > 0 || inbox.nextStep.length > 0) return false
    return true
  }

  private async executeKeyedCreate(
    pairing: PeerPairing,
    participant: PeerParticipant,
    requestId: PeerRequestId,
    request: PeerCreateRequest,
    createScope: { readonly workspaceId?: string; readonly cwd?: string; readonly agentPreset?: string },
    policySelection: PeerModelSelection | undefined,
    routingRequested: boolean,
    ceiling: number | undefined,
    validatedJob: ValidatedCreateJob | undefined,
  ): Promise<PeerCreateValue> {
    const freshOnly = pairing.create?.freshOnly === true || pairing.worker !== undefined
    const payloadHash = createPayloadHash(pairing.alias, request)
    const existing = this.inputReceipts.get('create', pairing.alias, requestId)
    if (existing !== undefined) {
      if (existing.payloadHash !== payloadHash) {
        throw new RemoteError(
          'peer/conflict',
          `requestId ${JSON.stringify(requestId)} was already used with a different payload`,
          { reason: 'request-id-reuse' },
        )
      }
      if (existing.phase === 'finalized') {
        if (validatedJob !== undefined && this.jobBindings.get(existing.sessionId)?.jobId !== validatedJob.jobId) {
          throw receiptUnavailableError('job-binding-missing', 'worker create receipt has no matching job binding')
        }
        const profile = pairing.worker === undefined ? undefined : this.describeWorkerProfileOrThrow(existing.sessionId)
        if (existing.profile !== undefined && (profile?.hash !== existing.profile.hash
          || profile.presetId !== existing.profile.presetId)) {
          throw receiptUnavailableError('profile-identity-changed', 'worker profile differs from the create receipt')
        }
        return {
          target: {
            device: pairing.peer,
            sessionId: existing.sessionId,
            exposure: pairing.exposure,
            debug: pairing.debug === true,
            alias: pairing.alias,
          },
          created: existing.created ?? true,
          replayed: true,
          payloadHash: existing.payloadHash,
          instanceId: existing.instanceId,
          ...(profile === undefined ? {} : { profile }),
          ...(existing.diagnostics === undefined ? {} : { diagnostics: existing.diagnostics }),
        }
      }
      // Crashed after write-ahead prepare: reconcile against the session store.
      if (this.pairings.isSessionBoundToOtherAlias(pairing.alias, existing.sessionId)) {
        throw routingForbidden(
          'session-adoption',
          'requested sessionId belongs to another pairing alias',
          existing.sessionId,
        )
      }
      const exists = await this.sessionExists(existing.sessionId)
      if (exists) {
        if (freshOnly && !this.pairings.isSessionBoundToAlias(pairing.alias, existing.sessionId)) {
          throw receiptUnavailableError('worker-create-unsettled', 'prepared receipt cannot prove ownership of an existing session')
        }
        if (validatedJob !== undefined && (this.jobBindings.get(existing.sessionId)?.jobId !== validatedJob.jobId
          || !this.pairings.isSessionBoundToAlias(pairing.alias, existing.sessionId))) {
          throw receiptUnavailableError('worker-create-unsettled', 'prepared worker receipt cannot prove a completed create')
        }
        if (request.sessionId !== undefined && !this.pairings.isSessionBoundToAlias(pairing.alias, existing.sessionId)) {
          throw routingForbidden(
            'session-adoption',
            'this alias may only adopt sessions already bound to or created by it',
            existing.sessionId,
          )
        }
        const created = request.sessionId === undefined
        let profile: PeerProfileSummary | undefined
        let diagnostics: PeerReadyDiagnostics | undefined
        try {
          if (policySelection !== undefined) {
            const current = await this.currentSelectionOf(existing.sessionId)
            if (!sameModelSelection(current, policySelection)) {
              await this.applySelection(existing.sessionId, policySelection)
            }
          } else if (routingRequested) {
            await this.applySessionRouting(existing.sessionId, request)
          }
          await this.applySessionOptions(existing.sessionId, request)
          if (pairing.worker !== undefined) {
            profile = this.describeWorkerProfileOrThrow(existing.sessionId)
            diagnostics = this.describeWorkerDiagnostics(existing.sessionId)
            ensureSessionExportDir(this.resolved.exportRoot, existing.sessionId)
          }
        } catch (error) {
          throw createFailure(error, pairing.alias)
        }
        if (!this.pairings.isSessionBoundToAlias(pairing.alias, existing.sessionId)) {
          await this.pairings.bind(
            pairing.alias,
            pairing.peer,
            existing.sessionId,
            ceiling === undefined ? {} : { maxTotalTokens: ceiling },
          )
        }
        await this.finalizeInputReceipt({
          kind: 'create',
          alias: pairing.alias,
          requestId,
          payloadHash,
          instanceId: existing.instanceId,
          sessionId: existing.sessionId,
          created,
          ...(profile === undefined ? {} : { profile }),
          ...(diagnostics === undefined ? {} : { diagnostics }),
        })
        return {
          target: {
            device: pairing.peer,
            sessionId: existing.sessionId,
            exposure: pairing.exposure,
            debug: pairing.debug === true,
            alias: pairing.alias,
          },
          created,
          replayed: true,
          payloadHash: existing.payloadHash,
          instanceId: existing.instanceId,
          ...(profile === undefined ? {} : { profile }),
        }
      }
    }

    if (validatedJob !== undefined) {
      validateExpiryWindow(validatedJob.expiresAt, Date.now(), this.resolved.jobMaxTtlMs)
      const existingJob = this.jobBindings.findByAliasAndJobId(pairing.alias, validatedJob.jobId)
      if (existingJob !== undefined && existingJob.sessionId !== existing?.sessionId) {
        throw new RemoteError(
          'peer/conflict',
          `jobId ${JSON.stringify(validatedJob.jobId)} is already bound`,
          { reason: 'job-id-reuse' },
        )
      }
    }
    if (pairing.worker !== undefined) {
      this.requireProfileIdentityService()
    }

    // Atomic worker active-root reservation: after replay/prepared reconciliation
    // and before any session side effect. Replays above never reserve again.
    const releaseSlot = await this.reserveWorkerSlot(pairing)
    try {
      let created = true
      let targetSessionId: SessionId
      if (request.sessionId !== undefined) {
        if (this.pairings.isSessionBoundToOtherAlias(pairing.alias, request.sessionId)) {
          throw routingForbidden(
            'session-adoption',
            'requested sessionId belongs to another pairing alias',
            request.sessionId,
          )
        }
        if (!await this.sessionExists(request.sessionId)
        || !this.pairings.isSessionBoundToAlias(pairing.alias, request.sessionId)) {
          throw routingForbidden(
            'session-adoption',
            'this alias may only adopt sessions already bound to or created by it',
            request.sessionId,
          )
        }
        if (effectiveRoutingPolicy(pairing) === undefined && routingRequested && pairing.allowModelChange !== true) {
          throw new RemoteError(
            'peer/forbidden',
            'adopting an existing Session may not change its routing without allowModelChange',
            { reason: 'model-change' },
          )
        }
        created = false
        targetSessionId = request.sessionId
      } else {
        targetSessionId = existing?.sessionId ?? deterministicCreateSessionId(pairing.alias, requestId)
        if (this.pairings.isSessionBoundToOtherAlias(pairing.alias, targetSessionId)) {
          throw routingForbidden(
            'session-adoption',
            'deterministic sessionId belongs to another pairing alias',
            targetSessionId,
          )
        }
        if (await this.sessionExists(targetSessionId)) {
          if (freshOnly) {
            throw new RemoteError(
              'peer/forbidden',
              'freshOnly pairing forbids reusing an existing session',
              { reason: 'fresh-only-create' },
            )
          }
          if (!this.pairings.isSessionBoundToAlias(pairing.alias, targetSessionId)) {
            throw routingForbidden(
              'session-adoption',
              'deterministic sessionId collides with an unbound session',
              targetSessionId,
            )
          }
          created = false
        } else if (freshOnly && this.pairings.isSessionBoundToAlias(pairing.alias, targetSessionId)) {
          throw new RemoteError(
            'peer/forbidden',
            'freshOnly pairing forbids reusing a bound session',
            { reason: 'fresh-only-create' },
          )
        }
      }

      try {
        await this.inputReceipts.prepare({
          kind: 'create',
          alias: pairing.alias,
          requestId,
          payloadHash,
          instanceId: this.instanceId,
          sessionId: targetSessionId,
          acceptedAt: Date.now(),
        })
      } catch (error) {
        throw receiptUnavailableError(
          'receipt-write-failed',
          `unable to persist peer.create receipt: ${error instanceof Error ? error.message : String(error)}`,
          error,
        )
      }

      let profile: PeerProfileSummary | undefined
      let diagnostics: PeerReadyDiagnostics | undefined
      let sessionCreatedNow = false
      let jobPersisted = false
      try {
        if (created) {
          const createRequest: SessionCreateRequest = {
            sessionId: targetSessionId,
            ...createScope.workspaceId === undefined
              ? {}
              : { workspaceId: brandString<NonNullable<SessionCreateRequest['workspaceId']>>(createScope.workspaceId) },
            ...createScope.cwd === undefined ? {} : { cwd: createScope.cwd },
            ...createScope.agentPreset === undefined ? {} : { agentPreset: createScope.agentPreset },
          }
          targetSessionId = (await this.ctx.sessionController.create(createRequest)).sessionId
          sessionCreatedNow = true
          if (request.title !== undefined) await this.applyCreateTitle(targetSessionId, request.title)
        }
        if (policySelection !== undefined) {
          await this.applySelection(targetSessionId, policySelection)
        } else if (routingRequested) {
          await this.applySessionRouting(targetSessionId, request)
        }
        await this.applySessionOptions(targetSessionId, request)
        if (pairing.worker !== undefined) {
          ensureSessionExportDir(this.resolved.exportRoot, targetSessionId)
        }
        if (validatedJob !== undefined) {
          await this.persistJobBinding(pairing.alias, targetSessionId, validatedJob, ceiling)
          jobPersisted = true
          profile = this.describeWorkerProfileOrThrow(targetSessionId)
          diagnostics = this.describeWorkerDiagnostics(targetSessionId)
        }
      } catch (error) {
        if (sessionCreatedNow) {
          if (jobPersisted) {
            await this.jobBindings.revoke(targetSessionId).catch(() => {
              this.ctx.logger.warn('peer-api: unable to persist revocation of a failed worker create')
            })
          }
          await this.disposeCreatedSession(targetSessionId)
        }
        if (!created || sessionCreatedNow || !(await this.sessionExistsSafe(targetSessionId))) {
          await this.inputReceipts.abortPrepared('create', pairing.alias, requestId).catch(() => undefined)
        }
        throw createFailure(error, pairing.alias)
      }

      await this.pairings.bind(
        pairing.alias,
        pairing.peer,
        targetSessionId,
        ceiling === undefined ? {} : { maxTotalTokens: ceiling },
      )
      this.recordPeerAction(targetSessionId, { action: 'create', actor: participant, at: Date.now() })
      await this.finalizeInputReceipt({
        kind: 'create',
        alias: pairing.alias,
        requestId,
        payloadHash,
        instanceId: this.instanceId,
        sessionId: targetSessionId,
        created,
        ...(profile === undefined ? {} : { profile }),
        ...(diagnostics === undefined ? {} : { diagnostics }),
      })
      return {
        target: {
          device: pairing.peer,
          sessionId: targetSessionId,
          exposure: pairing.exposure,
          debug: pairing.debug === true,
          alias: pairing.alias,
        },
        created,
        replayed: false,
        payloadHash,
        instanceId: this.instanceId,
        ...(profile === undefined ? {} : { profile }),
        ...(diagnostics === undefined ? {} : { diagnostics }),
      }
    } finally {
      releaseSlot?.()
    }
  }

  /**
   * Evaluate one create request against a pairing's routing policy, before any
   * Session exists.
   * @param policy - the pairing's authoritative routing policy.
   * @param request - create request naming the route.
   * @returns the exact selection the verdict resolved.
   * @throws {@link RemoteError} `peer/forbidden` for a missing service, a
   * request that names no route, or a policy refusal.
   */
  private async evaluateCreateRouting(
    policy: PeerRoutingPolicy,
    request: PeerCreateRequest,
  ): Promise<PeerModelSelection> {
    const pinned = request.provider !== undefined || request.model !== undefined
    if (!pinned && request.chain === undefined) {
      throw routingForbidden(
        'routing-required',
        'this pairing requires provider/model or chain on every create',
      )
    }
    const routing = this.routingService()
    if (routing === undefined) {
      throw routingForbidden('routing-unavailable', 'this host has no model routing service')
    }
    if (pinned && (request.provider === undefined || request.model === undefined)) {
      throw new RemoteError('gateway/bad-request', 'provider and model must be provided together', {})
    }
    // A chain-only request uses the routing service's empty-route encoding
    // (`provider`/`model` empty); the verdict resolves the concrete selection.
    const selection: PeerModelSelection = {
      provider: request.provider ?? '',
      model: request.model ?? '',
      ...(request.chain === undefined ? {} : { chain: request.chain }),
      ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
    }
    const verdict = await this.evaluateRoutes(routing, policy, selection)
    if (!verdict.allowed) {
      throw routingForbidden(
        verdict.reason,
        `routing policy refused the requested model (${verdict.reason})`,
        verdict.denied,
      )
    }
    return verdict.selection
  }

  /**
   * Read a bounded transcript tail plus the normalized execution status of one
   * resolved Session. Unlike the debug read surface this is ordinary control:
   * it returns user/assistant message text (truncated per the request) and the
   * last assistant text, enough for a controller to check what a session did
   * without streaming the whole session.
   * @param request - resolved target and bounded window options.
   * @param signal - carrier cancellation for persistence reads.
   * @returns status, latch, last assistant text, pending question, and tail.
   */
  @Remote('transcript')
  async transcript(request: PeerTranscriptRequest, signal?: AbortSignal): Promise<PeerTranscriptValue> {
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('gateway/bad-request', 'transcript requires a request object', {})
    }
    const { resolved, auth } = this.authenticateTarget(request.target)
    const limit = request.limit === undefined ? TRANSCRIPT_DEFAULT_MESSAGES : request.limit
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0 || limit > TRANSCRIPT_MAX_MESSAGES) {
      throw new RemoteError('gateway/bad-request', `transcript limit must be an integer between 1 and ${String(TRANSCRIPT_MAX_MESSAGES)}`, {})
    }
    const maxChars = request.maxChars === undefined ? TRANSCRIPT_DEFAULT_MESSAGE_CHARS : request.maxChars
    if (typeof maxChars !== 'number' || !Number.isSafeInteger(maxChars) || maxChars < 64 || maxChars > TRANSCRIPT_MAX_MESSAGE_CHARS) {
      throw new RemoteError('gateway/bad-request', `transcript maxChars must be an integer between 64 and ${String(TRANSCRIPT_MAX_MESSAGE_CHARS)}`, {})
    }
    return authenticatedContextStorage.run(auth, async () => {
      await this.assertSessionWorkspaceAllowedFor(resolved.pairing, resolved.sessionId)
      const carrier = signal ?? new AbortController().signal
      const state = await this.stateOf(resolved, carrier)
      const page = await this.ctx.sessionController.page({
        address: { kind: 'session', sessionId: resolved.sessionId },
        maxMessages: Math.min(limit * 4, 400),
      }, carrier)
      const messages: PeerTranscriptMessage[] = []
      for (const record of page.records) {
        const event = record.event as { readonly type?: unknown; readonly time?: unknown; readonly data?: unknown }
        const role = event.type === 'user/message' ? 'user' : event.type === 'assistant/message' ? 'assistant' : undefined
        if (role === undefined) continue
        const data = recordOf(event.data)
        const content = role === 'user'
          ? (Array.isArray(data?.content) ? data.content : undefined)
          : (Array.isArray(recordOf(data?.message)?.content) ? recordOf(data?.message)?.content as unknown[] : undefined)
        if (content === undefined) continue
        const text = content.map((block) => {
          const value = recordOf(block)
          return value?.type === 'text' && typeof value.text === 'string' ? value.text : ''
        }).join('\n')
        if (text.trim() === '') continue
        const truncated = text.length > maxChars
        const turn = typeof data?.turn === 'number' ? data.turn : undefined
        messages.push({
          role,
          text: truncated ? text.slice(0, maxChars) : text,
          ...(turn === undefined ? {} : { turn }),
          ...(typeof event.time === 'number' ? { time: event.time } : {}),
          ...(truncated ? { truncated: true } : {}),
        })
      }
      const tail = messages.slice(-limit)
      const lastAssistant = [...tail].reverse().find(message => message.role === 'assistant')
      const pending = state.state.pendingAsks
      const question = pending.find(ask => ask.kind === 'question')
      const latch = state.state.latch
      const reason = state.state.lastTurnEnd?.reason
      const status: PeerTranscriptStatus = latch === 'running' || latch === 'waiting_subagents'
        ? 'running'
        : latch === 'waiting_approval' || question !== undefined
          ? 'waiting_for_user'
          : reason === 'error' ? 'failed' : 'idle'
      return {
        target: state.target,
        status,
        latch,
        lastAssistantText: lastAssistant?.text ?? '',
        ...(question === undefined ? {} : {
          pendingQuestion: {
            askId: question.askId,
            questions: (question.questions ?? []).map(item => ({
              id: item.id,
              question: item.question,
              options: (item.options ?? []).map(option => option.label),
              ...(item.multiSelect === true ? { multiSelect: true } : {}),
            })),
          },
        }),
        messages: tail,
        hasMore: page.hasMore || messages.length > tail.length,
      }
    })
  }

  /**
   * Archive one resolved Session in the target's Workspace registry (the same
   * archive set the GUI and workspace-controller use). An active Session is
   * refused unless `stopActivity` is set; the caller may answer a pending ask
   * and resume instead.
   * @param request - resolved target, participant, and stop option.
   * @returns the archived target and whether work was stopped.
   */
  @Remote('archive')
  async archive(request: PeerArchiveRequest): Promise<PeerArchiveValue> {
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('gateway/bad-request', 'archive requires a request object', {})
    }
    const { resolved, auth } = this.authenticateTarget(request.target)
    return authenticatedContextStorage.run(auth, async () => {
      requireParticipant(request.participant, auth.device)
      await this.assertSessionWorkspaceAllowedFor(resolved.pairing, resolved.sessionId)
      const registry = (this.ctx as unknown as { get?: (key: string) => unknown }).get?.('workspaceRegistry') as
        | { archiveSession?: (sessionId: SessionId, options?: { readonly stopActivity?: boolean }) => Promise<void> }
        | undefined
      if (registry?.archiveSession === undefined) {
        throw new RemoteError('peer/unavailable', 'this host mounts no Workspace registry, so sessions cannot be archived', {
          reason: 'archive-unavailable',
        })
      }
      const stop = request.stopActivity === true
      try {
        await registry.archiveSession(resolved.sessionId, stop ? { stopActivity: true } : {})
      } catch (error) {
        if (error instanceof RemoteError) throw error
        const name = (error as { readonly name?: unknown } | null)?.name
        if (name === 'WorkspaceUnknownSessionError') {
          throw new RemoteError('peer/not-found', `session ${JSON.stringify(resolved.sessionId)} was not found`, { sessionId: resolved.sessionId })
        }
        if (name === 'WorkspaceActiveSessionError') {
          throw new RemoteError('peer/conflict', error instanceof Error ? error.message : String(error), {
            reason: 'session-active',
          })
        }
        throw new RemoteError('peer/unavailable', `archive failed: ${error instanceof Error ? error.message : String(error)}`, {
          reason: 'archive-failed',
        })
      }
      return { target: this.pairings.describe(resolved), archived: true, ...(stop ? { stopped: true } : {}) }
    })
  }

  /**
   * Change one resolved Session's title, agent preset, or both.
   * @param request - resolved target, participant, and the new values.
   * @returns the target and the values now in effect.
   */
  @Remote('rename')
  async rename(request: PeerRenameRequest): Promise<PeerRenameValue> {
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('gateway/bad-request', 'rename requires a request object', {})
    }
    const { resolved, auth } = this.authenticateTarget(request.target)
    return authenticatedContextStorage.run(auth, async () => {
      requireParticipant(request.participant, auth.device)
      const title = optionalText(request.title, 'rename title')
      const agentPreset = optionalText(request.agentPreset, 'rename agentPreset')
      if (title === undefined && agentPreset === undefined) {
        throw new RemoteError('gateway/bad-request', 'rename requires a title or an agentPreset', {})
      }
      await this.assertSessionWorkspaceAllowedFor(resolved.pairing, resolved.sessionId)
      if (agentPreset !== undefined) {
        const presets = (this.ctx as unknown as { get?: (key: string) => unknown }).get?.('agentPresets') as
          | { select?: (agent: unknown, preset: string) => Promise<unknown> }
          | undefined
        const agent = this.ctx.agents.get(resolved.sessionId)
        if (agent === undefined || typeof presets?.select !== 'function') {
          throw new RemoteError('peer/unavailable', 'the agent preset can only be changed while the Session is open on its host', {
            reason: 'preset-unavailable',
          })
        }
        await presets.select(agent, agentPreset)
      }
      const renamed = title === undefined
        ? undefined
        : await this.ctx.sessionController.rename({ sessionId: resolved.sessionId, title })
      return {
        target: this.pairings.describe(resolved),
        ...(renamed === undefined ? {} : { title: renamed.title }),
        ...(agentPreset === undefined ? {} : { agentPreset }),
      }
    })
  }

  /**
   * Find Sessions by message content. Only Sessions this pairing may discover
   * AND read (workspace scope) are returned, as `peer.transcript` would allow.
   * @param request - alias and text to find.
   * @param signal - carrier cancellation.
   * @returns matching Session ids, best match first.
   */
  @Remote('searchSessions')
  async searchSessions(request: PeerSearchSessionsRequest, signal?: AbortSignal): Promise<PeerSearchSessionsValue> {
    const alias = this.requiredAlias(request, 'searchSessions') as PeerAlias
    const pairing = this.pairings.load().pairings.find(candidate => candidate.alias === alias)
    if (pairing === undefined) {
      // Authenticate before revealing that the alias is unknown.
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('peer/not-paired', `alias ${JSON.stringify(alias)} is not paired`, { alias })
    }
    const auth = this.authenticatePairing(pairing)
    return authenticatedContextStorage.run(auth, async () => {
      const query = optionalText(request.query, 'searchSessions query')
      if (query === undefined) throw new RemoteError('gateway/bad-request', 'searchSessions requires a query', {})
      const access: PeerSessionAccess = pairing.sessionAccess ?? 'all'
      if (access === 'none') return { sessionIds: [] }
      const readable = new Set((await this.visibleSessionSummaries(pairing, access, signal))
        .filter(summary => summary.cwd !== undefined && this.workspaceAllowedFor(pairing, summary.cwd))
        .map(summary => summary.sessionId))
      const found = new Set<SessionId>()
      let cursor: SessionSearchCursor | undefined
      try {
        for (let pages = 0; pages < SESSION_SEARCH_MAX_PAGES; pages += 1) {
          const page = await this.ctx.sessionQuery.searchSessions({
            query,
            // Chat messages only: matching every tool output is slow and noisy.
            eventFilters: [
              { kind: 'type', values: ['user/message', 'assistant/message'] },
              { kind: 'surface', values: ['current'] },
            ],
            limit: SESSION_SEARCH_PAGE_SIZE,
            ...(cursor === undefined ? {} : { cursor }),
          }, signal === undefined ? undefined : { signal }).catch((error: unknown) => {
            // The index changed between two pages; start over within the page budget.
            if (cursor !== undefined && (error as { code?: unknown } | null)?.code === 'SESSION_QUERY_STALE_CURSOR') return undefined
            throw error
          })
          if (page === undefined) {
            found.clear()
            cursor = undefined
            continue
          }
          for (const item of page.items) if (readable.has(item.header.id)) found.add(item.header.id)
          cursor = page.nextCursor
          if (cursor === undefined) break
        }
      } catch (error) {
        if (signal?.aborted === true) throw error
        throw new RemoteError('peer/unavailable', `content search failed: ${error instanceof Error ? error.message : String(error)}`, {
          reason: 'search-unavailable',
        })
      }
      return { sessionIds: [...found], ...(cursor === undefined ? {} : { truncated: true }) }
    })
  }

  /**
   * Ask a read-only side question about one Session. Nothing is written into
   * the Session; authorization matches `peer.prompt`. A pairing may continue
   * only threads it started, never the owner's or another device's.
   * @param request - resolved target, participant, question, and optional route.
   * @returns the side answer.
   */
  @Remote('peek')
  async peek(request: PeerPeekRequest): Promise<PeerPeekValue> {
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('gateway/bad-request', 'peek requires a request object', {})
    }
    const { resolved, auth } = this.authenticateTarget(request.target)
    return authenticatedContextStorage.run(auth, async () => {
      requireParticipant(request.participant, auth.device)
      const question = optionalText(request.question, 'peek question')
      if (question === undefined) throw new RemoteError('gateway/bad-request', 'peek requires a question', {})
      const threadId = optionalText(request.threadId, 'peek threadId')
      const provider = optionalText(request.provider, 'peek provider')
      const model = optionalText(request.model, 'peek model')
      const effort = optionalText(request.effort, 'peek effort')
      await this.assertSessionWorkspaceAllowedFor(resolved.pairing, resolved.sessionId)
      const sideChat = this.sideChatSeam()
      if (sideChat === undefined) {
        throw new RemoteError('peer/unavailable', 'this host mounts no side chat', { reason: 'side-chat-unavailable' })
      }
      const owner = resolved.pairing.alias
      if (threadId !== undefined && this.peekThreads.get(threadId) !== owner) {
        throw new RemoteError('peer/not-found', `side-chat thread ${JSON.stringify(threadId)} was not found`, { reason: 'thread-not-found' })
      }
      const answer = await sideChat.ask({
        sessionId: resolved.sessionId,
        question,
        ...(threadId === undefined ? {} : { threadId }),
        ...(provider === undefined ? {} : { provider }),
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
      })
      this.peekThreads.delete(answer.threadId)
      this.peekThreads.set(answer.threadId, owner)
      if (this.peekThreads.size > PEEK_THREADS_MAX) {
        const oldest = this.peekThreads.keys().next().value
        if (oldest !== undefined) this.peekThreads.delete(oldest)
      }
      return {
        target: this.pairings.describe(resolved),
        threadId: answer.threadId,
        answer: answer.answer,
        provider: answer.provider,
        model: answer.model,
        asOfSeq: answer.asOfSeq,
        asOf: answer.asOf,
        running: answer.running,
        truncated: answer.truncated,
      }
    })
  }

  /** The mounted side-chat service, when this host has one. */
  private sideChatSeam(): PeerSideChatSeam | undefined {
    const service = (this.ctx as unknown as { get?: (key: string) => unknown }).get?.('sideChat') as Partial<PeerSideChatSeam> | undefined
    return typeof service?.ask === 'function' ? service as PeerSideChatSeam : undefined
  }

  /** Sessions archived in this host's Workspace registry; undefined when no registry is mounted. */
  private archivedSessionIds(): ReadonlySet<string> | undefined {
    const registry = (this.ctx as unknown as { get?: (key: string) => unknown }).get?.('workspaceRegistry') as
      | { readonly archivedSessionIds?: readonly string[] }
      | undefined
    return Array.isArray(registry?.archivedSessionIds) ? new Set(registry.archivedSessionIds) : undefined
  }

  /** Rename a freshly created Session from `peer.create.title`; a rename failure never undoes the create. */
  private async applyCreateTitle(sessionId: SessionId, title: string): Promise<void> {
    try {
      await this.ctx.sessionController.rename({ sessionId, title })
    } catch (error) {
      this.ctx.logger.warn(`peer-api: created session title could not be applied: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Policy-filtered model and chain discovery for one alias.
   * @param request - alias, participant, optional filter, cursor, and page limit.
   * @returns selectable chains/models with the policy echoed for the caller.
   * @throws {@link RemoteError} `peer/forbidden` (`reason: 'unauthorized'`) on
   * invalid credentials, `peer/forbidden` when the pairing configures no policy
   * or the host mounts no routing service, `gateway/bad-request` for an invalid
   * page cursor, and `peer/forbidden` reason `routing-unavailable` when the
   * service throws.
   */
  @Remote('models')
  async models(request: PeerModelsRequest): Promise<PeerModelsValue> {
    const loaded = this.pairings.load()
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(loaded)
      throw new RemoteError('gateway/bad-request', 'models requires a request object', {})
    }
    const pairing = typeof request.alias === 'string'
      ? loaded.pairings.find(candidate => candidate.alias === request.alias)
      : undefined
    const auth = this.authenticatePairing(pairing)
    return authenticatedContextStorage.run(auth, async () => {
      if (pairing === undefined) throw unauthorizedError()
      requireParticipant(request.participant, auth.device)
      const policy = effectiveRoutingPolicy(pairing)
      if (policy === undefined) {
        throw routingForbidden('routing-not-configured', 'this pairing configures no routing policy')
      }
      const routing = this.routingService()
      if (routing === undefined) {
        throw routingForbidden('routing-unavailable', 'this host has no model routing service')
      }
      const discovered = await this.discoverRoutes(routing, policy, request)
      return {
        ...discovered,
        selectableByThisAlias: {
          chains: policy.allowChains ?? [],
          models: policy.allowModels ?? [],
          ...(policy.allowReasoningEfforts === undefined
            ? {}
            : { reasoningEfforts: policy.allowReasoningEfforts }),
          requireZeroPrice: policy.requireZeroPrice === true,
          requireNoTraining: policy.requireNoTraining === true,
          requireTools: policy.requireTools === true,
          allowSwitch: policy.allowSwitch ?? 'never',
        },
      }
    })
  }

  /** Clamp one discovery page size to the deployment bounds. */
  private modelsLimitOf(requested: number | undefined): number {
    const max = this.resolved.modelsLimitMax
    const fallback = Math.min(this.resolved.modelsLimit, max)
    if (requested === undefined || !Number.isSafeInteger(requested) || requested <= 0) return fallback
    return Math.min(requested, max)
  }

  /**
   * Run one discovery call and translate the routing service's failures into
   * the peer vocabulary. The service signals an unusable cursor with a plain
   * `Error('invalid cursor')`; every other throw is a service fault and fails
   * closed without the raw message or stack reaching the caller.
   * @param routing - mounted routing seam.
   * @param policy - the pairing's routing policy.
   * @param request - caller filter, cursor, and clamped page limit.
   * @returns the service's discovery page.
   * @throws {@link RemoteError} `gateway/bad-request` for an invalid cursor,
   * `peer/forbidden` reason `routing-unavailable` for any other throw.
   */
  private async discoverRoutes(
    routing: PeerRoutingService,
    policy: PeerRoutingPolicy,
    request: PeerModelsRequest,
  ): Promise<{
    readonly chains: PeerModelsValue['chains']
    readonly models: PeerModelsValue['models']
    readonly nextCursor?: string
  }> {
    try {
      return await routing.discover(policy, {
        ...(request.filter === undefined ? {} : { filter: request.filter }),
        ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
        limit: this.modelsLimitOf(request.limit),
      })
    } catch (error) {
      throw routingFailure(error)
    }
  }

  /**
   * Run one selection evaluation and translate a service throw like
   * {@link discoverRoutes}; a verdict, allowed or refused, is passed through.
   * @param routing - mounted routing seam.
   * @param policy - the pairing's routing policy.
   * @param selection - the requested route or chain.
   * @returns the service's verdict.
   * @throws {@link RemoteError} `peer/forbidden` reason `routing-unavailable`.
   */
  private async evaluateRoutes(
    routing: PeerRoutingService,
    policy: PeerRoutingPolicy,
    selection: PeerModelSelection,
  ): Promise<PeerRoutingVerdict> {
    try {
      return await routing.evaluate(policy, selection)
    } catch (error) {
      throw routingFailure(error)
    }
  }

  /**
   * Switch one idle Session's routing for its next turn. The policy decides the
   * exact selection; the caller's request is only an input.
   *
   * Durability and retry guarantees:
   * - A replay of the same `requestId` with the same payload while the receipt is
   *   retained returns the original value (`replayed: true`) before the idle
   *   check and without re-applying over any newer selection.
   * - An unreadable or invalid receipt document blocks the switch before evaluation.
   * - If `receipts.put()` fails after applying, the host logs a warning and
   *   returns `receiptPersisted: false` (and in-memory replays also carry
   *   `receiptPersisted: false`) so callers know cross-restart idempotency is
   *   not guaranteed.
   * - On a post-restart retry without a persisted receipt, the host compares the
   *   Session's live selection to the resolved verdict selection before calling
   *   `sessionController.selectModel` and skips re-applying when they already
   *   match (no duplicate `model/selection` event).
   * @param request - target, participant, request id, and requested route.
   * @returns the applied selection, the previous one when known, replay status,
   * and `receiptPersisted: false` when durable receipt storage failed.
   * @throws {@link RemoteError} `peer/forbidden` for auth, a policy refusal, or
   * a disallowed switch, `peer/conflict` for a busy Session or a reused request
   * id, `peer/not-paired` for an unresolved target, or `peer/unavailable` when
   * the receipt store cannot be read.
   */
  @Remote('selectModel')
  async selectModel(request: PeerSelectModelRequest): Promise<PeerSelectModelValue> {
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('gateway/bad-request', 'selectModel requires a request object', {})
    }
    const { resolved, auth } = this.authenticateTarget(request.target)
    return authenticatedContextStorage.run(auth, async () => {
      const participant = requireParticipant(request.participant, auth.device)
      const policy = effectiveRoutingPolicy(resolved.pairing)
      if (policy === undefined) {
        throw routingForbidden('routing-not-configured', 'this pairing configures no routing policy')
      }
      const routing = this.routingService()
      if (routing === undefined) {
        throw routingForbidden('routing-unavailable', 'this host has no model routing service')
      }
      if (policy.allowSwitch !== 'idle-only') {
        throw routingForbidden('switch-not-allowed', 'this pairing does not allow mid-session switches')
      }
      const requestId = requireRequestId(request.requestId, 'selectModel', this.resolved.requestIdMaxLength)
      const key = receiptKey(resolved.sessionId, requestId)
      const hash = selectionHash(request)
      let receipt
      try {
        receipt = this.receipts.get(key)
      } catch (error) {
        throw receiptUnavailableError('receipt-store-unavailable', 'model selection receipts are unavailable on this host', error)
      }
      if (receipt !== undefined) {
        if (receipt.hash !== hash) {
          throw new RemoteError(
            'peer/conflict',
            `requestId ${JSON.stringify(requestId)} was already used with a different payload`,
            { reason: 'request-id-reuse' },
          )
        }
        return {
          ...receipt.value,
          replayed: true,
          ...(this.receipts.isPersisted(key) ? {} : { receiptPersisted: false }),
        }
      }
      this.requireIdleForSwitch(resolved.sessionId)
      const verdict = await this.evaluateRoutes(routing, policy, {
        provider: request.provider,
        model: request.model,
        ...(request.chain === undefined ? {} : { chain: request.chain }),
        ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      })
      if (!verdict.allowed) {
        throw routingForbidden(
          verdict.reason,
          `routing policy refused the requested model (${verdict.reason})`,
          verdict.denied,
        )
      }
      const previous = await this.currentSelectionOf(resolved.sessionId)
      // The evaluation and the durable read awaited; a turn may have started in
      // that window, so re-prove idleness immediately before applying.
      this.requireIdleForSwitch(resolved.sessionId)
      const alreadyApplied = sameModelSelection(previous, verdict.selection)
      if (!alreadyApplied) {
        await this.applySelection(resolved.sessionId, verdict.selection)
      }
      const value: PeerSelectModelValue = {
        accepted: true,
        selected: verdict.selection,
        ...(previous === undefined ? {} : { previous }),
        replayed: alreadyApplied,
      }
      // In-memory attribution: the Session Controller's `model/selection` event
      // carries the selection but no participant, and widening that durable
      // payload would change the persisted format.
      this.recordPeerAction(resolved.sessionId, {
        action: 'model-change',
        actor: participant,
        at: Date.now(),
        detail: `${verdict.selection.provider}/${verdict.selection.model}`,
      })
      let receiptPersisted = true
      try {
        await this.receipts.put(key, hash, value)
      } catch (error) {
        receiptPersisted = false
        this.ctx.logger.warn(
          `peer-api: model selection applied but its receipt was not persisted: ${String(error)}`,
        )
      }
      return receiptPersisted ? value : { ...value, receiptPersisted: false }
    })
  }

  /**
   * Read the deployment settings this pair may control. The response is the
   * compact view (default route, persona routes, provider enablement, picker
   * visibility), never raw namespace values or secrets.
   * @param request - target and participant.
   * @returns the current settings view.
   * @throws {@link RemoteError} `peer/forbidden` when the pair is not allowed
   * settings control or the settings service is absent.
   */
  @Remote('settingsGet')
  async settingsGet(request: PeerSettingsGetRequest): Promise<PeerSettingsView> {
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('gateway/bad-request', 'settingsGet requires a request object', {})
    }
    const { resolved, auth } = this.authenticateDeviceTarget(request.target)
    return authenticatedContextStorage.run(auth, async () => {
      requireParticipant(request.participant, auth.device)
      this.requireSettingsControl(resolved)
      const seam = this.settingsService()
      const llm = this.settingsLlm()
      if (seam === undefined || llm === undefined) {
        throw new RemoteError('peer/unavailable', 'this host has no settings service or provider registry', {
          reason: 'settings-unavailable',
        })
      }
      return readPeerSettings(seam, llm)
    })
  }

  /**
   * Apply one or more closed-set settings changes through the same
   * `settings.mutate` path the Settings UI uses. Each write bumps the
   * namespace revision, so the target's clients update live and connections
   * sync treats it as an ordinary user edit.
   * @param request - target, participant, and the changes to apply.
   * @returns the settings view after the changes committed.
   * @throws {@link RemoteError} `peer/forbidden` when policy refuses, or
   * `gateway/bad-request` for a malformed change.
   */
  @Remote('settingsSet')
  async settingsSet(request: PeerSettingsSetRequest): Promise<PeerSettingsSetValue> {
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('gateway/bad-request', 'settingsSet requires a request object', {})
    }
    const { resolved, auth } = this.authenticateDeviceTarget(request.target)
    return authenticatedContextStorage.run(auth, async () => {
      const participant = requireParticipant(request.participant, auth.device)
      this.requireSettingsControl(resolved)
      if (!Array.isArray(request.changes) || request.changes.length === 0) {
        throw new RemoteError('gateway/bad-request', 'settingsSet requires a non-empty changes array', {})
      }
      const seam = this.settingsService()
      const llm = this.settingsLlm()
      if (seam === undefined || llm === undefined) {
        throw new RemoteError('peer/unavailable', 'this host has no settings service or provider registry', {
          reason: 'settings-unavailable',
        })
      }
      const view = await applyPeerSettings(seam, llm, request.changes)
      if (resolved.sessionId !== undefined) {
        this.recordPeerAction(resolved.sessionId, {
          action: 'model-change',
          actor: participant,
          at: Date.now(),
          detail: `settings:${request.changes.map(change => change.kind).join(',')}`,
        })
      }
      return { applied: true, view }
    })
  }

  /**
   * Settings control is default-allowed only for a user-owned pair at `debug`
   * exposure (the connections-minted pair posture). Any other pairing must opt
   * in with `settings: allowed`; an explicit `settings: refused` always wins.
   */
  private requireSettingsControl(resolved: Pick<ResolvedPeerPairing, 'pairing' | 'exposure'>): void {
    const policy = resolved.pairing.settings
    if (policy === 'refused') {
      throw new RemoteError('peer/forbidden', 'this pairing refuses peer settings control', { reason: 'settings-refused' })
    }
    if (policy === 'allowed') return
    if (resolved.exposure === 'debug' && resolved.pairing.localPairId !== undefined) return
    throw new RemoteError(
      'peer/forbidden',
      'peer settings control requires a user-owned debug pairing or an explicit settings: allowed policy',
      { reason: 'settings-refused' },
    )
  }

  private settingsService(): PeerSettingsSeam | undefined {
    return this.ctx.get('settings') as PeerSettingsSeam | undefined
  }

  private settingsLlm(): PeerSettingsLlm | undefined {
    return this.ctx.get('llm') as PeerSettingsLlm | undefined
  }

  /**
   * The total-token ceiling recorded for one created Session, for the
   * enforcement lane that stops a Session at its budget.
   *
   * The answer comes from an in-memory reverse index so the per-append
   * watcher check never reads the pairing document; the index is rebuilt
   * whenever a `bind` republishes the binding snapshot. Ceilings themselves
   * only change through `peer.create`.
   * @param sessionId - Session to look up.
   * @returns the ceiling, or `undefined` when none was requested or clamped.
   */
  ceilingOf(sessionId: SessionId): number | undefined {
    const loaded = this.pairings.current()
    if (this.ceilingIndex?.bindings !== loaded.bindings) {
      this.ceilingIndex = { bindings: loaded.bindings, ceilings: ceilingsOf(loaded.bindings) }
    }
    return this.ceilingIndex.ceilings.get(sessionId)
  }

  /**
   * Watch one committed Session event for the token-ceiling enforcement lane.
   *
   * The durable `tokenUsage` projection advances only when an Assistant
   * message carrying provider usage commits, so checking on
   * `assistant/message` lets the in-flight request finish before the host
   * stops what follows. `turn/end` is the second trigger because a turn can
   * cross the ceiling on its final response with no later checkpoint. A
   * Session without a binding ceiling costs one in-memory lookup and returns
   * before any durable read.
   * @param session - the Session whose append produced the event.
   * @param event - the committed durable event.
   */
  private onSessionEvent(session: Session, event: SessionEvent): void {
    if (event.type !== 'assistant/message' && event.type !== 'turn/end') return
    const sessionId = session.id
    const ceiling = this.ceilingOf(sessionId)
    if (ceiling === undefined) return
    void this.checkBudget(sessionId, ceiling, event.data.turn)
  }

  /**
   * Enforce one Session's ceiling with at most one observation in flight.
   *
   * Events that arrive while the durable read is open collapse into one
   * trailing re-check, so a burst cannot multiply observations and the newest
   * read still decides. A turn already stopped is skipped, which keeps the
   * stop to one cancel per turn even when several events observe the same
   * over-budget state.
   * @param sessionId - Session to check.
   * @param ceiling - the Session's configured total-token ceiling.
   * @param turn - the turn the triggering event belongs to.
   */
  private async checkBudget(sessionId: SessionId, ceiling: number, turn: number): Promise<void> {
    if (this.budgetStopped.get(sessionId) === turn) return
    const inFlight = this.budgetChecks.get(sessionId)
    if (inFlight !== undefined) {
      inFlight.again = true
      inFlight.turn = turn
      return
    }
    const state = { again: true, turn, ceiling }
    this.budgetChecks.set(sessionId, state)
    try {
      while (state.again) {
        state.again = false
        await this.enforceBudget(sessionId, state.ceiling, state.turn)
      }
    } finally {
      this.budgetChecks.delete(sessionId)
    }
  }

  /**
   * Observe one Session's usage and stop its running turn when the ceiling is
   * reached. The stop is the Agent's own cancel with the durable
   * {@link PEER_BUDGET_STOP_REASON} hook cause, so the terminal it produces is
   * indistinguishable from a human stop only until the log is read: the fold
   * stamps `stop: 'budget'` solely from that marker.
   * @param sessionId - Session to check.
   * @param ceiling - the Session's configured total-token ceiling.
   * @param turn - the turn the triggering event belongs to.
   */
  private async enforceBudget(sessionId: SessionId, ceiling: number, turn: number): Promise<void> {
    if (this.budgetStopped.get(sessionId) === turn) return
    const budget = await this.budgetOf(sessionId, ceiling)
    if (budget?.exceeded !== true) return
    const agent = this.ctx.agents.get(sessionId)
    if (agent?.status !== 'running') return
    this.budgetStopped.set(sessionId, turn)
    try {
      agent.cancel({ kind: 'hook', reason: PEER_BUDGET_STOP_REASON }, { keepInbox: true })
    } catch {
      // The Agent detached between the status read and the stop: the turn is
      // already over, so there is nothing left to cancel.
      return
    }
    this.ctx.logger.warn(
      `peer-api: session ${sessionId} reached its token ceiling of ${String(ceiling)}; stopped turn ${String(turn)}`,
    )
  }

  /** Drop one Session's watcher bookkeeping when its Agent or Session is disposed. */
  private forgetBudgetStop(sessionId: SessionId): void {
    this.budgetStopped.delete(sessionId)
    this.budgetChecks.delete(sessionId)
  }

  /**
   * Read one Session's ceiling facts through a durable observation without
   * materializing its event log.
   * @param sessionId - Session to read.
   * @param ceiling - the Session's configured total-token ceiling.
   * @param signal - optional carrier cancellation for the read.
   * @returns the budget view, or `undefined` when the read or projection fails.
   */
  private async budgetOf(
    sessionId: SessionId,
    ceiling: number,
    signal?: AbortSignal,
  ): Promise<PeerExecutionState['budget']> {
    let observation: SessionObservation
    try {
      observation = await this.ctx.sessionQuery.observeSession(sessionId, {
        projectionMode: 'all',
        ...(signal === undefined ? {} : { signal }),
      })
    } catch {
      // The watcher guards committed appends and the prompt gate guards spend:
      // a transient observation failure must not become a host error. A prompt
      // falls through to the controller, which owns its own refusals.
      return undefined
    }
    try {
      return tokenBudgetOf(readTokenUsageProjection(observation.projections?.values), ceiling)
    } finally {
      observation[Symbol.dispose]()
    }
  }

  /**
   * Apply the additive per-session W2 options through their owning services.
   * Tool groups only narrow the seat's visible set; prompt additions are
   * scoped to this agent. A missing or refusing service fails the create
   * rather than silently ignoring the hub's request.
   */
  private async applySessionOptions(sessionId: SessionId, request: PeerCreateRequest): Promise<void> {
    if (request.toolGroups === undefined && request.systemAppend === undefined
      && request.persona === undefined && request.planMode === undefined) return
    const agent = this.ctx.agents.get(sessionId)
    if (agent === undefined) {
      throw new RemoteError('peer/unavailable', 'session agent is unavailable for per-session options', { reason: 'session-agent-unavailable' })
    }
    if (request.toolGroups !== undefined) {
      const control = this.ctx.get('toolGroupControl') as {
        apply?: (agent: Agent, selection: { attach?: readonly string[]; detach?: readonly string[] }) =>
        Promise<{ readonly attached: readonly string[] } | undefined>
      } | undefined
      if (control?.apply === undefined) {
        throw new RemoteError('peer/unavailable', 'this host has no tool-group control service', { reason: 'tool-groups-unavailable' })
      }
      try {
        const applied = await control.apply(agent, request.toolGroups)
        if (applied === undefined || !Array.isArray(applied.attached)) {
          throw new Error('tool-group control returned no proven applied set')
        }
      } catch (error) {
        throw routingForbidden('tool-group-refused', error instanceof Error ? error.message : 'tool group selection refused')
      }
    }
    if (request.planMode === true) {
      const planRoot = (this.ctx as unknown as Record<symbol, object | undefined>)[Context.root] ?? this.ctx
      const planRegistry = (globalThis as Record<symbol, unknown>)[Symbol.for('dsh.plan-mode.controllers')] as
        | WeakMap<object, { set: (agent: Agent, active: boolean) => 'committed' | 'queued' | 'cancelled' | 'noop' }>
        | undefined
      const controller = planRegistry?.get(planRoot)
      if (controller?.set === undefined) {
        throw new RemoteError('peer/unavailable', 'this host has no plan-mode controller', { reason: 'plan-mode-unavailable' })
      }
      const outcome = controller.set(agent, true)
      if (outcome === 'cancelled') throw routingForbidden('plan-mode-refused', 'plan mode entry was cancelled')
    }
    if (request.systemAppend !== undefined || request.persona !== undefined) {
      const control = this.ctx.get('peerSessionContext') as {
        apply?: (agent: Agent, fields: { systemAppend?: string; persona?: string }) => Promise<unknown>
      } | undefined
      if (control?.apply === undefined) {
        throw new RemoteError('peer/unavailable', 'this host has no per-session context service', { reason: 'session-context-unavailable' })
      }
      try {
        await control.apply(agent, {
          ...(request.systemAppend === undefined ? {} : { systemAppend: request.systemAppend }),
          ...(request.persona === undefined ? {} : { persona: request.persona }),
        })
      } catch (error) {
        throw routingForbidden('session-context-refused', error instanceof Error ? error.message : 'session context refused')
      }
    }
  }

  /** Install one resolved selection on a Session without touching the default. */
  private async applySelection(sessionId: SessionId, selection: PeerModelSelection): Promise<void> {
    await this.ctx.sessionController.selectModel({
      sessionId,
      provider: selection.provider,
      model: selection.model,
      ...(selection.chain === undefined ? {} : { chain: selection.chain }),
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      persistDefault: false,
    })
  }

  /**
   * Refuse a switch on a Session that is not provably idle. The host latch is
   * authoritative when it answers; a cold Session falls back to the agent's
   * live status, because a running agent is never a safe switch target.
   */
  private requireIdleForSwitch(sessionId: SessionId): void {
    const hostLatch = this.hostLatchOf(sessionId)
    if (hostLatch !== undefined) {
      if (hostLatch.latch === 'idle') return
      throw new RemoteError(
        'peer/conflict',
        `session is ${hostLatch.latch}; a model switch requires an idle session`,
        { reason: 'busy', latch: hostLatch.latch },
      )
    }
    if (this.ctx.agents.get(sessionId)?.status === 'running') {
      throw new RemoteError(
        'peer/conflict',
        'session is running; a model switch requires an idle session',
        { reason: 'busy', latch: 'running' },
      )
    }
  }

  /** The Session's durable selection, when its log records one. */
  private async currentSelectionOf(sessionId: SessionId): Promise<PeerModelSelection | undefined> {
    const observation = await this.observe(sessionId)
    return readModelSelectionProjection(observation.projections)
  }

  /** Refuse a prompt if the live job tuple is not the one captured before awaits. */
  private assertAcceptedJob(
    resolved: ResolvedPeerPairing,
    accepted: { readonly jobId: string; readonly fence: number; readonly expiresAt: number } | undefined,
  ): void {
    if (resolved.pairing.worker === undefined) return
    const current = this.jobBindings.get(resolved.sessionId)
    if (!sameLiveJobGeneration(accepted, current, Date.now())) {
      throw new RemoteError('peer/conflict', 'job generation changed before prompt admission', {
        reason: 'stale-generation',
      })
    }
  }

  /**
   * Queue a prompt on a paired Session or steer its active turn, with a
   * write-ahead receipt binding the request id to its payload.
   * @param request - target, participant, request id, delivery mode, content, and hop telemetry.
   * @param signal - carrier cancellation before prompt admission begins.
   * @returns acceptance, incremented hop count, receipt metadata, and disposition.
   * @throws {@link RemoteError} on a hop, budget, or authority refusal; conflicting request id or stale work; or a failed receipt write.
   */
  @Remote('prompt')
  async prompt(request: PeerPromptRequest, signal: AbortSignal): Promise<PeerPromptValue> {
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('gateway/bad-request', 'prompt requires a request object', {})
    }
    const { resolved, auth } = this.authenticateTarget(request.target)
    signal = this.combinePairingSignal(resolved.pairing.alias, signal)
    return authenticatedContextStorage.run(auth, async () => {
      const participant = requireParticipant(request.participant, auth.device)
      await this.assertSessionWorkspaceAllowedFor(resolved.pairing, resolved.sessionId)
      const requestId = brandString<PeerRequestId>(
        requireRequestId(request.requestId, 'prompt', this.resolved.requestIdMaxLength),
      )
      const hopCount = request.hopCount ?? 0
      const hopCeiling = resolved.pairing.runawayCeiling
      if (hopCeiling !== undefined && hopCount >= hopCeiling) {
        throw new RemoteError(
          'peer/hop-limit',
          `peer hop budget ${String(hopCount)} reached the configured ceiling ${String(hopCeiling)}`,
          { hopCount, ceiling: hopCeiling },
        )
      }
      const content = requirePromptContent(request.content)
      const rawMode: unknown = (request as { readonly mode?: unknown }).mode
      if (rawMode !== undefined && rawMode !== 'queue' && rawMode !== 'steer') {
        throw new RemoteError('gateway/bad-request', 'prompt mode must be queue or steer', {})
      }
      const mode: 'queue' | 'steer' = rawMode === 'steer' ? 'steer' : 'queue'
      let expectedTurn: number | undefined
      if (mode === 'steer') {
        const agent = this.ctx.agents.get(resolved.sessionId)
        if (agent?.status !== 'running') {
          throw new RemoteError('peer/conflict', 'steer requires an active step', { reason: 'steer-requires-active' })
        }
        const boundary = this.ctx.agents.turnBoundaryOf(agent.session)
        if (boundary.openTurnStartSeq === null) {
          throw new RemoteError('peer/conflict', 'steer requires an open turn', { reason: 'steer-requires-active' })
        }
        expectedTurn = boundary.lastTurn
      }
      if (!this.inputReceipts.isAvailable()) {
        throw receiptUnavailableError('receipt-store-unavailable', 'prompt receipts are unavailable on this host')
      }
      return this.serializeInputOperation(inputReceiptKey('prompt', resolved.pairing.alias, requestId), async () => {
        const payloadHash = promptPayloadHash(resolved.sessionId, content, mode)
        const existing = this.inputReceipts.get('prompt', resolved.pairing.alias, requestId)
        if (existing !== undefined) {
          if (existing.payloadHash !== payloadHash) {
            throw new RemoteError(
              'peer/conflict',
              `requestId ${JSON.stringify(requestId)} was already used with a different payload`,
              { reason: 'request-id-reuse' },
            )
          }
          const derived = await this.promptDispositionOf(resolved.sessionId, resolved.pairing.alias, requestId)
          if (existing.phase === 'finalized' || derived.disposition !== 'unknown') {
            if (existing.phase === 'prepared') {
              await this.finalizeInputReceipt({
                kind: 'prompt',
                alias: resolved.pairing.alias,
                requestId,
                payloadHash,
                instanceId: existing.instanceId,
                sessionId: resolved.sessionId,
                queued: existing.queued ?? (mode === 'queue'),
                mode: existing.mode ?? mode,
                hopCount: existing.hopCount ?? (hopCount + 1),
                ...(existing.job === undefined ? {} : { job: existing.job }),
                ...(existing.jobObserved === undefined ? {} : { jobObserved: existing.jobObserved }),
              })
            }
            return {
              accepted: true as const,
              queued: existing.queued ?? ((existing.mode ?? 'queue') === 'queue'),
              mode: existing.mode ?? 'queue',
              hopCount: existing.hopCount ?? (hopCount + 1),
              replayed: true,
              payloadHash: existing.payloadHash,
              instanceId: existing.instanceId,
              disposition: derived.disposition,
              ...(derived.terminalState === undefined ? {} : { terminalState: derived.terminalState }),
              ...(derived.terminal === undefined ? {} : { terminal: derived.terminal }),
            }
          }
        }
        if (resolved.pairing.worker !== undefined) {
          if (auth.via !== 'bearer') throw unauthorizedError()
          this.requireLiveJob(resolved)
          this.describeWorkerProfileOrThrow(resolved.sessionId)
        }
        const acceptedBinding = this.jobBindings.get(resolved.sessionId)
        const acceptedJob = acceptedBinding === undefined
          ? undefined
          : { jobId: acceptedBinding.jobId, fence: acceptedBinding.fence, expiresAt: acceptedBinding.expiresAt }
        // Refuse new peer spend once the binding's ceiling is reached. The check
        // costs one in-memory lookup for an uncapped Session; an unreadable
        // projection falls through to the Session Controller's own admission, so
        // the read can never become a second refusal authority.
        const ceiling = this.ceilingOf(resolved.sessionId)
        if (ceiling !== undefined) {
          const budget = await this.budgetOf(resolved.sessionId, ceiling, signal)
          if (budget?.exceeded === true) {
            throw new RemoteError('peer/forbidden', 'session token ceiling reached', {
              reason: 'budget',
              denied: String(ceiling),
            })
          }
        }
        try {
          await this.inputReceipts.prepare({
            kind: 'prompt',
            alias: resolved.pairing.alias,
            requestId,
            payloadHash,
            instanceId: this.instanceId,
            sessionId: resolved.sessionId,
            acceptedAt: Date.now(),
            queued: mode === 'queue',
            mode,
            hopCount: hopCount + 1,
            ...(acceptedJob === undefined ? {} : { job: acceptedJob }),
            jobObserved: acceptedJob !== undefined,
          })
        } catch (error) {
          throw receiptUnavailableError(
            'receipt-write-failed',
            `unable to persist peer.prompt receipt: ${error instanceof Error ? error.message : String(error)}`,
            error,
          )
        }
        // Display label resolved through THIS device's pair store: the alias
        // the operator sees for the calling device wins over the caller's own
        // name and the raw device id. The durable identity fields stay intact.
        const attributedParticipant = {
          ...participant,
          label: resolved.pairing.alias,
          hopCount: hopCount + 1,
        }
        const promptRequest: SessionPromptRequest = {
          requestId: peerPromptRpcId(resolved.pairing.alias, requestId),
          sessionId: resolved.sessionId,
          mode,
          ...(expectedTurn === undefined ? {} : { expectedTurn }),
          content,
          // Durable attribution: the target log's `user/message` carries the peer
          // tag, which is what the host latch's `lastParticipantAction` reports.
          // The hop count rides the same tag so a forwarding bridge can read it
          // back and add its own hop.
          participant: attributedParticipant,
        }
        try {
          if (resolved.pairing.worker !== undefined) this.requireLiveJob(resolved)
          // The Session Controller invokes this after every idempotency,
          // model, and attachment await, immediately before enqueue. A symbol
          // keeps it out of the request type and off the wire.
          Object.defineProperty(promptRequest, Symbol.for('dsh.prompt.host-admission'), {
            value: () => { this.assertAcceptedJob(resolved, acceptedJob) },
            enumerable: false,
            configurable: false,
          })
          await this.ctx.sessionController.prompt(promptRequest, signal)
        } catch (error) {
          const disp = await this.promptDispositionOf(resolved.sessionId, resolved.pairing.alias, requestId)
          if (disp.disposition === 'unknown') {
            await this.inputReceipts.abortPrepared('prompt', resolved.pairing.alias, requestId).catch(() => undefined)
          }
          throw error
        }
        await this.finalizeInputReceipt({
          kind: 'prompt',
          alias: resolved.pairing.alias,
          requestId,
          payloadHash,
          instanceId: this.instanceId,
          sessionId: resolved.sessionId,
          queued: mode === 'queue',
          mode,
          hopCount: hopCount + 1,
          ...(acceptedJob === undefined ? {} : { job: acceptedJob }),
          jobObserved: acceptedJob !== undefined,
        })
        this.recordPeerAction(resolved.sessionId, { action: 'prompt', actor: participant, at: Date.now() })
        this.scheduleWatchdog(resolved)
        return {
          accepted: true as const,
          queued: mode === 'queue',
          mode,
          hopCount: hopCount + 1,
          replayed: false,
          payloadHash,
          instanceId: this.instanceId,
          disposition: 'queued' as const,
        }
      })
    })
  }

  /**
   * Look up a durable `peer.create` or `peer.prompt` receipt and derive its
   * current host-side disposition directly from the Session store / log.
   * @param request - pairing alias, caller request id, and optional kind disambiguator.
   * @returns receipt metadata, `replayedAcrossRestart`, and derived disposition.
   * @throws {@link RemoteError} `peer/forbidden` (`reason: 'unauthorized'`) on
   * invalid credentials or unknown alias, `gateway/bad-request` on malformed input
   * or ambiguous match without `kind`, `peer/unavailable` when the receipt store failed to open.
   */
  @Remote('receipt')
  async receipt(request: PeerReceiptRequest): Promise<PeerReceiptValue> {
    const loaded = this.pairings.load()
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(loaded)
      throw new RemoteError('gateway/bad-request', 'receipt requires a request object', {})
    }
    const alias = typeof request.alias === 'string' && request.alias.length > 0 ? request.alias : undefined
    const pairing = alias === undefined
      ? undefined
      : loaded.pairings.find(candidate => candidate.alias === alias)
    const auth = this.authenticatePairing(pairing)
    return authenticatedContextStorage.run(auth, async () => {
      if (pairing === undefined) throw unauthorizedError()
      const requestId = requireRequestId(request.requestId, 'receipt', this.resolved.requestIdMaxLength)
      const rawKind: unknown = request.kind
      if (rawKind !== undefined && rawKind !== 'create' && rawKind !== 'prompt') {
        throw new RemoteError('gateway/bad-request', 'receipt kind must be "create" or "prompt"', {})
      }
      const kind = rawKind
      if (!this.inputReceipts.isAvailable()) {
        throw receiptUnavailableError('receipt-store-unavailable', 'receipt lookup is unavailable on this host')
      }
      const match = this.inputReceipts.find(pairing.alias, requestId, kind)
      if (match.ambiguous) {
        throw new RemoteError(
          'gateway/bad-request',
          'multiple receipts match requestId; specify kind ("create" or "prompt")',
          {},
        )
      }
      const entry = match.receipt
      if (entry === undefined) {
        return {
          found: false,
          ...(kind === undefined ? {} : { kind }),
          replayedAcrossRestart: false,
          disposition: 'unknown',
        }
      }
      const replayedAcrossRestart = entry.instanceId !== this.instanceId
      if (entry.kind === 'create') {
        const exists = await this.sessionExistsSafe(entry.sessionId)
        const disposition: PeerCreateDisposition = !exists
          ? 'unknown'
          : entry.created === false ? 'adopted' : 'created'
        return this.formatReceiptResult(entry, replayedAcrossRestart, { disposition })
      }
      const derived = await this.promptDispositionOf(entry.sessionId, entry.alias, entry.requestId)
      return this.formatReceiptResult(entry, replayedAcrossRestart, derived)
    })
  }

  /**
   * Update a bound worker job's fence, expiration timestamp, or revocation
   * state. Fence bumps are strictly monotonic and exposed only through this
   * authenticated method, with payload-bound idempotency receipts persisted
   * alongside the binding.
   * @param request - pairing alias, request id, job id, and mutation fields.
   * @returns the updated binding and receipt metadata.
   * @throws {@link RemoteError} `peer/forbidden` on auth failure or non-worker
   * pairing, `gateway/bad-request` on malformed input, `peer/not-found` when
   * the job binding is absent, `peer/conflict` on fence regression, expired
   * non-extended job, already-revoked job, or changed payload under the same
   * `requestId`, `peer/unavailable` when binding persistence is unavailable.
   */
  @Remote('jobUpdate')
  async jobUpdate(request: PeerJobUpdateRequest): Promise<PeerJobUpdateValue> {
    const loaded = this.pairings.load()
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object' || Array.isArray(rawRequest)) {
      this.authenticateAll(loaded)
      throw new RemoteError('gateway/bad-request', 'jobUpdate requires a request object', {})
    }
    const alias = typeof request.alias === 'string' && request.alias.length > 0 ? request.alias : undefined
    const pairing = alias === undefined
      ? undefined
      : loaded.pairings.find(candidate => candidate.alias === alias)
    const auth = this.authenticatePairing(pairing)
    return authenticatedContextStorage.run(auth, async () => {
      if (pairing === undefined || auth.via !== 'bearer') throw unauthorizedError()
      if (pairing.worker === undefined) {
        throw new RemoteError(
          'peer/forbidden',
          'pairing has no worker policy for jobUpdate',
          { reason: 'worker-policy-required' },
        )
      }
      for (const key of Object.keys(request)) {
        if (!JOB_UPDATE_KEYS.has(key)) {
          throw new RemoteError('gateway/bad-request', `jobUpdate contains unknown key ${JSON.stringify(key)}`, {})
        }
      }
      const requestId = brandString<PeerRequestId>(
        requireRequestId(request.requestId, 'jobUpdate', this.resolved.requestIdMaxLength),
      )
      const jobId = requireValidJobId(request.jobId, this.resolved.jobIdMaxLength)
      if (request.fence !== undefined
        && (typeof request.fence !== 'number' || !Number.isSafeInteger(request.fence) || request.fence <= 0)) {
        throw new RemoteError('gateway/bad-request', 'jobUpdate fence must be a positive safe integer', {})
      }
      if (request.expiresAt !== undefined
        && (typeof request.expiresAt !== 'number' || !Number.isSafeInteger(request.expiresAt) || request.expiresAt <= 0)) {
        throw new RemoteError('gateway/bad-request', 'jobUpdate expiresAt must be a positive safe integer', {})
      }
      if (request.revoked !== undefined && typeof request.revoked !== 'boolean') {
        throw new RemoteError('gateway/bad-request', 'jobUpdate revoked must be a boolean', {})
      }
      if (request.stopped !== undefined && typeof request.stopped !== 'boolean') {
        throw new RemoteError('gateway/bad-request', 'jobUpdate stopped must be a boolean', {})
      }
      if (request.revoked === false) {
        throw new RemoteError('gateway/bad-request', 'jobUpdate cannot un-revoke a job', {})
      }
      if (request.stopped === false) {
        throw new RemoteError('gateway/bad-request', 'jobUpdate cannot un-settle a stopped job', {})
      }
      if (request.fence === undefined && request.expiresAt === undefined
        && request.revoked === undefined && request.stopped === undefined) {
        throw new RemoteError('gateway/bad-request', 'jobUpdate requires at least one of fence, expiresAt, revoked, or stopped', {})
      }
      if (!this.jobBindings.isAvailable()) {
        throw receiptUnavailableError('job-bindings-unavailable', 'job bindings are unavailable on this host')
      }
      try {
        const value = await this.jobBindings.applyUpdate({
          alias: pairing.alias,
          request: {
            alias: pairing.alias,
            requestId,
            jobId,
            ...(request.fence === undefined ? {} : { fence: request.fence }),
            ...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }),
            ...(request.revoked === undefined ? {} : { revoked: request.revoked }),
            ...(request.stopped === undefined ? {} : { stopped: request.stopped }),
          },
          instanceId: this.instanceId,
          jobMaxTtlMs: this.resolved.jobMaxTtlMs,
        })
        const binding = value.binding
        // Fence bumps and revocations retire still-pending cards of the old
        // generation immediately; a later answer cannot execute on the new
        // generation. An expired update also retires everything.
        const currentFence = binding.revoked === true || binding.expiresAt <= Date.now()
          ? undefined
          : binding.fence
        this.registry.retireGenerations(binding.sessionId, jobId, currentFence)
        return value
      } catch (error) {
        if (error instanceof RemoteError) throw error
        throw receiptUnavailableError('job-binding-write-failed', 'unable to persist worker job update', error)
      }
    })
  }

  /**
   * Probe authenticated host and pairing readiness before dispatching work.
   * @param request - pairing alias to check.
   * @returns readiness boolean, missing capability list, advertised capabilities,
   * optional attested profile summary when bound, boot `instanceId`, and harness `version`.
   * @throws {@link RemoteError} `peer/forbidden` (`reason: 'unauthorized'`) on
   * invalid credentials or unknown alias, `gateway/bad-request` on malformed input.
   */
  @Remote('ready')
  ready(request: PeerReadyRequest): PeerReadyValue {
    const loaded = this.pairings.load()
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object' || Array.isArray(rawRequest)) {
      this.authenticateAll(loaded)
      throw new RemoteError('gateway/bad-request', 'ready requires a request object', {})
    }
    const alias = typeof request.alias === 'string' && request.alias.length > 0 ? request.alias : undefined
    const pairing = alias === undefined
      ? undefined
      : loaded.pairings.find(candidate => candidate.alias === alias)
    const auth = this.authenticatePairing(pairing)
    return authenticatedContextStorage.run(auth, () => {
      if (pairing === undefined || (pairing.worker !== undefined && auth.via !== 'bearer')) throw unauthorizedError()
      if (Object.keys(request).some(key => key !== 'alias')) {
        throw new RemoteError('gateway/bad-request', 'ready accepts only alias', {})
      }
      const missing: string[] = []
      if (!this.inputReceipts.isAvailable()) {
        missing.push('create-receipts', 'prompt-receipts', 'input-disposition')
        if (pairing.create?.freshOnly === true) missing.push('fresh-only-create')
      }
      const effectivePolicy = effectiveRoutingPolicy(pairing)
      if (effectivePolicy !== undefined && this.routingService() === undefined) {
        missing.push('model-discovery', 'model-routing-at-create', 'model-switch')
      }
      if ((effectivePolicy?.maxTotalTokens !== undefined || pairing.worker?.maxLimits?.maxTotalTokens !== undefined)
        && !this.hasTokenUsageSeam()) {
        missing.push('token-ceiling')
      }
      let profile: PeerProfileSummary | undefined
      if (pairing.worker !== undefined) {
        if (pairing.create === undefined) missing.push('session-create')
        if (!this.jobBindings.isAvailable()) missing.push('job-binding')
        const identityService = this.ctx.get('peerProfileIdentity')
        if (identityService === undefined) {
          missing.push('profile-identity')
        } else {
          // Composition identity is available before any session exists; it is
          // the stable hash the hub pins. A live session still reports the same
          // composition profile, so readiness does not change after a create.
          profile = this.compositionProfileSummary()
          if (profile === undefined) {
            const resolved = this.pairings.resolve({ kind: 'alias', alias: pairing.alias })
            if (resolved !== undefined) {
              try {
                profile = this.describeWorkerProfileOrThrow(resolved.sessionId)
              } catch {
                missing.push('profile-identity')
              }
            }
          }
        }
        if (!this.isExportRootAvailable()) missing.push('export-root')
      }
      const workerDiagnostics = pairing.worker === undefined
        ? undefined
        : (() => {
          const resolved = this.pairings.resolve({ kind: 'alias', alias: pairing.alias })
          return this.describeWorkerDiagnostics(resolved?.sessionId)
        })()
      return {
        ready: missing.length === 0,
        missing,
        capabilities: [...this.advertisedCapabilities()],
        ...(profile === undefined ? {} : { profile }),
        ...(workerDiagnostics === undefined ? {} : { diagnostics: workerDiagnostics }),
        instanceId: this.instanceId,
        version: this.resolved.harnessVersion,
      }
    })
  }

  /**
   * List regular files inside the bound worker session's fixed export root.
   * Requires a live (non-expired, non-revoked) job binding.
   * @param request - pairing alias owning the worker session.
   * @returns bounded list of regular files with relative paths and truncation flag.
   */
  @Remote('exportList')
  exportList(request: PeerExportListRequest): PeerExportListValue {
    const { resolved, auth } = this.authenticateWorkerExportAlias(request, 'exportList')
    return authenticatedContextStorage.run(auth, () => {
      for (const key of Object.keys(request)) {
        if (key !== 'alias') {
          throw new RemoteError('gateway/bad-request', `exportList contains unknown key ${JSON.stringify(key)}`, {})
        }
      }
      try {
        return listSessionExports(this.resolved.exportRoot, resolved.sessionId, {
          maxFiles: this.resolved.exportListMaxFiles,
          maxBytes: this.resolved.exportListMaxBytes,
          maxScannedEntries: this.resolved.exportListMaxScannedEntries,
        })
      } catch (error) {
        throw exportIoError(error)
      }
    })
  }

  /**
   * Fetch one bounded regular file from the bound worker session's fixed export
   * root, refusing traversal, symlinks, non-regular files, oversize reads, and
   * size changes between stat and read. Requires a live job binding; the hub
   * must still independently re-verify returned bytes and SHA-256.
   * @param request - pairing alias, relative file path, and optional caller byte cap.
   * @returns relative path, exact byte length, SHA-256 over the returned bytes, and base64 content.
   */
  @Remote('exportFetch')
  exportFetch(request: PeerExportFetchRequest): PeerExportFetchValue {
    const { resolved, auth } = this.authenticateWorkerExportAlias(request, 'exportFetch')
    return authenticatedContextStorage.run(auth, () => {
      for (const key of Object.keys(request)) {
        if (key !== 'alias' && key !== 'path' && key !== 'maxBytes') {
          throw new RemoteError('gateway/bad-request', `exportFetch contains unknown key ${JSON.stringify(key)}`, {})
        }
      }
      if (request.maxBytes !== undefined
        && (typeof request.maxBytes !== 'number' || !Number.isSafeInteger(request.maxBytes) || request.maxBytes <= 0)) {
        throw new RemoteError('gateway/bad-request', 'exportFetch maxBytes must be a positive safe integer', {})
      }
      if (typeof request.path !== 'string' || Buffer.byteLength(request.path) > this.resolved.exportPathMaxBytes) {
        throw new RemoteError('gateway/bad-request', 'exportFetch path must be a string within the configured byte cap', {})
      }
      try {
        return fetchSessionExport(this.resolved.exportRoot, resolved.sessionId, request.path, {
          maxBytes: this.resolved.exportFetchMaxBytes,
          ...(request.maxBytes === undefined ? {} : { requestedMaxBytes: request.maxBytes }),
        })
      } catch (error) {
        throw exportIoError(error)
      }
    })
  }

  /**
   * Project the W7 result of one accepted prompt from committed Session state.
   * Correlates the prompt receipt to its claimed turn; never uses the newest
   * assistant line. Non-terminal, restarted, expired and revoked states return
   * honest non-completion instead of inventing a final answer.
   * @param request - alias, accepted prompt request id, optional session assertion.
   * @param signal - caller cancellation.
   * @returns the terminal manifest, or a non-terminal running projection.
   */
  @Remote({ name: 'result', resources: PAIRING_CHECKED })
  async result(request: PeerResultRequest, signal: AbortSignal): Promise<PeerResultValue> {
    const { resolved, auth } = this.authenticateTarget({ kind: 'alias', alias: request.alias })
    if (resolved.pairing.worker !== undefined && auth.via !== 'bearer') throw unauthorizedError()
    return authenticatedContextStorage.run(auth, () => this.resultOf(request, resolved, signal))
  }

  /**
   * Fetch one path only when a stored `peer.result` manifest for the same
   * alias/request lists it. This fences artifact/final fetches to the result,
   * not merely to the session export root.
   * @param request - alias, request id, listed path, optional byte cap.
   * @returns exact bytes, byte length, and SHA-256 from the export file.
   */
  @Remote('resultFetch')
  async resultFetch(request: PeerResultFetchRequest): Promise<PeerExportFetchValue> {
    const { resolved, auth } = this.authenticateTarget({ kind: 'alias', alias: request.alias })
    if (resolved.pairing.worker !== undefined && auth.via !== 'bearer') throw unauthorizedError()
    return authenticatedContextStorage.run(auth, async () => {
      const requestId = brandString<PeerRequestId>(requireRequestId(request.requestId, 'resultFetch', this.resolved.requestIdMaxLength))
      if (typeof request.path !== 'string' || Buffer.byteLength(request.path) > this.resolved.exportPathMaxBytes) {
        throw new RemoteError('gateway/bad-request', 'resultFetch path must be a string within the configured byte cap', {})
      }
      if (request.maxBytes !== undefined
        && (typeof request.maxBytes !== 'number' || !Number.isSafeInteger(request.maxBytes) || request.maxBytes <= 0)) {
        throw new RemoteError('gateway/bad-request', 'resultFetch maxBytes must be a positive safe integer', {})
      }
      const receipt = this.inputReceipts.get('prompt', resolved.pairing.alias, requestId)
      if (receipt === undefined) throw resultNotFound(requestId)
      await this.assertSessionWorkspaceAllowedFor(resolved.pairing, receipt.sessionId)
      const resultId = resultIdFor(receipt.alias, receipt.sessionId, requestId, receipt.payloadHash)
      const manifest = this.readResultManifest(receipt.sessionId, resultId)
      if (manifest === undefined
        || manifest.alias !== receipt.alias || manifest.requestId !== requestId
        || manifest.sessionId !== receipt.sessionId || manifest.resultId !== resultId) {
        throw resultNotFound(requestId)
      }
      const prefix = `result/${resultId}/`
      if (!request.path.startsWith(prefix)) {
        throw new RemoteError('peer/forbidden', 'resultFetch path is outside the result bundle', {
          reason: 'result-path-not-allowed',
        })
      }
      const expected = [
        ...(manifest.final?.parts ?? []),
        ...manifest.artifacts,
      ].find(entry => entry.path === request.path)
      if (expected === undefined) {
        throw new RemoteError('peer/forbidden', 'resultFetch path is not listed by the stored result manifest', {
          reason: 'result-path-not-allowed',
        })
      }
      let fetched: PeerExportFetchValue
      try {
        fetched = fetchSessionExport(this.resolved.exportRoot, receipt.sessionId, request.path, {
          maxBytes: this.resolved.exportFetchMaxBytes,
          ...(request.maxBytes === undefined ? {} : { requestedMaxBytes: request.maxBytes }),
        })
      } catch (error) {
        throw exportIoError(error)
      }
      if (fetched.bytes !== expected.bytes || fetched.sha256 !== expected.sha256) {
        throw new RemoteError('peer/conflict', 'result file bytes do not match the published manifest', {
          reason: 'result-integrity',
        })
      }
      return fetched
    })
  }

  private async resultOf(
    request: PeerResultRequest,
    resolved: ResolvedPeerPairing,
    signal: AbortSignal,
  ): Promise<PeerResultValue> {
    const requestId = brandString<PeerRequestId>(requireRequestId(request.requestId, 'result', this.resolved.requestIdMaxLength))
    const receipt = this.inputReceipts.get('prompt', resolved.pairing.alias, requestId)
    if (receipt === undefined) throw resultNotFound(requestId)
    await this.assertSessionWorkspaceAllowedFor(resolved.pairing, receipt.sessionId)
    if (request.sessionId !== undefined && request.sessionId !== receipt.sessionId) {
      throw new RemoteError('peer/forbidden', 'result session does not match the accepted prompt', {
        reason: 'result-session-mismatch',
      })
    }
    const resultId = resultIdFor(receipt.alias, receipt.sessionId, requestId, receipt.payloadHash)
    // Unchanged receipt returns the immutable published snapshot, even after
    // restart or after the source present files changed. Never resample.
    const existing = this.tryReadResultBundle(receipt.sessionId, resultId, receipt)
    if (existing !== undefined) return existing

    const observation = await this.observe(receipt.sessionId, signal)
    const rpcId = peerPromptRpcId(receipt.alias, requestId)
    const disposition = derivePromptDisposition(observation.events, rpcId)
    const binding = this.jobBindings.get(receipt.sessionId)
    const terminal = disposition.terminal
    const turn = terminal?.turn
    const metrics = turn === undefined
      ? { routes: [], hopCount: 0, observed: false } as const
      : turnMetricsOf(observation.events, turn)

    let status: PeerResultValue['status'] = 'running'
    let blocked: PeerResultValue['blocked']
    let failure: PeerResultValue['failure']
    let cancelReason: PeerResultValue['cancelReason']
    let isTerminal = false
    if (disposition.disposition === 'cancelled_before_dispatch') {
      status = 'cancelled'
      isTerminal = true
      cancelReason = { reason: 'cancelled_before_dispatch' }
    } else if (disposition.disposition === 'terminal' && terminal !== undefined) {
      const classified = classifyTerminal(disposition.terminalState, terminal)
      status = classified.status
      blocked = classified.blocked
      failure = classified.failure
      cancelReason = classified.cancelReason
      isTerminal = true
    } else if (receipt.instanceId !== this.instanceId) {
      status = 'blocked'
      isTerminal = true
      blocked = {
        reason: 'restarted',
        evidence: { receiptInstanceId: receipt.instanceId, hostInstanceId: this.instanceId },
      }
    } else if (binding?.revoked === true) {
      status = 'blocked'
      isTerminal = true
      blocked = { reason: 'job-revoked', evidence: { jobId: binding.jobId, fence: binding.fence } }
    } else if (binding !== undefined && binding.expiresAt <= Date.now()) {
      status = 'blocked'
      isTerminal = true
      blocked = { reason: 'job-expired', evidence: { jobId: binding.jobId, fence: binding.fence, expiresAt: binding.expiresAt } }
    } else if (resolved.pairing.worker !== undefined && binding === undefined) {
      status = 'blocked'
      isTerminal = true
      blocked = { reason: 'job-missing' }
    }

    const finalResponse = isTerminal && turn !== undefined
      ? finalAssistantOf(observation.events, turn)
      : undefined
    const usage = this.usageOf(observation.projections)
    const turnUsage = turnUsageOf(observation.events, turn)
    const jobObserved = receipt.job !== undefined || receipt.jobObserved === true
    const base = {
      terminal: isTerminal,
      status,
      alias: receipt.alias,
      requestId,
      sessionId: receipt.sessionId,
      resultId,
      ...(receipt.job === undefined ? {} : { job: receipt.job }),
      jobObserved,
      ...(turn === undefined ? {} : { turn: {
        turn,
        ...(terminal === undefined ? {} : { reason: terminal.reason, at: terminal.at }),
      } }),
      ...(blocked === undefined ? {} : { blocked }),
      ...(failure === undefined ? {} : { failure }),
      ...(cancelReason === undefined ? {} : { cancelReason }),
      openQuestions: this.registry.pendingFor(receipt.sessionId),
      ...this.runningJobsOf(receipt.sessionId),
      usage,
      turnUsage,
      routes: metrics.routes,
      routesObserved: metrics.observed,
      hopCount: metrics.hopCount,
      hopsObserved: metrics.observed,
      ...(metrics.observed ? { hopCountScope: 'observed-turn-attempt-failures' as const } : {}),
      evidence: {
        disposition: disposition.disposition,
        acceptedAt: receipt.acceptedAt,
        ...(receipt.finalizedAt === undefined ? {} : { finalizedAt: receipt.finalizedAt }),
        receiptInstanceId: receipt.instanceId,
        hostInstanceId: this.instanceId,
        payloadHash: receipt.payloadHash,
      },
    } satisfies Omit<PeerResultValue, 'artifacts' | 'artifactErrors' | 'final' | 'summary' | 'summaryTruncated' | 'summarySource' | 'finalUnavailable' | 'publishedAt'>

    if (!isTerminal) {
      return { ...base, artifacts: [], artifactErrors: [] }
    }

    const summaryFromFinal = finalResponse === undefined
      ? undefined
      : summarizeResultText(finalResponse.text)
    const summary = summaryFromFinal !== undefined && summaryFromFinal.summary !== ''
      ? summaryFromFinal
      : {
        summary: status === 'completed'
          ? 'Completed without a text final response.'
          : status === 'blocked'
            ? `Blocked: ${blocked?.reason ?? 'unstated'}`
            : status === 'failed'
              ? `Failed: ${failure?.code ?? 'unstated'}`
              : `Cancelled: ${cancelReason?.reason ?? 'unstated'}`,
        truncated: false,
      }
    const workspaceRoot = observation.header.cwd
    const bundle = this.publishResultBundle({
      receipt,
      resultId,
      base,
      finalResponse,
      presented: turn === undefined ? [] : presentedFilesOf(observation.events, turn),
      workspaceRoot,
      summary: summary.summary,
      summaryTruncated: summary.truncated,
      summarySource: summaryFromFinal !== undefined && summaryFromFinal.summary !== ''
        ? 'final-text' as const
        : 'terminal-status' as const,
      finalUnavailable: finalResponse === undefined ? 'no-assistant-message-for-turn' : undefined,
    })
    return bundle
  }

  /** Session-wide usage projection or an explicit unavailable marker. */
  private usageOf(projections: Readonly<Record<string, unknown>> | undefined): PeerResultUsage {
    const observed = readTokenUsageProjection(projections)
    return observed === undefined
      ? { unavailable: 'tokenUsage projection is not readable on this host' }
      : { ...observed, source: 'tokenUsage', scope: 'session' }
  }

  private runningJobsOf(sessionId: SessionId): { runningJobs: PeerResultRunningJob[]; runningJobsObserved: boolean } {
    const jobs = this.ctx.get('jobs') as {
      list?: (caller: SessionId) => readonly {
        id: string
        kind: string
        label: string
        status: string
        progress?: string
        startedAt: number
      }[]
    } | undefined
    if (jobs?.list === undefined) return { runningJobs: [], runningJobsObserved: false }
    try {
      return {
        runningJobs: jobs.list(sessionId)
          .filter(job => job.status === 'running' || job.status === 'stopping')
          .map(job => ({
            id: job.id,
            kind: job.kind,
            label: job.label,
            status: job.status,
            ...(job.progress === undefined ? {} : { progress: job.progress }),
            startedAt: job.startedAt,
          })),
        runningJobsObserved: true,
      }
    } catch {
      return { runningJobs: [], runningJobsObserved: false }
    }
  }

  /** Read an already-published bundle without resampling its source files. */
  private tryReadResultBundle(
    sessionId: SessionId,
    resultId: string,
    receipt: PeerInputReceipt,
  ): PeerResultValue | undefined {
    const dir = join(this.resultRoot(sessionId), resultId)
    let stat
    try { stat = lstatSync(dir) } catch { return undefined }
    if (stat.isSymbolicLink()) {
      throw new RemoteError('peer/forbidden', 'result bundle must not be a symlink', { reason: 'result-bundle-symlink' })
    }
    if (!stat.isDirectory()) {
      throw new RemoteError('peer/conflict', 'result bundle path is not a directory', { reason: 'result-bundle-corrupt' })
    }
    const manifest = this.readResultManifest(sessionId, resultId)
    if (manifest === undefined) {
      throw new RemoteError('peer/conflict', 'published result bundle has no manifest', { reason: 'result-bundle-corrupt' })
    }
    if (manifest.alias !== receipt.alias || manifest.requestId !== receipt.requestId
      || manifest.sessionId !== receipt.sessionId || manifest.resultId !== resultId
      || manifest.evidence.payloadHash !== receipt.payloadHash) {
      throw new RemoteError('peer/conflict', 'result bundle identity does not match the accepted receipt', {
        reason: 'result-manifest-mismatch',
      })
    }
    return manifest
  }

  private resultRoot(sessionId: SessionId): string {
    return join(ensureSessionExportDir(this.resolved.exportRoot, sessionId), 'result')
  }

  /**
   * Build one immutable result bundle in a staging directory, then publish it
   * with a single same-filesystem rename. A concurrent winner or any failure
   * leaves the prior published bundle untouched.
   */
  private publishResultBundle(input: {
    readonly receipt: PeerInputReceipt
    readonly resultId: string
    readonly base: Omit<PeerResultValue, 'artifacts' | 'artifactErrors' | 'final' | 'summary' | 'summaryTruncated' | 'summarySource' | 'finalUnavailable' | 'publishedAt'>
    readonly finalResponse: NonNullable<ReturnType<typeof finalAssistantOf>> | undefined
    readonly presented: readonly ResultPresentedFile[]
    readonly workspaceRoot: string | undefined
    readonly summary: string
    readonly summaryTruncated: boolean
    readonly summarySource: 'final-text' | 'terminal-status'
    readonly finalUnavailable: string | undefined
  }): PeerResultValue {
    const root = this.resultRoot(input.receipt.sessionId)
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const published = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    if (published.length >= this.resolved.resultMaxBundles) {
      throw new RemoteError('peer/unavailable', 'result bundle count limit reached for this session', {
        reason: 'result-bundle-limit',
      })
    }
    const stage = join(root, `.staging-${input.resultId}-${randomUUID()}`)
    mkdirSync(stage, { recursive: true, mode: 0o700 })
    try {
      const final = input.finalResponse === undefined
        ? undefined
        : this.writeResultFinal(stage, input.resultId, input.finalResponse)
      const exported = this.exportPresented(stage, input.resultId, input.presented, input.workspaceRoot)
      const totalBytes = (final?.bytes ?? 0) + exported.artifacts.reduce((sum, artifact) => sum + artifact.bytes, 0)
      if (totalBytes > this.resolved.resultMaxBundleBytes) {
        throw new RemoteError('peer/unavailable', 'result bundle exceeds the configured byte cap', {
          reason: 'result-bundle-too-large',
        })
      }
      const value: PeerResultValue = {
        ...input.base,
        ...(final === undefined ? {} : { final }),
        ...(input.finalUnavailable === undefined ? {} : { finalUnavailable: input.finalUnavailable }),
        ...(input.summary === '' ? {} : { summary: input.summary }),
        ...(input.summary === '' ? {} : { summaryTruncated: input.summaryTruncated }),
        ...(input.summary === '' ? {} : { summarySource: input.summarySource }),
        artifacts: exported.artifacts,
        artifactErrors: exported.errors,
        publishedAt: Date.now(),
      }
      writeFileSync(join(stage, 'manifest.json'), JSON.stringify(value), { mode: 0o600 })
      try {
        renameSync(stage, join(root, input.resultId))
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error
        rmSync(stage, { recursive: true, force: true })
        const winner = this.tryReadResultBundle(input.receipt.sessionId, input.resultId, input.receipt)
        if (winner === undefined) throw error
        return winner
      }
      return value
    } catch (error) {
      rmSync(stage, { recursive: true, force: true })
      throw error
    }
  }

  private writeResultFinal(
    stage: string,
    resultId: string,
    response: NonNullable<ReturnType<typeof finalAssistantOf>>,
  ): PeerResultFinal {
    const dir = join(stage, 'final')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const body = Buffer.from(JSON.stringify({
      turn: response.turn,
      seq: response.seq,
      ...(response.messageId === undefined ? {} : { messageId: response.messageId }),
      content: response.content,
      text: response.text,
    }), 'utf8')
    const parts: PeerResultFinalPart[] = []
    for (let offset = 0, index = 1; offset < body.byteLength || index === 1; offset += this.resolved.resultChunkBytes, index += 1) {
      const chunk = body.subarray(offset, Math.min(offset + this.resolved.resultChunkBytes, body.byteLength))
      const relative = `final/part-${String(index).padStart(4, '0')}.json`
      writeFileSync(join(stage, relative), chunk, { mode: 0o600 })
      parts.push({
        path: `result/${resultId}/${relative}`,
        bytes: chunk.byteLength,
        sha256: createHash('sha256').update(chunk).digest('hex'),
      })
      if (offset + chunk.byteLength >= body.byteLength) break
    }
    return {
      turn: response.turn,
      seq: response.seq,
      ...(response.messageId === undefined ? {} : { messageId: response.messageId }),
      bytes: body.byteLength,
      sha256: createHash('sha256').update(body).digest('hex'),
      mediaType: 'application/json',
      encoding: 'utf-8-json',
      parts,
    }
  }

  private exportPresented(
    stage: string,
    resultId: string,
    files: readonly ResultPresentedFile[],
    workspaceRoot: string | undefined,
  ): { artifacts: PeerResultArtifact[]; errors: PeerResultArtifactError[] } {
    if (files.length === 0) return { artifacts: [], errors: [] }
    mkdirSync(join(stage, 'present'), { recursive: true, mode: 0o700 })
    const artifacts: PeerResultArtifact[] = []
    const errors: PeerResultArtifactError[] = []
    const seen = new Set<string>()
    for (const [index, file] of files.slice(0, this.resolved.resultMaxArtifacts).entries()) {
      const safe = basename(file.path).replace(/[^A-Za-z0-9._-]/gu, '_').replace(/^\.+$/u, 'file') || 'file'
      let relative = `present/${String(file.seq)}-${String(index)}-${safe}`
      while (seen.has(relative)) relative = `present/${String(file.seq)}-${String(index)}-x-${safe}`
      seen.add(relative)
      const read = readWorkspaceFile(file.path, workspaceRoot, this.resolved.resultArtifactMaxBytes)
      if ('reason' in read) {
        errors.push({ name: safe, reason: read.reason })
        continue
      }
      writeFileSync(join(stage, relative), read.bytes, { mode: 0o600 })
      artifacts.push({
        path: `result/${resultId}/${relative}`,
        bytes: read.bytes.byteLength,
        sha256: createHash('sha256').update(read.bytes).digest('hex'),
        kind: 'present',
        fetchable: read.bytes.byteLength <= this.resolved.exportFetchMaxBytes,
      })
    }
    if (files.length > this.resolved.resultMaxArtifacts) {
      errors.push({ name: '*', reason: 'too-large' })
    }
    return { artifacts, errors }
  }

  private readResultManifest(sessionId: SessionId, resultId: string): PeerResultValue | undefined {
    let raw: PeerExportFetchValue
    try {
      raw = fetchSessionExport(this.resolved.exportRoot, sessionId, `result/${resultId}/manifest.json`, {
        maxBytes: this.resolved.exportFetchMaxBytes,
      })
    } catch (error) {
      if (error instanceof RemoteError && error.code === 'peer/not-found') return undefined
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.from(raw.contentBase64, 'base64').toString('utf8'))
    } catch {
      throw new RemoteError('peer/conflict', 'stored result manifest is not valid JSON', { reason: 'result-manifest-corrupt' })
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new RemoteError('peer/conflict', 'stored result manifest is not an object', { reason: 'result-manifest-corrupt' })
    }
    return parsed as PeerResultValue
  }

  /**
   * Stop a paired Session and optionally discard the pairing's pending prompts.
   * @param request - target, participant, and optional queue removal intent.
   * @returns acceptance, whether a turn was active, the immediate stop observation, and the number removed.
   */
  @Remote('cancel')
  cancel(request: PeerCancelRequest): PeerCancelValue {
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('gateway/bad-request', 'cancel requires a request object', {})
    }
    const { resolved, auth } = this.authenticateTarget(request.target)
    return authenticatedContextStorage.run(auth, () => {
      const participant = requireParticipant(request.participant, auth.device)
      this.assertSessionWorkspaceAllowedSync(resolved)
      const rawDropQueued: unknown = request.dropQueued
      if (rawDropQueued !== undefined && typeof rawDropQueued !== 'boolean') {
        throw new RemoteError('gateway/bad-request', 'cancel dropQueued must be a boolean', {})
      }
      const dropQueued = rawDropQueued ?? (resolved.pairing.worker !== undefined)
      const value = this.stopTarget(resolved, auth, participant, dropQueued, 'cancel')
      return value
    })
  }

  /**
   * Interrupt current work without dropping queued input, changing the job
   * binding, or requesting process termination. Quiescence stays an
   * observation; the durable session remains available for a follow-up.
   * @param request - target and participant.
   * @returns the native stop request observation.
   */
  @Remote('interrupt')
  interrupt(request: PeerInterruptRequest): PeerInterruptValue {
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('gateway/bad-request', 'interrupt requires a request object', {})
    }
    const { resolved, auth } = this.authenticateTarget(request.target)
    return authenticatedContextStorage.run(auth, () => {
      const participant = requireParticipant(request.participant, auth.device)
      this.assertSessionWorkspaceAllowedSync(resolved)
      const value = this.stopTarget(resolved, auth, participant, false, 'interrupt')
      return { accepted: value.accepted, cancelled: value.cancelled, stopIntent: value.stopIntent }
    })
  }

  /**
   * Report authenticated health counts from local state without probing dependencies.
   * @param request - authorized pairing alias.
   * @returns observed route and MCP health counts, with explicit no-observation flags.
   */
  @Remote('health')
  health(request: PeerHealthRequest): PeerHealthValue {
    const { resolved, auth } = this.authenticateTarget({ kind: 'alias', alias: request.alias })
    if (resolved.pairing.worker !== undefined && auth.via !== 'bearer') throw unauthorizedError()
    return authenticatedContextStorage.run(auth, () => {
      const now = Date.now()
      const llm = this.ctx.get('llm') as { routeHealth?: () => readonly unknown[] } | undefined
      let routeRows: readonly unknown[] = []
      let routesObserved = false
      try {
        if (typeof llm?.routeHealth === 'function') {
          const view = llm.routeHealth()
          if (Array.isArray(view)) { routeRows = view; routesObserved = true }
        }
      } catch { routesObserved = false }
      const classes = new Map<string, number>()
      let cooling = 0
      for (const entry of routeRows) {
        const row = entry as Record<string, unknown>
        const cls = typeof row.class === 'string' ? row.class : 'unknown'
        classes.set(cls, (classes.get(cls) ?? 0) + 1)
        if (row.cooling === true) cooling += 1
      }
      const manager = this.ctx.get('mcpManager') as { list?: () => readonly unknown[] } | undefined
      const states = new Map<string, number>()
      let configured = 0
      let usable = 0
      let mcpObserved = false
      try {
        if (typeof manager?.list === 'function') {
          const rows = manager.list()
          if (Array.isArray(rows)) {
            mcpObserved = true
            for (const entry of rows) {
              const row = entry as Record<string, unknown>
              if (row.configured !== true) continue
              configured += 1
              const status = row.status as Record<string, unknown> | undefined
              const state = typeof status?.state === 'string' ? status.state : 'unknown'
              states.set(state, (states.get(state) ?? 0) + 1)
              if (state === 'connected') usable += 1
            }
          }
        }
      } catch { mcpObserved = false }
      return {
        generatedAt: now,
        routes: {
          observed: routesObserved,
          entries: routeRows.length,
          cooling,
          classes: [...classes.entries()].map(([cls, count]) => ({ class: cls, count })),
        },
        mcp: {
          observed: mcpObserved,
          configured,
          usable,
          states: [...states.entries()].map(([state, count]) => ({ state, count })),
        },
      }
    })
  }

  /**
   * Read a bounded snapshot from committed Session events and projections without
   * opening a stream or returning raw tool arguments or uncommitted chunks.
   * @param request - alias, optional session assertion, and row/text bounds.
   * @returns recent tools, assistant previews, todos, goal progress, and the committed sequence.
   */
  @Remote({ name: 'progress', resources: PAIRING_CHECKED })
  async progress(request: PeerProgressRequest): Promise<PeerProgressValue> {
    const { resolved, auth } = this.authenticateTarget({ kind: 'alias', alias: request.alias })
    if (resolved.pairing.worker !== undefined && auth.via !== 'bearer') throw unauthorizedError()
    return authenticatedContextStorage.run(auth, async () => {
      if (request.sessionId !== undefined && request.sessionId !== resolved.sessionId) {
        throw new RemoteError('peer/forbidden', 'progress session does not match the alias', {
          reason: 'result-session-mismatch',
        })
      }
      await this.assertSessionWorkspaceAllowedFor(resolved.pairing, resolved.sessionId)
      const bounded = (value: unknown, fallback: number, max: number): number =>
        typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : fallback
      const maxTools = bounded(request.maxTools, 20, 100)
      const maxTexts = bounded(request.maxTexts, 20, 50)
      const maxChars = bounded(request.maxChars, 400, 2_000)
      const observation = await this.observe(resolved.sessionId)
      const calls = new Map<string, { tool: string; label?: string; turn?: number; step?: number; at: number }>()
      const tools: PeerProgressTool[] = []
      const texts: PeerProgressText[] = []
      let toSeq = 0
      let omittedTools = false
      let omittedTexts = false
      for (const event of observation.events) {
        toSeq = Math.max(toSeq, event.seq)
        const data = event.data as Record<string, unknown> | undefined
        if (event.type === 'tool/call') {
          const callId = typeof data?.callId === 'string' ? data.callId : undefined
          const name = typeof data?.name === 'string' ? data.name : undefined
          if (callId === undefined || name === undefined) continue
          let label: string | undefined
          if (typeof data?.arguments === 'string') {
            try { label = summarizeApprovalArguments(name, JSON.parse(data.arguments)) } catch { label = undefined }
          }
          calls.set(callId, {
            tool: name,
            ...(label === undefined ? {} : { label }),
            ...(typeof data?.turn === 'number' ? { turn: data.turn } : {}),
            ...(typeof data?.step === 'number' ? { step: data.step } : {}),
            at: event.time,
          })
          continue
        }
        if (event.type === 'tool/result') {
          const message = data?.message as Record<string, unknown> | undefined
          const callId = typeof message?.toolCallId === 'string' ? message.toolCallId : undefined
          const call = callId === undefined ? undefined : calls.get(callId)
          if (call === undefined || callId === undefined) continue
          tools.push({
            callId,
            tool: call.tool,
            ...(call.label === undefined ? {} : { label: call.label }),
            state: message?.isError === true ? 'error' : 'ok',
            ...(call.turn === undefined ? {} : { turn: call.turn }),
            ...(call.step === undefined ? {} : { step: call.step }),
            startedAt: call.at,
            finishedAt: event.time,
            elapsedMs: Math.max(0, event.time - call.at),
          })
          calls.delete(callId)
          continue
        }
        if (event.type === 'assistant/message') {
          const message = data?.message as Record<string, unknown> | undefined
          const content = Array.isArray(message?.content) ? message.content : []
          const text = content.map((block) => {
            const part = block as Record<string, unknown>
            return part.type === 'text' && typeof part.text === 'string' ? part.text : ''
          }).join('\n')
          if (text.trim() === '') continue
          const points = [...text.replace(/\s+/gu, ' ').trim()]
          const clipped = points.length > maxChars
          texts.push({
            ...(typeof data?.turn === 'number' ? { turn: data.turn } : {}),
            ...(typeof data?.step === 'number' ? { step: data.step } : {}),
            at: event.time,
            text: clipped ? `${points.slice(0, maxChars - 3).join('')}...` : points.join(''),
            truncated: clipped,
          })
        }
      }
      const now = Date.now()
      for (const [callId, call] of calls) {
        tools.push({
          callId,
          tool: call.tool,
          ...(call.label === undefined ? {} : { label: call.label }),
          state: 'running',
          ...(call.turn === undefined ? {} : { turn: call.turn }),
          ...(call.step === undefined ? {} : { step: call.step }),
          startedAt: call.at,
          elapsedMs: Math.max(0, now - call.at),
        })
      }
      if (tools.length > maxTools) { omittedTools = true; tools.splice(0, tools.length - maxTools) }
      if (texts.length > maxTexts) { omittedTexts = true; texts.splice(0, texts.length - maxTexts) }
      const rawTodos = observation.projections?.todos
      const todosObserved = Array.isArray(rawTodos) || rawTodos === null
      const todos: PeerProgressTodo[] | null = Array.isArray(rawTodos)
        ? rawTodos.flatMap((item) => {
          const todo = item as Record<string, unknown>
          if (typeof todo.content !== 'string' || todo.content.trim() === '') return []
          if (todo.status !== 'pending' && todo.status !== 'in_progress' && todo.status !== 'completed') return []
          return [{ content: todo.content, status: todo.status }]
        })
        : null
      const agent = this.ctx.agents.get(resolved.sessionId)
      const goals = this.ctx.get('goals') as {
        get?: (agent: Agent) => {
          id: string
          revision: number
          phase: PeerProgressGoal['phase']
          activation: PeerProgressGoal['activation']
          roundsStarted: number
          maxGoalRounds: number
          updatedAt: number
          blockedReason?: { code: string; message: string }
        } | undefined
      } | undefined
      const liveGoal = agent === undefined ? undefined : goals?.get?.(agent)
      // The durable goal projection remains readable after a cold restart even
      // when no live agent owns the resumed session yet. Activation is
      // process-local; without a live armed goal it is disarmed.
      const projected = (observation.projections as { goal?: {
        goal?: {
          id: string
          revision: number
          phase: PeerProgressGoal['phase']
          maxGoalRounds: number
          blockedReason?: { code: string; message: string }
        }
        roundsStarted?: number
        updatedAt?: number
      } } | undefined)?.goal
      const rawGoal = liveGoal ?? (projected?.goal === undefined ? undefined : {
        id: projected.goal.id,
        revision: projected.goal.revision,
        phase: projected.goal.phase,
        activation: 'disarmed' as const,
        roundsStarted: projected.roundsStarted ?? 0,
        maxGoalRounds: projected.goal.maxGoalRounds,
        updatedAt: projected.updatedAt ?? 0,
        ...(projected.goal.blockedReason === undefined ? {} : { blockedReason: projected.goal.blockedReason }),
      })
      const goalRounds: PeerProgressGoalRound[] = []
      let pendingRound: { goalId: string; revision: number; round: number } | undefined
      for (const event of observation.events) {
        const data = event.data as Record<string, unknown> | undefined
        if (event.type === 'user/message') {
          const source = data?.source as Record<string, unknown> | undefined
          if (source?.kind === 'goal' && typeof source.goalId === 'string'
            && typeof source.revision === 'number' && typeof source.round === 'number') {
            pendingRound = { goalId: source.goalId, revision: source.revision, round: source.round }
          }
          continue
        }
        if (event.type !== 'turn/end' || pendingRound === undefined) continue
        const reason = data?.reason as { kind?: unknown } | undefined
        goalRounds.push({
          ...pendingRound,
          status: typeof reason?.kind === 'string' ? reason.kind : 'unknown',
          at: event.time,
          ...(rawGoal === undefined ? {} : { roundsStarted: rawGoal.roundsStarted, maxGoalRounds: rawGoal.maxGoalRounds }),
        })
        pendingRound = undefined
      }
      const cappedGoalRounds = goalRounds.slice(-20)
      const goalRoundsTruncated = goalRounds.length > cappedGoalRounds.length
      const goalBinding = this.jobBindings.get(resolved.sessionId)
      const restart = goalRestartState(rawGoal, goalBinding?.instanceId, this.instanceId, rawGoal?.updatedAt, this.bootedAt)
      const goal: PeerProgressGoal | undefined = rawGoal === undefined
        ? undefined
        : {
          id: rawGoal.id,
          revision: rawGoal.revision,
          phase: rawGoal.phase,
          activation: rawGoal.activation,
          roundsStarted: rawGoal.roundsStarted,
          maxGoalRounds: rawGoal.maxGoalRounds,
          ...(rawGoal.blockedReason === undefined ? {} : { blockedReason: rawGoal.blockedReason }),
          ...restart,
        }
      return {
        alias: resolved.pairing.alias,
        sessionId: resolved.sessionId,
        generatedAt: now,
        ...(observation.events[0] === undefined ? {} : { fromSeq: observation.events[0].seq }),
        toSeq,
        truncated: omittedTools || omittedTexts,
        tools,
        assistant: texts,
        todos,
        todosObserved,
        ...(goal === undefined ? {} : { goal }),
        goalObserved: goal !== undefined,
        goalRounds: cappedGoalRounds,
        goalRoundsTruncated,
      }
    })
  }

  private stopTarget(
    resolved: ResolvedPeerPairing,
    _auth: AuthenticatedPeerContext,
    participant: PeerParticipant,
    dropQueued: boolean,
    action: 'cancel' | 'interrupt',
  ): PeerCancelValue {
    const agent = this.ctx.agents.get(resolved.sessionId)
    const active = agent?.status === 'running'
    const value = this.ctx.sessionController.cancel({ sessionId: resolved.sessionId, participant })
    const requestedAt = Date.now()
    let droppedQueued = 0
    if (dropQueued && agent !== undefined) {
      const prefix = peerPromptRpcPrefix(resolved.pairing.alias)
      // Peer prompts are text-only; unlike a Web submission they own no upload receipts.
      for (const message of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) {
        const source = message.source
        if (source.kind === 'user' && 'rpcId' in source && source.rpcId.startsWith(prefix)
          && source.participant?.kind === 'peer'
          && agent.inbox.remove(message.id)) {
          droppedQueued += 1
        }
      }
    }
    // A pending browser-attached ask must not outlive the turn it belongs to:
    // settling it here tells both the waiting tool and the peer it is gone.
    this.registry.cancelForSession(resolved.sessionId)
    this.stopRequested.set(resolved.sessionId, requestedAt)
    this.recordPeerAction(resolved.sessionId, { action, actor: participant, at: requestedAt })
    this.clearWatchdog(resolved.sessionId)
    const latch = this.hostLatchOf(resolved.sessionId)
    return { accepted: value.accepted, cancelled: active, droppedQueued, stopIntent: {
      requestedAt, keepInbox: true, turnState: latch?.latch ?? 'unknown', activeDescendants: latch?.activeDescendants ?? 0,
      descendantsExact: latch?.descendantsExact ?? false, quiescence: 'unknown',
    } }
  }

  /**
   * Settle a pending ask for a paired Session. An answer may resume a turn
   * the host paused on that ask; the ceiling watcher stops it after the next
   * response when the Session is already over budget.
   * @param request - target, participant, ask id, retry id, and answer payload.
   * @returns the persisted decision receipt, replayed without another delivery on a matching retry.
   */
  @Remote('answer')
  answer(request: PeerAnswerRequest): PeerAnswerValue {
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('gateway/bad-request', 'answer requires a request object', {})
    }
    const { resolved, auth } = this.authenticateTarget(request.target)
    return authenticatedContextStorage.run(auth, () => {
      const participant = requireParticipant(request.participant, auth.device)
      this.assertSessionWorkspaceAllowedSync(resolved)
      const requestId = brandString<PeerRequestId>(requireRequestId(request.requestId, 'answer', this.resolved.requestIdMaxLength))
      if (typeof request.askId !== 'string' || request.askId.length === 0) {
        throw new RemoteError('gateway/bad-request', 'answer requires a non-empty askId', {})
      }
      const value = this.registry.answer(
        resolved,
        brandString<PeerAskId>(request.askId),
        requireAnswer(request.answer),
        requestId,
        participant,
        { userConfirmed: request.userConfirmed === true },
      )
      if (!value.replayed) this.recordPeerAction(resolved.sessionId, {
        action: 'answer',
        actor: participant,
        at: Date.now(),
        detail: `${request.askId}${request.userConfirmed === true ? ' userConfirmed' : ''}`,
      })
      return value
    })
  }

  /**
   * Repair history backwards from a follow cut, exposure-filtered.
   * @param request - target, inclusive cut, and optional backwards cursor.
   * @param signal - carrier cancellation for persistence reads.
   * @returns one contiguous backwards window of visible records.
   */
  @Remote('page')
  async page(request: PeerPageRequest, signal: AbortSignal): Promise<PeerPageValue> {
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('gateway/bad-request', 'page requires a request object', {})
    }
    const { resolved, auth } = this.authenticateTarget(request.target)
    return authenticatedContextStorage.run(auth, async () => {
      await this.assertSessionWorkspaceAllowedFor(resolved.pairing, resolved.sessionId)
      const page = await this.ctx.sessionController.page({
        address: { kind: 'session', sessionId: resolved.sessionId },
        throughSeq: request.throughSeq,
        ...(request.beforeSeq === undefined
          ? {}
          : { beforeSeq: request.beforeSeq }),
        ...(request.maxMessages === undefined ? {} : { maxMessages: request.maxMessages }),
      }, signal)
      const records = page.records.flatMap(record => toPeerRecords(record.event, transparencyExposure(resolved.exposure, resolved.debug)))
      return { records, hasMore: page.hasMore }
    })
  }

  /**
   * Open a filtered stream: opening snapshot, then durable events and latch transitions.
   * @param request - target, window budget, and debug-only assistant stream opt-in.
   * @param signal - carrier cancellation owned by the Remote stream.
   * @returns acknowledgement-paced peer frames; a gap item is followed by a `peer/gap` failure.
   */
  @Remote({ mode: 'stream' })
  follow(request: PeerFollowRequest, signal: AbortSignal): RemoteStream<PeerFollowFrame, PeerFollowAck> {
    const rawRequest: unknown = request
    if (rawRequest === null || typeof rawRequest !== 'object') {
      this.authenticateAll(this.pairings.load())
      throw new RemoteError('gateway/bad-request', 'follow requires a request object', {})
    }
    const { resolved, auth } = this.authenticateTarget(request.target)
    signal = this.combinePairingSignal(resolved.pairing.alias, signal)
    if (request.assistantStream === true) {
      if (resolved.exposure !== 'debug') {
        throw new RemoteError('peer/forbidden', 'assistant stream requires full-control exposure', { reason: 'exposure' })
      }
      if (resolved.debug !== true) {
        throw new RemoteError(
          'peer/forbidden',
          `debug access is off on ${JSON.stringify(resolved.device)}; enable it under Connections → ${resolved.device} → Advanced`,
          { reason: 'debug-disabled' },
        )
      }
    }
    const invocation = this.ctx.invocation
    const carrier = AbortSignal.any([signal, this.lifetime.signal])
    const seal = this.followSeal(resolved, request)
    const open = (): AsyncIterator<PeerFollowFrame> => {
      const ack = invocation?.uplink<PeerFollowAck>()[Symbol.asyncIterator]()
      const release = this.followAdmission.admit(resolved.pairing.alias)
      return new BoundedFollow(this.resolved, carrier,
        control => authenticatedContextStorage.run(auth, () => seal === undefined
          ? this.followStream(resolved, request, control)
          : sealFollowItems(this.followStream(resolved, request, control), seal)), ack, release).read()
    }
    return (async function* () {
      if (!carrier.aborted) yield* { [Symbol.asyncIterator]: open }
    })()
  }

  // ── Debug read surface (doc 69 §9.1; debug exposure only) ──────────────
  // These four methods are the only additions for the debug surface; all
  // bounded logic lives in `debug.ts`. Each authenticates and resolves the
  // target through the same pairing gate as `state`, then refuses unless the
  // resolved exposure is `debug`.

  /**
   * One-call Session digest: latch, model/chain, recent tool traffic with
   * sizes, injection index, subagent tree, failures, usage, and compaction.
   * @param request - target/sessionId and the recent-tool-call budget.
   * @returns the resolved target and the bounded digest.
   */
  @Remote({ name: 'debugDigest', resources: PAIRING_CHECKED })
  async debugDigest(request: PeerDebugDigestRequest): Promise<PeerDebugDigestValue> {
    const { resolved } = this.authenticateTarget(debugTargetOf(request))
    requireDebugExposure(resolved)
    return {
      target: this.pairings.describe(resolved),
      digest: await serveDebugDigest(this.ctx, resolved.sessionId, request),
    }
  }

  /**
   * What the model was last sent for one target. Bodies require `includeBodies`
   * on a user-owned `debug` pair and are redacted even then.
   * @param request - target/sessionId and the body opt-in.
   * @param signal - carrier cancellation for the capture read.
   * @returns the snapshot and the body policy applied.
   */
  @Remote({ name: 'debugSnapshot', resources: PAIRING_CHECKED })
  async debugSnapshot(request: PeerDebugSnapshotRequest, signal: AbortSignal): Promise<PeerDebugSnapshotValue> {
    const { resolved } = this.authenticateTarget(debugTargetOf(request))
    requireDebugExposure(resolved)
    const { snapshot, bodiesPolicy } = await serveDebugSnapshot(this.ctx, resolved, resolved.sessionId, request, signal)
    return { target: this.pairings.describe(resolved), snapshot, bodiesPolicy }
  }

  /**
   * The target's incident store (list plus pattern rollups), bounded.
   * @param request - authorized alias plus `since`/`limit`.
   * @returns incident rows and patterns from the target's diagnostics store.
   */
  @Remote('debugDiagnostics')
  async debugDiagnostics(request: PeerDebugDiagnosticsRequest): Promise<PeerDebugDiagnosticsValue> {
    const { resolved } = this.authenticateTarget({ kind: 'alias', alias: this.requiredAlias(request, 'debugDiagnostics') })
    requireDebugExposure(resolved)
    return {
      target: this.pairings.describe(resolved),
      ...await serveDebugDiagnostics(this.ctx, request),
    }
  }

  /**
   * Follow a descendant child's own stream, exposure-filtered exactly like
   * `peer.follow` on the parent. The child must resolve below the addressed
   * session; debug exposure is full transparency, not ambient access.
   * @param request - parent target/sessionId, child id, and window budget.
   * @param signal - carrier cancellation owned by the Remote stream.
   * @returns the same follow frames, addressed to the child session.
   */
  @Remote({ mode: 'stream', resources: PAIRING_CHECKED })
  debugFollowChild(request: PeerDebugChildRequest, signal: AbortSignal): RemoteStream<PeerFollowFrame, PeerFollowAck> {
    const { resolved } = this.authenticateTarget(debugTargetOf(request))
    requireDebugExposure(resolved)
    requireDescendant(this.ctx, resolved.sessionId, request.childId)
    const child: ResolvedPeerPairing = { ...resolved, sessionId: request.childId }
    const followRequest: PeerFollowRequest = {
      target: { kind: 'session', sessionId: request.childId },
      ...(request.maxMessages === undefined ? {} : { maxMessages: request.maxMessages }),
    }
    const carrier = AbortSignal.any([signal, this.lifetime.signal])
    return this.followStream(child, followRequest, carrier)
  }

  /**
   * Resolve the caller's pair seal context for one sealed follow generation.
   * A sealed request must name the caller-generated stream id (bound into each
   * frame's AAD) and the pair must carry a shared seal key. Fleet-rendered
   * pairs without a symmetric key cannot serve LAN follow and are refused with
   * the upgrade code rather than emitting clear frames.
   */
  private followSeal(
    resolved: ResolvedPeerPairing,
    request: PeerFollowRequest,
  ): { readonly pairId: string; readonly sealKey: string; readonly streamId: string } | undefined {
    if (request.sealed !== true) return undefined
    const streamId = request.sealStreamId
    if (typeof streamId !== 'string' || streamId.length === 0) {
      throw new RemoteError('gateway/bad-request', 'sealed follow requires sealStreamId', {})
    }
    const pairing = resolved.pairing
    const pairId = pairing.pairId ?? pairing.peer
    const sealKey = pairing.sealKey
    if (typeof pairId !== 'string' || pairId.length === 0 || typeof sealKey !== 'string' || sealKey.length === 0) {
      throw new RemoteError('peer/follow-needs-update', 'this pairing has no shared seal key for LAN follow', {})
    }
    return { pairId, sealKey, streamId }
  }

  private async *followStream(
    resolved: ResolvedPeerPairing,
    request: PeerFollowRequest,
    signal: AbortSignal,
  ): AsyncIterable<PeerFollowFrame> {
    await this.assertSessionWorkspaceAllowedFor(resolved.pairing, resolved.sessionId)
    let fold: PeerLatchFold | undefined
    let projections: ObservationView['projections']
    const target = this.pairings.describe(resolved)
    let stateKey: string | undefined
    let change = false
    const changed = (): boolean => change
    let wake: (() => void) | undefined
    const notify = (): void => {
      const next = wake
      wake = undefined
      next?.()
    }
    const unsubscribe = this.registry.onChange((sessionId) => {
      if (sessionId !== resolved.sessionId) return
      change = true
      notify()
    })
    signal.addEventListener('abort', notify, { once: true })
    const stream = this.ctx.sessionController.follow({
      address: { kind: 'session', sessionId: resolved.sessionId },
      maxMessages: request.maxMessages ?? FOLLOW_SNAPSHOT_MAX_MESSAGES,
      ...(request.assistantStream === true ? { assistantStream: true as const } : {}),
    }, signal)
    const durable = stream[Symbol.asyncIterator]()
    this.incrementFollowers(resolved.sessionId)
    try {
      type DurableResult = Awaited<ReturnType<typeof durable.next>>
      type Ready = { readonly result: DurableResult } | { readonly error: unknown }
      let pending: Promise<void> | undefined
      let ready: Ready | undefined
      let expectedSeq: number | undefined
      // Durable position the generation has scanned; a pushed state frame
      // carries it so repair from any frame cut stays contiguous.
      let scanned = -1
      for (;;) {
        if (signal.aborted) return
        pending ??= durable.next().then((result) => { ready = { result }; notify() }, (error: unknown) => { ready = { error }; notify() })
        if (changed() && fold !== undefined) {
          change = false
          const state = this.snapshotState(resolved, fold, this.hostLatchOf(resolved.sessionId), projections)
          const nextKey = latchKey(state)
          if (nextKey === stateKey) continue
          stateKey = nextKey
          yield { type: 'state', state, cursor: brandNumber<SessionSeq>(scanned) }
          continue
        }
        const item = ready
        if (item === undefined) {
          await new Promise<void>((resolve) => { wake = resolve })
          continue
        }
        ready = undefined
        pending = undefined
        if ('error' in item) {
          if (item.error instanceof RemoteError && item.error.code === 'gateway/internal'
            && item.error.message.includes('session event stream skipped seq')) {
            yield { type: 'gap', fromSeq: brandNumber<SessionSeq>(scanned + 1), toSeq: null, reason: 'sequence-discontinuity', resync: 'refollow-and-page' }
            return
          }
          throw item.error
        }
        const frame = item.result
        if (frame.done === true) {
          // The controller also ends normally when its lower-level backlog overflows.
          yield { type: 'gap', fromSeq: brandNumber<SessionSeq>(scanned + 1), toSeq: null, reason: 'upstream-closed', resync: 'refollow-and-page' }
          return
        }
        const current = frame.value
        if (current.type === 'snapshot') {
          expectedSeq = current.cursor + 1
          scanned = current.cursor
          const opening = await this.followOpeningFold(resolved.sessionId, current.cursor, signal)
          if (opening === undefined) {
            yield { type: 'gap', fromSeq: null, toSeq: brandNumber<SessionSeq>(scanned), reason: 'sequence-discontinuity',
              resync: 'refollow-and-page' }
            return
          }
          fold = opening.fold
          projections = opening.projections
          const state = this.snapshotState(resolved, fold, this.hostLatchOf(resolved.sessionId), projections)
          stateKey = latchKey(state)
          yield {
            type: 'snapshot',
            target,
            header: {
              id: current.header.id,
              version: current.header.version,
              createdAt: current.header.createdAt,
              ...(current.header.cwd === undefined ? {} : { cwd: current.header.cwd }),
              ...(current.header.agentPreset === undefined ? {} : { agentPreset: current.header.agentPreset }),
            },
            cursor: brandNumber<SessionSeq>(current.cursor),
            state,
            records: current.records.flatMap(record =>
              toPeerRecords(record.event, transparencyExposure(resolved.exposure, resolved.debug))),
            hasMore: current.hasMore,
          }
          continue
        }
        if (current.type === 'assistant-stream') {
          yield { type: 'assistant-stream', frame: current.frame }
          continue
        }
        const entry: SessionHistoryRecord = current
        if (expectedSeq === undefined || fold === undefined) continue
        if (entry.event.seq !== expectedSeq) {
          yield { type: 'gap', reason: 'sequence-discontinuity', fromSeq: brandNumber<SessionSeq>(expectedSeq),
            toSeq: brandNumber<SessionSeq>(Math.max(expectedSeq, entry.event.seq)), resync: 'refollow-and-page' }
          return
        }
        expectedSeq += 1
        fold.apply(entry.event)
        scanned = entry.event.seq
        const cursor = brandNumber<SessionSeq>(entry.event.seq)
        for (const peerRecord of toPeerRecords(entry.event, transparencyExposure(resolved.exposure, resolved.debug))) {
          yield { type: 'event', record: peerRecord, cursor }
        }
        const state = this.snapshotState(resolved, fold, this.hostLatchOf(resolved.sessionId), projections)
        const nextKey = latchKey(state)
        if (nextKey !== stateKey) {
          stateKey = nextKey
          yield { type: 'state', state, cursor }
        }
      }
    } catch (error) {
      if (error instanceof RemoteError && error.code === 'peer/not-found') {
        yield { type: 'end', reason: 'target-detached' }
        return
      }
      throw error
    } finally {
      signal.removeEventListener('abort', notify)
      unsubscribe()
      this.decrementFollowers(resolved.sessionId)
      await durable.return?.()
    }
  }

  private async followOpeningFold(sessionId: SessionId, through: number, signal: AbortSignal): Promise<{
    readonly fold: PeerLatchFold
    readonly projections: ObservationView['projections']
  } | undefined> {
    const observation = await this.observe(sessionId, signal)
    if (observation.cursor < through) return undefined
    const fold = new PeerLatchFold()
    for (const event of observation.events) {
      if (event.seq > through) break
      fold.apply(event)
    }
    fold.recordPeerAction(this.peerActions.get(sessionId))
    return { fold, projections: observation.cursor === through ? observation.projections : undefined }
  }

  /**
   * Capabilities this host can serve right now. The ledger is build-wide, but
   * the routing trio needs a mounted `peerRouting` service and `token-ceiling`
   * needs the usage seam: advertising either without its seam would promise a
   * call the host refuses.
   */
  private advertisedCapabilities(): readonly PeerCapability[] {
    const routingServed = this.routingService() !== undefined
    const usageServed = this.hasTokenUsageSeam()
    const receiptsServed = this.inputReceipts.isAvailable()
    const jobBindingsServed = this.jobBindings.isAvailable() && receiptsServed
    const profileIdentityServed = this.ctx.get('peerProfileIdentity') !== undefined
    const exportRootServed = this.isExportRootAvailable() && this.jobBindings.isAvailable()
    const adminServed = (this.ctx as unknown as { get?: (key: string) => unknown }).get?.('peerAdminService') !== undefined
    return PEER_CAPABILITIES.filter(capability =>
      (routingServed || !ROUTING_CAPABILITIES.includes(capability))
      && (usageServed || !TOKEN_CEILING_CAPABILITIES.includes(capability))
      && (receiptsServed || !RECEIPT_CAPABILITIES.includes(capability))
      && (jobBindingsServed || !JOB_BINDING_CAPABILITIES.includes(capability))
      && (profileIdentityServed || !PROFILE_IDENTITY_CAPABILITIES.includes(capability))
      && (exportRootServed || !EXPORT_ROOT_CAPABILITIES.includes(capability))
      && (this.registry.isAvailable() || !['answer-routing', 'durable-asks', 'ask-idempotent-answer'].includes(capability))
      && (adminServed || capability !== 'device-admin')
      && (this.sideChatSeam() !== undefined || capability !== 'session-peek')
      && (capability !== 'shape-digest' || this.resolved.schemaDigest === PEER_SCHEMA_DIGEST))
  }

  private isExportRootAvailable(): boolean {
    return checkExportRootAvailable(this.resolved.exportRoot)
  }

  private jobValidationBounds() {
    return {
      jobIdMaxLength: this.resolved.jobIdMaxLength,
      jobMaxTtlMs: this.resolved.jobMaxTtlMs,
      jobIdentifierMaxLength: this.resolved.jobIdentifierMaxLength,
      jobCapabilitiesMax: this.resolved.jobCapabilitiesMax,
      jobToolsMax: this.resolved.jobToolsMax,
    }
  }

  private requireProfileIdentityService(): PeerProfileIdentityService {
    const service = this.ctx.get('peerProfileIdentity')
    if (service === undefined) {
      throw new RemoteError(
        'peer/unavailable',
        'profile identity service is unavailable for this worker pairing',
        { reason: 'profile-identity-unavailable' },
      )
    }
    return service
  }

  /**
   * Composition identity: the stable `{hash, presetId}` derived from the
   * profile composition (e.g. preset `orchestrator`) before any session, so a
   * hub can pin one hash across restarts and content changes. Returns undefined
   * for an identity service without the composition seam (older builds), where
   * readiness keeps the legacy live-session summary.
   */
  private compositionProfileSummary(): PeerProfileSummary | undefined {
    const service = this.ctx.get('peerProfileIdentity') as {
      describeComposition?: () => unknown
    } | undefined
    if (service === undefined || typeof service.describeComposition !== 'function') return undefined
    try {
      const value = service.describeComposition() as { readonly profile?: unknown } | undefined
      const profile = value?.profile
      if (profile === null || typeof profile !== 'object') return undefined
      const row = profile as Record<string, unknown>
      if (typeof row.hash !== 'string' || row.hash === ''
        || typeof row.presetId !== 'string' || row.presetId === '') return undefined
      return { hash: row.hash, presetId: row.presetId }
    } catch {
      return undefined
    }
  }

  private describeWorkerProfileOrThrow(sessionId: SessionId): PeerProfileSummary {
    const composition = this.compositionProfileSummary()
    if (composition !== undefined) return composition
    const service = this.requireProfileIdentityService()
    let described: ReturnType<PeerProfileIdentityService['describe']>
    try {
      described = service.describe(sessionId)
    } catch (error) {
      throw new RemoteError(
        'peer/unavailable',
        'profile identity service failed for this worker session',
        { reason: 'profile-identity-unavailable' },
        { cause: error },
      )
    }
    if (described === undefined) {
      throw new RemoteError(
        'peer/unavailable',
        'profile identity is unavailable for this worker session',
        { reason: 'profile-identity-unavailable' },
      )
    }
    return { hash: described.hash, presetId: described.presetId }
  }

  /** Map the producer's bounded detail view; never raw schemas/settings values. */
  private describeWorkerDiagnostics(sessionId?: SessionId): PeerReadyDiagnostics | undefined {
    const service = this.ctx.get('peerProfileIdentity') as {
      describeDetail?: (sessionId: SessionId) => unknown
      describeComposition?: () => unknown
    } | undefined
    if (service === undefined) return undefined
    if (sessionId === undefined) {
      if (typeof service.describeComposition !== 'function') return undefined
      const value = service.describeComposition() as { status?: unknown; composition?: unknown } | undefined
      const composition = this.boundComposition(value?.composition)
      return composition === undefined ? undefined : { status: 'composition-only', composition }
    }
    if (typeof service.describeDetail !== 'function') return undefined
    const detail = service.describeDetail(sessionId) as {
      status?: unknown
      reason?: unknown
      hash?: unknown
      presetId?: unknown
      configDigest?: unknown
      effectiveSurfaceDigest?: unknown
      composition?: unknown
      toolNames?: unknown
      mcp?: unknown
      settings?: unknown
    } | undefined
    if (detail?.status === 'unavailable') {
      // A persisted alias binding with no live session after a restart is the
      // cold-readiness case: report composition facts (and the composition
      // profile from `ready`) instead of a dead-session verdict.
      if (detail.reason === 'no-live-session' && typeof service.describeComposition === 'function') {
        const value = service.describeComposition() as { composition?: unknown } | undefined
        const composition = this.boundComposition(value?.composition)
        if (composition !== undefined) return { status: 'composition-only', composition }
      }
      return { status: 'unavailable', reason: typeof detail.reason === 'string' ? detail.reason : 'identity-unavailable' }
    }
    if (detail?.status !== 'verified' || typeof detail.hash !== 'string' || typeof detail.presetId !== 'string'
      || typeof detail.configDigest !== 'string' || typeof detail.effectiveSurfaceDigest !== 'string') return undefined
    const composition = this.boundComposition(detail.composition)
    if (composition === undefined) return undefined
    return {
      status: 'verified',
      hash: detail.hash,
      presetId: detail.presetId,
      configDigest: detail.configDigest,
      effectiveSurfaceDigest: detail.effectiveSurfaceDigest,
      composition,
      toolNames: boundStrings(detail.toolNames, 128, 128).values,
      toolNamesTruncated: boundStrings(detail.toolNames, 128, 128).truncated,
      mcp: this.boundMcp(detail.mcp),
      settings: this.boundSettings(detail.settings),
    }
  }

  private boundComposition(value: unknown): PeerReadyComposition | undefined {
    if (value === null || typeof value !== 'object') return undefined
    const row = value as Record<string, unknown>
    if (row.status !== 'available' && row.status !== 'unavailable') return undefined
    if (typeof row.release !== 'string') return undefined
    const bundles = boundStrings(row.bundles, 32, 128)
    const status = row.status
    const reason = typeof row.reason === 'string' ? row.reason : undefined
    if (status === 'available') {
      if (typeof row.id !== 'string') return undefined
      const id = truncateWire(row.id, 128)
      return {
        status,
        id: id.value,
        idTruncated: id.truncated,
        release: truncateWire(row.release, 64).value,
        bundles: bundles.values,
        bundlesTruncated: bundles.truncated,
      }
    }
    return {
      status, release: truncateWire(row.release, 64).value, bundles: bundles.values, bundlesTruncated: bundles.truncated,
      ...(reason === undefined ? {} : { reason }),
    }
  }

  private boundMcp(value: unknown): PeerReadyMcpSurface {
    const row = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
    const observed = boundStrings(row.observed, 64, 64)
    if (row.status !== 'available') {
      return {
        status: 'unavailable',
        ...(typeof row.reason === 'string' ? { reason: row.reason } : {}),
        observed: observed.values, observedTruncated: observed.truncated,
      }
    }
    const configured = Array.isArray(row.configured) ? row.configured : []
    const rows = configured.slice(0, 64).flatMap((item) => {
      if (item === null || typeof item !== 'object') return []
      const server = item as Record<string, unknown>
      if (typeof server.name !== 'string' || typeof server.configured !== 'boolean'
        || typeof server.usable !== 'boolean' || typeof server.state !== 'string') return []
      return [{ name: truncateWire(server.name, 64).value, configured: server.configured, usable: server.usable, state: server.state }]
    })
    return {
      status: 'available',
      observed: observed.values,
      observedTruncated: observed.truncated,
      configured: rows,
      configuredTruncated: configured.length > rows.length,
    }
  }

  private boundSettings(value: unknown): PeerReadySettings {
    const row = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
    if (row.status !== 'available') {
      return { status: 'unavailable', ...(typeof row.reason === 'string' ? { reason: row.reason } : {}) }
    }
    const namespaces = Array.isArray(row.namespaces) ? row.namespaces : []
    const rows = namespaces.slice(0, 64).flatMap((item) => {
      if (item === null || typeof item !== 'object') return []
      const ns = item as Record<string, unknown>
      return typeof ns.ns === 'string' && typeof ns.revision === 'number'
        ? [{ ns: truncateWire(ns.ns, 96).value, revision: ns.revision }] : []
    })
    const scope = row.scope !== null && typeof row.scope === 'object' ? row.scope as Record<string, unknown> : undefined
    return {
      status: 'available',
      ...(typeof row.revision === 'string' ? { revision: truncateWire(row.revision, 128).value } : {}),
      ...(typeof row.source === 'string' ? { source: row.source } : {}),
      namespaces: rows,
      namespacesTruncated: namespaces.length > rows.length,
      ...(scope === undefined ? {} : { scope: {
        kind: typeof scope.kind === 'string' ? scope.kind : 'unknown',
        ...(typeof scope.namespaceCount === 'number' ? { namespaceCount: scope.namespaceCount } : {}),
        ...(typeof scope.revisionScope === 'string' ? { revisionScope: scope.revisionScope } : {}),
        ...(scope.resetsOnRestart === true ? { resetsOnRestart: true } : {}),
      } }),
    }
  }

  private async persistJobBinding(
    alias: PeerAlias,
    sessionId: SessionId,
    validatedJob: ValidatedCreateJob,
    ceiling: number | undefined,
  ): Promise<void> {
    const binding: PeerJobBinding = {
      sessionId,
      jobId: validatedJob.jobId,
      fence: validatedJob.fence,
      expiresAt: validatedJob.expiresAt,
      capabilities: validatedJob.capabilities,
      limits: ceiling === undefined
        ? validatedJob.limits
        : { ...validatedJob.limits, maxTotalTokens: ceiling },
      ...(validatedJob.mcpEndpointId === undefined ? {} : { mcpEndpointId: validatedJob.mcpEndpointId }),
      ...(validatedJob.credentialRef === undefined ? {} : { credentialRef: validatedJob.credentialRef }),
      ...(validatedJob.allowedToolNames === undefined ? {} : { allowedToolNames: validatedJob.allowedToolNames }),
      alias,
      instanceId: this.instanceId,
      createdAt: Date.now(),
    }
    try {
      await this.jobBindings.put(binding)
    } catch (error) {
      if (error instanceof RemoteError) throw error
      throw receiptUnavailableError(
        'job-binding-write-failed',
        'unable to persist worker job binding',
        error,
      )
    }
  }

  private async disposeCreatedSession(sessionId: SessionId): Promise<void> {
    try {
      await this.ctx.sessionController.delete({ sessionId })
    } catch {
      const agent = this.ctx.agents.get(sessionId)
      if (agent !== undefined) agent.cancel({ kind: 'user' }, { keepInbox: false })
      this.ctx.sessions.dispose(sessionId)
    }
  }

  private authenticateWorkerExportAlias(
    rawRequest: unknown,
    method: string,
  ): { readonly resolved: ResolvedPeerPairing; readonly auth: AuthenticatedPeerContext } {
    const loaded = this.pairings.load()
    if (rawRequest === null || typeof rawRequest !== 'object' || Array.isArray(rawRequest)) {
      this.authenticateAll(loaded)
      throw new RemoteError('gateway/bad-request', `${method} requires a request object`, {})
    }
    const rawAlias = (rawRequest as { readonly alias?: unknown }).alias
    const alias = typeof rawAlias === 'string' && rawAlias.length > 0 ? rawAlias : undefined
    const pairing = alias === undefined
      ? undefined
      : loaded.pairings.find(candidate => candidate.alias === alias)
    const auth = this.authenticatePairing(pairing)
    if (pairing === undefined || auth.via !== 'bearer') throw unauthorizedError()
    if (pairing.worker === undefined) {
      throw new RemoteError(
        'peer/forbidden',
        `pairing has no worker policy for ${method}`,
        { reason: 'worker-policy-required' },
      )
    }
    if (!this.jobBindings.isAvailable()) {
      throw receiptUnavailableError('job-bindings-unavailable', 'job bindings are unavailable on this host')
    }
    const resolved = this.pairings.resolve({ kind: 'alias', alias: pairing.alias })
    if (resolved === undefined) {
      throw new RemoteError('peer/not-paired', `alias ${JSON.stringify(pairing.alias)} is not paired`, {
        alias: pairing.alias,
      })
    }
    this.requireLiveJob(resolved)
    return { resolved, auth }
  }

  private requireLiveJob(resolved: ResolvedPeerPairing): void {
    if (!this.jobBindings.isAvailable()) {
      throw receiptUnavailableError('job-bindings-unavailable', 'job bindings are unavailable on this host')
    }
    const binding = this.jobBindings.get(resolved.sessionId)
    if (binding === undefined || binding.alias !== resolved.pairing.alias) {
      throw new RemoteError('peer/forbidden', 'session has no active job binding', {
        reason: 'job-binding-missing',
      })
    }
    if (binding.revoked === true) {
      throw new RemoteError('peer/forbidden', 'job binding has been revoked', {
        reason: 'job-revoked',
      })
    }
    if (binding.expiresAt <= Date.now()) {
      throw new RemoteError('peer/forbidden', 'job binding has expired', {
        reason: 'job-expired',
      })
    }
  }

  /**
   * Whether this host can read the durable `tokenUsage` projection. The token
   * meter registers that projection in its constructor, so the mounted service
   * is the cheapest honest probe: the registry exposes no key lookup and the
   * handshake has no Session to read.
   */
  private hasTokenUsageSeam(): boolean {
    return this.ctx.get('tokenMeter') !== undefined
  }

  /** The mounted routing seam, if this deployment has one. */
  private routingService(): PeerRoutingService | undefined {
    return this.ctx.get('peerRouting')
  }

  private describePairing(pairing: PeerPairing): PeerPairingSummary {
    const resolved = this.pairings.resolve({ kind: 'alias', alias: pairing.alias })
    return {
      alias: pairing.alias,
      peer: pairing.peer,
      exposure: pairing.exposure,
      debug: pairing.debug === true,
      tokenRequired: pairing.tokenHash !== undefined,
      ...(resolved === undefined ? {} : { target: this.pairings.describe(resolved) }),
    }
  }

  private combinePairingSignal(alias: string, signal: AbortSignal): AbortSignal {
    const pairingSignal = this.pairings.ephemeralAccessSignal(alias)
    return pairingSignal === undefined ? signal : AbortSignal.any([signal, pairingSignal])
  }

  private authenticateAll(
    loaded: LoadedPeerPairings,
  ): { readonly pairings: readonly PeerPairing[]; readonly via: 'bearer' | 'insecure' } {
    // In-process local target: the marker can only be set by this process.
    if (isLocalPeerCall()) return { pairings: loaded.pairings.filter(pairing => pairing.stick !== true), via: 'insecure' }
    const sealedPairId = readSealedPairId()
    if (sealedPairId !== undefined) {
      const matches = loaded.pairings.filter(pairing => pairing.stick !== true && pairing.peer === sealedPairId)
      if (matches.length === 0) throw unauthorizedError()
      return { pairings: matches, via: 'bearer' }
    }
    const rawAuth = readAuthorizationHeader()
    if (rawAuth !== undefined) {
      const bearer = parseBearerAuthorization(rawAuth)
      if (bearer === undefined) throw unauthorizedError()
      const matches: PeerPairing[] = []
      let ranScrypt = false
      for (const pairing of loaded.pairings) {
        const proof = this.pairings.ephemeralProof(pairing.alias)
        if (proof !== undefined && !verifyRelayProof(proof, readRelayProofHeader())) continue
        const hashes = pairingTokenHashes(pairing)
        if (hashes.length === 0) continue
        for (const hash of hashes) {
          if (hash.startsWith('scrypt$')) ranScrypt = true
          if (verifyPairingToken(bearer, hash)) {
            matches.push(pairing)
            break
          }
        }
      }
      if (matches.length === 0) {
        if (!ranScrypt) dummyVerifyToken(bearer)
        throw unauthorizedError()
      }
      return { pairings: matches, via: 'bearer' }
    }
    const insecurePairings = loaded.pairings.filter(
      pairing => pairing.insecure === true && pairing.tokenHash === undefined,
    )
    if (insecurePairings.length === 0) throw unauthorizedError()
    return { pairings: insecurePairings, via: 'insecure' }
  }

  private authenticatePairing(pairing: PeerPairing | undefined): AuthenticatedPeerContext {
    // In-process local target: only the synthetic `self` pairing authorizes.
    if (isLocalPeerCall()) {
      if (pairing !== undefined && pairing.alias === LOCAL_PEER_ALIAS) {
        return { device: pairing.peer, via: 'insecure', alias: pairing.alias }
      }
      throw unauthorizedError()
    }
    const sealedPairId = readSealedPairId()
    if (sealedPairId !== undefined) {
      if (pairing === undefined || pairing.stick === true || pairing.peer !== sealedPairId) throw unauthorizedError()
      return { device: pairing.peer, via: 'bearer', alias: pairing.alias }
    }
    const proof = pairing === undefined ? undefined : this.pairings.ephemeralProof(pairing.alias)
    if (proof !== undefined && !verifyRelayProof(proof, readRelayProofHeader())) throw unauthorizedError()
    const rawAuth = readAuthorizationHeader()
    if (rawAuth !== undefined) {
      const bearer = parseBearerAuthorization(rawAuth)
      if (bearer === undefined) throw unauthorizedError()
      const hashes = pairing === undefined ? [] : pairingTokenHashes(pairing)
      if (pairing === undefined || hashes.length === 0) {
        dummyVerifyToken(bearer)
        throw unauthorizedError()
      }
      if (!hashes.some(hash => verifyPairingToken(bearer, hash))) throw unauthorizedError()
      return { device: pairing.peer, via: 'bearer', alias: pairing.alias }
    }
    if (pairing !== undefined && pairing.insecure === true && pairing.tokenHash === undefined) {
      return { device: pairing.peer, via: 'insecure', alias: pairing.alias }
    }
    throw unauthorizedError()
  }

  /**
   * Authenticate a target for device-wide operations (deployment settings). An
   * alias needs no bound Session; every other target follows {@link authenticateTarget}.
   */
  private authenticateDeviceTarget(target: unknown): {
    readonly resolved: Pick<ResolvedPeerPairing, 'pairing' | 'exposure'> & { readonly sessionId?: SessionId }
    readonly auth: AuthenticatedPeerContext
  } {
    const record = target as { readonly kind?: unknown; readonly alias?: unknown } | null | undefined
    if (record?.kind === 'alias' && typeof record.alias === 'string') {
      const pairing = this.pairings.load().pairings.find(candidate => candidate.alias === record.alias)
      const auth = this.authenticatePairing(pairing)
      if (pairing !== undefined) {
        const sessionId = this.pairings.resolve({ kind: 'alias', alias: pairing.alias })?.sessionId
        return { resolved: { pairing, exposure: pairing.exposure, ...(sessionId === undefined ? {} : { sessionId }) }, auth }
      }
    }
    return this.authenticateTarget(target)
  }

  private authenticateTarget(
    target: unknown,
  ): { readonly resolved: ResolvedPeerPairing; readonly auth: AuthenticatedPeerContext } {
    const loaded = this.pairings.load()
    if (typeof target !== 'object' || target === null || Array.isArray(target)) {
      this.authenticateAll(loaded)
      throw new RemoteError('gateway/bad-request', 'target must be {kind: "alias", alias} or {kind: "session", sessionId}', {})
    }
    const record = target as { readonly kind?: unknown; readonly alias?: unknown; readonly sessionId?: unknown }
    if (record.kind === 'alias') {
      if (typeof record.alias !== 'string' || record.alias.length === 0) {
        this.authenticateAll(loaded)
        throw new RemoteError('gateway/bad-request', 'target.alias must be a non-empty string', {})
      }
      const pairing = loaded.pairings.find(candidate => candidate.alias === record.alias)
      const auth = this.authenticatePairing(pairing)
      const alias = brandString<PeerAlias>(record.alias)
      const resolved = this.pairings.resolve({ kind: 'alias', alias })
      if (resolved === undefined) {
        throw new RemoteError('peer/not-paired', `alias ${JSON.stringify(alias)} is not paired`, { alias })
      }
      return { resolved, auth }
    }
    if (record.kind === 'session') {
      if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) {
        this.authenticateAll(loaded)
        throw new RemoteError('gateway/bad-request', 'target.sessionId must be a non-empty string', {})
      }
      const sessionId = brandString<SessionId>(record.sessionId)
      const bound = this.pairings.resolve({ kind: 'session', sessionId })
      // A local call may address a Session that is bound to a paired device; the
      // discovery loop below authorizes it through the `self` pairing instead.
      if (bound !== undefined && (!isLocalPeerCall() || bound.pairing.alias === LOCAL_PEER_ALIAS)) {
        return { resolved: bound, auth: this.authenticatePairing(bound.pairing) }
      }
      // A read-only viewer may address any Session the pairing is allowed to
      // discover (`peer.sessions`), not only the alias's currently bound one.
      // Without this, Connections → device → Sessions lists Sessions that
      // `peer.follow` then refuses as unpaired. `all` exposes every ordinary
      // Session; `shared` exposes only the explicitly shared set; `none`
      // refuses discovery entirely.
      for (const pairing of loaded.pairings) {
        let auth: AuthenticatedPeerContext
        try {
          auth = this.authenticatePairing(pairing)
        } catch {
          continue
        }
        const access: PeerSessionAccess = pairing.sessionAccess ?? 'all'
        if (access === 'none') throw routingForbidden('session-access', 'this pairing does not allow session discovery or attach', sessionId)
        if (access === 'shared' && !this.shareStore.has(sessionId)) {
          throw routingForbidden('session-access', 'the Session is not shared with this pairing', sessionId)
        }
        return {
          resolved: { pairing, sessionId, exposure: pairing.exposure, debug: pairing.debug === true, device: pairing.peer },
          auth,
        }
      }
      this.authenticateAll(loaded)
      throw unauthorizedError()
    }
    this.authenticateAll(loaded)
    throw new RemoteError('gateway/bad-request', 'target.kind must be alias or session', {})
  }

  /** Canonical real path of a pairing-scoped workspace candidate on this host. */
  private canonicalWorkspacePath(value: string): string {
    const home = homedir()
    const expanded = expandPeerWorkspaceRoot(value.trim(), home)
    return resolveCanonicalPath(expanded)
  }

  /** Whether one pairing's allowed workspace roots contain `cwd` (real path, OS case rules). */
  private workspaceAllowedFor(pairing: PeerPairing, cwd: string): boolean {
    const roots = resolvePairingAllowedWorkspaces(pairing, homedir())
    if (roots.includes('*')) return true
    let candidate: string
    try {
      candidate = this.canonicalWorkspacePath(cwd)
    } catch {
      return false
    }
    return roots.some((root) => {
      let canonicalRoot: string
      try {
        canonicalRoot = this.canonicalWorkspacePath(root)
      } catch {
        return false
      }
      return workspacePathWithin(canonicalRoot, candidate)
    })
  }

  /**
   * Receiver-side scope check for an existing Session: read the Session's own
   * header cwd from durable observation and require it inside the caller
   * pairing's allowed workspaces. Missing scope is refused, never inferred
   * from a caller argument.
   */
  private async assertSessionWorkspaceAllowedFor(pairing: PeerPairing, sessionId: SessionId): Promise<void> {
    const live = this.liveSessionHeaderOf(sessionId)
    let cwd: string | undefined = live?.cwd
    if (typeof cwd !== 'string' || cwd.trim() === '') {
      try {
        const observation = await this.ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'none' })
        try {
          cwd = observation.header.cwd
        } finally {
          observation[Symbol.dispose]()
        }
      } catch (error) {
        if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
          throw new RemoteError('peer/not-found', `session ${JSON.stringify(sessionId)} was not found`, { sessionId })
        }
        throw error
      }
    }
    if (typeof cwd !== 'string' || cwd.trim() === '') {
      throw new RemoteError('peer/forbidden', `session ${JSON.stringify(sessionId)} has no resolvable workspace`, {
        reason: 'workspace',
        denied: sessionId,
      })
    }
    if (!this.workspaceAllowedFor(pairing, cwd)) {
      throw new RemoteError('peer/forbidden', `session ${JSON.stringify(sessionId)} workspace is outside this pairing's allowed workspaces; extend allowedWorkspaces on the receiver pairing`, {
        reason: 'workspace',
        denied: sessionId,
      })
    }
  }

  /** Live Session header from the agent/session registries when mounted. */
  private liveSessionHeaderOf(sessionId: SessionId): { readonly cwd?: string } | undefined {
    try {
      type HeaderLike = { readonly cwd?: string }
      const host = this.ctx as unknown as {
        readonly agents?: {
          readonly get?: (id: SessionId) => { readonly session?: { readonly header?: HeaderLike } } | undefined
        }
        readonly sessions?: {
          readonly get?: (id: SessionId) => { readonly header?: HeaderLike } | undefined
        }
      }
      const agent = host.agents?.get?.(sessionId)
      if (agent?.session?.header !== undefined) return agent.session.header
      return host.sessions?.get?.(sessionId)?.header
    } catch {
      return undefined
    }
  }

  /** Synchronous receiver-side scope check using the live Session header. */
  private assertSessionWorkspaceAllowedSyncFor(pairing: PeerPairing, sessionId: SessionId): void {
    const header = this.liveSessionHeaderOf(sessionId)
    const cwd = header?.cwd
    if (typeof cwd !== 'string' || cwd.trim() === '') {
      throw new RemoteError('peer/forbidden', `session ${JSON.stringify(sessionId)} has no resolvable workspace`, {
        reason: 'workspace',
        denied: sessionId,
      })
    }
    if (!this.workspaceAllowedFor(pairing, cwd)) {
      throw new RemoteError('peer/forbidden', `session ${JSON.stringify(sessionId)} workspace is outside this pairing's allowed workspaces; extend allowedWorkspaces on the receiver pairing`, {
        reason: 'workspace',
        denied: sessionId,
      })
    }
  }

  private assertSessionWorkspaceAllowedSync(resolved: ResolvedPeerPairing): void {
    this.assertSessionWorkspaceAllowedSyncFor(resolved.pairing, resolved.sessionId)
  }

  private resolveTarget(target: PeerTarget): ResolvedPeerPairing {
    const resolved = this.pairings.resolve(target)
    if (resolved === undefined) {
      throw new RemoteError(
        'peer/not-paired',
        target.kind === 'alias'
          ? `alias ${JSON.stringify(target.alias)} is not paired`
          : `session ${JSON.stringify(target.sessionId)} is not paired`,
        target.kind === 'alias' ? { alias: target.alias } : { sessionId: target.sessionId },
      )
    }
    return resolved
  }

  private snapshotState(
    resolved: ResolvedPeerPairing,
    fold: PeerLatchFold,
    hostLatch: HostLatchFacts | undefined,
    projections: Readonly<Record<string, unknown>> | undefined,
  ): PeerExecutionState {
    const { sessionId } = resolved
    const usage = readTokenUsageProjection(projections)
    const budget = tokenBudgetOf(usage, this.ceilingOf(sessionId))
    const state = fold.snapshot(this.registry.pendingFor(sessionId, resolved), hostLatch)
    const tools = fold.inFlightTools()
    const requestedAt = this.stopRequested.get(sessionId)
    const stopIntent: PeerStopIntent = {
      ...(requestedAt === undefined ? {} : { requestedAt }),
      keepInbox: true, turnState: state.latch, activeDescendants: state.activeDescendants,
      descendantsExact: hostLatch?.descendantsExact ?? false,
      ...(tools === undefined ? {} : { inFlightTools: tools }),
      quiescence: hostLatch?.latch === 'idle' && hostLatch.descendantsExact && state.latch === 'idle'
        && state.pendingAsks.length === 0 && state.activeDescendants === 0 && tools === 0 ? 'observed' : 'unknown',
    }
    // Durable selection, else the target's own default; peers never invent one.
    // `state.lastTurnEnd.ran` says which route actually answered the turn.
    const model = state.model
      ?? readModelSelectionProjection(projections)
      ?? this.ctx.agentDefaultModel.currentSelection()
    return {
      ...state,
      stopIntent,
      model,
      ...(usage === undefined ? {} : { usage }),
      ...(budget === undefined ? {} : { budget }),
    }
  }

  /**
   * Read the host's authoritative execution latch for one Session (doc 70 §4,
   * doc 69 §8 correction 3). A missing or failing `session.executionState`
   * keeps the derived fold in charge; the host value is consumed structurally.
   */
  private hostLatchOf(sessionId: SessionId): HostLatchFacts | undefined {
    try {
      const value: unknown = this.ctx.sessionController.executionState({ sessionId })
      return readExecutionStateValue(value)
    } catch {
      // The host latch is authoritative when present and an accelerator only:
      // a cold Session or a host without the RPC falls back to the derived fold.
      return undefined
    }
  }

  private foldOf(sessionId: SessionId, observation: ObservationView): PeerLatchFold {
    const fold = new PeerLatchFold()
    for (const event of observation.events) fold.apply(event)
    fold.recordPeerAction(this.peerActions.get(sessionId))
    return fold
  }

  private async observe(sessionId: SessionId, signal?: AbortSignal): Promise<ObservationView> {
    await Promise.resolve()
    let observation: SessionObservation
    try {
      observation = await this.ctx.sessionQuery.observeSession(sessionId, {
        projectionMode: 'all',
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error) {
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('peer/not-found', `session ${JSON.stringify(sessionId)} was not found`, { sessionId })
      }
      throw error
    }
    try {
      return {
        header: observation.header,
        cursor: observation.cursor,
        events: [...observation.events],
        projections: observation.projections?.values as unknown as Readonly<Record<string, unknown>> | undefined,
      }
    } finally {
      observation[Symbol.dispose]()
    }
  }

  private async sessionExistsSafe(sessionId: SessionId): Promise<boolean> {
    try {
      return await this.sessionExists(sessionId)
    } catch {
      return false
    }
  }

  private async promptDispositionOf(
    sessionId: SessionId,
    alias: PeerAlias,
    requestId: string,
  ): Promise<PeerPromptDispositionResult> {
    await Promise.resolve()
    let observation: SessionObservation
    try {
      observation = await this.ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'none' })
    } catch {
      return { disposition: 'unknown' }
    }
    try {
      const events = [...observation.events]
      const scoped = derivePromptDisposition(events, peerPromptRpcId(alias, requestId))
      return scoped.disposition === 'unknown' ? derivePromptDisposition(events, requestId) : scoped
    } finally {
      observation[Symbol.dispose]()
    }
  }

  private formatReceiptResult(
    entry: PeerInputReceipt,
    replayedAcrossRestart: boolean,
    derived: {
      readonly disposition: PeerReceiptValue['disposition']
      readonly terminalState?: PeerReceiptValue['terminalState']
      readonly terminal?: PeerReceiptValue['terminal']
    },
  ): PeerReceiptValue {
    const base: PeerReceiptValue = {
      found: true,
      kind: entry.kind,
      sessionId: entry.sessionId,
      payloadHash: entry.payloadHash,
      instanceId: entry.instanceId,
      phase: entry.phase,
      replayedAcrossRestart,
      disposition: derived.disposition,
      acceptedAt: entry.acceptedAt,
      ...(entry.finalizedAt === undefined ? {} : { finalizedAt: entry.finalizedAt }),
    }
    if (derived.terminalState !== undefined) {
      return {
        ...base,
        terminalState: derived.terminalState,
        ...(derived.terminal === undefined ? {} : { terminal: derived.terminal }),
      }
    }
    return base
  }

  private async finalizeInputReceipt(input: {
    readonly kind: 'create' | 'prompt'
    readonly alias: PeerAlias
    readonly requestId: PeerRequestId
    readonly payloadHash: string
    readonly instanceId: string
    readonly sessionId: SessionId
    readonly created?: boolean
    readonly profile?: PeerProfileSummary
    readonly queued?: boolean
    readonly mode?: 'queue' | 'steer'
    readonly hopCount?: number
    readonly job?: { readonly jobId: string; readonly fence: number; readonly expiresAt: number }
    readonly jobObserved?: boolean
  }): Promise<void> {
    try {
      await this.inputReceipts.finalize({
        ...input,
        finalizedAt: Date.now(),
      })
    } catch (error) {
      throw receiptUnavailableError(
        'receipt-finalize-failed',
        `unable to finalize peer.${input.kind} receipt: ${error instanceof Error ? error.message : String(error)}`,
        error,
      )
    }
  }

  private async serializeInputOperation<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.inputInFlight.get(key)
    const run = previous === undefined ? fn() : previous.then(fn, fn)
    const settled = run.then(() => undefined, () => undefined)
    this.inputInFlight.set(key, settled)
    try {
      return await run
    } finally {
      if (this.inputInFlight.get(key) === settled) {
        this.inputInFlight.delete(key)
      }
    }
  }

  private async sessionExists(sessionId: SessionId): Promise<boolean> {
    await Promise.resolve()
    try {
      const observation = await this.ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'none' })
      observation[Symbol.dispose]()
      return true
    } catch (error) {
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return false
      throw error
    }
  }

  /**
   * Install routing on one Session without touching the deployment default. A
   * peer's create-time routing must affect this Session and nothing else, so
   * the selection is threaded through `session.selectModel` with
   * `persistDefault: false` (doc 70 §6, doc 72 G6); the controller's own
   * validation/normalization (resolve, append, pending-for-next-request) is
   * otherwise unchanged.
   * @param sessionId - Session the routing applies to.
   * @param request - create request carrying the routing fields.
   * @throws {@link RemoteError} `gateway/bad-request` when provider/model are incomplete.
   */
  private async applySessionRouting(sessionId: SessionId, request: PeerCreateRequest): Promise<void> {
    const provider = request.provider
    const model = request.model
    if (provider === undefined || model === undefined) {
      throw new RemoteError('gateway/bad-request', 'provider and model must be provided together', {})
    }
    await this.ctx.sessionController.selectModel({
      sessionId,
      provider,
      model,
      ...(request.chain === undefined ? {} : { chain: request.chain }),
      ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      persistDefault: false,
    })
  }

  private recordPeerAction(sessionId: SessionId, action: PeerParticipantAction): void {
    this.peerActions.set(sessionId, action)
  }

  private incrementFollowers(sessionId: SessionId): void {
    this.followers.set(sessionId, (this.followers.get(sessionId) ?? 0) + 1)
    this.clearWatchdog(sessionId)
  }

  private decrementFollowers(sessionId: SessionId): void {
    const next = (this.followers.get(sessionId) ?? 1) - 1
    if (next > 0) {
      this.followers.set(sessionId, next)
      return
    }
    this.followers.delete(sessionId)
    // The last follower left: an open turn with no observer is exactly what the
    // orphan watchdog exists for, so a peer that prompts and drops still gets
    // its turn bounded. Nothing to arm for an unpaired or idle session.
    let resolved: ResolvedPeerPairing | undefined
    try {
      resolved = this.resolveTarget({ kind: 'session', sessionId })
    } catch {
      // An unpaired session has no watchdog to arm; the resolve failure is the
      // signal here, not a condition to surface.
      resolved = undefined
    }
    if (resolved !== undefined && this.ctx.agents.get(sessionId)?.status === 'running') {
      this.scheduleWatchdog(resolved)
    }
  }

  private scheduleWatchdog(resolved: ResolvedPeerPairing): void {
    // A follower can leave after disposal; a timer armed then would outlive the
    // plugin and read services that are gone.
    if (this.lifetime.signal.aborted) return
    this.clearWatchdog(resolved.sessionId)
    const ms = this.resolved.watchdogMs
    const timer = setTimeout(() => {
      this.orphans.delete(resolved.sessionId)
      if ((this.followers.get(resolved.sessionId) ?? 0) > 0) return
      if (this.ctx.agents.get(resolved.sessionId)?.status !== 'running') return
      this.ctx.logger.warn(
        `peer-api: aborting orphaned peer turn in session ${resolved.sessionId} after ${String(ms)}ms without a follower`,
      )
      this.ctx.sessionController.cancel({ sessionId: resolved.sessionId })
    }, ms)
    timer.unref()
    this.orphans.set(resolved.sessionId, timer)
  }

  private clearWatchdog(sessionId: SessionId): void {
    const timer = this.orphans.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.orphans.delete(sessionId)
  }
}

function latchKey(state: PeerExecutionState): string {
  return JSON.stringify([
    state.latch,
    state.activeDescendants,
    state.descendantsExact,
    state.stopIntent,
    // Compact ask fingerprint (id, kind, since); question payloads stay out of
    // the key, and a mint or settle is a change even with no durable event.
    state.pendingAsks.map(ask => [ask.askId, ask.kind, ask.since]),
    state.lastTurnEnd?.turn ?? null,
    state.lastTurnEnd?.reason ?? null,
    state.lastParticipantAction?.at ?? null,
  ])
}

/** One compact latch line for `peer.list` rows. */
function latchSummary(latch: HostLatchFacts, pendingAskCount: number): string {
  const asks = pendingAskCount === 0 ? 'no asks' : `${String(pendingAskCount)} ask${pendingAskCount === 1 ? '' : 's'}`
  const descendants = latch.activeDescendants === 0
    ? ''
    : ` · ${String(latch.activeDescendants)} descendant${latch.activeDescendants === 1 ? '' : 's'}`
  const turn = latch.lastTurnEnd === undefined
    ? ''
    : ` · last turn ${String(latch.lastTurnEnd.turn)} ${latch.lastTurnEnd.reason}`
  return `${latch.latch} · ${asks}${descendants}${turn}`
}

/**
 * Map a failure from the create/adopt/routing stack into the peer vocabulary.
 * Peer-domain and transport-shape errors pass through unchanged; any deeper
 * code (`agent-preset/not-found`, `session/not-found`, …) becomes
 * `peer/not-found` with the original code preserved in `reason` and as cause.
 */
function createFailure(error: unknown, alias: PeerAlias): unknown {
  const code = errorCodeOf(error)
  if (error instanceof RemoteError && (code === 'gateway/bad-request' || code?.startsWith('peer/') === true)) {
    return error
  }
  const message = error instanceof Error ? error.message : String(error)
  return new RemoteError(
    'peer/not-found',
    `create for alias ${JSON.stringify(alias)} failed: ${code === undefined ? message : `${code} (${message})`}`,
    {
      alias,
      ...(code === undefined ? {} : { reason: code }),
    },
    { cause: error },
  )
}

/**
 * One routing refusal in the peer vocabulary. `denied` is only the offending
 * identifier, never an allow list; the message stays route-agnostic.
 */
/** OS-aware real-path containment check for workspace roots. */
function workspacePathWithin(root: string, candidate: string): boolean {
  const caseFold = process.platform === 'win32' || process.platform === 'darwin'
  const left = caseFold ? root.toLowerCase() : root
  const right = caseFold ? candidate.toLowerCase() : candidate
  if (left === right) return true
  const rel = relative(left, right)
  return rel !== '' && rel !== '..'
    && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !rel.startsWith('..\\')
    && !isAbsolute(rel)
}

function routingForbidden(reason: string, message: string, denied?: string): RemoteError {
  return new RemoteError('peer/forbidden', message, {
    reason,
    ...(denied === undefined ? {} : { denied }),
  })
}

/**
 * Translate a throw from the routing service into the peer vocabulary. The
 * only error with caller meaning is the service's plain `Error('invalid
 * cursor')`; everything else is a service fault that fails closed. The raw
 * message and stack never cross the wire because they can carry catalogue or
 * provider internals.
 */
function routingFailure(error: unknown): RemoteError {
  if (error instanceof Error && error.message === 'invalid cursor') {
    return new RemoteError('gateway/bad-request', 'invalid cursor', {})
  }
  return routingForbidden('routing-unavailable', 'the model routing service failed on this host')
}

/** Session request IDs are deduplicated per Session, not per alias. */
function peerPromptRpcPrefix(alias: PeerAlias): string {
  return `peer.prompt:${JSON.stringify(alias)}:`
}

function peerPromptRpcId(alias: PeerAlias, requestId: string): SessionRequestId {
  return brandString<SessionRequestId>(`${peerPromptRpcPrefix(alias)}${requestId}`)
}

/** Require a non-empty, length-bounded caller-minted request identity. */
function requireRequestId(value: unknown, method: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new RemoteError('gateway/bad-request', `${method} requires a non-empty requestId`, {})
  }
  if (value.length > maxLength) {
    throw new RemoteError(
      'gateway/bad-request',
      `${method} requestId exceeds maximum length of ${String(maxLength)}`,
      {},
    )
  }
  return value
}

function receiptUnavailableError(reason: string, message: string, cause?: unknown): RemoteError<'peer/unavailable'> {
  return new RemoteError(
    'peer/unavailable',
    message,
    { reason },
    ...(cause === undefined ? [] : [{ cause }]),
  )
}

/** Canonical SHA-256 of the four payload fields a switch hash covers. */
function selectionHash(request: PeerSelectModelRequest): string {
  return createHash('sha256')
    .update(JSON.stringify([
      request.provider,
      request.model,
      request.chain ?? null,
      request.reasoningEffort ?? null,
    ]))
    .digest('hex')
}

/** Read one thrown value's stable error code structurally; no class is assumed. */
function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code: unknown = (error as { readonly code?: unknown }).code
  return typeof code === 'string' && code.length > 0 ? code : undefined
}

const JOB_UPDATE_KEYS: ReadonlySet<string> = new Set([
  'alias',
  'requestId',
  'jobId',
  'fence',
  'expiresAt',
  'revoked',
  'stopped',
])

/**
 * Reverse the binding document into one ceiling per Session, including a
 * Session a later create retired. The first recorded ceiling wins, matching
 * the pairing store's own lookup order.
 * @param bindings - the loaded created-session bindings.
 * @returns Session id to recorded ceiling; Sessions without one are absent.
 */
function ceilingsOf(bindings: LoadedPeerPairings['bindings']): Map<SessionId, number> {
  const ceilings = new Map<SessionId, number>()
  const record = (sessionId: SessionId, ceiling: number | undefined): void => {
    if (ceiling !== undefined && !ceilings.has(sessionId)) ceilings.set(sessionId, ceiling)
  }
  for (const binding of Object.values(bindings)) {
    record(binding.sessionId, binding.maxTotalTokens)
    for (const retired of binding.retired ?? []) record(retired.sessionId, retired.maxTotalTokens)
  }
  return ceilings
}

function isPeerHttpUrl(url: string | undefined): boolean {
  if (typeof url !== 'string') return false
  try {
    const pathname = new URL(url, 'http://dsh.invalid').pathname
    return pathname.startsWith('/api/peer/') || pathname.startsWith('/api/peer.')
  } catch {
    return false
  }
}

function unauthorizedError(): RemoteError<'peer/forbidden'> {
  return new RemoteError('peer/forbidden', 'peer authentication failed', { reason: 'unauthorized' })
}

function sameModelSelection(left: PeerModelSelection | undefined, right: PeerModelSelection): boolean {
  if (left === undefined) return false
  return left.provider === right.provider
    && left.model === right.model
    && (left.chain ?? undefined) === (right.chain ?? undefined)
    && (left.reasoningEffort ?? undefined) === (right.reasoningEffort ?? undefined)
}

function resolveCanonicalPath(targetPath: string): string {
  const absolute = resolve(targetPath)
  const suffix: string[] = []
  let probe = absolute
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    suffix.unshift(probe.slice(parent.length).replace(/^[/\\]+/u, ''))
    probe = parent
  }
  const base = existsSync(probe) ? realpathSync(probe) : probe
  return suffix.length === 0 ? base : resolve(base, ...suffix)
}

function validateSessionOptions(request: PeerCreateRequest): void {
  const groups = request.toolGroups
  if (groups !== undefined) {
    if (typeof groups !== 'object' || groups === null || Array.isArray(groups)) {
      throw new RemoteError('gateway/bad-request', 'toolGroups must be an object', {})
    }
    for (const key of Object.keys(groups)) {
      if (key !== 'attach' && key !== 'detach') {
        throw new RemoteError('gateway/bad-request', `toolGroups.${key} is not a recognized field`, {})
      }
    }
    for (const field of ['attach', 'detach'] as const) {
      const values = groups[field]
      if (values === undefined) continue
      if (!Array.isArray(values) || values.length > 64) {
        throw new RemoteError('gateway/bad-request', `toolGroups.${field} must be an array of at most 64 group ids`, {})
      }
      const seen = new Set<string>()
      for (const value of values) {
        if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(value)) {
          throw new RemoteError('gateway/bad-request', `toolGroups.${field} contains an invalid group id`, {})
        }
        if (seen.has(value)) throw new RemoteError('gateway/bad-request', `toolGroups.${field} contains a duplicate group id`, {})
        seen.add(value)
      }
    }
  }
  if (request.systemAppend !== undefined) {
    if (typeof request.systemAppend !== 'string' || request.systemAppend.trim() === ''
      || request.systemAppend.length > 8192 || request.systemAppend.includes('\u0000')) {
      throw new RemoteError('gateway/bad-request', 'systemAppend must be a non-empty string of at most 8192 characters', {})
    }
  }
  if (request.persona !== undefined) {
    if (typeof request.persona !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/u.test(request.persona)) {
      throw new RemoteError('gateway/bad-request', 'persona must be a lower-case role id of at most 32 characters', {})
    }
  }
  if (request.planMode !== undefined && typeof request.planMode !== 'boolean') {
    throw new RemoteError('gateway/bad-request', 'planMode must be a boolean', {})
  }
}

function resolveCreateScope(
  limits: PeerCreateDefaults,
  request: PeerCreateRequest,
): { readonly workspaceId?: string; readonly cwd?: string; readonly agentPreset?: string } {
  for (const field of ['workspaceId', 'cwd', 'agentPreset'] as const) {
    const value = request[field]
    if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
      throw new RemoteError('gateway/bad-request', `${field} must be a non-empty string when present`, {})
    }
  }
  if (limits.workspaceId !== undefined && request.workspaceId !== undefined && request.workspaceId !== limits.workspaceId) {
    throw routingForbidden(
      'workspace-not-allowed',
      'requested workspaceId is outside the pairing create limit',
      request.workspaceId,
    )
  }
  let resolvedCwd = request.cwd
  if (limits.cwd !== undefined && request.cwd !== undefined) {
    const pinnedBase = resolveCanonicalPath(limits.cwd)
    const targetAbsolute = isAbsolute(request.cwd) ? resolve(request.cwd) : resolve(limits.cwd, request.cwd)
    const candidateBase = resolveCanonicalPath(targetAbsolute)
    const rel = relative(pinnedBase, candidateBase)
    if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
      throw routingForbidden(
        'cwd-not-allowed',
        'requested cwd is outside the pairing create limit',
        request.cwd,
      )
    }
    resolvedCwd = targetAbsolute
  }
  if (request.agentPreset !== undefined) {
    if (limits.allowAgentPresets !== undefined) {
      if (!limits.allowAgentPresets.includes(request.agentPreset)) {
        throw routingForbidden(
          'preset-not-allowed',
          'requested agentPreset is not allowed by the pairing create limit',
          request.agentPreset,
        )
      }
    } else if (limits.agentPreset !== undefined && request.agentPreset !== limits.agentPreset) {
      throw routingForbidden(
        'preset-not-allowed',
        'requested agentPreset does not match the pairing create limit',
        request.agentPreset,
      )
    }
  }
  const workspaceId = request.workspaceId ?? limits.workspaceId
  const cwd = resolvedCwd ?? limits.cwd
  const agentPreset = request.agentPreset ?? limits.agentPreset
  return {
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(agentPreset === undefined ? {} : { agentPreset }),
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function requireParticipant(value: unknown, authenticatedDevice: PeerDeviceName): PeerParticipant {
  if (typeof value !== 'object' || value === null) {
    throw new RemoteError('gateway/bad-request', 'participant must be an object', {})
  }
  const record = value as Record<string, unknown>
  if (record.kind !== 'peer' || typeof record.name !== 'string' || record.name.length === 0) {
    throw new RemoteError('gateway/bad-request', 'participant must be {kind: "peer", name}', {})
  }
  if (record.device !== undefined && (typeof record.device !== 'string' || record.device.length === 0)) {
    throw new RemoteError('gateway/bad-request', 'participant.device must be a non-empty string when present', {})
  }
  if (record.device !== undefined && record.device !== authenticatedDevice) {
    throw unauthorizedError()
  }
  return {
    kind: 'peer',
    name: record.name,
    device: authenticatedDevice,
  }
}

function requirePromptContent(value: unknown): readonly { readonly type: 'text'; readonly text: string }[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new RemoteError('gateway/bad-request', 'prompt content must be a non-empty list', {})
  }
  return value.map((part) => {
    if (typeof part !== 'object' || part === null
      || (part as Record<string, unknown>).type !== 'text'
      || typeof (part as Record<string, unknown>).text !== 'string') {
      throw new RemoteError('gateway/bad-request', 'P2 peer prompts admit text parts only', {})
    }
    const text = (part as Record<string, unknown>).text as string
    if (text.trim().length === 0) {
      throw new RemoteError('gateway/bad-request', 'prompt text must contain non-whitespace content', {})
    }
    return { type: 'text' as const, text }
  })
}

function requireAnswer(value: unknown): PeerAnswer {
  if (typeof value !== 'object' || value === null) {
    throw new RemoteError('gateway/bad-request', 'answer must be an object', {})
  }
  const record = value as Record<string, unknown>
  if (record.kind === 'approval') {
    if (record.outcome !== 'allowed-once' && record.outcome !== 'allowed-always-job' && record.outcome !== 'rejected') {
      throw new RemoteError('gateway/bad-request', 'approval outcome must be allowed-once, allowed-always-job, or rejected', {})
    }
    return { kind: 'approval', outcome: record.outcome }
  }
  if (record.kind === 'question') {
    return { kind: 'question', answer: record.answer as never }
  }
  throw new RemoteError('gateway/bad-request', 'answer kind must be approval or question', {})
}

/** Stable not-found error for an absent/unretained accepted prompt. */
function resultNotFound(requestId: string): RemoteError {
  return new RemoteError('peer/not-found', `no accepted prompt result exists for requestId ${JSON.stringify(requestId)}`, {
    reason: 'result-not-found',
  })
}

/** Stable per-result bundle id from receipt identity, never a user path. */
function resultIdFor(alias: string, sessionId: string, requestId: string, payloadHash: string): string {
  return createHash('sha256').update(['w7-result', alias, sessionId, requestId, payloadHash].join('\u0000')).digest('hex')
}

/** Bound string names with explicit truncation rather than clipping silently. */
function boundStrings(value: unknown, max: number, maxLength: number): { values: string[]; truncated: boolean } {
  if (!Array.isArray(value)) return { values: [], truncated: false }
  const names = value.filter((item): item is string => typeof item === 'string')
  const values = names.slice(0, max).map(name => truncateWire(name, maxLength).value)
  return { values, truncated: names.length > max || names.slice(0, max).some(name => name.length > maxLength) }
}

/** Truncate one bounded wire name with an explicit flag. */
function truncateWire(value: string, max: number): { value: string; truncated: boolean } {
  return value.length <= max
    ? { value, truncated: false }
    : { value: value.slice(0, max), truncated: true }
}

/** Bearer hashes accepted for one pairing: current plus an unexpired re-key grace hash. */
function pairingTokenHashes(pairing: PeerPairing): readonly string[] {
  const hashes: string[] = []
  if (pairing.tokenHash !== undefined) hashes.push(pairing.tokenHash)
  if (pairing.previousTokenHash !== undefined
    && (pairing.previousExpiresAt === undefined || pairing.previousExpiresAt > Date.now())) {
    hashes.push(pairing.previousTokenHash)
  }
  return hashes
}

/** Parse a `peer.sessions` cursor (a non-negative visible-list offset). */
function parseSessionCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0
  if (!/^(0|[1-9]\d*)$/u.test(cursor)) {
    throw new RemoteError('gateway/bad-request', 'sessions cursor must be a non-negative integer offset', {})
  }
  return Number(cursor)
}

/** Whether one catalog row matches a case-insensitive discovery query. */
function matchesSessionQuery(summary: SessionSummary, query: string): boolean {
  const haystack = [summary.sessionId, summary.cwd, summary.workspaceId, summary.workspaceTitle, summary.agentPreset]
    .filter((value): value is string => typeof value === 'string')
    .join('\n')
    .toLowerCase()
  if (haystack.includes(query)) return true
  const projections = summary.projections?.values as Record<string, unknown> | undefined
  return typeof projections?.title === 'string' && projections.title.toLowerCase().includes(query)
}

/** List metadata fields of one catalog projection block. */
function catalogMetadataOf(values: unknown): { readonly lastPromptAt?: number; readonly peers: readonly string[] } {
  const metadata = (values as { readonly sessionListMetadata?: unknown } | undefined)?.sessionListMetadata as
    | { readonly lastPromptAt?: unknown; readonly peerParticipants?: unknown } | undefined
  return {
    ...(typeof metadata?.lastPromptAt === 'number' ? { lastPromptAt: metadata.lastPromptAt } : {}),
    peers: Array.isArray(metadata?.peerParticipants)
      ? metadata.peerParticipants.filter((name): name is string => typeof name === 'string')
      : [],
  }
}

/**
 * Actors known from catalog metadata: every named peer, and the human when a
 * prompt exists and no peer is recorded. A Session prompted by both lists only
 * its peers, because the metadata does not record the human separately.
 */
function catalogParticipantsOf(values: unknown): PeerSessionParticipant[] {
  const metadata = catalogMetadataOf(values)
  if (metadata.peers.length > 0) return metadata.peers.map(name => ({ kind: 'peer', name }))
  return metadata.lastPromptAt === undefined ? [] : [{ kind: 'human' }]
}

/** Distinct human/peer actors that authored user messages, first seen first. */
function participantsOfEvents(events: readonly PeerFoldEvent[]): PeerSessionParticipant[] {
  const seen = new Set<string>()
  const out: PeerSessionParticipant[] = []
  for (const event of events) {
    if (event.type !== 'user/message') continue
    const data = event.data as { readonly source?: { readonly kind?: unknown; readonly participant?: unknown } } | undefined
    const source = data?.source
    if (source?.kind !== 'user') continue
    const tag = source.participant as { readonly kind?: unknown; readonly name?: unknown; readonly device?: unknown } | undefined
    const participant: PeerSessionParticipant = tag !== undefined && (tag.kind === 'human' || tag.kind === 'peer') && typeof tag.name === 'string'
      ? {
        kind: tag.kind,
        name: tag.name,
        ...(typeof tag.device === 'string' ? { device: tag.device } : {}),
      }
      : { kind: 'human' }
    const key = `${participant.kind}\u0000${participant.name ?? ''}\u0000${participant.device ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(participant)
  }
  return out
}

/**
 * Seal every item a follow generation yields with the caller's pair key. The
 * stream id and 1-based frame position are bound into each envelope's AAD, so
 * the receiver rejects a reordered, dropped, duplicated, or moved frame before
 * it decodes the frame. Error/gap/end frames are ordinary items on the mux and
 * are sealed identically; the caller opens them before its own gap handling.
 */
async function *sealFollowItems(
  source: AsyncIterable<PeerFollowFrame>,
  seal: { readonly pairId: string; readonly sealKey: string; readonly streamId: string },
): AsyncGenerator<PeerFollowFrame> {
  let seq = 0
  for await (const frame of source) {
    seq += 1
    yield sealFollowFrame({
      pairId: seal.pairId,
      sealKey: seal.sealKey,
      streamId: seal.streamId,
      seq,
      frame,
    }) as unknown as PeerFollowFrame
  }
}
