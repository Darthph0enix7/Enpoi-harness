/**
 * Device-to-device peer API contract (doc 69 P2).
 *
 * One closed, narrow vocabulary shared by the serving side (a host that exposes
 * paired sessions) and the calling side (a device that drives, observes, and
 * answers them): the seven `peer.*` endpoint payloads, the pairing-file schema,
 * the execution-state latch and its degraded derivation, exposure, participant
 * attribution, and the error codes. Method names are fixed; every peer call
 * resolves through the target's pairing file and maps to `session.*` calls
 * behind a closed dispatch table, never by method-name pass-through.
 *
 * @module @deepseek-ai/dsh-api-peer/types
 */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionDigestValue, SessionRequestSnapshotValue } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions/types'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { PeerApprovalQuestion, PeerExecPolicy } from './remote-exec/types.ts'

/**
 * Native remote-execution (`peer.exec.*`) wire types are re-exported through
 * this public type subpath so the Typert generator can resolve every Remote
 * boundary type from a non-wildcard package export.
 */
export type * from './remote-exec/types.ts'
export type {
  ConnectionEndpoint,
  ConnectionTransport,
  ConnectionsEvent,
  ConnectionsPairView,
  PendingJoin,
} from '@deepseek-ai/dsh-connections-contract'

/**
 * Protocol generation of the peer API. A handshake whose `protocolVersion`
 * differs is rejected with `peer/version-skew`; the runtime constant lives in
 * the serving package entry, this literal type is the contract.
 */
export type PeerProtocolVersion = 1

/** Deterministic pairing alias; the `alias` half of a `device:alias` address. */
export type PeerAlias = Branded<'PeerAlias'>

/** Host-minted identity of one pending ask exposed to a peer call. */
export type PeerAskId = Branded<'PeerAskId'>

/** Logical device name (hostname or tailnet name); the `device` half of `device:alias`. */
export type PeerDeviceName = string

/** Caller-minted prompt identity, deduplicating one admitted peer turn. */
export type PeerRequestId = Branded<'peer-request-id'>

/**
 * The *control* scope a pairing grants its peer's agents. `answer-only` narrows
 * the pair to dialogue plus asks and terminals; `debug` is the historical name
 * for full control (settings, models, sessions, follow, asks, exec, sync) and
 * is kept on the wire for compatibility with older peers. It no longer implies
 * transparency: the separate per-pair `debug` flag gates the transparency read
 * surfaces (digest, snapshot/raw bodies, diagnostics, child streams, assistant
 * stream extras), defaulting off.
 */
export type PeerExposure = 'answer-only' | 'debug'

/**
 * Participant attribution stamped on every peer-originated durable record
 * (doc 69 §11). Structurally assignable to `ParticipantTag` from
 * `@deepseek-ai/dsh-llm` with `kind: 'peer'`; the host writes it into the
 * message `source.participant`.
 */
export interface PeerParticipant {
  readonly kind: 'peer'
  readonly name: string
  readonly device?: PeerDeviceName
  /**
   * Optional caller session id (the requesting agent's own chat). Carried on
   * the durable prompt attribution so a forwarded approval can name the
   * requesting agent's session. Optional and ignored by older hosts.
   */
  readonly sessionId?: string
  /**
   * Hop count the host stamps on the durable user message it admits for this
   * prompt. A forwarding bridge reads it back and sends `hopCount + 1`, so a
   * configured `runawayCeiling` counts real agent-to-agent hops.
   */
  readonly hopCount?: number
}

/** Who acted, including local humans, for the participant-action records a peer stream carries. */
export type PeerActor =
  | PeerParticipant
  | { readonly kind: 'human'; readonly name: string; readonly device?: PeerDeviceName }

/** One inbound prompt part. P2 admits text only; attachments stay a later addition. */
export interface PeerPromptTextPart {
  readonly type: 'text'
  readonly text: string
}

/** Every prompt part a peer may send in P2. */
export type PeerPromptContentPart = PeerPromptTextPart

/**
 * Address a peer call resolves through the target's pairing file. An explicit
 * session id is accepted only when some pairing maps it; ambient addressing
 * ("the session I am working in") is rejected by design (doc 69 §8).
 */
export type PeerTarget =
  | { readonly kind: 'alias'; readonly alias: PeerAlias }
  | { readonly kind: 'session'; readonly sessionId: SessionId }

/** The pairing and session a peer call resolved to, echoed on every response. */
export interface PeerTargetResolved {
  readonly device: PeerDeviceName
  readonly sessionId: SessionId
  /** The pairing's control scope; `debug` is the full-control value. */
  readonly exposure: PeerExposure
  /** Whether the transparency surfaces (digest, snapshot, child streams) are enabled for this pair. */
  readonly debug?: boolean
  readonly alias?: PeerAlias
}

/**
 * Authoritative aggregate execution state of one session (doc 69 §8
 * correction 3). `waiting_approval` also covers pending user questions: either
 * ask kind means a human must act before the turn can proceed.
 */
export type PeerLatch = 'running' | 'waiting_approval' | 'waiting_subagents' | 'idle'

/**
 * Structured turn failure carried verbatim from the target's durable
 * `turn/end{reason:'error'|'aborted'}` (doc 69 §12.1) so a peer sees the same
 * record the target UI renders.
 */
export interface PeerTurnError {
  readonly code: string
  readonly message: string
  readonly provider?: string
  readonly model?: string
}

/** One turn terminal with its durable reason, at the event time it committed. */
export interface PeerTurnTerminal {
  readonly turn: number
  readonly reason: 'completed' | 'aborted' | 'blocked' | 'error' | 'max-tokens' | 'interrupted'
  readonly at: number
  readonly error?: PeerTurnError
  /** The route that produced this turn's output, folded from the durable stream; absent when no model answered. */
  readonly ran?: PeerTurnModelReport
  /**
   * Set to `budget` only when the host's ceiling watcher stopped this turn.
   * The classification comes from the durable cancel marker, so it survives a
   * restart; a human or peer cancel of an over-budget turn is never stamped.
   */
  readonly stop?: 'budget'
}

/**
 * The model that actually answered one turn. With a rolling chain this can
 * differ from the selection: `model` is the route that produced the final
 * output and `hops` counts the failed routes tried before it in the same turn.
 */
export interface PeerTurnModelReport {
  readonly provider: string
  readonly model: string
  readonly chain?: string
  readonly hops: number
  readonly usage?: PeerTokenUsage
}

/** Token totals in the host's four disjoint buckets. The harness has no billing data, so cost is never reported. */
export interface PeerTokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
}

/** Why one route in a chain was left; closed vocabulary, never provider prose. */
export type PeerModelHopReason = 'rate-limit' | 'error' | 'cooldown' | 'unavailable'

/**
 * Payload of the synthetic `model-hop` record the peer stream carries (all
 * exposures). Derived from the durable chain-failure records; it never carries
 * provider messages, URLs, or request ids.
 */
export interface PeerModelHopData {
  readonly from: { readonly provider: string; readonly model: string }
  /** The next route tried; absent when the chain was exhausted. */
  readonly to?: { readonly provider: string; readonly model: string }
  readonly reason: PeerModelHopReason
  readonly chain?: string
  readonly at: number
}

/** One model selection in the target's own routing vocabulary (doc 69 §10.3). */
export interface PeerModelSelection {
  readonly provider: string
  readonly model: string
  readonly chain?: string
  readonly reasoningEffort?: string
}

/** One durable participant action the peer stream surfaces (doc 69 §11.2). */
export interface PeerParticipantAction {
  readonly action: 'prompt' | 'steer' | 'cancel' | 'interrupt' | 'queue-edit' | 'answer' | 'model-change' | 'create' | 'attach'
  readonly actor: PeerActor
  readonly at: number
  readonly detail?: string
}

/** Actual origin of a child-forwarded or plan-review ask. */
export interface PeerAskOrigin {
  readonly kind: 'child' | 'plan'
  /** Session that produced the ask (child session, or root for plan review). */
  readonly sessionId: string
  /** Correlated tool call at the origin session. */
  readonly callId?: string
  /** Origin agent label (subagent descriptor). */
  readonly label?: string
  /** Delegation depth for a child ask. */
  readonly depth?: number
}

/** Who started the chat or sent its current query. */
export interface PeerRequester {
  readonly kind: 'user' | 'agent'
  /** Requesting agent's own session id, when the caller supplied it. */
  readonly sessionId?: string
  /** Requesting device (pairing alias or device name), when an agent asked. */
  readonly device?: string
}

/** One ask a peer may answer, correlated by the host-minted `askId`. */
export type PeerPendingAsk =
  | {
    readonly kind: 'approval'
    readonly askId: PeerAskId
    readonly toolName: string
    readonly callId?: string
    readonly reason?: string
    /** Full redacted command for a bash ask, when correlated. */
    readonly command?: string
    /** Redacted file path for a write/edit ask, when correlated. */
    readonly path?: string
    /** Working folder of the asking session, when known. */
    readonly cwd?: string
    /** Short redacted summary derived from the trusted tool-call log, when correlated. */
    readonly summary?: string
    /** Outcomes the hub may return for this approval ask. */
    readonly choices?: readonly PeerApprovalOutcome[]
    /** Live job binding at ask creation, when the session is job-bound. */
    readonly jobId?: string
    readonly fence?: number
    readonly origin?: PeerAskOrigin
    /** True when this request really needs the user (destructive, outside area, credentials, stick). */
    readonly needsUser?: boolean
    /** Short reason the request needs the user, when `needsUser` is true. */
    readonly needsUserReason?: string
    /** Who started the chat or sent its current query. */
    readonly requester?: PeerRequester
    readonly since: number
  }
  | {
    readonly kind: 'question'
    readonly askId: PeerAskId
    readonly questions: readonly PeerApprovalQuestion[]
    /** Live job binding at ask creation, when the session is job-bound. */
    readonly jobId?: string
    readonly fence?: number
    readonly origin?: PeerAskOrigin
    /** True when this request really needs the user (credentials, destructive confirmation, plan review). */
    readonly needsUser?: boolean
    /** Short reason the request needs the user, when `needsUser` is true. */
    readonly needsUserReason?: string
    /** Who started the chat or sent its current query. */
    readonly requester?: PeerRequester
    readonly since: number
  }

/** Retained peer ask. `answeredBy` records a committed decision, not a resumed turn. */
export type PeerAskRecord = PeerPendingAsk & {
  readonly alias: PeerAlias
  readonly sessionId: SessionId
  readonly instanceId: string
  readonly createdAt: number
  readonly state: 'pending' | 'answered' | 'expired' | 'cancelled'
  readonly settledAt?: number
  readonly settlementReason?: 'host-restarted' | 'local-answer' | 'local-cancelled' | 'park-timeout' | 'generation-ended'
  readonly answeredBy?: {
    readonly requestId: PeerRequestId
    readonly payloadHash: string
    /** True only when the answering agent asserted the user confirmed a `needsUser` ask. */
    readonly userConfirmed?: boolean
    /** Who answered (peer participant or local human). */
    readonly actor?: PeerActor
  }
  /**
   * Human-readable choice when the target device's own UI answered first.
   * Present with `settlementReason: 'local-answer'` so a losing peer answer
   * can report exactly what the operator chose instead.
   */
  readonly localAnswer?: {
    readonly choice: string
    /** Who answered (local owner or a full-access paired device's owner). */
    readonly actor?: PeerActor
    /** True when the answer came from a human surface (owner overlay). */
    readonly userConfirmed?: boolean
  }
}

/** `peer.asks` selects the alias's current session or one of its retained bindings. */
export interface PeerAsksRequest {
  readonly alias: PeerAlias
  readonly sessionId?: SessionId
}

/** Bounded ask journal view, oldest first. */
export interface PeerAsksValue {
  readonly instanceId: string
  readonly asks: readonly PeerAskRecord[]
}

/** `peer.approvals` request: pending session asks across chats for a full-access pairing. */
export interface PeerApprovalsRequest {
  readonly alias: PeerAlias
}

/** One pending session ask as the owner's approval surfaces render it. */
export interface PeerSessionApprovalView {
  readonly askId: string
  readonly kind: 'approval' | 'question'
  readonly caller: string
  readonly createdAt: number
  readonly sessionId: string
  readonly device?: string
  readonly requester?: PeerRequester
  readonly needsUser: boolean
  readonly reason?: string
  readonly needsUserReason?: string
  readonly toolName?: string
  readonly command?: string
  readonly path?: string
  readonly cwd?: string
  readonly summary?: string
  readonly questions?: readonly PeerApprovalQuestion[]
}

/** `peer.approvals` value: pending session asks across chats, oldest first. */
export interface PeerApprovalsValue {
  readonly instanceId: string
  readonly approvals: readonly PeerSessionApprovalView[]
}

/** Independent stop request, execution observations, and confidence. */
export interface PeerStopIntent {
  readonly requestedAt?: number
  readonly keepInbox: true
  readonly turnState: PeerLatch | 'unknown'
  readonly activeDescendants: number
  readonly descendantsExact: boolean
  readonly inFlightTools?: number
  readonly quiescence: 'confirmed' | 'observed' | 'unknown'
}

/** `peer.waitQuiescent` observes a pinned alias until idle or the deadline. */
export interface PeerWaitQuiescentRequest {
  readonly alias: PeerAlias
  readonly timeoutMs: number
}

/** Bounded poll result; it does not certify termination. */
export interface PeerWaitQuiescentValue {
  readonly observation: 'observed'
  readonly timedOut: boolean
  readonly last?: PeerStateValue
}

/**
 * Aggregate execution state a peer observes instead of crawling child streams.
 * `source` says whether a host-owned latch produced it or whether it was
 * derived from the durable stream; `descendantsExact` is false when derivation
 * cannot prove descendant liveness (quiet children stay parent-invisible).
 */
export interface PeerExecutionState {
  readonly latch: PeerLatch
  readonly since: number
  readonly source: 'host-latch' | 'derived'
  readonly activeDescendants: number
  readonly descendantsExact: boolean
  readonly pendingAsks: readonly PeerPendingAsk[]
  /** Stop observations are supplied by the host, not a standalone latch fold. */
  readonly stopIntent?: PeerStopIntent
  readonly lastTurnEnd?: PeerTurnTerminal
  readonly lastParticipantAction?: PeerParticipantAction
  /**
   * The Session's current model selection (what the next request is configured
   * to run). The route that actually produced the last turn is
   * `lastTurnEnd.ran`; a rolling chain can make the two differ.
   */
  readonly model?: PeerModelSelection
  /** Session token totals from the durable usage projection; absent when none is recorded. */
  readonly usage?: PeerTokenUsage
  /**
   * The session's token ceiling and whether it was reached; absent without a
   * ceiling. `metered` is true only when the durable `tokenUsage` projection
   * was actually read for this session: with a ceiling but no readable usage
   * the host reports `{ usedTokens: 0, exceeded: false, metered: false }`
   * instead of claiming the ceiling is enforced. A host without the usage seam
   * refuses a create that asks for a ceiling (`peer/forbidden` reason
   * `budget-unmetered`).
   */
  readonly budget?: {
    readonly maxTotalTokens: number
    readonly usedTokens: number
    readonly exceeded: boolean
    readonly metered: boolean
  }
  /**
   * Newest chain hops the fold retains (bounded; see `RECENT_MODEL_HOPS_LIMIT`),
   * oldest first. Hops older than the window stay available as durable
   * `model-hop` records through `peer.follow`/`peer.page`.
   */
  readonly recentModelHops?: readonly PeerModelHopData[]
}

/**
 * One durable event as the peer wire carries it. `seq` is the durable position
 * of the source event; a derived record such as `model-hop` shares the seq of
 * the event it was projected from, so a `debug` window can carry two records at
 * one position (the raw failure and its synthetic hop).
 */
export interface PeerEventRecord {
  readonly seq: SessionSeq
  readonly time: number
  readonly type: string
  readonly data: JsonValue
}

/**
 * A capability the serving host advertises in its handshake. The union is the
 * full contract; a host advertises the subset it serves, and the serving
 * package's capability ledger marks each member served or planned. A peer must
 * not assume an unadvertised capability (for example `assistant-stream`, which
 * `peer.follow` serves only under `debug` exposure and opt-in).
 */
export type PeerCapability =
  | 'state-latch'
  | 'derived-latch'
  | 'assistant-stream'
  | 'answer-routing'
  | 'runaway-ceiling'
  | 'session-create'
  /** `peer.models`: policy-filtered provider/model/chain discovery. Served only when a routing service exists. */
  | 'model-discovery'
  /** `peer.create` accepts routing fields, evaluated against the pairing's `routing` policy. */
  | 'model-routing-at-create'
  /** `peer.selectModel`: idle-only switch between tasks. Served only when a routing service exists. */
  | 'model-switch'
  /** Turn terminals carry the model that ran and `model-hop` records are streamed. */
  | 'model-attribution'
  /**
   * `peer.create` accepts `maxTotalTokens`; the host stops the session at the
   * ceiling. Advertised only while the host can read the durable `tokenUsage`
   * projection (the token-meter service); a host without it refuses a create
   * that needs a ceiling.
   */
  | 'token-ceiling'
  /** `peer.create` accepts optional `requestId` for deterministic session creation and payload-bound idempotency. */
  | 'create-receipts'
  /** `peer.prompt` persists payload-bound write-ahead receipts and rejects changed-payload reuse. */
  | 'prompt-receipts'
  /** `peer.receipt` queries durable create/prompt receipts and host-derived prompt dispositions. */
  | 'input-disposition'
  /** Pairing `create.freshOnly` rejects caller-supplied session ids and non-receipt reuse. */
  | 'fresh-only-create'
  /** `peer.create` and `peer.jobUpdate` persist and enforce bounded non-secret job bindings. */
  | 'job-binding'
  /** Worker `peer.create` and `peer.ready` attest the effective profile identity when mounted. */
  | 'profile-identity'
  /** Worker active-root capacity: configurable cap with atomic reservation and structured refusals. */
  | 'worker-capacity'
  /** `peer.ready` reports authenticated readiness, missing capabilities, and runtime identity. */
  | 'ready'
  /** `peer.result`/`peer.resultFetch`: lossless final result manifest bound to an accepted prompt. */
  | 'job-result'
  /** `peer.prompt` accepts `mode:'steer'` only while an active step is running. */
  | 'prompt-steer'
  /** `peer.interrupt` stops current work without dropping queued input or revoking the job. */
  | 'interrupt'
  /** `peer.progress` exposes a bounded committed tool/assistant/todo snapshot. */
  | 'progress-projection'
  /** `peer.health` exposes bounded route/MCP counts without raw diagnostics. */
  | 'health'
  /** `peer.exportList` and `peer.exportFetch` serve bounded, symlink-safe reads from the session export root. */
  | 'export-root'
  /** `peer.handshake` computes `schemaDigest` from method names plus request and response wire fields. */
  | 'shape-digest'
  | 'durable-asks'
  | 'ask-idempotent-answer'
  /** `peer.approvals` lists pending session asks across chats for a full-access pairing; `peer.answer` accepts `userConfirmed`. */
  | 'session-approvals'
  | 'stop-intent'
  /** `peer.cancel` can discard pending prompts admitted by the authenticated pairing. */
  | 'cancel-drop-queued'
  | 'wait-quiescent'
  | 'bounded-follow'
  | 'follow-gap-frames'
  /** `peer.follow` seals every item frame with the pair key when `request.sealed` is set (plain-HTTP LAN). */
  | 'sealed-follow'
  | 'ws-proof'
  /** `peer.debug*` read surface: digest, request snapshot, diagnostics, and child-stream follow under `debug` exposure. */
  | 'debug-surface'
  /** `peer.sessions`: policy-scoped, paginated discovery of this host's Sessions. */
  | 'session-discovery'
  /** `peer.attach`: bind an existing Session to the pairing without a pre-configured pin. */
  | 'session-attach'
  /** `peer.share`: mark a Session as visible under a `sessionAccess: shared` pairing. */
  | 'session-share'
  /** `peer.transcript`: bounded transcript tail with normalized status and pending question. */
  | 'transcript-tail'
  /** `peer.archive`: archive a resolved Session in the target's Workspace registry. */
  | 'session-archive'
  /** `peer.rename`: change a resolved Session's title or agent preset. */
  | 'session-rename'
  /** `peer.searchSessions`: full-text search over the Sessions this pairing may read. */
  | 'session-search'
  /** `peer.peek`: ask a read-only side question about a Session without writing into it. */
  | 'session-peek'
  /** `peer.settingsGet`/`peer.settingsSet`: policy-gated deployment settings control. */
  | 'settings-control'
  /** `peer.admin.*`: remote device info, two-phase update, and graceful restart under `debug` exposure. */
  | 'device-admin'
  /** `peer.admin.update`/`restart` accept `userConfirmed` and record it in the target audit entry. */
  | 'user-confirmed'

/** One pairing as the serving host reports it; never carries a token. */
export interface PeerPairingSummary {
  readonly alias: PeerAlias
  readonly peer: PeerDeviceName
  /** Control scope; `debug` means full control. */
  readonly exposure: PeerExposure
  /** Whether the transparency read surfaces are enabled for this pair. */
  readonly debug?: boolean
  readonly tokenRequired: boolean
  readonly target?: PeerTargetResolved
}

// ── Endpoint payloads ────────────────────────────────────────────────────────

/** `peer.handshake` request: the caller's protocol, build, and schema identity. */
export interface PeerHandshakeRequest {
  readonly protocolVersion: number
  /** Oldest protocol this caller speaks; omitted by 2.80 (equals protocolVersion). */
  readonly minProtocolVersion?: number
  /** Newest protocol this caller speaks; omitted by 2.80 (equals protocolVersion). */
  readonly maxProtocolVersion?: number
  readonly harnessVersion: string
  readonly schemaDigest: string
  readonly device: PeerDeviceName
}

/** `peer.handshake` value: the host's identity, capabilities, and visible pairings. */
export interface PeerHandshakeValue {
  readonly protocolVersion: PeerProtocolVersion
  /** Oldest protocol this host speaks. */
  readonly minProtocolVersion?: number
  /** Newest protocol this host speaks. */
  readonly maxProtocolVersion?: number
  readonly harnessVersion: string
  /** Canonical SHA-256 over protocol version, method names, and request/response wire fields. */
  readonly schemaDigest: string
  /** Legacy compatibility digest over protocol version and method names only. */
  readonly methodsDigest?: string
  readonly hostDevice: PeerDeviceName
  /** Fresh host boot identity generated per service instance; receipts store it so restarts are visible. */
  readonly instanceId: string
  readonly capabilities: readonly PeerCapability[]
  readonly pairings: readonly PeerPairingSummary[]
}

/** `peer.state` request: one resolved target. */
export interface PeerStateRequest {
  readonly target: PeerTarget
}

/** `peer.state` value: the latch folded through `cursor`. */
export interface PeerStateValue {
  readonly target: PeerTargetResolved
  readonly state: PeerExecutionState
  readonly cursor: SessionSeq
}

/**
 * `peer.list` request: discovery over the host's pairing table. An absent
 * target lists every pairing; a supplied target resolves first, so a caller
 * pinned to one session can ask whether it is still bound.
 */
export interface PeerListRequest {
  readonly target?: PeerTarget
}

/** One pairing row `peer.list` reports with its cheap live summary. */
export interface PeerListEntry {
  readonly alias: PeerAlias
  readonly peer: PeerDeviceName
  /** Control scope; `debug` means full control. */
  readonly exposure: PeerExposure
  /** Whether the transparency read surfaces are enabled for this pair. */
  readonly debug?: boolean
  /** Whether the alias resolves to a Session right now (own pin or created binding). */
  readonly bound: boolean
  /** Session this host exposes for the pairing; the caller's `remoteSessionId`. */
  readonly sessionId?: SessionId
  /** The pairing's caller-role pin, echoed when the shared document declares one. */
  readonly remoteSessionId?: SessionId
  /** Host latch, present only for a bound Session that has a live execution state. */
  readonly latch?: PeerLatch
  /** Last activity time (epoch ms) the host latch carries without a durable scan. */
  readonly lastActivity?: number
  /** One-line latch summary for compact callers (`latch · asks · last turn`). */
  readonly summary: string
}

/** `peer.list` value: the serving host's device name and one row per pairing. */
export interface PeerListValue {
  readonly hostDevice: PeerDeviceName
  readonly pairings: readonly PeerListEntry[]
}

/** Upper-bound execution limits attached to a worker job or pairing policy. */
export interface PeerJobLimits {
  readonly maxSteps?: number
  readonly maxToolCalls?: number
  readonly maxWallMs?: number
  readonly maxTotalTokens?: number
}

/** Job scope and fencing descriptor submitted on `peer.create` for a worker pairing. */
export interface PeerCreateJobRequest {
  readonly jobId: string
  readonly fence: number
  readonly expiresAt: number
  readonly capabilities: readonly string[]
  readonly limits: PeerJobLimits
  readonly mcpEndpointId?: string
  /** Reference handle name only; never a secret token or URL with credentials. */
  readonly credentialRef?: string
  readonly allowedToolNames?: readonly string[]
}

/** Attested profile summary returned on `peer.create` and `peer.ready` for worker sessions. */
export interface PeerProfileSummary {
  readonly hash: string
  readonly presetId: string
}

/** Full profile identity reported by the optional `peerProfileIdentity` service. */
export interface PeerProfileIdentity {
  readonly hash: string
  readonly presetId: string
  readonly toolNames: readonly string[]
  readonly configDigest: string
}

/**
 * Optional service seam implemented by the profile layer and read through
 * `ctx.get('peerProfileIdentity')` to attest effective worker session identity.
 */
export interface PeerProfileIdentityService {
  /**
   * Describe the effective profile identity for a session.
   * @param sessionId - created or bound session identifier.
   * @returns profile identity facts, or `undefined` when unavailable.
   */
  describe(sessionId: SessionId): PeerProfileIdentity | undefined
}

/** Persisted non-secret job binding keyed by session id. */
export interface PeerJobBinding {
  readonly sessionId: SessionId
  readonly jobId: string
  readonly fence: number
  readonly expiresAt: number
  readonly capabilities: readonly string[]
  readonly limits: PeerJobLimits
  readonly mcpEndpointId?: string
  readonly credentialRef?: string
  readonly allowedToolNames?: readonly string[]
  readonly alias: PeerAlias
  readonly instanceId: string
  readonly createdAt: number
  readonly revoked?: boolean
  readonly revokedAt?: number
  /**
   * Set when boot reconciliation or a hub-confirmed stop proved this lease no
   * longer holds a worker slot. The record stays for alias replay and history.
   */
  readonly settled?: boolean
  readonly settledAt?: number
  readonly settledReason?: string
}

/** Read-only job binding lookup seam consumed by execution guards via `ctx.get('peerJobBindings')`. */
export interface PeerJobBindingReader {
  /**
   * Read the persisted job binding for a session. Expired and revoked records
   * remain visible so callers observe `expiresAt` and `revoked` and fail closed.
   * @param sessionId - target session identifier.
   * @returns the binding record, or `undefined` when the session has no job binding.
   */
  get(sessionId: SessionId): PeerJobBinding | undefined
}

/** Cordis service interface registered under `peerJobBindings`. */
export interface PeerJobBindingsService extends PeerJobBindingReader {
  /**
   * Deny subsequent guard reads immediately and persist before acknowledging.
   * @param sessionId - bound session identifier to revoke.
   * @returns true when a binding existed and was revoked, false when absent.
   */
  revoke(sessionId: SessionId): Promise<boolean>
}

/** Per-session tool-group selection accepted by `peer.create`. */
export interface PeerToolGroupSelection {
  /** On-demand groups to attach before the first turn. */
  readonly attach?: readonly string[]
  /** Attached groups to detach before the first turn. */
  readonly detach?: readonly string[]
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A peer answer committed on this host after the priority window; carries
     * the display facts the browser toast needs.
     * @param payload - Session, ask id, answering device, and chosen outcome.
     * @mode emit
     */
    'peer/answer'(payload: {
      readonly sessionId: SessionId
      readonly askId: string
      readonly device: string
      readonly choice: string
    }): void
  }
}

/** `peer.create` request: bind a fresh or explicitly adopted session to a pairing alias. */
export interface PeerCreateRequest {
  readonly alias: PeerAlias
  readonly participant: PeerParticipant
  /** Optional caller-minted idempotency identity; yields a deterministic session id and payload-bound replay. */
  readonly requestId?: PeerRequestId
  readonly sessionId?: SessionId
  readonly workspaceId?: string
  readonly cwd?: string
  readonly agentPreset?: string
  readonly provider?: string
  readonly model?: string
  readonly chain?: string
  readonly reasoningEffort?: string
  /** Per-session attach/detach of native tool groups; never widens the seat's visible set. */
  readonly toolGroups?: PeerToolGroupSelection
  /** Trusted hub-authored prompt text appended in the session's agent scope. */
  readonly systemAppend?: string
  /** Named role whose persona text is appended in the session's agent scope. */
  readonly persona?: string
  /** Optional title applied to a freshly created Session (ignored on adoption). */
  readonly title?: string
  /** Enter the native plan-mode selection before the first turn (worker pairings only). */
  readonly planMode?: boolean
  /**
   * Total-token ceiling for the created session (sum of the four usage
   * buckets). Enforced by the host after each model response: an in-flight
   * request may finish, then the session is stopped with `stop: 'budget'`.
   * There is deliberately no cost ceiling: the harness has no billing data.
   */
  readonly maxTotalTokens?: number
  /** Optional job binding for pairings declaring a `worker` policy. */
  readonly job?: PeerCreateJobRequest
}

/** `peer.create` value: `created` is false when an existing session was adopted. */
export interface PeerCreateValue {
  readonly target: PeerTargetResolved
  readonly created: boolean
  /** Present when `requestId` was supplied: true on idempotent replay, false on initial admission. */
  readonly replayed?: boolean
  /** Canonical SHA-256 of the semantically relevant create request fields when `requestId` was supplied. */
  readonly payloadHash?: string
  /** Host boot identity that wrote the receipt when `requestId` was supplied. */
  readonly instanceId?: string
  /** Attested profile identity when `peerProfileIdentity` is mounted and the pairing has a `worker` policy. */
  readonly profile?: PeerProfileSummary
  /** Bounded W10 snapshot captured at acceptance (or absent for older receipts). */
  readonly diagnostics?: PeerReadyDiagnostics
}

/**
 * `peer.prompt` request: one inbound turn. Mode is fixed to `queue` so a human
 * message always preempts a peer (doc 69 §8); steer is not part of this API.
 */
export type PeerPromptMode = 'queue' | 'steer'

export interface PeerPromptRequest {
  readonly target: PeerTarget
  readonly participant: PeerParticipant
  readonly requestId: PeerRequestId
  readonly content: readonly PeerPromptContentPart[]
  /** `queue` (default/legacy) or an active-step `steer`; steer is refused while idle. */
  readonly mode?: PeerPromptMode
  /** Telemetry only (doc 69 §9.3): incremented by each forwarding bridge, never enforced unless a ceiling is configured. */
  readonly hopCount?: number
}

/** `peer.prompt` value: the turn entered the target inbox. */
export interface PeerPromptValue {
  readonly accepted: true
  readonly queued: boolean
  readonly mode: PeerPromptMode
  readonly hopCount: number
  /** True when `requestId` + payload matched a retained receipt instead of queueing a second turn. */
  readonly replayed?: boolean
  /** Canonical SHA-256 of the target session id and prompt content. */
  readonly payloadHash?: string
  /** Host boot identity that accepted the request. */
  readonly instanceId?: string
  /** Host-derived prompt disposition at admission or replay. */
  readonly disposition?: PeerPromptDisposition
  /** Terminal outcome when `disposition` is `'terminal'`. */
  readonly terminalState?: PeerTerminalOutcome
  /** Turn terminal record when `disposition` is `'terminal'`. */
  readonly terminal?: PeerTurnTerminal
}

/** Receipt kind tracked by the write-ahead input receipt store. */
export type PeerInputReceiptKind = 'create' | 'prompt'

/** Write-ahead lifecycle phase persisted in `peer-input-receipts.json`. */
export type PeerInputReceiptPhase = 'prepared' | 'finalized'

/** Terminal state derived for a turn that consumed a peer prompt. */
export type PeerTerminalOutcome = 'completed' | 'aborted' | 'failed' | 'budget' | 'blocked' | 'max-tokens' | 'interrupted'

/** Host-derived disposition of an accepted peer prompt from the raw session log. */
export type PeerPromptDisposition = 'queued' | 'claimed' | 'cancelled_before_dispatch' | 'terminal' | 'unknown'

/** Host-derived disposition of an accepted peer create from the session store. */
export type PeerCreateDisposition = 'created' | 'adopted' | 'unknown'

/** Disposition reported by `peer.receipt`. */
export type PeerInputDisposition = PeerPromptDisposition | PeerCreateDisposition

/** `peer.receipt` request: look up one create or prompt receipt and its current host-side disposition. */
export interface PeerReceiptRequest {
  readonly alias: PeerAlias
  readonly requestId: PeerRequestId
  readonly kind?: PeerInputReceiptKind
}

/** `peer.receipt` value: persisted receipt identity, restart visibility, and derived disposition. */
export interface PeerReceiptValue {
  readonly found: boolean
  readonly kind?: PeerInputReceiptKind
  readonly sessionId?: SessionId
  readonly payloadHash?: string
  readonly instanceId?: string
  readonly phase?: PeerInputReceiptPhase
  readonly replayedAcrossRestart: boolean
  readonly disposition: PeerInputDisposition
  readonly terminalState?: PeerTerminalOutcome
  readonly terminal?: PeerTurnTerminal
  readonly acceptedAt?: number
  readonly finalizedAt?: number
}

/** `peer.jobUpdate` request: authenticated fence bump, TTL extension, or revocation for a bound job. */
export interface PeerJobUpdateRequest {
  readonly alias: PeerAlias
  readonly requestId: PeerRequestId
  readonly jobId: string
  readonly fence?: number
  readonly expiresAt?: number
  readonly revoked?: boolean
  /**
   * Hub confirmation that the old job's process has stopped. Releases the
   * worker capacity slot without discarding the binding or its replay record.
   */
  readonly stopped?: boolean
}

/** `peer.jobUpdate` value: updated binding record and payload-bound receipt metadata. */
export interface PeerJobUpdateValue {
  readonly accepted: true
  readonly binding: PeerJobBinding
  readonly replayed: boolean
  readonly payloadHash: string
  readonly instanceId: string
}

/** `peer.ready` request: authenticated readiness probe for one pairing alias. */
export interface PeerReadyRequest {
  readonly alias: PeerAlias
}

/** Bounded W10 composition snapshot for one authenticated worker readiness read. */
export type PeerReadyDiagnostics =
  | { readonly status: 'composition-only'; readonly composition: PeerReadyComposition }
  | {
    readonly status: 'verified'
    readonly hash: string
    readonly presetId: string
    readonly configDigest: string
    readonly effectiveSurfaceDigest: string
    readonly composition: PeerReadyComposition
    readonly toolNames: readonly string[]
    readonly toolNamesTruncated: boolean
    readonly mcp: PeerReadyMcpSurface
    readonly settings: PeerReadySettings
  }
  | { readonly status: 'unavailable'; readonly reason: string }

/** Bounded composition names; never raw settings/schemas/endpoints. */
export interface PeerReadyComposition {
  readonly status: 'available' | 'unavailable'
  readonly id?: string
  readonly idTruncated?: boolean
  readonly reason?: string
  readonly release: string
  readonly bundles: readonly string[]
  readonly bundlesTruncated: boolean
}

/** Bounded MCP surface; status only, no diagnostics or endpoints. */
export interface PeerReadyMcpSurface {
  readonly status: 'available' | 'unavailable'
  readonly reason?: string
  readonly observed: readonly string[]
  readonly observedTruncated: boolean
  readonly configured?: readonly {
    readonly name: string
    readonly configured: boolean
    readonly usable: boolean
    readonly state: string
  }[]
  readonly configuredTruncated?: boolean
}

/** Bounded settings revision metadata, never values or secret slots. */
export interface PeerReadySettings {
  readonly status: 'available' | 'unavailable'
  readonly reason?: string
  readonly revision?: string
  readonly source?: string
  readonly namespaces?: readonly { readonly ns: string; readonly revision: number }[]
  readonly namespacesTruncated?: boolean
  readonly scope?: {
    readonly kind: string
    readonly namespaceCount?: number
    readonly revisionScope?: string
    readonly resetsOnRestart?: boolean
  }
}

/** `peer.ready` value: readiness status, missing capabilities, runtime identity, and optional profile. */
export interface PeerReadyValue {
  readonly ready: boolean
  readonly missing: readonly string[]
  readonly capabilities: readonly PeerCapability[]
  readonly profile?: PeerProfileSummary
  readonly diagnostics?: PeerReadyDiagnostics
  readonly instanceId: string
  readonly version: string
}

/** `peer.exportList` request: list regular files under the bound worker session export root. */
export interface PeerExportListRequest {
  readonly alias: PeerAlias
}

/** One regular file entry inside a session export directory. */
export interface PeerExportFileEntry {
  readonly path: string
  readonly bytes: number
  readonly mtimeMs: number
}

/** `peer.exportList` value: bounded relative file inventory. */
export interface PeerExportListValue {
  readonly files: readonly PeerExportFileEntry[]
  readonly truncated: boolean
}

/** `peer.exportFetch` request: read one bounded regular file from the bound worker session export root. */
export interface PeerExportFetchRequest {
  readonly alias: PeerAlias
  readonly path: string
  readonly maxBytes?: number
}

/** `peer.exportFetch` value: exact returned bytes, base64 encoding, and SHA-256 over the returned bytes. */
export interface PeerExportFetchValue {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
  readonly contentBase64: string
}

/** One committed tool row in the bounded W6 progress projection. */
export interface PeerProgressTool {
  readonly callId: string
  readonly tool: string
  readonly label?: string
  readonly state: 'running' | 'ok' | 'error'
  readonly turn?: number
  readonly step?: number
  readonly startedAt: number
  readonly finishedAt?: number
  readonly elapsedMs?: number
}

/** One committed assistant interim text preview. */
export interface PeerProgressText {
  readonly turn?: number
  readonly step?: number
  readonly at: number
  readonly text: string
  readonly truncated: boolean
}

/** One todo item from the owning projection. */
export interface PeerProgressTodo {
  readonly content: string
  readonly status: 'pending' | 'in_progress' | 'completed'
}

/** Current native goal state exposed to the hub (W11). */
export interface PeerProgressGoal {
  readonly id: string
  readonly revision: number
  readonly phase: 'active' | 'paused' | 'blocked' | 'completed'
  readonly activation: 'armed' | 'disarmed'
  readonly roundsStarted: number
  readonly maxGoalRounds: number
  readonly blockedReason?: { readonly code: string; readonly message: string }
  /** True only with persisted previous-generation evidence and active/disarmed state. */
  readonly restarted?: true
  /** Whether restart evidence was actually observed; false means restart is unproven. */
  readonly restartObserved: boolean
  /** Persisted binding owner from a previous host instance, when evidence exists. */
  readonly previousHostInstance?: string
}

/** One durable completed goal round derived from committed session events. */
export interface PeerProgressGoalRound {
  readonly goalId: string
  readonly revision: number
  readonly round: number
  readonly status: string
  readonly at: number
  readonly roundsStarted?: number
  readonly maxGoalRounds?: number
}

/** Bounded W6 progress snapshot; no tool arguments or uncommitted chunks. */
export interface PeerProgressValue {
  readonly alias: PeerAlias
  readonly sessionId: SessionId
  readonly generatedAt: number
  readonly fromSeq?: number
  readonly toSeq: number
  readonly truncated: boolean
  readonly tools: readonly PeerProgressTool[]
  readonly assistant: readonly PeerProgressText[]
  readonly todos: readonly PeerProgressTodo[] | null
  readonly todosObserved: boolean
  readonly goal?: PeerProgressGoal
  readonly goalObserved: boolean
  readonly goalRounds: readonly PeerProgressGoalRound[]
  readonly goalRoundsTruncated: boolean
}

/** `peer.progress` request: bounded committed progress for one paired session. */
export interface PeerProgressRequest {
  readonly alias: PeerAlias
  readonly sessionId?: SessionId
  readonly maxTools?: number
  readonly maxTexts?: number
  readonly maxChars?: number
}

/** `peer.result` request: correlate one accepted prompt to its committed turn. */
export interface PeerResultRequest {
  readonly alias: PeerAlias
  /** Caller request id sent with `peer.prompt`. */
  readonly requestId: PeerRequestId
  /** Optional session assertion; must match the accepted receipt. */
  readonly sessionId?: SessionId
}

/** One chunk of the lossless final assistant response in the export root. */
export interface PeerResultFinalPart {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

/** Full final assistant content written to the export root as verified chunks. */
export interface PeerResultFinal {
  readonly turn: number
  readonly seq: number
  readonly messageId?: string
  readonly bytes: number
  readonly sha256: string
  readonly mediaType: 'application/json'
  readonly encoding: 'utf-8-json'
  /** Concatenate parts in order and parse the UTF-8 JSON. */
  readonly parts: readonly PeerResultFinalPart[]
}

/** One `present` artifact copied into the session export root. */
export interface PeerResultArtifact {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
  readonly kind: 'present'
  /** False when the file exceeds the single-fetch cap; bytes/hash still describe the export copy. */
  readonly fetchable: boolean
}

/** A present file that could not be exported, with a non-secret reason. */
export interface PeerResultArtifactError {
  readonly name: string
  readonly reason: 'not-regular' | 'symlink' | 'too-large' | 'changed' | 'read-failed'
    | 'outside-workspace' | 'workspace-unavailable'
}

/** One running job owned by the result session. */
export interface PeerResultRunningJob {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly status: string
  readonly progress?: string
  readonly startedAt: number
}

/** Honest token usage or an explicit unavailable marker; never invented zeros. */
export interface PeerResultUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly source?: 'tokenUsage'
  /** Token totals are session-wide, not this prompt's turn. */
  readonly scope?: 'session'
  readonly unavailable?: string
}

/** Bounded non-secret evidence attached to a blocked/cancelled result. */
export interface PeerResultBlockerEvidence {
  readonly jobId?: string
  readonly fence?: number
  readonly expiresAt?: number
  readonly turn?: number
  readonly stop?: string
  readonly reason?: string
  readonly message?: string
  readonly receiptInstanceId?: string
  readonly hostInstanceId?: string
}

/** Exact per-turn token usage from the correlated turn, or explicit unavailable. */
export type PeerResultTurnUsage =
  | {
    readonly status: 'available'
    readonly uncachedInputTokens: number
    readonly outputTokens: number
    readonly totalTokens: number
    readonly cacheReadTokens?: number
    readonly cacheWriteTokens?: number
    readonly reasoningTokens?: number
    readonly routes?: readonly { readonly provider: string; readonly model: string }[]
  }
  | { readonly status: 'unavailable'; readonly reason: 'no-correlated-turn' | 'incomplete-usage-evidence' }

/** `peer.health` request: authenticated bounded health counts for one alias. */
export interface PeerHealthRequest {
  readonly alias: PeerAlias
}

/** Bounded W12 health aggregate; no raw provider errors, URLs, auth, or settings. */
export interface PeerHealthValue {
  readonly generatedAt: number
  readonly routes: {
    readonly observed: boolean
    readonly entries: number
    readonly cooling: number
    readonly classes: readonly { readonly class: string; readonly count: number }[]
  }
  readonly mcp: {
    readonly observed: boolean
    readonly configured: number
    readonly usable: number
    readonly states: readonly { readonly state: string; readonly count: number }[]
  }
}

/** W7 result manifest projected from committed, fenced Host state. */
export interface PeerResultValue {
  readonly terminal: boolean
  /** `running` is the non-terminal read; the W7 final statuses are the rest. */
  readonly status: 'running' | 'completed' | 'blocked' | 'failed' | 'cancelled'
  readonly alias: PeerAlias
  readonly requestId: PeerRequestId
  readonly sessionId: SessionId
  /** Immutable per-result bundle id derived from alias/session/request/receipt hash. */
  readonly resultId: string
  readonly publishedAt?: number
  /** Job tuple observed when the prompt was accepted; never the current fence. */
  readonly job?: { readonly jobId: string; readonly fence: number; readonly expiresAt: number }
  /** False when the accepted receipt carried no job observation. */
  readonly jobObserved: boolean
  readonly turn?: { readonly turn: number; readonly reason?: string; readonly at?: number }
  readonly final?: PeerResultFinal
  readonly finalUnavailable?: string
  readonly summary?: string
  readonly summaryTruncated?: boolean
  readonly summarySource?: 'final-text' | 'terminal-status'
  readonly blocked?: { readonly reason: string; readonly evidence?: PeerResultBlockerEvidence }
  readonly failure?: { readonly code: string; readonly message: string; readonly provider?: string; readonly model?: string }
  readonly cancelReason?: { readonly reason: string; readonly evidence?: PeerResultBlockerEvidence }
  readonly artifacts: readonly PeerResultArtifact[]
  readonly artifactErrors: readonly PeerResultArtifactError[]
  readonly openQuestions: readonly PeerPendingAsk[]
  readonly runningJobs: readonly PeerResultRunningJob[]
  readonly runningJobsObserved: boolean
  readonly usage: PeerResultUsage
  readonly turnUsage: PeerResultTurnUsage
  readonly routes: readonly string[]
  readonly routesObserved: boolean
  readonly hopCount: number
  readonly hopsObserved: boolean
  readonly hopCountScope?: 'observed-turn-attempt-failures'
  readonly evidence: {
    readonly disposition: PeerPromptDisposition
    readonly acceptedAt: number
    readonly finalizedAt?: number
    readonly receiptInstanceId: string
    readonly hostInstanceId: string
    readonly payloadHash: string
  }
}

/** `peer.resultFetch` request: fetch only a path that the stored result manifest lists. */
export interface PeerResultFetchRequest {
  readonly alias: PeerAlias
  readonly requestId: PeerRequestId
  readonly path: string
  readonly maxBytes?: number
}

/** `peer.interrupt` request: stop current work, retain the session and queued input. */
export interface PeerInterruptRequest {
  readonly target: PeerTarget
  readonly participant: PeerParticipant
}

/** `peer.interrupt` value: the native stop was requested; quiescence is an observation. */
export interface PeerInterruptValue {
  readonly accepted: true
  readonly cancelled: boolean
  readonly stopIntent: PeerStopIntent
}

/** `peer.cancel` request: cancel the target's active turn, attributed to the peer. */
export interface PeerCancelRequest {
  readonly target: PeerTarget
  readonly participant: PeerParticipant
  /** Discard this alias's pending peer prompts. Defaults to true for worker pairings, false otherwise. */
  readonly dropQueued?: boolean
}

/** `peer.cancel` value: `cancelled` is false when no turn was active. */
export interface PeerCancelValue {
  readonly accepted: true
  readonly cancelled: boolean
  readonly stopIntent: PeerStopIntent
  /** Pending prompts actually removed. Never counts work already claimed by the driver. */
  readonly droppedQueued: number
}

/** Outcomes a peer may grant. A peer never grants `allowed-always` (doc 69 §2). */
export type PeerApprovalOutcome = 'allowed-once' | 'allowed-always-job' | 'rejected'

/** One peer answer to a pending ask, discriminated by the ask kind. */
export type PeerAnswer =
  | { readonly kind: 'approval'; readonly outcome: PeerApprovalOutcome }
  | { readonly kind: 'question'; readonly answer: AskUserQuestionAnswer }

/** `peer.answer` request: settle the ask behind `askId`; races lose with `peer/conflict`. */
export interface PeerAnswerRequest {
  readonly target: PeerTarget
  readonly participant: PeerParticipant
  readonly askId: PeerAskId
  readonly requestId: PeerRequestId
  readonly answer: PeerAnswer
  /**
   * Required for a `needsUser` ask: the answering agent asserts its user
   * confirmed the decision. Recorded in the ask journal and audit trail. This
   * is an instruction-level safeguard, not proof that the user answered.
   */
  readonly userConfirmed?: boolean
}

/** `peer.answer` value: the decision was committed. A replay does not deliver it again. */
export interface PeerAnswerValue {
  readonly accepted: true
  readonly settled: true
  readonly replayed: boolean
  readonly payloadHash: string
  readonly instanceId: string
}

/** `peer.page` request: backwards history repair from a follow opening cut (doc 69 §12.3). */
export interface PeerPageRequest {
  readonly target: PeerTarget
  readonly throughSeq: SessionSeq
  readonly beforeSeq?: SessionSeq
  readonly maxMessages?: number
}

/** `peer.page` value: one contiguous backwards window of the exposure-filtered stream. */
export interface PeerPageValue {
  readonly records: readonly PeerEventRecord[]
  readonly hasMore: boolean
}

/** `peer.follow` request: opening snapshot then live frames, filtered by exposure. */
export interface PeerFollowRequest {
  readonly target: PeerTarget
  readonly maxMessages?: number
  /** Debug exposure only; `answer-only` rejects the stream with `peer/forbidden`. */
  readonly assistantStream?: true
  /**
   * Request per-frame sealing of the follow stream with the pair seal key
   * (plain-HTTP LAN transport). A host that does not serve `sealed-follow`
   * ignores nothing: the caller only sets this after the handshake advertised
   * the capability, and a host must seal every item when it is set.
   */
  readonly sealed?: true
  /**
   * Opaque 1-based stream id the caller binds into every sealed frame's AAD.
   * The mux stream id is generated caller-side, so the host needs it to seal
   * matching frames; required when {@link sealed} is set.
   */
  readonly sealStreamId?: string
}

// ── Debug surface (doc 69 §9.1; debug exposure only) ───────────────────────

/**
 * Common address for every debug read. A caller names a resolved `target`
 * (alias or session) or, equivalently, a bare `sessionId`; the host maps either
 * through the pairing table, so an unpaired id is refused exactly like `state`.
 */
export interface PeerDebugTargetRequest {
  readonly target?: PeerTarget
  readonly sessionId?: SessionId
}

/** `peer.debugDigest` request: one target and the recent-tool-call budget. */
export interface PeerDebugDigestRequest extends PeerDebugTargetRequest {
  readonly recentTools?: number
}

/** `peer.debugDigest` value: the resolved target and the one-call Session digest. */
export interface PeerDebugDigestValue {
  readonly target: PeerTargetResolved
  readonly digest: SessionDigestValue
}

/**
 * `peer.debugSnapshot` request: one target and whether secret-bearing request
 * bodies are asked for. Bodies are returned only when the pairing is `debug`
 * exposure, the pair is user-owned, and `includeBodies` is true.
 */
export interface PeerDebugSnapshotRequest extends PeerDebugTargetRequest {
  readonly includeBodies?: boolean
}

/** Why a snapshot response carries (or omits) the captured request bodies. */
export type PeerDebugBodiesPolicy = 'included' | 'summary' | 'forbidden'

/** `peer.debugSnapshot` value: the resolved target, the snapshot, and the body policy applied. */
export interface PeerDebugSnapshotValue {
  readonly target: PeerTargetResolved
  readonly snapshot: SessionRequestSnapshotValue
  readonly bodiesPolicy: PeerDebugBodiesPolicy
}

/** `peer.debugDiagnostics` request: one authorized alias plus a bounded incident window. */
export interface PeerDebugDiagnosticsRequest {
  readonly alias: PeerAlias
  readonly since?: number
  readonly limit?: number
}

/** `peer.debugDiagnostics` value: incident rows and pattern rollups from the target's store. */
export interface PeerDebugDiagnosticsValue {
  readonly target: PeerTargetResolved
  readonly generatedAt: number
  readonly incidents: JsonValue
  readonly patterns: JsonValue
}

/**
 * `peer.debugFollowChild` request: the parent target plus the child whose own
 * stream is followed. The child must be a descendant of the resolved session.
 */
export interface PeerDebugChildRequest extends PeerDebugTargetRequest {
  readonly childId: SessionId
  readonly maxMessages?: number
}

/** Opening frame: resolved target, wire header, latch, cursor, and a bounded recent window. */
export interface PeerFollowSnapshotFrame {
  readonly type: 'snapshot'
  readonly target: PeerTargetResolved
  readonly header: {
    readonly id: SessionId
    readonly version: number
    readonly createdAt: number
    readonly cwd?: string
    readonly agentPreset?: string
  }
  readonly cursor: SessionSeq
  readonly state: PeerExecutionState
  readonly records: readonly PeerEventRecord[]
  readonly hasMore: boolean
}

/**
 * One durable event frame. `record.seq` is the durable position of the visible
 * record; `cursor` is the durable position the host has scanned, which advances
 * across exposure-filtered events and is authoritative for `peer.page` repair.
 */
export interface PeerFollowEventFrame {
  readonly type: 'event'
  readonly record: PeerEventRecord
  readonly cursor: SessionSeq
}

/** One latch transition frame, emitted on every change of the execution state. */
export interface PeerFollowStateFrame {
  readonly type: 'state'
  readonly state: PeerExecutionState
  readonly cursor: SessionSeq
}

/** One opted-in assistant stream frame (debug exposure only). */
export interface PeerFollowAssistantStreamFrame {
  readonly type: 'assistant-stream'
  readonly frame: JsonValue
}

/** Terminal frame: the host closed the stream; callers re-follow and repair with `peer.page`. */
export interface PeerFollowEndFrame {
  readonly type: 'end'
  readonly reason: 'closed' | 'target-detached'
}

/** Loss or forced resynchronization; null positions mean there is no known durable bound. */
export interface PeerFollowGapFrame {
  readonly type: 'gap'
  readonly fromSeq: SessionSeq | null
  readonly toSeq: SessionSeq | null
  readonly reason: 'queue-overflow' | 'sequence-discontinuity' | 'upstream-closed' | 'open-timeout' | 'idle-timeout' | 'lifetime-limit'
  readonly resync: 'refollow-and-page'
}

/** Gateway uplink acknowledging one consumed nonterminal follow frame, in order, starting at 1. */
export interface PeerFollowAck {
  readonly type: 'ack'
  readonly frame: number
}

/** Every frame a `peer.follow` stream carries. */
export type PeerFollowFrame =
  | PeerFollowSnapshotFrame
  | PeerFollowEventFrame
  | PeerFollowStateFrame
  | PeerFollowAssistantStreamFrame
  | PeerFollowGapFrame
  | PeerFollowEndFrame

// ── Transcript tail and archive (doc 120 C1) ────────────────────────────────

/** `peer.transcript` request: one resolved target plus bounded tail options. */
export interface PeerTranscriptRequest {
  readonly target: PeerTarget
  /** Maximum recent messages to return (1..100, default 20). */
  readonly limit?: number
  /** Maximum characters kept per message (64..65536, default 4000). */
  readonly maxChars?: number
}

/** One transcript message in the bounded tail. */
export interface PeerTranscriptMessage {
  readonly role: 'user' | 'assistant'
  readonly text: string
  /** Turn number when the event carried one. */
  readonly turn?: number
  /** Event time (epoch ms) when available. */
  readonly time?: number
  /** True when the text was cut to the requested maxChars. */
  readonly truncated?: boolean
}

/** Normalized session status a controller can act on. */
export type PeerTranscriptStatus = 'idle' | 'running' | 'waiting_for_user' | 'failed'

/** One pending question as `peer.transcript` reports it. */
export interface PeerTranscriptQuestion {
  readonly askId: string
  readonly questions: readonly {
    readonly id: string
    readonly question: string
    readonly options: readonly string[]
    readonly multiSelect?: boolean
  }[]
}

/** `peer.transcript` value: status, last assistant text, pending question, and the bounded tail. */
export interface PeerTranscriptValue {
  readonly target: PeerTargetResolved
  readonly status: PeerTranscriptStatus
  readonly latch: PeerLatch
  readonly lastAssistantText: string
  readonly pendingQuestion?: PeerTranscriptQuestion
  readonly messages: readonly PeerTranscriptMessage[]
  /** True when older messages exist before the returned tail. */
  readonly hasMore: boolean
}

/** `peer.archive` request: resolved target, participant, and whether to stop active work. */
export interface PeerArchiveRequest {
  readonly target: PeerTarget
  readonly participant: PeerParticipant
  /** Stop active work before archiving an active Session. */
  readonly stopActivity?: boolean
}

/** `peer.archive` value: the archived target and whether activity was stopped. */
export interface PeerArchiveValue {
  readonly target: PeerTargetResolved
  readonly archived: boolean
  readonly stopped?: boolean
}

/** `peer.rename` request: resolved target plus the new title, agent preset, or both. */
export interface PeerRenameRequest {
  readonly target: PeerTarget
  readonly participant: PeerParticipant
  readonly title?: string
  readonly agentPreset?: string
}

/** `peer.rename` value: the renamed target and the values now in effect. */
export interface PeerRenameValue {
  readonly target: PeerTargetResolved
  readonly title?: string
  readonly agentPreset?: string
}

/** `peer.searchSessions` request: text to find in message contents. */
export interface PeerSearchSessionsRequest {
  readonly alias: PeerAlias
  readonly query: string
}

/** `peer.searchSessions` value: matching Sessions this pairing may read, best match first. */
export interface PeerSearchSessionsValue {
  readonly sessionIds: readonly SessionId[]
  /** True when the search stopped at its page bound and more Sessions may match. */
  readonly truncated?: boolean
}

/** `peer.peek` request: one read-only question about a Session. */
export interface PeerPeekRequest {
  readonly target: PeerTarget
  readonly participant: PeerParticipant
  readonly question: string
  /** Continue a thread this pairing started earlier. */
  readonly threadId?: string
  /** Explicit provider route; must be paired with `model`. */
  readonly provider?: string
  readonly model?: string
  readonly effort?: string
}

/** `peer.peek` value: the side answer and the log position it is based on. */
export interface PeerPeekValue {
  readonly target: PeerTargetResolved
  readonly threadId: string
  readonly answer: string
  readonly provider: string
  readonly model: string
  readonly asOfSeq: number
  readonly asOf: number
  readonly running: boolean
  readonly truncated: boolean
}

// ── Session discovery, attach, and sharing ──────────────────────────────────

/**
 * Per-pair visibility of this host's sessions. `all` (the default for
 * user-owned pairs, where paired devices are equal) advertises every
 * non-subagent Session; `shared` advertises only Sessions explicitly shared
 * through `peer.share` (plus the pair's own bound Session); `none` advertises
 * nothing and refuses attach outside the pin.
 */
export type PeerSessionAccess = 'none' | 'shared' | 'all'

/**
 * Per-pair policy for `peer.settingsGet` / `peer.settingsSet`. Absent means
 * `allowed` only for a user-owned pair (a `localPairId`) at `debug` exposure;
 * every other pairing refuses settings control unless it opts in explicitly.
 */
export type PeerSettingsPolicy = 'allowed' | 'refused'

/** One Session a pairing may discover, with the facts a controller needs to choose it. */
export interface PeerSessionEntry {
  readonly sessionId: SessionId
  /** Latest logged title, when the Session has one. */
  readonly title?: string
  /** Durable agent preset id, when the Session was composed from one. */
  readonly agentPreset?: string
  /** Effective model selection at the observation cut, when recorded. */
  readonly model?: PeerModelSelection
  readonly cwd?: string
  readonly workspaceId?: string
  readonly workspaceTitle?: string
  /** Whether an Agent is currently running a turn on this Session. */
  readonly running: boolean
  /** Host latch, when a live execution state answers cheaply. */
  readonly latch?: PeerLatch
  /** Last activity time (epoch ms). */
  readonly lastActivity: number
  /** Whether this Session is explicitly shared by the host's human. */
  readonly shared: boolean
  /** Whether the Session is archived on its host; omitted by hosts that do not report it. */
  readonly archived?: boolean
  /** Whether the pairing is currently bound to this Session (pin or attach). */
  readonly bound: boolean
  /** Alias through which this Session is bound, when it is. */
  readonly alias?: PeerAlias
  /** First human actor observed in the Session, when one authored a message. */
  readonly owner?: PeerSessionParticipant
  /** Distinct human/peer actors that authored messages in the Session, first seen first. */
  readonly participants: readonly PeerSessionParticipant[]
}

/** One actor observed in a Session's log. */
export interface PeerSessionParticipant {
  readonly kind: 'human' | 'peer'
  readonly name?: string
  readonly device?: PeerDeviceName
}

/** `peer.sessions` request: policy-scoped discovery of the host's Sessions for one alias. */
export interface PeerSessionsRequest {
  readonly alias: PeerAlias
  /** Case-insensitive substring over title, cwd, workspace title, and session id. */
  readonly query?: string
  readonly cursor?: string
  readonly limit?: number
}

/** `peer.sessions` value: one newest-first page of visible Sessions. */
export interface PeerSessionsValue {
  readonly device: PeerDeviceName
  readonly access: PeerSessionAccess
  readonly sessions: readonly PeerSessionEntry[]
  readonly nextCursor?: string
}

/** `peer.attach` request: bind an existing Session to the pairing without a pre-configured pin. */
export interface PeerAttachRequest {
  readonly alias: PeerAlias
  readonly participant: PeerParticipant
  readonly sessionId: SessionId
}

/** `peer.attach` value: the newly bound target and its discovery facts. */
export interface PeerAttachValue {
  readonly target: PeerTargetResolved
  readonly session: PeerSessionEntry
}

/** `peer.share` request: mark or unmark one of this host's Sessions as shared with paired devices. */
export interface PeerShareRequest {
  readonly alias: PeerAlias
  readonly participant: PeerParticipant
  readonly sessionId: SessionId
  readonly shared: boolean
}

/** `peer.share` value: the session and its new share state. */
export interface PeerShareValue {
  readonly sessionId: SessionId
  readonly shared: boolean
}

// ── Pairing file schema ──────────────────────────────────────────────────────

/** Defaults and scope limits stamped on a session a peer creates or adopts through an alias (doc 69 §10.2). */
export interface PeerCreateDefaults {
  readonly workspaceId?: string
  readonly cwd?: string
  readonly agentPreset?: string
  /** Allowed presets when a caller names `agentPreset`; must include `agentPreset` when both are set. */
  readonly allowAgentPresets?: readonly string[]
  /** When true, `peer.create` requires `requestId`, rejects caller-supplied `sessionId`, and forbids session reuse. */
  readonly freshOnly?: boolean
}

/** Pairing-level upper bounds applied to `job` requests on `peer.create`. */
export interface PeerWorkerPolicy {
  readonly allowedCapabilities?: readonly string[]
  readonly maxLimits?: PeerJobLimits
  readonly allowedMcpEndpoints?: readonly string[]
  readonly allowedToolNames?: readonly string[]
}

/**
 * One pairing entry in `~/.dsh/pairings.yaml`. An entry describes this host's
 * side of a link: `sessionId`/`create` are the sessions peers may address on
 * this host (target role), `remoteSessionId`/`endpoint` are what this host
 * calls on `peer` (caller role). The document is optional and operator-owned
 * (the built-in fleet list is gone), and a pairing uses the same alias string
 * in both devices' files.
 */
export interface PeerPairing {
  readonly alias: PeerAlias
  readonly peer: PeerDeviceName
  /**
   * The *control* scope this host grants the pair for its own `sessionId`:
   * `debug` means full control (the value is kept for wire compatibility with
   * older peers), `answer-only` narrows it. Required so no pairing is
   * implicitly full-control. Transparency is a separate opt-in (`debug`).
   */
  readonly exposure: PeerExposure
  /**
   * Transparency opt-in, default `false`. Gates the debug read surface
   * (`peer.debugDigest`/`debugSnapshot`/`debugDiagnostics`/`debugFollowChild`),
   * captured request bodies, assistant-stream extras, and debug-only durable
   * events. Independent of `exposure` control: a full-control pair defaults to
   * open control but opaque transcripts until the owner enables this.
   */
  readonly debug?: boolean
  /**
   * One-shot marker recording that the pair-file `debug: false` migration ran.
   * A later operator choice of `debug: true` is preserved because the migration
   * never runs again once stamped.
   */
  readonly debugMigrated?: number
  /** This host's session bound to the pairing; absent with `create` for a peer-created session. */
  readonly sessionId?: SessionId
  /** Present when a peer may create (or adopt) a session under this alias; its fields act as limits. */
  readonly create?: PeerCreateDefaults
  /**
   * Workspace roots this host allows the pair to use for create and for every
   * existing-session operation (prompt, answer, read, archive, follow, result).
   * Entries are absolute paths, `~` / `~/...` expanded on this host, or `*`.
   * Absent means `create.cwd` plus `exec.workspaceRoots` when configured, else
   * the serving host's home directory (`~`).
   */
  readonly allowedWorkspaces?: readonly string[]
  /** Optional worker policy bounding `job` scope, limits, MCP endpoints, and allowed tools. */
  readonly worker?: PeerWorkerPolicy
  /**
   * Native remote-execution policy (`peer.exec.*`): mode, workspace roots,
   * deny list, tool allowlist, and ask forwarding. Absent means `ask`.
   */
  readonly exec?: PeerExecPolicy
  /** The session on `peer` this host calls; caller-role bookkeeping only. */
  readonly remoteSessionId?: SessionId
  /** Base URL of `peer`'s peer surface; caller-role addressing. */
  readonly endpoint?: string
  /** Advertised endpoint list in failover order (tailnet → LAN → last known). */
  readonly endpoints?: readonly string[]
  /**
   * One-shot marker recording that the pair-file exposure migration ran. A
   * user-owned pair created before user pairs defaulted to `debug` carries an
   * explicit `answer-only`; the migration upgrades it once and stamps this, so
   * a later deliberate operator choice of `answer-only` is respected.
   */
  readonly exposureMigrated?: number
  /** Stable peer device id from the symmetric pair store; absent on fleet rows. */
  readonly pairId?: string
  /**
   * The alias the peer assigned to this device, i.e. the name this host must
   * present in outbound `peer.*` calls. Learned from the pairing exchange and
   * refreshed through `pair/update`. Absent on legacy entries until backfilled.
   */
  readonly remoteAlias?: PeerAlias
  /** This device's id, used as the sealed-request pair selector on this side. */
  readonly localPairId?: string
  /** Base64url AES-256-GCM key sealing plain-HTTP peer bodies for this pair. */
  readonly sealKey?: string
  /**
   * Hashed inbound bearer credential (`scrypt$...` or `sha256$...`);
   * plaintext `inboundToken` in YAML is hashed at load and never retained.
   */
  readonly tokenHash?: string
  /** Plaintext bearer credential this host sends when dialing `endpoint` as a caller; never logged or echoed in RPC replies. */
  readonly outboundToken?: string
  /** Grace set written by a re-key: the previous inbound bearer hash, valid until `previousExpiresAt`. */
  readonly previousTokenHash?: string
  /** Grace set: the previous seal key, valid until `previousExpiresAt`. */
  readonly previousSealKey?: string
  /** Grace set: the previous outbound bearer, used as a fallback while a re-key settles. */
  readonly previousOutboundToken?: string
  /** Epoch milliseconds after which the grace set is no longer accepted. */
  readonly previousExpiresAt?: number
  /** Explicit opt-out allowing unauthenticated inbound calls to this pairing when no credential is configured. */
  readonly insecure?: boolean
  /**
   * Which of this host's Sessions the pairing may discover and attach. Absent
   * means `all` (user-owned pairs treat paired devices as equal); `shared`
   * limits discovery to explicitly shared Sessions plus the bound one; `none`
   * hides discovery entirely.
   */
  readonly sessionAccess?: PeerSessionAccess
  /** Optional emergency stop (doc 69 §9.3); absent means unbounded agent-to-agent exchange. */
  readonly runawayCeiling?: number
  /** Allows an adopting `peer.create` to change routing (doc 69 §10.1); default off. Legacy: ignored when `routing` is present. */
  readonly allowModelChange?: boolean
  /** Remote model-selection policy. When present it is authoritative for create, adopt, discovery, and switch. */
  readonly routing?: PeerRoutingPolicy
  /**
   * Whether this pair may read and change deployment settings through
   * `peer.settingsGet`/`peer.settingsSet`. Absent keeps the conservative
   * default: allowed only for a user-owned (`localPairId`) pair at `debug`
   * exposure, refused otherwise.
   */
  readonly settings?: PeerSettingsPolicy
  /**
   * Marks a USB stick entry. A stick pair carries no inbound credential and no
   * session or create scope, so it can never call this device over any
   * transport; sync, endpoint announce, probe, and re-key leave it alone.
   */
  readonly stick?: boolean
  /**
   * Set only on the in-memory pairing a USB stick creates for its approved
   * owner device: it gets the same default model policy as a user-owned pair.
   * Never read from a pairing file.
   */
  readonly approvedOwner?: true
}

/**
 * What a paired controller may select. Validated strictly (unknown keys are a
 * configuration error). An empty `allowChains` and `allowModels` selects
 * nothing. Patterns match `provider/model` with `*` as the only wildcard
 * (any run of characters, `/` included), anchored at both ends.
 */
export interface PeerRoutingPolicy {
  readonly allowChains?: readonly string[]
  readonly allowModels?: readonly string[]
  /** Refuse any route the catalogue cannot prove is zero-price (unknown price is refused). */
  readonly requireZeroPrice?: boolean
  /** Refuse any route not proven to avoid training on prompts (`unknown` is refused). */
  readonly requireNoTraining?: boolean
  /** Refuse any route the catalogue cannot prove has tool calling (`unknown` is refused as `tools-unproven`). */
  readonly requireTools?: boolean
  /** Reasoning efforts a caller may name; absent allows any effort the model supports. */
  readonly allowReasoningEfforts?: readonly string[]
  /** `idle-only` lets `peer.selectModel` switch an idle session; `never` (default) refuses it. */
  readonly allowSwitch?: 'never' | 'idle-only'
  /** Upper bound on a caller's `maxTotalTokens`; a create above it is refused, one without it is capped to it. */
  readonly maxTotalTokens?: number
}

// ── Model discovery and switch ───────────────────────────────────────────────

/** Tri-state fact the catalogue may not know; never guessed. */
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

/** One chain a controller may select, with its currently resolved members. */
export interface PeerChainInfo {
  readonly id: string
  readonly label?: string
  /** True when membership is re-resolved from the catalogue (adopt chains). */
  readonly dynamic: boolean
  readonly members: readonly {
    readonly provider: string
    readonly model: string
    /**
     * Live member state. `deprecated` means the catalogue kept the record only
     * for a route-local reference after the endpoint dropped it, so selecting
     * the chain is refused and naming this member is `model-not-allowed`;
     * `cooldown` is temporary and ready again once `cooldownUntil` passes.
     */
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

/** `peer.models` request: policy-filtered discovery for one alias. */
export interface PeerModelsRequest {
  readonly alias: PeerAlias
  readonly participant: PeerParticipant
  readonly filter?: PeerModelsFilter
  /** Opaque cursor from a previous page. */
  readonly cursor?: string
  /** Page size for `models`; clamped by the host. */
  readonly limit?: number
}

/** `peer.models` value. Only routes the alias may select are returned; no credentials, URLs, or error text. */
export interface PeerModelsValue {
  readonly chains: readonly PeerChainInfo[]
  readonly models: readonly PeerModelInfo[]
  readonly nextCursor?: string
  /** The policy as configured, echoed so the controller sees what it may choose. */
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

/** `peer.selectModel` request: switch one idle session's routing for its next turn. */
export interface PeerSelectModelRequest {
  readonly target: PeerTarget
  readonly participant: PeerParticipant
  /** Dedupes the call; the same id with a changed payload is a `peer/conflict`. */
  readonly requestId: PeerRequestId
  readonly provider: string
  readonly model: string
  readonly chain?: string
  readonly reasoningEffort?: string
}

/** `peer.selectModel` value; a replay of the same request returns the original with `replayed: true`. */
export interface PeerSelectModelValue {
  readonly accepted: true
  readonly selected: PeerModelSelection
  readonly previous?: PeerModelSelection
  readonly replayed: boolean
  /** False when the switch applied to the Session but its idempotency receipt failed to persist to disk; omitted when durable. */
  readonly receiptPersisted?: boolean
}

/** One model route a peer may read from or write to deployment settings. */
export interface PeerSettingsModelRoute {
  readonly provider: string
  readonly model: string
  readonly chain?: string
  readonly reasoningEffort?: string
}

/** `peer.settingsGet` request: read the settings surface this pair may control. */
export interface PeerSettingsGetRequest {
  readonly target: PeerTarget
  readonly participant: PeerParticipant
}

/** One mutation `peer.settingsSet` accepts. The closed set is deliberate. */
export type PeerSettingsChange =
  | {
    /** Change the deployment default model selection (the same path the user's picker uses). */
    readonly kind: 'default-model'
    readonly provider: string
    readonly model: string
    readonly chain?: string
    readonly reasoningEffort?: string
  }
  | {
    /** Route one persona/seat to a model or chain; `clear` removes the override. */
    readonly kind: 'persona-route'
    readonly persona: string
    readonly provider?: string
    readonly model?: string
    readonly chain?: string
    readonly reasoningEffort?: string
    readonly clear?: boolean
  }
  | {
    /** Enable or disable a configurable provider route (whole-section routes only). */
    readonly kind: 'provider-enabled'
    readonly provider: string
    readonly enabled: boolean
  }
  | {
    /** Hide or show one model in the picker (the UI's visibility preferences). */
    readonly kind: 'model-visibility'
    readonly provider: string
    readonly model: string
    readonly hidden: boolean
  }

/** `peer.settingsSet` request: apply one or more closed-set settings changes. */
export interface PeerSettingsSetRequest {
  readonly target: PeerTarget
  readonly participant: PeerParticipant
  /** Optional caller-minted retry key; currently informational only. */
  readonly requestId?: PeerRequestId
  readonly changes: readonly PeerSettingsChange[]
}

/** One provider route in the settings view. */
export interface PeerSettingsProviderEntry {
  readonly provider: string
  /** False when its whole-section namespace declares `disabled: true`. */
  readonly enabled: boolean
  /** Whether the route is currently registered and can serve a request. */
  readonly usable: boolean
}

/** Compact settings view `peer.settingsGet` returns. */
export interface PeerSettingsView {
  readonly defaultModel: PeerSettingsModelRoute
  /** Persona/seat routes; a null seat inherits the deployment default. */
  readonly personas: Readonly<Record<string, PeerSettingsModelRoute | null>>
  readonly providers: readonly PeerSettingsProviderEntry[]
  readonly visibility: {
    readonly hidden: Readonly<Record<string, readonly string[]>>
    readonly shown: Readonly<Record<string, readonly string[]>>
  }
}

/** `peer.settingsSet` value: the view after every change committed. */
export interface PeerSettingsSetValue {
  readonly applied: true
  readonly view: PeerSettingsView
}

/** Verdict of evaluating one selection against a pairing's routing policy. */
export type PeerRoutingVerdict =
  | { readonly allowed: true; readonly selection: PeerModelSelection }
  | {
    readonly allowed: false
    readonly reason: 'chain-not-allowed' | 'model-not-allowed' | 'price-unproven' | 'training-unproven' | 'tools-unproven' | 'effort-not-allowed' | 'unknown-route'
    /** The identifier that was refused (`provider/model` or chain id); never the allow list. */
    readonly denied: string
  }

/**
 * Structural seam the peer host consumes through `ctx.get('peerRouting')`. The
 * profile owns the catalogue, selector rules, chain registry, and route health;
 * the peer package owns transport, pairing, and exposure. A host without this
 * service serves neither `model-discovery` nor `model-switch`, and refuses any
 * routing request on a pairing that carries a `routing` policy.
 */
export interface PeerRoutingService {
  /**
   * Policy-filtered discovery. Must not return credentials, URLs, or provider error text.
   * @param policy - the pairing's routing policy; runtime selection uses the host-attested copy.
   * @param request - optional filters plus opaque pagination cursor and page size.
   * @returns allowed chains and models, with the next cursor when more rows follow.
   */
  discover(policy: PeerRoutingPolicy, request: {
    readonly filter?: PeerModelsFilter
    readonly cursor?: string
    readonly limit?: number
  }): Promise<{
    readonly chains: readonly PeerChainInfo[]
    readonly models: readonly PeerModelInfo[]
    readonly nextCursor?: string
  }>
  /**
   * Evaluate one requested selection; resolves chain members and catalogue
   * facts at call time. A chain-only request carries empty `provider` and
   * `model` strings, and the verdict answers the concrete route to apply.
   * @param policy - the pairing's routing policy; runtime selection uses the host-attested copy.
   * @param selection - the requested route or chain, as the controller sent it.
   * @returns the applied route, or a closed refusal reason naming the denied identifier.
   */
  evaluate(policy: PeerRoutingPolicy, selection: PeerModelSelection): Promise<PeerRoutingVerdict>
}

/**
 * The whole `~/.dsh/pairings.yaml` document (0600; loaded and validated on
 * start and on change). `watchdogMs` gates the orphan-parking abort from
 * doc 69 §8; omitted uses 15 minutes.
 */
export interface PeerPairingsFile {
  readonly version: 1
  readonly device: PeerDeviceName
  readonly watchdogMs?: number
  readonly pairings: readonly PeerPairing[]
}

// ── Errors ───────────────────────────────────────────────────────────────────

/**
 * The closed peer failure vocabulary. `peer/target-unreachable` is raised by
 * the calling side when the target host cannot be reached at all (fail-fast,
 * doc 69 §12.4); the serving side never returns it. `peer/hop-limit` is
 * returned only when the resolved pairing configures `runawayCeiling`.
 */
export type PeerErrorCode =
  | 'peer/not-paired'
  | 'peer/not-found'
  | 'peer/forbidden'
  | 'peer/conflict'
  | 'peer/gap'
  | 'peer/hop-limit'
  | 'peer/version-skew'
  | 'peer/version-incompatible'
  | 'peer/unavailable'
  | 'peer/target-unreachable'
  | 'peer/target-error'
  | 'peer/wrong-key'
  | 'peer/result-unknown'
  | 'peer/unsealed-lan'
  | 'peer/remote-off'
  | 'peer/follow-unsealed-lan'
  | 'peer/follow-needs-update'
  | 'peer/follow-integrity'

/** One structured peer failure: a stable code plus a human-readable message. */
export interface PeerError {
  readonly code: PeerErrorCode
  readonly message: string
  readonly details?: JsonValue
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The target or alias does not resolve through the serving host's pairing file. */
    'peer/not-paired': { readonly alias?: string; readonly sessionId?: SessionId }
    /** A paired target has no such session, or the ask id is unknown or expired. */
    'peer/not-found': { readonly sessionId?: SessionId; readonly askId?: string; readonly alias?: string; readonly reason?: string }
    /** Exposure or pairing permission refuses the operation. */
    'peer/forbidden': { readonly reason?: string; readonly denied?: string }
    /**
     * An answer raced another participant's settled answer, a switch hit a busy
     * session, or a request id was reused with a different payload.
     */
    'peer/conflict': {
      readonly askId?: string
      readonly reason?: string
      readonly latch?: string
      /** Device whose user answered first, and their selected choice. */
      readonly device?: string
      readonly choice?: string
    }
    /** A follow generation cannot prove durable contiguity; repair with `peer.page`. */
    'peer/gap': { readonly expectedSeq?: number; readonly observedSeq?: number; readonly gap?: PeerFollowGapFrame }
    /** The pairing's configured emergency hop ceiling refused the prompt. */
    'peer/hop-limit': { readonly hopCount?: number; readonly ceiling?: number }
    /** Handshake protocol or schema divergence. */
    'peer/version-skew': {
      readonly expected?: number
      readonly received?: number
      readonly schemaDigest?: string
      readonly min?: number
      readonly max?: number
      readonly peerMin?: number
      readonly peerMax?: number
      readonly device?: string
    }
    /** The pair's wire/category versions cannot be negotiated. */
    'peer/version-incompatible': { readonly reason?: string; readonly device?: string; readonly required?: string }
    /** Required receipt durability is unavailable or failed to write before the side effect. */
    'peer/unavailable': { readonly reason?: string; readonly retryable?: boolean; readonly cap?: number; readonly active?: number }
    /** Caller-side outcome: the target host could not be reached; the caller owns backoff. */
    'peer/target-unreachable': { readonly endpoint?: string; readonly device?: string }
    /** The path worked but the peer answered with a server error. */
    'peer/target-error': { readonly endpoint?: string; readonly device?: string; readonly status?: number }
    /** The peer refused this device's key; pair again. */
    'peer/wrong-key': { readonly endpoint?: string; readonly device?: string }
    /** A call that may have had an effect was not retried after a transport failure. */
    'peer/result-unknown': { readonly endpoint?: string; readonly device?: string; readonly method?: string }
    /** A plain-LAN call has no pair seal; the bearer is never sent in clear. */
    'peer/unsealed-lan': { readonly endpoint?: string; readonly device?: string }
    /** The peer answered but has "Remote connection" off; a definitive refusal, never retried elsewhere. */
    'peer/remote-off': { readonly device?: string }
    /** Follow frames have no per-frame seal; plain-HTTP LAN pairs must use TLS. */
    'peer/follow-unsealed-lan': { readonly endpoint?: string }
    /** The peer does not advertise sealed follow, so a LAN-only stream cannot open. */
    'peer/follow-needs-update': { readonly device?: string; readonly endpoint?: string }
    /** A sealed follow frame failed authentication, arrived out of order, or was replayed. */
    'peer/follow-integrity': { readonly streamId?: string; readonly seq?: number; readonly reason?: string }
  }
}

/**
 * One superseded alias binding. `peer.create` replaces the alias's current
 * binding; the previous session is retained here so an explicit `PeerTarget`
 * for it stays page-able through the same pairing.
 */
export interface RetiredPeerBinding {
  readonly sessionId: SessionId
  readonly device: PeerDeviceName
  readonly createdAt: number
  readonly retiredAt: number
  /** Token ceiling the retired session was created with; absent when none was set. */
  readonly maxTotalTokens?: number
}

/**
 * One alias's current created-session binding, persisted by the serving host
 * in `~/.dsh/peer-state.json`, plus the sessions it replaced.
 */
export interface PeerBinding {
  readonly sessionId: SessionId
  readonly device: PeerDeviceName
  readonly createdAt: number
  /** Earlier sessions this alias was bound to, newest last; empty when never rebound. */
  readonly retired?: readonly RetiredPeerBinding[]
  /**
   * Total-token ceiling recorded for the bound session, requested or clamped at
   * create time. Absent when the create named none and the pairing policy caps
   * none; `PeerService.ceilingOf` reads it for the enforcement lane.
   */
  readonly maxTotalTokens?: number
}

/**
 * The whole created-session binding document (0600, versioned). Bindings are
 * written only by `peer.create`; the human-edited pairing file is never touched.
 */
export interface PeerBindingsFile {
  readonly version: 1
  readonly bindings: Readonly<Record<string, PeerBinding>>
}

// ── Connections (symmetric device pairing) ─────────────────────────────────
// Canonical wire types live in @deepseek-ai/dsh-connections-contract and are
// re-exported above; the peer package only consumes them.

// ── Selective sync boundary types (re-exported on the public `./types` subpath) ──
export type {
  SyncCategoryId,
  SyncConflict,
  SyncLogEntry,
  SyncManifest,
  SyncJson,
  SyncMode,
  SyncPendingDeletion,
  SyncPinRow,
  SyncPullRequest,
  SyncPullValue,
  SyncPushRequest,
  SyncPushResult,
  SyncPushValue,
  SyncResolution,
  SyncResolveValue,
  SyncStatusValue,
  SyncWireItem,
  VersionVector,
} from './connections/sync/types.ts'

// ── Owner UI session share (`peerShare`) ────────────────────────────────────

/** One `peerShare.set` request from the owner UI. */
export interface PeerShareSetRequest {
  readonly sessionId: string
  readonly shared: boolean
}

/** `peerShare.set` result. */
export interface PeerShareSetValue {
  readonly sessionId: string
  readonly shared: boolean
}

/** `peerShare.list` result: every Session this host shares with paired devices. */
export interface PeerShareListValue {
  readonly sessions: readonly string[]
}

export type * from './admin/types.ts'

// ── Safe device snapshot (peer_device_info / peer_status) ───────────────────

/** Who a snapshot describes: this worker host versus the requested target. */
export interface PeerDeviceIdentitySnapshot {
  /** This harness process is the worker side; hub and operator are hub-owned. */
  readonly role: 'worker'
  /** Harness host device of the caller (the worker) running this tool. */
  readonly workerHost: string
  /** Pairing alias the call addressed (`self` for this host). */
  readonly targetAlias: string
  /** Target host device name as reported by the target (or this host). */
  readonly targetDevice: string
  /** Whether the target is this same worker host. */
  readonly targetIsSelf: boolean
  /** Where the identity facts came from. */
  readonly source: 'local' | 'peer.handshake' | 'peer.admin'
  /** Hub host identity is owned by the hub; this harness never infers it. */
  readonly hubOwner: 'hub'
  /** Operator client identity is owned by the hub; this harness never infers it. */
  readonly operatorOwner: 'hub'
}

/** Stable, slowly changing facts of a device, explicitly bounded and redacted. */
export interface PeerDeviceStableSnapshot {
  readonly os?: string
  readonly platform?: string
  readonly arch?: string
  readonly release?: string
  readonly cpuModel?: string
  readonly cpuCount?: number
  readonly memoryBytes?: number
  readonly gpu?: {
    /** `present` when a probe reported a GPU, `unknown` when no probe answered. */
    readonly availability: 'present' | 'absent' | 'unknown' | 'denied'
    readonly name?: string
    readonly vramBytes?: number
    readonly driver?: string
    readonly source: string
  }
  readonly storage?: {
    /** Path alias; the operator home is reported as `~`, never a username. */
    readonly path?: string
    readonly totalBytes?: number
    readonly freeBytes?: number
    readonly source: string
  }
  /** Present runtime names/versions, never executable paths or environment values. */
  readonly runtimes?: readonly string[]
  readonly harnessVersion?: string
  readonly harnessChannel?: string
  readonly harnessCommit?: string
  readonly capabilities?: readonly string[]
  readonly workspaces?: readonly string[]
}

/** Live facts of a device; unavailable probes stay explicitly unknown. */
export interface PeerDeviceDynamicSnapshot {
  readonly online: boolean
  readonly observedAt: string
  readonly uptimeSec?: number
  readonly loadAverage?: readonly number[]
  readonly freeMemoryBytes?: number
  readonly freeVramBytes?: number
  readonly storagePressure?: 'ok' | 'tight' | 'low' | 'unknown'
  readonly power?: {
    readonly state: 'ac' | 'battery' | 'unknown'
    readonly batteryPercent?: number
    readonly charging?: boolean
  }
  readonly activeSessions?: number
  readonly sessionLatch?: string
  readonly sleepMode?: string
}

/** Freshness and provenance of a snapshot; `unknown` lists fields not observed. */
export interface PeerDeviceSnapshotFreshness {
  readonly observedAt: string
  readonly ageMs: number
  readonly source: readonly string[]
  readonly stale: boolean
  readonly unknown: readonly string[]
}

/** Compact redacted capability/device snapshot shared by peer_device_info and peer_status. */
export interface PeerDeviceSnapshotValue {
  readonly identity: PeerDeviceIdentitySnapshot
  readonly stable: PeerDeviceStableSnapshot
  readonly dynamic: PeerDeviceDynamicSnapshot
  readonly freshness: PeerDeviceSnapshotFreshness
  readonly redaction: {
    readonly homeAlias: '~'
    readonly secretsIncluded: false
    readonly envIncluded: false
  }
}
