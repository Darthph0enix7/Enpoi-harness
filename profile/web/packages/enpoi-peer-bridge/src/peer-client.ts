/**
 * The calling side of the peer API, shadowed locally.
 *
 * `@deepseek-ai/dsh-api-peer/client` is not resolvable from this profile (the
 * harness package is not a profile dependency), so this module re-implements
 * the same wire semantics: the `{type:'client-request', payload:{args:{request}}}`
 * unary envelope, the `/api/remote.mux` follow stream, exponential backoff with
 * `peer.page` durable-hole repair, and the caller-owned
 * `peer/target-unreachable` failure. Ported from the harness client at
 * `packages/api/peer/src/client.ts` (same frame contract); keep the two in
 * step when the contract changes.
 *
 * The handshake's `harnessVersion` is resolved at call time (see
 * `caller-version.ts`) instead of carrying a literal that drifts from the
 * shipped release.
 *
 * @module dsh-enpoi-peer-bridge/peer-client
 */

import { MIN_WIRE_PROTOCOL_VERSION, PEER_METHODS_DIGEST, PEER_SCHEMA_DIGEST, WIRE_PROTOCOL_VERSION, endpointKindOf, isLoopbackHostname, isTailnetHostname, rankConnectionEndpoints, transportFailureNeverSent } from '@deepseek-ai/dsh-api-peer'
import { buildSealedRequest, isSealedFollowFrame, openFollowFrame, openSealedResponse, requestAad, seal as sealEnvelope } from '@deepseek-ai/dsh-api-peer'
import { resolveCallerHarnessVersion } from './caller-version.js'

/** One structured peer failure, mirroring the harness `RemoteError` surface. */
export class PeerBridgeError extends Error {
  /** Stable peer error code (`peer/*`, `gateway/*`). */
  readonly code: string
  /** Structured details from the host envelope. */
  readonly details: Readonly<Record<string, unknown>>
  /** Endpoint the failing call targeted. */
  readonly endpoint: string

  /**
   * @param code - stable error code.
   * @param message - human-readable failure.
   * @param endpoint - target base URL.
   * @param details - structured details.
   */
  constructor(code: string, message: string, endpoint: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message)
    this.name = 'PeerBridgeError'
    this.code = code
    this.details = details
    this.endpoint = endpoint
  }
}

/** Address of a peer call; resolves through the serving host's pairing file. */
export type PeerTarget = { readonly kind: 'alias'; readonly alias: string } | { readonly kind: 'session'; readonly sessionId: string }

/** Minimal WebSocket surface `follow` needs. */
export interface PeerWebSocket {
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void
  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void
}

/** Reconnect pacing for `follow`; exponential with a ceiling. */
export interface PeerBackoff {
  readonly initialMs: number
  readonly maxMs: number
  readonly factor: number
}

/**
 * A durable-history hole `peer.page` could not fill. The replay continues past
 * it; the caller decides whether to warn, retry, or stop.
 */
export interface PeerRepairHole {
  /** First missing durable seq (inclusive). */
  readonly from: number
  /** First seq after the missing range (exclusive). */
  readonly to: number
}

/** Caller configuration: one target host and its carrier details. */
export interface PeerClientOptions {
  readonly endpoint: string
  /** Ranked failover endpoints; `endpoint` is always tried first unless it recently failed. */
  readonly endpoints?: readonly string[]
  readonly device: string
  /** Human name of the peer, used in rule 7 messages. */
  readonly peerName?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly harnessVersion?: string
  readonly schemaDigest?: string
  readonly fetch?: typeof fetch
  readonly webSocket?: (url: string, headers?: Readonly<Record<string, string>>) => PeerWebSocket
  readonly backoff?: PeerBackoff
  readonly maxReconnects?: number
  readonly pageSize?: number
  /** Receives a repair hole when `peer.page` cannot prove durable contiguity. */
  readonly onWarning?: (hole: PeerRepairHole) => void
  /** Seal plain-HTTP peer bodies with the pair key (LAN transport). */
  readonly seal?: { readonly pairId: string; readonly sealKey: string }
  /** This host's current advertised endpoints, carried inside every seal. */
  readonly localEndpoints?: () => readonly { readonly url: string; readonly kind: string }[] | Promise<readonly { readonly url: string; readonly kind: string }[]>
  /** This host's listening port, carried inside every seal for candidate learning. */
  readonly localPort?: number | (() => number | undefined | Promise<number | undefined>)
  /** Called with the peer's advertised endpoints learned from a sealed reply. */
  readonly onPeerEndpoints?: (endpoints: readonly { readonly url: string; readonly kind: string }[]) => void | Promise<void>
  /** Force per-frame follow sealing even on a loopback plain-HTTP endpoint (tests). */
  readonly requireSealedFollow?: boolean
  /** Receives an advisory digest mismatch without echoing untrusted wire text. */
  readonly onCompatibilityWarning?: (message: string) => void
  /** Called after a successful call, so callers can record `lastSeen`. */
  readonly onContact?: () => void
}

/** One selectable option on a remote question. */
export interface PeerQuestionOption {
  /** User-facing label; the value `peer.answer` echoes back. */
  readonly label: string
  /** Optional extra context rendered by capable UIs. */
  readonly description?: string
}

/**
 * One question on a remote question ask. Mirrors the host's
 * `AskUserQuestionItem` wire fields; presentation-only fields the caller
 * cannot act on are not modelled.
 */
export interface PeerQuestionItem {
  /** Stable question id, echoed in the answer. */
  readonly id: string
  /** The question to display. */
  readonly question: string
  /** Optional supporting detail. */
  readonly detail?: string
  /** Optional short heading. */
  readonly header?: string
  /** Choices the caller can select; absent means a free-form answer. */
  readonly options?: readonly PeerQuestionOption[]
  /** Whether more than one option may be selected. Defaults to single-select. */
  readonly multiSelect?: boolean
}

/** One answered question; the host validates `selected` against its options. */
export interface PeerQuestionAnswerItem {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

/** The structured answer `peer.answer` carries for `kind:'question'`. */
export interface PeerQuestionAnswer {
  readonly answers: readonly PeerQuestionAnswerItem[]
}

/** One pending ask as the host reports it. */
export interface PeerPendingAsk {
  readonly kind: 'approval' | 'question'
  readonly askId: string
  readonly toolName?: string
  readonly callId?: string
  readonly reason?: string
  readonly questions?: readonly PeerQuestionItem[]
  readonly since: number
  /** The host refuses an agent answer without the user's confirmation. */
  readonly needsUser?: boolean
  readonly needsUserReason?: string
}

/** Retained ask journal entry; an answered entry does not imply the turn resumed. */
export type PeerAskRecord = PeerPendingAsk & {
  readonly alias: string
  readonly sessionId: string
  readonly instanceId: string
  readonly createdAt: number
  readonly state: 'pending' | 'answered' | 'expired' | 'cancelled'
  readonly settledAt?: number
  readonly settlementReason?: 'host-restarted' | 'local-answer' | 'local-cancelled'
  readonly answeredBy?: { readonly requestId: string; readonly payloadHash: string }
}

/** Stop intent and observed execution facts, not proof of teardown. */
export interface PeerStopIntent {
  readonly requestedAt?: number
  readonly keepInbox: true
  readonly turnState: PeerExecutionState['latch'] | 'unknown'
  readonly activeDescendants: number
  readonly descendantsExact: boolean
  readonly inFlightTools?: number
  readonly quiescence: 'unknown' | 'observed'
}

/** Aggregate execution state; the latch is the authoritative wait signal. */
export interface PeerExecutionState {
  readonly stopIntent?: PeerStopIntent
  readonly latch: 'running' | 'waiting_approval' | 'waiting_subagents' | 'idle'
  readonly since: number
  readonly source: 'host-latch' | 'derived'
  readonly activeDescendants: number
  readonly descendantsExact: boolean
  readonly pendingAsks: readonly PeerPendingAsk[]
  readonly lastTurnEnd?: {
    readonly turn: number
    readonly reason: string
    readonly at: number
    readonly error?: Record<string, unknown>
    /** Route that actually answered the turn (may differ from `model` on a rolling chain). */
    readonly ran?: { readonly provider: string; readonly model: string; readonly chain?: string; readonly hops: number }
    /** Present only on the turn the host's token ceiling stopped. */
    readonly stop?: string
  }
  readonly model?: { readonly provider: string; readonly model: string; readonly chain?: string }
  /** Token ceiling and spend; absent when the session records no ceiling. */
  readonly budget?: { readonly maxTotalTokens: number; readonly usedTokens: number; readonly exceeded: boolean; readonly metered: boolean }
}

/** Tri-state capability fact the catalogue may not know; never guessed. */
export type PeerKnown = boolean | 'unknown'

/** One selectable route with the facts a controller needs to choose it. */
export interface PeerModelInfo {
  readonly provider: string
  readonly model: string
  readonly tools: PeerKnown
  readonly vision: PeerKnown
  readonly contextWindow?: number
  readonly zeroPrice: PeerKnown
  readonly gated: PeerKnown
  readonly trainsOnData: 'yes' | 'no' | 'unknown'
  readonly reasoningEfforts: readonly string[]
}

/** One chain a controller may select, with its live member state. */
export interface PeerChainInfo {
  readonly id: string
  readonly label?: string
  readonly dynamic: boolean
  readonly members: readonly {
    readonly provider: string
    readonly model: string
    readonly state: 'ready' | 'cooldown' | 'deprecated'
    readonly cooldownUntil?: number
  }[]
}

/** Optional narrowing a caller may apply on top of the pairing policy. */
export interface PeerModelsFilter {
  readonly zeroPrice?: boolean
  readonly tools?: boolean
  readonly gated?: boolean
  readonly minContextWindow?: number
}

/** `peer.models` value: the policy-filtered page plus the policy echo. */
export interface PeerModelsValue {
  readonly chains: readonly PeerChainInfo[]
  readonly models: readonly PeerModelInfo[]
  readonly nextCursor?: string
  readonly selectableByThisAlias: {
    readonly chains: readonly string[]
    readonly models: readonly string[]
    readonly reasoningEfforts?: readonly string[]
    readonly requireZeroPrice: boolean
    readonly requireNoTraining: boolean
    readonly requireTools: boolean
    readonly allowSwitch: 'never' | 'idle-only'
  }
}

/** One applied model selection. */
export interface PeerModelSelection {
  readonly provider: string
  readonly model: string
  readonly chain?: string
  readonly reasoningEffort?: string
}

/** `peer.selectModel` value; a same-request replay reports `replayed: true`. */
export interface PeerSelectModelValue {
  readonly accepted: true
  readonly selected: PeerModelSelection
  readonly previous?: PeerModelSelection
  readonly replayed: boolean
  readonly receiptPersisted?: boolean
}

/** One model route in the settings surface. */
export interface PeerSettingsModelRoute {
  readonly provider: string
  readonly model: string
  readonly chain?: string
  readonly reasoningEffort?: string
}

/** Compact settings view `peer.settingsGet` returns. */
export interface PeerSettingsView {
  readonly defaultModel: PeerSettingsModelRoute
  readonly personas: Readonly<Record<string, PeerSettingsModelRoute | null>>
  readonly providers: readonly { readonly provider: string; readonly enabled: boolean; readonly usable: boolean }[]
  readonly visibility: {
    readonly hidden: Readonly<Record<string, readonly string[]>>
    readonly shown: Readonly<Record<string, readonly string[]>>
  }
}

/** One closed-set settings change. */
export type PeerSettingsChange =
  | { readonly kind: 'default-model'; readonly provider: string; readonly model: string; readonly chain?: string; readonly reasoningEffort?: string }
  | { readonly kind: 'persona-route'; readonly persona: string; readonly provider?: string; readonly model?: string; readonly chain?: string; readonly reasoningEffort?: string; readonly clear?: boolean }
  | { readonly kind: 'provider-enabled'; readonly provider: string; readonly enabled: boolean }
  | { readonly kind: 'model-visibility'; readonly provider: string; readonly model: string; readonly hidden: boolean }

/** One durable event record on the peer wire. */
export interface PeerEventRecord {
  readonly seq: number
  readonly time: number
  readonly type: string
  readonly data: unknown
}

/** Every frame `peer/follow` carries. */
export type PeerFollowFrame =
  | {
    readonly type: 'snapshot'
    readonly target: { readonly device: string; readonly sessionId: string; readonly exposure: string; readonly alias?: string }
    readonly header: { readonly id: string; readonly version: number; readonly createdAt: number; readonly cwd?: string }
    readonly cursor: number
    readonly state: PeerExecutionState
    readonly records: readonly PeerEventRecord[]
    readonly hasMore: boolean
  }
  | { readonly type: 'event'; readonly record: PeerEventRecord; readonly cursor: number }
  | { readonly type: 'state'; readonly state: PeerExecutionState; readonly cursor: number }
  | { readonly type: 'assistant-stream'; readonly frame: unknown }
  | PeerFollowGapFrame
  | { readonly type: 'end'; readonly reason: 'closed' | 'target-detached' }

/** Follow generation lost continuity; reopen and repair before proceeding. */
export interface PeerFollowGapFrame {
  readonly type: 'gap'
  readonly fromSeq: number | null
  readonly toSeq: number | null
  readonly reason: 'queue-overflow' | 'sequence-discontinuity' | 'upstream-closed' | 'open-timeout' | 'idle-timeout' | 'lifetime-limit'
  readonly resync: 'refollow-and-page'
}

/** `peer.handshake` value. */
export interface PeerHandshakeValue {
  readonly protocolVersion: number
  readonly harnessVersion: string
  readonly schemaDigest: string
  readonly methodsDigest?: string
  readonly instanceId?: string
  readonly hostDevice: string
  readonly capabilities: readonly string[]
  readonly pairings: readonly {
    readonly alias: string
    readonly peer: string
    readonly exposure: string
    readonly tokenRequired: boolean
    readonly target?: { readonly sessionId: string }
  }[]
}

/** `peer.state` value. */
export interface PeerStateValue {
  readonly target: { readonly device: string; readonly sessionId: string; readonly exposure: string; readonly alias?: string }
  readonly state: PeerExecutionState
  readonly cursor: number
}

/** `peer.debugDigest` value: the resolved target and the one-call Session digest. */
export interface PeerDebugDigestValue {
  readonly target: { readonly device: string; readonly sessionId: string; readonly exposure: string; readonly alias?: string }
  readonly digest: Readonly<Record<string, unknown>>
}

/** `peer.debugSnapshot` value: what the model was sent, plus the body policy applied. */
export interface PeerDebugSnapshotValue {
  readonly target: { readonly device: string; readonly sessionId: string; readonly exposure: string; readonly alias?: string }
  readonly snapshot: Readonly<Record<string, unknown>>
  readonly bodiesPolicy: 'included' | 'summary' | 'forbidden'
}

/** `peer.debugDiagnostics` value: the target's incident rows and pattern rollups. */
export interface PeerDebugDiagnosticsValue {
  readonly target: { readonly device: string; readonly sessionId: string; readonly exposure: string; readonly alias?: string }
  readonly generatedAt: number
  readonly incidents: unknown
  readonly patterns: unknown
}

/** One pairing row `peer.list` reports. */
export interface PeerListEntry {
  readonly alias: string
  readonly peer: string
  readonly exposure: string
  readonly bound: boolean
  /** Session the host exposes; the caller's `remoteSessionId`. */
  readonly sessionId?: string
  /** Caller-role pin echoed from a shared pairing document, when declared. */
  readonly remoteSessionId?: string
  readonly latch?: string
  readonly lastActivity?: number
  readonly summary: string
}

/** `peer.list` value. */
export interface PeerListValue {
  readonly hostDevice: string
  readonly pairings: readonly PeerListEntry[]
}

/** One Session `peer.sessions` reports. */
export interface PeerSessionEntry {
  readonly sessionId: string
  readonly title?: string
  readonly agentPreset?: string
  readonly model?: { readonly provider: string; readonly model: string; readonly chain?: string }
  readonly cwd?: string
  readonly workspaceId?: string
  readonly workspaceTitle?: string
  readonly running: boolean
  readonly latch?: string
  readonly lastActivity: number
  readonly shared: boolean
  readonly bound: boolean
  readonly alias?: string
  readonly owner?: { readonly kind: 'human' | 'peer'; readonly name?: string; readonly device?: string }
  readonly participants: readonly { readonly kind: 'human' | 'peer'; readonly name?: string; readonly device?: string }[]
}

/** `peer.sessions` value. */
export interface PeerSessionsValue {
  readonly device: string
  readonly access: 'none' | 'shared' | 'all'
  readonly sessions: readonly PeerSessionEntry[]
  readonly nextCursor?: string
}

/** `peer.attach` value. */
export interface PeerAttachValue {
  readonly target: { readonly device: string; readonly sessionId: string; readonly exposure: string; readonly alias?: string }
  readonly session: PeerSessionEntry
}

/** `peer.create` value. */
/** `peer.transcript` message row. */
export interface PeerTranscriptMessageRecord {
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly turn?: number
  readonly time?: number
  readonly truncated?: boolean
}

/** `peer.transcript` value: status, last assistant text, pending question, and the bounded tail. */
export interface PeerTranscriptValue {
  readonly target: { readonly device: string; readonly sessionId: string; readonly exposure: string; readonly alias?: string }
  readonly status: string
  readonly latch: string
  readonly lastAssistantText: string
  readonly pendingQuestion?: Record<string, unknown>
  readonly messages: readonly PeerTranscriptMessageRecord[]
  readonly hasMore: boolean
}

/** `peer.archive` value: archived target and whether active work was stopped. */
export interface PeerArchiveValue {
  readonly target: { readonly device: string; readonly sessionId: string; readonly exposure: string; readonly alias?: string }
  readonly archived: boolean
  readonly stopped?: boolean
}

export interface PeerCreateValue {
  readonly target: { readonly device: string; readonly sessionId: string; readonly exposure: string; readonly alias?: string }
  readonly created: boolean
  readonly replayed?: boolean
  readonly payloadHash?: string
  readonly instanceId?: string
  readonly profile?: PeerProfileSummary
}

/** Worker profile attested by the host. */
export interface PeerProfileSummary { readonly hash: string; readonly presetId: string }

/** Upper bounds declared by a worker job. */
export interface PeerJobLimits {
  readonly maxSteps?: number
  readonly maxToolCalls?: number
  readonly maxWallMs?: number
  readonly maxTotalTokens?: number
}

/** Non-secret worker scope carried on create. */
export interface PeerCreateJobRequest {
  readonly jobId: string
  readonly fence: number
  readonly expiresAt: number
  readonly capabilities: readonly string[]
  readonly limits: PeerJobLimits
  readonly mcpEndpointId?: string
  readonly credentialRef?: string
  readonly allowedToolNames?: readonly string[]
}

/** Committed worker scope, including revocation and the host that bound it. */
export interface PeerJobBinding extends PeerCreateJobRequest {
  readonly sessionId: string
  readonly alias: string
  readonly instanceId: string
  readonly createdAt: number
  readonly revoked?: boolean
  readonly revokedAt?: number
}

/** Operations covered by peer input receipts. */
export type PeerInputReceiptKind = 'create' | 'prompt'
/** Host-derived state of the prompt, not the session's aggregate latch. */
export type PeerPromptDisposition = 'queued' | 'claimed' | 'cancelled_before_dispatch' | 'terminal' | 'unknown'
/** Terminal classification from the prompt receipt, distinct from a raw turn/end reason. */
export type PeerTerminalOutcome = 'completed' | 'aborted' | 'failed' | 'budget' | 'blocked' | 'max-tokens' | 'interrupted'
/** Prompt admission or replay response. */
export interface PeerPromptValue {
  readonly accepted: true
  readonly queued: boolean
  readonly hopCount: number
  readonly replayed?: boolean
  readonly payloadHash?: string
  readonly instanceId?: string
  readonly disposition?: PeerPromptDisposition
  readonly terminalState?: PeerTerminalOutcome
  readonly terminal?: PeerExecutionState['lastTurnEnd']
}

/** Durable create/prompt receipt lookup with host-derived disposition. */
export interface PeerReceiptValue {
  readonly found: boolean
  readonly kind?: PeerInputReceiptKind
  readonly sessionId?: string
  readonly payloadHash?: string
  readonly instanceId?: string
  readonly phase?: 'prepared' | 'finalized'
  readonly replayedAcrossRestart: boolean
  readonly disposition: PeerPromptDisposition | 'created' | 'adopted'
  readonly terminalState?: PeerTerminalOutcome
  readonly terminal?: PeerExecutionState['lastTurnEnd']
  readonly acceptedAt?: number
  readonly finalizedAt?: number
}

/** Authenticated worker readiness; an unbound alias may not attest a profile yet. */
export interface PeerReadyValue {
  readonly ready: boolean
  readonly missing: readonly string[]
  readonly capabilities: readonly string[]
  readonly profile?: PeerProfileSummary
  readonly instanceId: string
  readonly version: string
}

/** Bounded inventory of regular files under the session export root. */
export interface PeerExportListValue {
  readonly files: readonly { readonly path: string; readonly bytes: number; readonly mtimeMs: number }[]
  readonly truncated: boolean
}

/** Export bytes and the host's claimed size and digest; verify before use. */
export interface PeerExportFetchValue {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
  readonly contentBase64: string
}

// The shared wire identity, imported from the harness peer package so this
// caller cannot drift from the protocol it dials. A hardcoded copy drifted
// once already (schema digest 599b07e2… vs 6ff884b2…).
const SCHEMA_DIGEST = PEER_SCHEMA_DIGEST
const METHODS_DIGEST = PEER_METHODS_DIGEST
const PROTOCOL_VERSION = WIRE_PROTOCOL_VERSION

/** Peer participant attribution sent on every peer-originated call. */
export interface PeerParticipant {
  readonly kind: 'peer'
  readonly name: string
  readonly device?: string
}

const DEFAULT_BACKOFF: PeerBackoff = { initialMs: 250, maxMs: 4_000, factor: 2 }
/**
 * Defensive upper bound for `waitQuiescent`. The Host publishes its exact bound
 * in the refusal; the bridge never relies on that by sending an over-large
 * value, and the host clamps anything above its own configured maximum.
 */
const WAIT_QUIESCENT_MAX_MS = 10_000
const REPAIR_PAGE_LIMIT = 20
const GAP_RECONNECT_LIMIT = 3

/**
 * Error frames that cannot be fixed by retrying the same follow: the pairing,
 * session, or exposure is gone or refused. A healthy reconnect cannot change
 * them, so `follow` surfaces them instead of reconnecting at backoff cadence.
 */
const READ_ONLY_METHODS: ReadonlySet<string> = new Set([
  'handshake', 'state', 'list', 'sessions', 'models', 'receipt', 'ready',
  'exportList', 'exportFetch', 'asks', 'waitQuiescent', 'page', 'transcript',
  'debugDigest', 'debugSnapshot', 'debugDiagnostics', 'settingsGet',
  'syncManifest', 'syncPull', 'health', 'result', 'resultFetch', 'progress', 'echo', 'searchSessions',
])

/** How long one address may take to answer the handshake before the next is tried. */
const HANDSHAKE_TIMEOUT_MS = 10_000
/** How long a read-only call may take on a device that stopped answering. */
const READ_ONLY_TIMEOUT_MS = 60_000

/** Time limit of one call; undefined for calls that change something or wait on purpose. */
function callTimeoutMs(namespace: string, method: string): number | undefined {
  if (method === 'handshake') return HANDSHAKE_TIMEOUT_MS
  if (method === 'waitQuiescent' || isEffectfulCall(namespace, method)) return undefined
  return READ_ONLY_TIMEOUT_MS
}

const READ_ONLY_BY_NAMESPACE: Readonly<Record<string, ReadonlySet<string>>> = {
  peer: READ_ONLY_METHODS,
  'peer.admin': new Set(['info']),
  'peer.exec': new Set(['handshake', 'pending', 'result', 'fsRead', 'fsList', 'fsStat', 'fsGlob', 'fsGrep', 'sysinfo']),
}

/** Whether a call may have had an effect and must not be retried. */
function isEffectfulCall(namespace: string, method: string): boolean {
  const readOnly = READ_ONLY_BY_NAMESPACE[namespace]
  if (readOnly === undefined) return true
  return !readOnly.has(method)
}

const CALLER_TERMINAL_CODES: ReadonlySet<string> = new Set([
  'gateway/bad-request',
  'peer/version-skew',
  'peer/not-paired',
  'peer/not-found',
  'peer/forbidden',
  'peer/follow-needs-update',
  'peer/follow-integrity',
  'peer/follow-unsealed-lan',
  'peer/remote-off',
])

interface WireFrame {
  readonly streamId: string
  readonly type: 'item' | 'error' | 'end'
  readonly value?: unknown
}

/**
 * Client bridge one device uses to drive, observe, and answer a peer's Session.
 * One instance is cheap; `follow` owns its socket per generation.
 */
export class PeerClient {
  private endpoint: string
  private endpoints: string[]
  private readonly headers: Readonly<Record<string, string>>
  private readonly fetchImpl: typeof fetch
  private readonly webSocketFactory: (url: string, headers?: Readonly<Record<string, string>>) => PeerWebSocket
  private readonly backoff: PeerBackoff
  private readonly maxReconnects: number | undefined
  private readonly pageSize: number
  private boundedFollow: boolean | undefined
  /** Whether the negotiated host advertised sealed follow (undefined = not asked). */
  private sealedFollow: boolean | undefined
  /** Whether the negotiated host advertised the sealed WebSocket proof (undefined = not asked). */
  private wsProofSupported: boolean | undefined

  /**
   * @param options - target endpoint, identity, and carrier replacements.
   */
  constructor(private readonly options: PeerClientOptions) {
    this.endpoint = options.endpoint.replace(/\/+$/u, '')
    const advertised = options.endpoints ?? []
    const ranked = [this.endpoint, ...advertised.map(value => value.replace(/\/+$/u, ''))]
    const seen = new Set<string>()
    const unique = ranked.filter((endpoint) => {
      if (endpoint === '' || seen.has(endpoint)) return false
      seen.add(endpoint)
      return true
    })
    this.endpoints = orderEndpoints(this.endpoint, unique)
    this.endpoint = this.endpoints[0] ?? this.endpoint
    this.headers = options.headers ?? {}
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.webSocketFactory = options.webSocket ?? defaultWebSocket
    this.backoff = options.backoff ?? DEFAULT_BACKOFF
    this.maxReconnects = options.maxReconnects
    this.pageSize = options.pageSize ?? 50
  }

  /** Negotiate against the target; a protocol mismatch surfaces `peer/version-skew`. */
  async handshake(signal?: AbortSignal): Promise<PeerHandshakeValue> {
    const schemaDigest = this.options.schemaDigest ?? SCHEMA_DIGEST
    const value = await this.rpc<PeerHandshakeValue>('handshake', {
      protocolVersion: PROTOCOL_VERSION,
      minProtocolVersion: MIN_WIRE_PROTOCOL_VERSION,
      maxProtocolVersion: PROTOCOL_VERSION,
      harnessVersion: this.options.harnessVersion ?? resolveCallerHarnessVersion(),
      schemaDigest,
      device: this.options.device,
    } as never, signal)
    const handshakeRecord = value as unknown as Record<string, unknown>
    const peerMin = typeof handshakeRecord.minProtocolVersion === 'number' ? handshakeRecord.minProtocolVersion : value.protocolVersion
    const peerMax = typeof handshakeRecord.maxProtocolVersion === 'number' ? handshakeRecord.maxProtocolVersion : value.protocolVersion
    if (peerMax < MIN_WIRE_PROTOCOL_VERSION || peerMin > PROTOCOL_VERSION) {
      const updateDevice = peerMax < MIN_WIRE_PROTOCOL_VERSION
        ? this.deviceLabel(this.endpoint)
        : this.options.device
      throw new PeerBridgeError('peer/version-skew', `Update ${updateDevice}`, this.endpoint, {
        expected: PROTOCOL_VERSION,
        received: value.protocolVersion,
        min: MIN_WIRE_PROTOCOL_VERSION,
        max: PROTOCOL_VERSION,
        peerMin,
        peerMax,
        device: updateDevice,
      })
    }
    this.boundedFollow = value.capabilities.includes('bounded-follow')
    if (value.capabilities.includes('shape-digest') && value.schemaDigest !== schemaDigest) {
      this.options.onCompatibilityWarning?.('peer handshake schemaDigest differs from this caller')
    }
    const methodsDigest = value.methodsDigest ?? (value.capabilities.includes('shape-digest') ? undefined : value.schemaDigest)
    if (methodsDigest && methodsDigest !== METHODS_DIGEST) {
      this.options.onCompatibilityWarning?.('peer handshake methodsDigest differs from this caller')
    }
    return value
  }

  /** Read the latch for one target. */
  state(target: PeerTarget, signal?: AbortSignal): Promise<PeerStateValue> {
    return this.rpc('state', { target }, signal)
  }

  /** List the pairings the host exposes, optionally narrowed to one resolved target. */
  list(request: { readonly target?: PeerTarget } = {}, signal?: AbortSignal): Promise<PeerListValue> {
    return this.rpc('list', request, signal)
  }

  /** List the host's Sessions this pairing may discover, newest first. */
  sessions(request: {
    readonly alias: string
    readonly query?: string
    readonly cursor?: string
    readonly limit?: number
  }, signal?: AbortSignal): Promise<PeerSessionsValue> {
    return this.rpc('sessions', request, signal)
  }

  /** Bind an existing Session to the pairing so later calls resolve to it. */
  attach(request: {
    readonly alias: string
    readonly participant: PeerParticipant
    readonly sessionId: string
  }): Promise<PeerAttachValue> {
    return this.rpc('attach', request)
  }

  /** Mark or unmark one of the host's Sessions as shared. */
  share(request: {
    readonly alias: string
    readonly participant: PeerParticipant
    readonly sessionId: string
    readonly shared: boolean
  }): Promise<{ readonly sessionId: string; readonly shared: boolean }> {
    return this.rpc('share', request)
  }

  /**
   * Read the policy-filtered chains and models one alias may select.
   * @param request - alias, participant, optional filter, cursor, and page limit.
   * @returns selectable chains/models with the policy echoed for the controller.
   */
  models(request: {
    readonly alias: string
    readonly participant: PeerParticipant
    readonly filter?: PeerModelsFilter
    readonly cursor?: string
    readonly limit?: number
  }): Promise<PeerModelsValue> {
    return this.rpc('models', request)
  }

  /** Create or adopt a Session under a pairing alias. */
  create(request: {
    readonly alias: string
    readonly participant: PeerParticipant
    readonly requestId?: string
    readonly sessionId?: string
    readonly workspaceId?: string
    readonly cwd?: string
    readonly agentPreset?: string
    /** Provider route the host pins on the created Session (with `model`). */
    readonly provider?: string
    /** Model id the host pins on the created Session (with `provider`). */
    readonly model?: string
    /** Model-group id the created Session's requests carry. */
    readonly chain?: string
    /** Adapter-owned reasoning effort for the pinned route. */
    readonly reasoningEffort?: string
    /** Optional title applied to a freshly created Session. */
    readonly title?: string
    readonly maxTotalTokens?: number
    readonly job?: PeerCreateJobRequest
  }): Promise<PeerCreateValue> {
    return this.rpc('create', request)
  }

  /** Admit a queued peer turn. */
  prompt(request: {
    readonly target: PeerTarget
    readonly participant: PeerParticipant
    readonly requestId: string
    readonly content: readonly { readonly type: 'text'; readonly text: string }[]
    readonly mode?: 'queue' | 'steer'
    readonly prepend?: boolean
    readonly hopCount?: number
  }): Promise<PeerPromptValue> {
    return this.rpc('prompt', request)
  }

  /** Read one input receipt; a missing entry does not prove non-admission. */
  receipt(request: { readonly alias: string; readonly requestId: string; readonly kind?: PeerInputReceiptKind }, signal?: AbortSignal): Promise<PeerReceiptValue> {
    return this.rpc('receipt', request, signal)
  }

  /** Rotate a fence, extend the expiry, or revoke a bound job. */
  jobUpdate(request: { readonly alias: string; readonly requestId: string; readonly jobId: string; readonly fence?: number; readonly expiresAt?: number; readonly revoked?: boolean }): Promise<{
    readonly accepted: true; readonly binding: PeerJobBinding; readonly replayed: boolean; readonly payloadHash: string; readonly instanceId: string
  }> {
    return this.rpc('jobUpdate', request)
  }

  /** Read authenticated readiness for one alias. */
  ready(request: { readonly alias: string }): Promise<PeerReadyValue> {
    return this.rpc('ready', request)
  }

  /** List metadata for a worker's export files. */
  exportList(request: { readonly alias: string }): Promise<PeerExportListValue> {
    return this.rpc('exportList', request)
  }

  /** Fetch one bounded export; the caller verifies the returned digest and size. */
  exportFetch(request: { readonly alias: string; readonly path: string; readonly maxBytes?: number }): Promise<PeerExportFetchValue> {
    return this.rpc('exportFetch', request)
  }

  /** Cancel the target's active turn. */
  cancel(request: { readonly target: PeerTarget; readonly participant: PeerParticipant; readonly dropQueued?: boolean }): Promise<{ readonly accepted: boolean; readonly cancelled: boolean; readonly stopIntent?: PeerStopIntent }> {
    return this.rpc('cancel', request)
  }

  /** Read retained asks for the selected alias binding. */
  asks(request: { readonly alias: string; readonly sessionId?: string }): Promise<{ readonly instanceId: string; readonly asks: readonly PeerAskRecord[] }> {
    return this.rpc('asks', request)
  }

  /** Wait for an observation, not proof of quiescence. */
  waitQuiescent(request: { readonly alias: string; readonly timeoutMs: number }): Promise<{ readonly observation: 'observed'; readonly timedOut: boolean; readonly last?: PeerStateValue }> {
    const timeoutMs = Number.isSafeInteger(request.timeoutMs)
      ? Math.max(1, Math.min(request.timeoutMs, WAIT_QUIESCENT_MAX_MS))
      : WAIT_QUIESCENT_MAX_MS
    return this.rpc('waitQuiescent', { alias: request.alias, timeoutMs })
  }

  /** Settle a pending ask. */
  answer(request: {
    readonly target: PeerTarget
    readonly participant: PeerParticipant
    readonly askId: string
    readonly requestId: string
    readonly answer: { readonly kind: 'approval'; readonly outcome: 'allowed-once' | 'rejected' } | { readonly kind: 'question'; readonly answer: PeerQuestionAnswer }
    readonly userConfirmed?: true
  }): Promise<{ readonly accepted: true; readonly settled: true; readonly replayed: boolean; readonly payloadHash: string; readonly instanceId: string }> {
    return this.rpc('answer', request)
  }

  /**
   * Switch one idle Session's routing for its next turn.
   * @param request - target, participant, request id, requested route or chain, and optional effort.
   * @returns the applied selection, the previous one when known, and replay status.
   */
  selectModel(request: {
    readonly target: PeerTarget
    readonly participant: PeerParticipant
    readonly requestId: string
    readonly provider: string
    readonly model: string
    readonly chain?: string
    readonly reasoningEffort?: string
  }): Promise<PeerSelectModelValue> {
    return this.rpc('selectModel', request)
  }

  /** Read the deployment settings this pair may control. */
  settingsGet(request: { readonly target: PeerTarget; readonly participant: PeerParticipant }): Promise<PeerSettingsView> {
    return this.rpc('settingsGet', request)
  }

  /** Apply closed-set settings changes through the ordinary settings seam. */
  settingsSet(request: {
    readonly target: PeerTarget
    readonly participant: PeerParticipant
    readonly requestId?: string
    readonly changes: readonly PeerSettingsChange[]
  }): Promise<{ readonly applied: true; readonly view: PeerSettingsView }> {
    return this.rpc('settingsSet', request)
  }

  /** Read one backwards history window for repair. */
  page(request: { readonly target: PeerTarget; readonly throughSeq: number; readonly beforeSeq?: number; readonly maxMessages?: number }, signal?: AbortSignal): Promise<{ readonly records: readonly PeerEventRecord[]; readonly hasMore: boolean }> {
    return this.rpc('page', request, signal)
  }

  /** Read a bounded transcript tail plus normalized status (capability `transcript-tail`). */
  transcript(request: { readonly target: PeerTarget; readonly limit?: number; readonly maxChars?: number }): Promise<PeerTranscriptValue> {
    return this.rpc('transcript', request)
  }

  /** Archive one resolved Session in the target's Workspace registry (capability `session-archive`). */
  archive(request: { readonly target: PeerTarget; readonly participant: PeerParticipant; readonly stopActivity?: boolean }): Promise<PeerArchiveValue> {
    return this.rpc('archive', request)
  }

  /** Read the one-call Session digest (debug exposure only). */
  debugDigest(request: { readonly target?: PeerTarget; readonly sessionId?: string; readonly recentTools?: number }, signal?: AbortSignal): Promise<PeerDebugDigestValue> {
    return this.rpc('debugDigest', request, signal)
  }

  /** Read what the model was last sent; bodies only on a user-owned debug pair. */
  debugSnapshot(request: { readonly target?: PeerTarget; readonly sessionId?: string; readonly includeBodies?: boolean }, signal?: AbortSignal): Promise<PeerDebugSnapshotValue> {
    return this.rpc('debugSnapshot', request, signal)
  }

  /** Read the target's incident store (list + patterns; debug exposure only). */
  debugDiagnostics(request: { readonly alias: string; readonly since?: number; readonly limit?: number }): Promise<PeerDebugDiagnosticsValue> {
    return this.rpc('debugDiagnostics', request)
  }

  /**
   * Open one descendant child's own stream (debug exposure only). Shares the
   * `peer.follow` frame contract; the caller normally reads a bounded prefix.
   * @param request - parent target, child id, and opening window.
   * @param signal - caller cancellation closing the socket.
   * @returns frames exactly as the host sends them.
   */
  async *followDebugChild(request: { readonly target: PeerTarget; readonly childId: string; readonly maxMessages?: number }, signal: AbortSignal): AsyncGenerator<PeerFollowFrame> {
    yield* this.followOnce(request, signal, 'peer/debugFollowChild')
  }

  /**
   * Cheap reachability probe: one bounded `peer.state` read.
   *
   * A sleep, a cut link, or a dead host leaves a follow socket open and silent,
   * so the follow loop cannot tell "the host is gone" from "the model is
   * thinking" without an independent call. This answers only reachability:
   * any response — including a structured error — means reachable; only a
   * transport failure or the deadline means the host did not answer.
   * @param target - resolved peer target.
   * @param options - deadline and caller cancellation.
   * @returns true when the host answered within the deadline; false when it did not.
   */
  async probe(target: PeerTarget, options: { readonly timeoutMs: number; readonly signal?: AbortSignal }): Promise<boolean> {
    const signals = [AbortSignal.timeout(options.timeoutMs)]
    if (options.signal !== undefined) signals.push(options.signal)
    try {
      await this.rpc('state', { target }, AbortSignal.any(signals))
      return true
    } catch (error) {
      return !(error instanceof PeerBridgeError && error.code === 'peer/target-unreachable')
    }
  }

  /**
   * Open one follow generation without reconnect handling.
   * @param request - target and window options.
   * @param signal - caller cancellation closing the socket.
   * @returns frames exactly as the host sends them.
   */
  async *followOnce(request: { readonly target: PeerTarget; readonly maxMessages?: number; readonly childId?: string }, signal: AbortSignal, endpoint: string = 'peer/follow'): AsyncGenerator<PeerFollowFrame> {
    if (signal.aborted) return
    // Follow frames carry session text over the mux WebSocket. A plain-HTTP LAN
    // pair seals each item with the shared key (AAD binds pair+stream+seq); an
    // older host without the capability is refused with an upgrade message
    // rather than leaking model output in clear.
    const seal = this.options.seal
    const plain = this.endpoint.startsWith('http:')
    const trustedPlain = isTrustedPlainEndpoint(this.endpoint)
    let sealing = false
    let wsHeaders: Readonly<Record<string, string>> = this.headers
    if (plain) {
      if (seal !== undefined) {
        if (this.sealedFollow === undefined || this.wsProofSupported === undefined) {
          const negotiated = await this.handshake()
          this.sealedFollow = negotiated.capabilities.includes('sealed-follow')
          this.wsProofSupported = negotiated.capabilities.includes('ws-proof')
        }
        if (this.wsProofSupported === true) {
          if (this.sealedFollow !== true) {
            throw new PeerBridgeError('peer/follow-needs-update', `Update ${this.deviceLabel(this.endpoint)}`, this.endpoint)
          }
          const proof = await this.wsProof('/api/remote.mux', signal)
          wsHeaders = { 'x-enpoi-pair-id': seal.pairId, 'x-enpoi-pair-proof': proof }
          sealing = true
        } else if (trustedPlain) {
          if (this.options.requireSealedFollow === true && this.sealedFollow !== true) {
            throw new PeerBridgeError('peer/follow-needs-update', `Update ${this.deviceLabel(this.endpoint)}`, this.endpoint)
          }
          wsHeaders = this.headers
          sealing = this.sealedFollow === true
        } else {
          throw new PeerBridgeError('peer/follow-needs-update', `Update ${this.deviceLabel(this.endpoint)}`, this.endpoint)
        }
      } else if (this.headers.authorization !== undefined || this.headers.Authorization !== undefined) {
        if (!trustedPlain) {
          throw new PeerBridgeError('peer/follow-needs-update', `Update ${this.deviceLabel(this.endpoint)}`, this.endpoint)
        }
        wsHeaders = this.headers
        sealing = false
      } else {
        wsHeaders = {}
        sealing = false
      }
    } else {
      sealing = seal !== undefined && this.options.requireSealedFollow === true
      if (sealing) {
        if (this.sealedFollow === undefined) {
          const negotiated = await this.handshake()
          this.sealedFollow = negotiated.capabilities.includes('sealed-follow')
        }
        if (this.sealedFollow !== true) {
          throw new PeerBridgeError('peer/follow-needs-update', `Update ${this.deviceLabel(this.endpoint)}`, this.endpoint)
        }
      }
    }
    let sealedSeq = 0
    const socket = this.webSocketFactory(this.muxUrl(), wsHeaders)
    const streamId = `peer-${randomToken()}`
    const queue: WireFrame[] = []
    let wake: (() => void) | undefined
    let closed = false
    let opened = false
    const openedSocket = (): boolean => opened
    let frameNumber = 0
    let cursor: number | undefined
    let integrity: PeerBridgeError | undefined
    const notify = (): void => {
      wake?.()
      wake = undefined
    }
    const onMessage = (event: unknown): void => {
      const text = messageText(event)
      if (text === undefined) return
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return
      }
      if (typeof parsed !== 'object' || parsed === null) return
      const frame = parsed as Record<string, unknown>
      if (frame.streamId !== streamId || (frame.type !== 'item' && frame.type !== 'error' && frame.type !== 'end')) return
      let value: unknown = frame.type === 'error' ? frame.error ?? frame.value : frame.value
      if (sealing && frame.type === 'item') {
        // Strict ordering before the tag: a reorder/replay/drop is rejected
        // below even if the ciphertext is authentic.
        if (!isSealedFollowFrame(value)) {
          integrity = new PeerBridgeError('peer/follow-integrity', 'sealed follow frame expected', this.endpoint, { reason: 'missing-seal' })
          queue.length = 0; closed = true; notify(); socket.close(); return
        }
        if (value.seq !== sealedSeq + 1) {
          integrity = new PeerBridgeError('peer/follow-integrity', 'sealed follow frame is out of order or replayed', this.endpoint, { reason: 'sequence' })
          queue.length = 0; closed = true; notify(); socket.close(); return
        }
        try {
          value = openFollowFrame<PeerFollowFrame>(seal!.pairId, seal!.sealKey, streamId, value)
          sealedSeq = (frame.value as { seq: number }).seq
        } catch {
          integrity = new PeerBridgeError('peer/follow-integrity', 'sealed follow frame failed authentication', this.endpoint, { reason: 'tag' })
          queue.length = 0; closed = true; notify(); socket.close(); return
        }
      }
      queue.push({ streamId, type: frame.type, value })
      notify()
    }
    const onClose = (): void => {
      closed = true
      notify()
    }
    const isClosed = (): boolean => closed
    const onAbort = (): void => {
      closed = true
      notify()
      socket.close()
    }
    const openTimer = setTimeout(onAbort, 10_000).unref()
    const onOpen = (): void => {
      clearTimeout(openTimer)
      if (isClosed()) return
      try {
        socket.send(JSON.stringify({ type: 'open', streamId, endpoint, payload: { args: { request: sealing ? { ...request, sealed: true, sealStreamId: streamId } : request } } }))
        opened = true
      } catch {
        onAbort()
      }
    }
    socket.addEventListener('message', onMessage)
    socket.addEventListener('close', onClose)
    socket.addEventListener('open', onOpen)
    socket.addEventListener('error', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!signal.aborted) {
        if (integrity !== undefined) throw integrity
        const frame = queue.shift()
        if (frame === undefined) {
          if (isClosed()) {
            if (this.boundedFollow === true && openedSocket()) yield gapAfter(cursor, 'upstream-closed')
            if (!openedSocket()) throw this.unreachable(this.endpoint)
            return
          }
          await new Promise<void>((resolve) => { wake = resolve })
          continue
        }
        if (frame.type === 'item') {
          if (typeof frame.value !== 'object' || frame.value === null || !('type' in frame.value)) throw this.unreachable(this.endpoint)
          const value = frame.value as PeerFollowFrame
          if (value.type === 'gap' || value.type === 'end') { yield value; return }
          if ('cursor' in value) cursor = value.cursor
          try {
            yield value
          } finally {
            if (this.boundedFollow !== false && !isClosed() && !signal.aborted) {
              try { socket.send(JSON.stringify({ type: 'item', streamId, value: { type: 'ack', frame: ++frameNumber } })) } catch {
                onAbort()
              }
            }
          }
          continue
        }
        if (frame.type === 'error') {
          throw decodeFailure(frame.value, this.endpoint, this.deviceLabel(this.endpoint))
        }
        if (this.boundedFollow === true) yield gapAfter(cursor, 'upstream-closed')
        return
      }
    } finally {
      clearTimeout(openTimer)
      signal.removeEventListener('abort', onAbort)
      socket.removeEventListener('message', onMessage)
      socket.removeEventListener('close', onClose)
      socket.removeEventListener('open', onOpen)
      socket.removeEventListener('error', onAbort)
      socket.close()
      if (queue.length > 0) queue.length = 0
    }
  }

  /**
   * Stream frames with automatic reconnect and durable-hole repair.
   * @param request - target and window options.
   * @param signal - caller cancellation; the only way to stop a healthy stream.
   * @returns follow frames across reconnects; repair records precede the new snapshot.
   */
  async *follow(request: { readonly target: PeerTarget; readonly maxMessages?: number }, signal: AbortSignal): AsyncGenerator<PeerFollowFrame> {
    let lastCursor: number | undefined
    // Latest proven-quiet view of the target, from the newest snapshot/state
    // frame. A durable event invalidates it: the session just changed and the
    // last latch may already be stale.
    let settled = false
    let boundSession: string | undefined
    let attempt = 0
    let gapAttempts = 0
    let recovering = false
    let recoveryThrough = -1
    while (!signal.aborted) {
      let progressed = false
      let lost: PeerFollowGapFrame | undefined
      let transportFailure = false
      let atCapacity: PeerBridgeError | undefined
      try {
        for await (const frame of this.followOnce(request, signal)) {
          if (frame.type === 'gap') {
            lost = frame
            break
          }
          progressed = true
          if (frame.type === 'snapshot') {
            if (boundSession !== undefined && frame.target.sessionId !== boundSession) {
              yield { type: 'end', reason: 'target-detached' }
              return
            }
            boundSession = frame.target.sessionId
            settled = isSettledSnapshot(frame)
            if (recovering && frame.cursor < recoveryThrough) {
              throw new PeerBridgeError('peer/gap', 'The follow snapshot is older than the required repair cut.', this.endpoint)
            }
            if (lastCursor !== undefined) {
              const oldest = frame.records[0]?.seq ?? frame.cursor + 1
              if (oldest > lastCursor + 1) {
                const target = { kind: 'session' as const, sessionId: frame.target.sessionId }
                yield* this.repairForward(target, lastCursor, oldest, signal, recovering)
              }
            }
            lastCursor = Math.max(lastCursor ?? -1, frame.cursor)
            recovering = false
            recoveryThrough = -1
          } else if (frame.type === 'event') {
            if (frame.cursor > (lastCursor ?? -1)) gapAttempts = 0
            lastCursor = Math.max(lastCursor ?? -1, frame.cursor)
            settled = false
          } else if (frame.type === 'state') {
            lastCursor = Math.max(lastCursor ?? -1, frame.cursor)
            settled = frame.state.pendingAsks.length === 0
              && frame.state.activeDescendants === 0
              && frame.state.descendantsExact !== false
              && frame.state.latch === 'idle'
          }
          yield frame
          if (frame.type === 'end') return
        }
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof PeerBridgeError) {
          if (CALLER_TERMINAL_CODES.has(error.code)) throw error
          if (error.code === 'peer/unavailable' && error.details.reason === 'follow-capacity') {
            // The host is busy, not gone, and a refused open costs no rate
            // charge: wait for a free slot like any other reconnect.
            atCapacity = new PeerBridgeError(error.code, 'Peer follow is at capacity; back off before reopening.', this.endpoint, { reason: 'follow-capacity' })
          }
          if (error.code === 'peer/gap') lost = gapFromError(error.details.gap, lastCursor)
          if (error.code === 'peer/target-unreachable' || error.code === 'peer/target-error') transportFailure = true
        }
      }
      if (signal.aborted) return
      // A live generation that closes or times out is a transport loss even
      // though it already yielded frames; rotate to the next ranked address so
      // a follow survives the same failover as unary calls. A gap frame is
      // yielded by followOnce (not thrown), so this runs outside the catch.
      const transportGap = lost !== undefined
        && (lost.reason === 'upstream-closed' || lost.reason === 'idle-timeout' || lost.reason === 'open-timeout')
      if ((transportFailure || transportGap) && this.endpoints.length > 1) {
        const index = Math.max(0, this.endpoints.indexOf(this.endpoint))
        const next = this.endpoints[(index + 1) % this.endpoints.length]
        if (next !== undefined) this.endpoint = next
      }
      if (settled && lost !== undefined && SETTLED_GAP_REASONS.has(lost.reason)) {
        // A settled target whose generation reported a close/timeout: the
        // opening snapshot was complete and carried every record the target
        // has, so there is nothing left to repair. Report a normal end instead
        // of reopening (the cold-stream case where a host closes after the
        // opening snapshot). A plain stream completion still reconnects: newer
        // records may exist and only the next snapshot can reveal them.
        yield { type: 'end', reason: 'closed' }
        return
      }
      if (lost !== undefined || recovering) {
        recovering = true
        gapAttempts += 1
        if (lost !== undefined) {
          // Keep the highest cursor already folded: the reconnect snapshot is
          // the authority on any durable hole, and repairForward fills it when
          // the snapshot's oldest record is ahead of the cursor.
          recoveryThrough = Math.max(recoveryThrough, lost.toSeq ?? -1, lastCursor ?? -1)
          yield lost
        }
        if (gapAttempts > Math.min(this.maxReconnects ?? GAP_RECONNECT_LIMIT, GAP_RECONNECT_LIMIT)) {
          throw new PeerBridgeError('peer/gap', 'Peer follow could not repair history within the retry limit; retry following the same request.', this.endpoint)
        }
      }
      attempt = recovering ? gapAttempts : progressed ? 1 : attempt + 1
      if (this.maxReconnects !== undefined && attempt > this.maxReconnects) {
        throw atCapacity ?? this.unreachable(this.endpoint)
      }
      await delay(backoffDelay(this.backoff, attempt), signal)
    }
  }

  /**
   * Fill a durable hole between two cursors by paging backwards from the newer cut.
   * A hole the pages cannot prove contiguous emits `onWarning` with the missing range.
   * @param target - resolved peer target.
   * @param fromExclusive - last durable seq the caller already folded.
   * @param toExclusive - first durable seq the caller is about to receive.
   * @param signal - caller cancellation.
   * @param strict - refuse incomplete repair after an explicit gap.
   * @returns the missing records in ascending seq order.
   */
  async *repairForward(target: PeerTarget, fromExclusive: number, toExclusive: number, signal: AbortSignal, strict = false): AsyncGenerator<PeerFollowFrame> {
    const collected: PeerEventRecord[] = []
    let throughSeq = toExclusive - 1
    let hole: PeerRepairHole | undefined
    let pages = 0
    let complete = throughSeq <= fromExclusive
    while (pages < REPAIR_PAGE_LIMIT) {
      if (signal.aborted || throughSeq <= fromExclusive) break
      const value = await this.page({ target, throughSeq, maxMessages: this.pageSize }, signal)
      pages += 1
      if (value.records.length === 0) {
        complete = !value.hasMore
        hole = { from: fromExclusive + 1, to: throughSeq + 1 }
        break
      }
      for (const record of value.records) {
        if (record.seq > fromExclusive && record.seq < toExclusive) collected.push(record)
      }
      const oldest = value.records[0]?.seq
      if (oldest === undefined || oldest <= fromExclusive + 1 || !value.hasMore) {
        complete = true
        if (oldest !== undefined && oldest > fromExclusive + 1) hole = { from: fromExclusive + 1, to: oldest }
        break
      }
      throughSeq = oldest - 1
    }
    if (strict && !complete && !signal.aborted) throw new PeerBridgeError('peer/gap', 'Peer history repair exceeded its page limit.', this.endpoint)
    if (strict) hole = undefined
    if (!strict && hole === undefined && !signal.aborted && throughSeq > fromExclusive) {
      hole = { from: fromExclusive + 1, to: throughSeq + 1 }
    }
    if (hole !== undefined) this.options.onWarning?.(hole)
    collected.sort((left, right) => left.seq - right.seq)
    for (const record of collected) yield { type: 'event', record, cursor: record.seq }
  }

  private async rpc<T>(method: string, args: unknown, signal?: AbortSignal, namespace = 'peer'): Promise<T> {
    let last: unknown
    const timeoutMs = callTimeoutMs(namespace, method)
    for (const candidate of this.endpoints) {
      const limit = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)
      const attempt = limit === undefined ? signal : signal === undefined ? limit : AbortSignal.any([signal, limit])
      try {
        const value = await this.rpcAt<T>(candidate, method, args, attempt, namespace)
        this.endpoint = candidate
        noteEndpointHealth(candidate, true)
        try { this.options.onContact?.() } catch { /* contact bookkeeping must never fail a call */ }
        return value
      } catch (error) {
        if (limit?.aborted === true && signal?.aborted !== true && method !== 'handshake') {
          throw new PeerBridgeError(
            'peer/timeout',
            `${this.deviceLabel(candidate)} did not answer ${method} within ${String((timeoutMs ?? 0) / 1000)} seconds; it may be busy or frozen`,
            candidate,
            { endpoint: candidate, device: this.deviceLabel(candidate), method },
          )
        }
        if (!isTransportFailure(error)) throw error
        last = error
        noteEndpointHealth(candidate, false)
        if (signal?.aborted === true) throw error
        if (isEffectfulCall(namespace, method) && !transportFailureNeverSent(error)) {
          throw new PeerBridgeError(
            'peer/result-unknown',
            `${this.deviceLabel(candidate)} may have received ${method}; the result is unknown and the call was not retried`,
            candidate,
            { endpoint: candidate, device: this.deviceLabel(candidate), method },
          )
        }
      }
    }
    throw last instanceof Error ? last : this.unreachable(this.endpoint)
  }

  /**
   * Call one method on a different Typert namespace over the same carrier.
   * Used by the native remote-execution tools (`peer.exec.*`), which ride the
   * same pairing credential, seal, and endpoint failover as `peer.*`.
   * @param namespace - wire namespace, e.g. `peer.exec`.
   * @param method - method export name.
   * @param request - the method's business request.
   * @param signal - caller cancellation.
   * @returns the decoded value.
   */
  callNamespace<T>(namespace: string, method: string, request: unknown, signal?: AbortSignal): Promise<T> {
    return this.rpc<T>(method, request, signal, namespace)
  }

  private async rpcAt<T>(target: string, method: string, args: unknown, signal?: AbortSignal, namespace = 'peer'): Promise<T> {
    const endpoint = `${target}/api/${namespace}/${method}`
    const envelope = {
      type: 'client-request',
      rpcId: `peer-${randomToken()}`,
      method: `${namespace}/${method}`,
      // SRC-derived host descriptors name the business parameter `request`;
      // a method with no parameters takes an empty args object instead.
      payload: { args: args === undefined ? {} : { request: args } },
    }
    const seal = this.options.seal
    const path = new URL(endpoint).pathname
    if (seal === undefined) {
      const authorization = this.headers.authorization ?? this.headers.Authorization
      if (authorization !== undefined && target.startsWith('http:') && !isTrustedPlainEndpoint(target)) {
        const device = this.deviceLabel(target)
        throw new PeerBridgeError(
          'peer/unsealed-lan',
          `${device} needs the pair seal for plain-HTTP calls; update the peer or use HTTPS`,
          target,
          { endpoint: target, device },
        )
      }
    }
    let response: Response
    try {
      if (seal !== undefined) {
        const authorization = this.headers.authorization ?? this.headers.Authorization
        const localEndpoints = this.options.localEndpoints === undefined ? undefined : await this.options.localEndpoints()
        const localPort = await this.resolveLocalPort()
        const sealed = buildSealedRequest({
          pairId: seal.pairId,
          sealKey: seal.sealKey,
          ...(authorization === undefined ? {} : { authorization }),
          envelope,
          method: 'POST',
          path,
          ...(localEndpoints === undefined ? {} : { endpoints: localEndpoints }),
          ...(localPort === undefined ? {} : { port: localPort }),
        })
        const headers = { ...this.headers }
        delete headers.authorization
        delete headers.Authorization
        response = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: { ...headers, ...sealed.headers },
          body: sealed.body,
          ...(signal === undefined ? {} : { signal }),
        })
      } else {
        response = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...this.headers },
          body: JSON.stringify(envelope),
          ...(signal === undefined ? {} : { signal }),
        })
      }
    } catch (error) {
      throw this.unreachable(target, error)
    }
    if (!response.ok) {
      let refusal: Record<string, unknown> | undefined
      try {
        const parsed: unknown = await response.json()
        refusal = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
      } catch {
        refusal = undefined
      }
      const device = typeof refusal?.device === 'string' ? refusal.device : this.deviceLabel(target)
      if (refusal?.code === 'peer/remote-off') {
        throw new PeerBridgeError('peer/remote-off', `Remote connection is off on ${device}`, target, { device })
      }
      if (response.status >= 500) {
        throw new PeerBridgeError('peer/target-error', `${device} answered with an error`, target, {
          endpoint: target, device, status: response.status,
        })
      }
      if (response.status === 401 || refusal?.code === 'peer/wrong-key') {
        throw new PeerBridgeError('peer/wrong-key', `${device} does not accept this device's key. Pair again.`, target, {
          endpoint: target, device,
        })
      }
      if (response.status >= 400 && response.status < 500) {
        const code = typeof refusal?.code === 'string' ? refusal.code : 'gateway/bad-request'
        const message = typeof refusal?.error === 'string'
          ? refusal.error
          : `peer ${method} failed over HTTP ${String(response.status)}`
        throw new PeerBridgeError(code, message, target, { status: response.status, endpoint: target })
      }
      throw new PeerBridgeError('peer/target-unreachable', `${device} is offline or not reachable`, target, { endpoint: target, device })
    }
    let body: {
      readonly result?: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }
      readonly endpoints?: unknown
    }
    try {
      const raw: unknown = await response.json()
      body = (seal === undefined
        ? raw
        : openSealedResponse(seal.pairId, seal.sealKey, 'POST', path, raw)) as typeof body
    } catch (error) {
      throw this.unreachable(target, error)
    }
    if (Array.isArray(body?.endpoints)) {
      const learned = body.endpoints
        .filter((entry): entry is { readonly url: string } => entry !== null && typeof entry === 'object' && typeof (entry as { url?: unknown }).url === 'string')
        .map(entry => ({ url: entry.url, kind: endpointKindOf(entry.url) }))
      if (learned.length > 0) {
        const urls = learned.map(entry => entry.url)
        const merged = [...urls, ...this.endpoints.filter(url => !urls.includes(url))]
        // `target` just answered, so it stays first: re-ranking by family alone
        // would send the next call to a blocked address and its connect timeout.
        noteEndpointHealth(target, true)
        this.endpoints = orderEndpoints(target, merged)
        try { await this.options.onPeerEndpoints?.(learned) } catch { /* learning must not fail a call */ }
      }
    }
    const result = body?.result
    if (result?.ok !== true && result?.ok !== false) {
      throw new PeerBridgeError('gateway/internal', `peer ${method} returned no result envelope`, target, { reason: 'missing-result-envelope' })
    }
    if (result.ok) return result.value
    throw decodeFailure(result.error, target, this.deviceLabel(target))
  }

  /** Human label for the peer used in rule 7 messages. */
  private deviceLabel(target: string): string {
    return this.options.peerName ?? target
  }

  /** Raise the caller-side unreachable failure with its transport cause. */
  private unreachable(target: string, cause?: unknown): PeerBridgeError {
    const device = this.deviceLabel(target)
    const error = new PeerBridgeError('peer/target-unreachable', `${device} is offline or not reachable`, target, { endpoint: target, device })
    if (cause !== undefined) (error as { cause?: unknown }).cause = cause
    return error
  }

  /** Resolve the plain listener port, whether given as a number or a provider. */
  private async resolveLocalPort(): Promise<number | undefined> {
    const port = this.options.localPort
    if (typeof port === 'function') return await port()
    return port
  }

  /** Obtain one sealed, single-use, time-limited WebSocket upgrade proof. */
  private async wsProof(path: string, signal: AbortSignal): Promise<string> {
    const seal = this.options.seal
    if (seal === undefined) {
      throw new PeerBridgeError('peer/follow-unsealed-lan', 'plain-HTTP follow needs the pair seal; update the peer or use HTTPS', this.endpoint)
    }
    const device = this.deviceLabel(this.endpoint)
    const localEndpoints = this.options.localEndpoints === undefined ? undefined : await this.options.localEndpoints()
    const localPort = await this.resolveLocalPort()
    const payload = {
      path,
      ...(localEndpoints === undefined ? {} : { endpoints: localEndpoints }),
      ...(localPort === undefined ? {} : { port: localPort }),
    }
    const envelope = sealEnvelope(
      seal.sealKey,
      JSON.stringify(payload),
      requestAad('POST', '/api/connections/pair/ws-proof', seal.pairId),
    )
    let response: Response
    try {
      response = await this.fetchImpl(`${this.endpoint.replace(/\/+$/u, '')}/api/connections/pair/ws-proof`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-enpoi-pair-id': seal.pairId,
          'x-enpoi-pair-sealed': '1',
        },
        body: JSON.stringify(envelope),
        signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
      })
    } catch (error) {
      throw this.unreachable(this.endpoint, error)
    }
    if (!response.ok) {
      const refusal = await response.json().catch(() => undefined) as { code?: unknown; device?: unknown } | undefined
      if (response.status === 401) {
        throw new PeerBridgeError('peer/wrong-key', `${device} does not accept this device's key. Pair again.`, this.endpoint, {
          endpoint: this.endpoint, device,
        })
      }
      if (response.status === 403) {
        if (refusal?.code === 'peer/remote-off') {
          const named = typeof refusal.device === 'string' ? refusal.device : device
          throw new PeerBridgeError('peer/remote-off', `Remote connection is off on ${named}`, this.endpoint, { device: named })
        }
        throw new PeerBridgeError('peer/forbidden', `Action not permitted: ${path}`, this.endpoint, { endpoint: this.endpoint, denied: path })
      }
      if (response.status === 404) {
        throw new PeerBridgeError('peer/follow-needs-update', `Update ${device}`, this.endpoint, { endpoint: this.endpoint, device })
      }
      if (response.status >= 500) {
        throw new PeerBridgeError('peer/target-error', `${device} answered with an error`, this.endpoint, {
          endpoint: this.endpoint, device, status: response.status,
        })
      }
      throw new PeerBridgeError('gateway/bad-request', `peer ws-proof failed over HTTP ${String(response.status)}`, this.endpoint, {
        status: response.status, endpoint: this.endpoint,
      })
    }
    const parsed = await response.json().catch(() => undefined) as { ok?: unknown; proof?: unknown } | undefined
    if (parsed?.ok !== true || typeof parsed.proof !== 'string') {
      throw new PeerBridgeError('peer/follow-needs-update', `Update ${device}`, this.endpoint, { endpoint: this.endpoint, device })
    }
    return parsed.proof
  }

  private muxUrl(): string {
    const url = new URL(this.endpoint)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.pathname = '/api/remote.mux'
    url.search = ''
    return url.toString()
  }
}

function gapAfter(cursor: number | undefined, reason: PeerFollowGapFrame['reason'] = 'sequence-discontinuity'): PeerFollowGapFrame {
  return { type: 'gap', fromSeq: cursor === undefined ? null : cursor + 1, toSeq: null, reason, resync: 'refollow-and-page' }
}

function gapFromError(wire: unknown, cursor: number | undefined): PeerFollowGapFrame {
  const gap = gapAfter(cursor)
  if (typeof wire !== 'object' || wire === null || !('type' in wire) || wire.type !== 'gap') return gap
  const fromSeq = 'fromSeq' in wire && typeof wire.fromSeq === 'number' && Number.isSafeInteger(wire.fromSeq) ? wire.fromSeq : gap.fromSeq
  const toSeq = 'toSeq' in wire && typeof wire.toSeq === 'number' && Number.isSafeInteger(wire.toSeq) ? wire.toSeq : null
  return { ...gap, fromSeq, toSeq }
}

/**
 * Whether an opening snapshot already proves the target is quiet: a complete
 * window (no earlier records pending), no pending ask, no live descendant and
 * an idle latch. A generation that closes after such a snapshot is finished
 * rather than broken, so the follow reports a normal end instead of repairing
 * a stream with nothing left to deliver.
 * @param frame - the newest opening snapshot.
 * @returns true when the target is provably settled.
 */
function isSettledSnapshot(frame: Extract<PeerFollowFrame, { type: 'snapshot' }>): boolean {
  const state = frame.state
  return frame.hasMore === false
    && state.pendingAsks.length === 0
    && state.activeDescendants === 0
    && state.descendantsExact !== false
    && state.latch === 'idle'
}

/** Gap reasons that a settled snapshot makes terminal (no history can be missing). */
const SETTLED_GAP_REASONS: ReadonlySet<PeerFollowGapFrame['reason']> = new Set([
  'upstream-closed',
  'idle-timeout',
  'lifetime-limit',
])

/** Consecutive-failure score per endpoint; lower is healthier, shared across short-lived clients. */
const ENDPOINT_HEALTH = new Map<string, number>()

function endpointHealth(endpoint: string): number {
  return ENDPOINT_HEALTH.get(endpoint) ?? 0
}

/** Nudge one endpoint's health: success clears it, failure increments it. */
function noteEndpointHealth(endpoint: string, ok: boolean): void {
  const next = ok ? 0 : Math.min(endpointHealth(endpoint) + 1, 8)
  if (next === 0) ENDPOINT_HEALTH.delete(endpoint)
  else ENDPOINT_HEALTH.set(endpoint, next)
}

/**
 * Dial order: the preferred address first, the rest by transport family, and
 * addresses that recently failed after the healthy ones (stable sort).
 */
function orderEndpoints(preferred: string, endpoints: readonly string[]): string[] {
  const ranked = rankConnectionEndpoints(endpoints.map(url => ({ url, kind: endpointKindOf(url) }))).map(entry => entry.url)
  const ordered = ranked.includes(preferred) ? [preferred, ...ranked.filter(url => url !== preferred)] : ranked
  return ordered.sort((left, right) => endpointHealth(left) - endpointHealth(right))
}

/** Whether a thrown failure means this endpoint did not answer, so the next may. */
function isTransportFailure(error: unknown): boolean {
  if (!(error instanceof PeerBridgeError)) return true
  return error.code === 'peer/target-unreachable' || error.code === 'gateway/internal'
}

/** Whether a plain-HTTP endpoint is already encrypted (Tailscale) or local (loopback). */
function isTrustedPlainEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint)
    if (url.protocol !== 'http:') return false
    const host = url.hostname.toLowerCase()
    return isLoopbackHostname(host) || isTailnetHostname(host)
  } catch {
    return false
  }
}

/** Raise the caller-side unreachable failure with its transport cause. */
export function unreachable(endpoint: string, cause?: unknown): PeerBridgeError {
  const error = new PeerBridgeError('peer/target-unreachable', `${endpoint} is offline or not reachable`, endpoint, { endpoint })
  if (cause !== undefined) (error as { cause?: unknown }).cause = cause
  return error
}

/** Restore one structured peer failure from the wire envelope. */
function decodeFailure(value: unknown, endpoint: string, device: string): PeerBridgeError {
  if (typeof value !== 'object' || value === null) {
    return new PeerBridgeError('peer/target-unreachable', `${device} is offline or not reachable`, endpoint, { endpoint, device })
  }
  const record = value as Record<string, unknown>
  const rawCode = typeof record.code === 'string' ? record.code : 'gateway/internal'
  const raw = typeof record.message === 'string' ? record.message : 'peer call failed'
  const details = typeof record.details === 'object' && record.details !== null
    ? record.details as Readonly<Record<string, unknown>>
    : {}
  const code = rawCode === 'remote-access/denied' ? 'peer/forbidden' : rawCode
  return new PeerBridgeError(code, rule7Message(code, raw, details, device), endpoint, details)
}

/** Rule 7 user-facing text for the closed peer failure vocabulary. */
function rule7Message(code: string, raw: string, details: Readonly<Record<string, unknown>>, device: string): string {
  switch (code) {
    case 'peer/target-unreachable': return `${device} is offline or not reachable`
    case 'peer/target-error': return `${device} answered with an error`
    case 'peer/wrong-key': return `${device} does not accept this device's key. Pair again.`
    case 'peer/not-paired': return `${device} no longer has this pairing`
    case 'peer/version-skew': return raw.startsWith('Update ') ? raw : `Update ${device}`
    case 'peer/remote-off': return `Remote connection is off on ${device}`
    case 'peer/forbidden': {
      const permission = typeof details.denied === 'string' ? details.denied
        : typeof details.action === 'string' ? details.action
          : typeof details.reason === 'string' ? details.reason : undefined
      if (raw !== '' && raw !== 'peer call failed' && raw !== 'forbidden' && !raw.startsWith('remote access:')) return raw
      return permission === undefined ? 'Action not permitted' : `Action not permitted: ${permission}`
    }
    default: return raw
  }
}

function defaultWebSocket(url: string, headers?: Readonly<Record<string, string>>): PeerWebSocket {
  const ctor = Reflect.get(globalThis, 'WebSocket') as
    | (new (url: string, options?: { headers?: Readonly<Record<string, string>> }) => PeerWebSocket)
    | undefined
  if (ctor === undefined) throw new Error('peer client: no global WebSocket; inject one through PeerClientOptions.webSocket')
  // Node's built-in WebSocket accepts per-connection headers as its second
  // argument; a browser WebSocket ignores an options object it cannot honor.
  // Without the bearer the host refuses the follow upgrade ('peer authentication
  // failed'), which surfaced as a queued prompt that could never be followed.
  return headers === undefined || Object.keys(headers).length === 0 ? new ctor(url) : new ctor(url, { headers })
}

function messageText(event: unknown): string | undefined {
  if (typeof event === 'string') return event
  if (typeof event !== 'object' || event === null) return undefined
  const data = Reflect.get(event, 'data') as unknown
  if (typeof data === 'string') return data
  if (data instanceof Uint8Array) return new TextDecoder().decode(data)
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data))
  return undefined
}

function randomToken(): string {
  return globalThis.crypto.randomUUID()
}

function backoffDelay(backoff: PeerBackoff, attempt: number): number {
  const scaled = backoff.initialMs * backoff.factor ** Math.max(0, attempt - 1)
  return Math.min(backoff.maxMs, Math.round(scaled))
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
